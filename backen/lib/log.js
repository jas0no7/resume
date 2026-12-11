'use strict';

/**
 * 后端日志：直接打在 `npm start` 的终端里。
 *
 * 一行一条：
 *   14:20:01.123 INFO  POST /api/extension/ai/boss-job-batch-score 200 ms=3120 from=ext:abcdefgh rid=3f2a1b9c hint=ai:score
 *   14:20:04.251 INFO  llm.ok purpose=score model=deepseek-chat ms=2980 in=1832 out=412 chars=386
 *   14:20:04.253 INFO  ai.score rid=3f2a1b9c jobs=8 llm=8 fallback=0 ms=3210
 *
 * - LOG_LEVEL=debug 时额外打印每条模型 HTTP 请求
 * - LOG_FILE=./data/backend.log 时同时写 JSONL，方便事后 grep
 */

const { appendFile, mkdir } = require('node:fs/promises');
const { dirname } = require('node:path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function clock(date = new Date()) {
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function short(value, max = 300) {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') {
    const text = value.replace(/\s+/gu, ' ').trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    json = String(value);
  }
  return json.length > max ? `${json.slice(0, max)}…` : json;
}

function formatFields(fields) {
  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      parts.push(`${key}=[${value.map(item => short(item, 60)).join(',')}]`);
      continue;
    }
    if (typeof value === 'object') {
      parts.push(`${key}=${short(value)}`);
      continue;
    }
    if (typeof value === 'string' && /[\s"=]/u.test(value)) parts.push(`${key}="${short(value)}"`);
    else parts.push(`${key}=${short(value)}`);
  }
  return parts.join(' ');
}

function createLogger(options = {}) {
  const threshold = LEVELS[String(options.level ?? 'info').toLowerCase()] ?? LEVELS.info;
  const out = options.stream ?? process.stdout;
  const file = options.file || null;
  let writeChain = Promise.resolve();

  function writeFile(entry) {
    if (!file) return;
    const line = `${JSON.stringify(entry)}\n`;
    writeChain = writeChain
      .then(() => mkdir(dirname(file), { recursive: true }))
      .then(() => appendFile(file, line, 'utf8'))
      .catch(() => {});
  }

  function emit(level, message, fields) {
    if (LEVELS[level] < threshold) return null;
    const entry = { time: new Date().toISOString(), clock: clock(), level, message: String(message) };
    if (fields && Object.keys(fields).length) entry.fields = fields;
    const suffix = entry.fields ? ` ${formatFields(entry.fields)}` : '';
    try {
      out.write(`${entry.clock} ${level.toUpperCase().padEnd(5)} ${entry.message}${suffix}\n`);
    } catch {
      /* 终端已关闭 */
    }
    writeFile(entry);
    return entry;
  }

  const logger = {
    level: Object.keys(LEVELS).find(name => LEVELS[name] === threshold) ?? 'info',
    file,
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),

    /** 每个 HTTP 请求结束时一行。 */
    request({ method, path, status, ms, origin, bytes, rid, hint, aborted }) {
      const level = aborted ? 'warn' : status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
      const from = !origin ? 'local'
        : origin.startsWith('chrome-extension://') ? `ext:${origin.slice(19, 27)}`
          : origin;
      return emit(level, `${method} ${path} ${aborted ? 'ABORT' : status}`, {
        ms: Math.round(ms),
        from,
        rid,
        status: aborted ? 'ABORT' : status,
        ...(hint ? { hint } : {}),
        ...(bytes ? { bytes } : {}),
      });
    },
  };
  return logger;
}

const nullLogger = {
  level: 'off',
  debug() {},
  info() {},
  warn() {},
  error() {},
  request() {},
};

module.exports = { createLogger, nullLogger, LEVELS };
