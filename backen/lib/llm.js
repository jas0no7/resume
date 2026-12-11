'use strict';

/**
 * DeepSeek / OpenAI 兼容 Chat Completions 客户端（零依赖）。
 *
 * - complete()      普通补全，返回文本
 * - completeJson()  要求模型只输出 JSON，带解析修复
 * - stream()        流式输出，逐个文本片段 yield
 *
 * 支持重试、超时、并发闸门；任何异常都转成带 code 的 HttpError，
 * 上层据此决定是否回退到本地规则。
 */

const { HttpError, sleep } = require('./core');
const { nullLogger } = require('./log');

const DEFAULTS = {
  timeoutMs: 60_000,
  maxConcurrency: 4,
  temperature: 0.7,
  maxTokens: 1600,
};

function readNumber(env, key, fallback, min, max) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${key} 必须是 ${min}–${max} 之间的数字`);
  }
  return value;
}

function endpoint(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('LLM_BASE_URL 不是有效 URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('LLM_BASE_URL 只支持 http/https');
  const local = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  if (url.protocol === 'http:' && !local) throw new Error('非本机模型服务必须使用 HTTPS');
  const path = url.pathname.replace(/\/+$/u, '');
  url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`;
  return url;
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new HttpError(400, 'LLM_INPUT_INVALID', '模型消息为空');
  return messages.map(message => ({
    role: ['system', 'user', 'assistant'].includes(message.role) ? message.role : 'user',
    content: typeof message.content === 'string' ? message.content : String(message.content ?? ''),
  })).filter(message => message.content.trim());
}

/** 并发闸门：超过上限时排队，而不是拒绝请求。 */
function limiter(max) {
  let active = 0;
  const waiting = [];
  async function acquire() {
    if (active < max) {
      active += 1;
      return;
    }
    await new Promise(resolve => waiting.push(resolve));
    active += 1;
  }
  function release() {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
  }
  return {
    async run(fn) {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

class Llm {
  constructor(config) {
    Object.assign(this, config);
    this.gate = limiter(this.maxConcurrency);
    this.log = config.log ?? nullLogger;
    this.stats = { calls: 0, failures: 0, promptTokens: 0, completionTokens: 0 };
  }

  get enabled() {
    return true;
  }

  describe() {
    return { provider: 'openai-compatible', model: this.model, baseUrl: this.baseUrl.origin + this.baseUrl.pathname.replace(/\/chat\/completions$/u, '') };
  }

  async request(payload, { signal, purpose = 'chat' } = {}) {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const cancel = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const headers = { 'Content-Type': 'application/json', Accept: payload.stream ? 'text/event-stream' : 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    this.log.debug('llm.http', { purpose, model: payload.model, stream: Boolean(payload.stream) });
    const response = await fetch(this.baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: cancel,
      redirect: 'manual',
    });
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    this.log.warn('llm.http.error', { purpose, status: response.status });
    if ([401, 403].includes(response.status)) throw new HttpError(502, 'LLM_AUTH_FAILED', '模型服务拒绝了 API Key，请检查后端 .env');
    if (response.status === 402) throw new HttpError(402, 'LLM_INSUFFICIENT_BALANCE', '模型账户余额不足');
    if (response.status === 429) throw new HttpError(429, 'LLM_RATE_LIMITED', '模型服务限流，请稍后重试');
    throw new HttpError(502, 'LLM_UPSTREAM_ERROR', `模型服务返回 HTTP ${response.status}`);
  }

  async complete(messages, options = {}) {
    const text = await this.call(messages, { ...options, json: false });
    return text;
  }

  async completeJson(messages, options = {}) {
    const raw = await this.call(messages, { ...options, json: true });
    return parseJsonLoose(raw);
  }

  async call(messages, options = {}) {
    const maxAttempts = options.attempts ?? 3;
    const purpose = options.purpose ?? 'chat';
    const payloadBase = {
      model: this.model,
      messages: normalizeMessages(messages),
      temperature: options.temperature ?? this.temperature,
      max_tokens: options.maxTokens ?? this.maxTokens,
      stream: false,
    };
    if (options.json) payloadBase.response_format = { type: 'json_object' };
    if (options.model) payloadBase.model = options.model;
    const startedAt = Date.now();
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await this.gate.run(async () => {
          this.stats.calls += 1;
          const response = await this.request(payloadBase, { signal: options.signal, purpose });
          const data = await response.json();
          const usage = data?.usage ?? {};
          this.stats.promptTokens += Number(usage.prompt_tokens) || 0;
          this.stats.completionTokens += Number(usage.completion_tokens) || 0;
          const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
          const content = choice?.message?.content;
          if (typeof content !== 'string' || !content.trim()) {
            throw new HttpError(502, 'LLM_EMPTY_OUTPUT', '模型返回了空内容');
          }
          this.log.info('llm.ok', {
            purpose,
            model: payloadBase.model,
            ms: Date.now() - startedAt,
            in: usage.prompt_tokens,
            out: usage.completion_tokens,
            chars: content.length,
            attempt,
          });
          return content.trim();
        });
      } catch (error) {
        lastError = error;
        this.stats.failures += 1;
        const code = error instanceof HttpError ? error.code : error?.name ?? 'ERROR';
        if (error instanceof HttpError && ['LLM_AUTH_FAILED', 'LLM_INSUFFICIENT_BALANCE', 'LLM_EMPTY_OUTPUT'].includes(error.code)) {
          this.log.error('llm.fail', { purpose, code, ms: Date.now() - startedAt, msg: error.message });
          break;
        }
        if (options.signal?.aborted) {
          this.log.warn('llm.cancel', { purpose, ms: Date.now() - startedAt });
          throw new HttpError(499, 'LLM_CANCELLED', '请求已取消');
        }
        if (attempt < maxAttempts) {
          this.log.warn('llm.retry', { purpose, attempt: `${attempt}/${maxAttempts}`, code, wait: `${400 * attempt}ms` });
          await sleep(400 * attempt);
        } else {
          this.log.error('llm.fail', { purpose, code, ms: Date.now() - startedAt, msg: error?.message });
        }
      }
    }
    if (lastError instanceof HttpError) throw lastError;
    if (lastError?.name === 'TimeoutError') throw new HttpError(504, 'LLM_TIMEOUT', '模型服务响应超时');
    throw new HttpError(502, 'LLM_UNAVAILABLE', '模型服务不可用，请检查网络或 .env 配置');
  }

  /** 流式：yield 文本片段；结束时调用方自行收尾。 */
  async *stream(messages, options = {}) {
    const purpose = options.purpose ?? 'chat';
    const payload = {
      model: options.model ?? this.model,
      messages: normalizeMessages(messages),
      temperature: options.temperature ?? this.temperature,
      max_tokens: options.maxTokens ?? this.maxTokens,
      stream: true,
    };
    const startedAt = Date.now();
    let chars = 0;
    this.log.debug('llm.stream.start', { purpose, model: payload.model, messages: payload.messages.length });
    try {
      const response = await this.gate.run(async () => {
        this.stats.calls += 1;
        return this.request(payload, { signal: options.signal, purpose });
      });
      if (!response.body) throw new HttpError(502, 'LLM_UNAVAILABLE', '模型没有返回流式响应');
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const frames = buffer.split(/\n\n/);
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLines = frame.split('\n').filter(item => item.startsWith('data:')).map(item => item.slice(5).trim());
          if (!dataLines.length) continue;
          const data = dataLines.join('\n');
          if (data === '[DONE]') return;
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            chars += delta.length;
            yield delta;
          }
        }
      }
    } catch (error) {
      const code = error instanceof HttpError ? error.code : error?.name ?? 'ERROR';
      this.log.error('llm.stream.fail', { purpose, code, ms: Date.now() - startedAt, chars, msg: error?.message });
      throw error;
    } finally {
      this.log.info('llm.stream.done', { purpose, ms: Date.now() - startedAt, chars });
    }
  }
}

/** 模型经常把 JSON 包在 ``` 里，或前后加一句话；这里做容错解析。 */
function parseJsonLoose(raw) {
  const text = String(raw ?? '').trim();
  const candidates = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  if (fenced) candidates.push(fenced[1]);
  candidates.push(text);
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* try next */
    }
    const start = candidate.search(/[[{]/u);
    if (start < 0) continue;
    const endBrace = Math.max(candidate.lastIndexOf('}'), candidate.lastIndexOf(']'));
    if (endBrace <= start) continue;
    const sliced = candidate.slice(start, endBrace + 1);
    try {
      return JSON.parse(sliced);
    } catch {
      const repaired = sliced
        .replace(/,\s*([}\]])/gu, '$1')
        .replace(/[\u201c\u201d]/gu, '"')
        .replace(/[\u2018\u2019]/gu, "'");
      try {
        return JSON.parse(repaired);
      } catch {
        /* continue */
      }
    }
  }
  throw new HttpError(502, 'LLM_INVALID_JSON', '模型没有返回可解析的 JSON');
}

function createLlm(env = {}, logger = null) {
  let provider = String(env.LLM_PROVIDER ?? '').trim().toLowerCase();
  if (!provider) {
    // 没写 provider 也没写 key ⇒ 静默走本地规则，而不是启动失败。
    if (!String(env.LLM_API_KEY ?? '').trim()) return null;
    provider = 'deepseek';
  }
  if (provider === 'rules' || provider === 'none' || provider === 'off') return null;
  const baseUrl = env.LLM_BASE_URL?.trim() || 'https://api.deepseek.com';
  const model = env.LLM_MODEL?.trim() || 'deepseek-chat';
  const apiKey = env.LLM_API_KEY?.trim() || '';
  const local = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/u.test(baseUrl);
  if (!apiKey && !local) throw new Error('请在后端 .env 配置 LLM_API_KEY');
  return new Llm({
    baseUrl: endpoint(baseUrl),
    baseUrlText: baseUrl,
    model,
    apiKey,
    log: logger ?? nullLogger,
    timeoutMs: readNumber(env, 'LLM_TIMEOUT_MS', DEFAULTS.timeoutMs, 1_000, 300_000),
    maxConcurrency: readNumber(env, 'LLM_MAX_CONCURRENCY', DEFAULTS.maxConcurrency, 1, 16),
    temperature: readNumber(env, 'LLM_TEMPERATURE', DEFAULTS.temperature, 0, 2),
    maxTokens: readNumber(env, 'LLM_MAX_TOKENS', DEFAULTS.maxTokens, 64, 16_384),
  });
}

module.exports = { createLlm, parseJsonLoose };
