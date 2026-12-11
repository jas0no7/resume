'use strict';

const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const http = require('node:http');
const { createBackend } = require('../server');

/** 起一个临时后端（独立数据目录），返回 base 地址与清理函数。 */
async function startBackend(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'upcv-test-'));
  const server = createBackend({
    port: 0,
    dataFile: join(dir, 'workspace.json'),
    exportDir: join(dir, 'exports'),
    llm: options.llm ?? null,
    logger: options.logger,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    server,
    async close() {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function callJson(base, method, path, body, headers = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers };
}

async function readSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const payload = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
      if (!payload || payload === '[DONE]') continue;
      try {
        events.push(JSON.parse(payload));
      } catch {
        /* ignore */
      }
    }
  }
  return events;
}

/**
 * 假的 OpenAI 兼容服务：按 system 提示词分派不同返回，
 * 用来在没有真实模型的情况下测通 JSON/流式解析与字段映射。
 */
async function startFakeProvider() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    requests.push(body);
    const system = body.messages?.find(message => message.role === 'system')?.content ?? '';
    const user = body.messages?.filter(message => message.role === 'user').at(-1)?.content ?? '';

    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const piece of ['你好，', '这是', '流式回复。']) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    let content = '正常';
    const has = marker => system.includes(marker);
    if (has('结构化 JSON')) {
      content = JSON.stringify({
        basics: { name: '李四', headline: '后端工程师', email: 'lisi@example.com', phone: '13900001111', location: '北京', years: '4 年' },
        summary: '4 年 Java 后端经验。',
        skills: ['Java', 'Spring Boot'],
        experience: [{ company: '某公司', title: '后端工程师', start: '2020.07', end: '至今', bullets: ['负责交易系统'] }],
        projects: [],
        education: [{ school: '某大学', degree: '本科', major: '计算机', start: '2016.09', end: '2020.06' }],
        certificates: [],
      });
    } else if (has('网申表单')) {
      content = JSON.stringify({
        entries: [
          { id: 'f-name', value: '张三' },
          { id: 'f-email', value: 'zhangsan@example.com' },
          { id: 'f-degree', value: 'bachelor' },
        ],
      });
    } else if (has('匹配诊断')) {
      content = JSON.stringify({
        jobSummary: { title: '高级前端工程师', company: '某某科技', city: '上海', salary: '25-40K', tags: ['TypeScript'], summary: '负责核心业务前端架构。' },
        diagnosis: {
          matchScore: 86,
          matchLevel: 'excellent',
          headline: '前端架构与性能优化经验高度匹配',
          strengths: [{ label: '性能优化', detail: '首屏时间下降 45%', evidence: '简历原文' }],
          gaps: [{ label: '可视化深度', detail: '岗位提到可视化，可补充图表项目细节', evidence: '' }],
          resumeSuggestions: [{ priority: 1, targetSection: 'experience', text: '把中台重构的量化结果前置' }],
        },
        greeting: { text: '您好，我主导过中台重构与性能优化，和岗位要求比较契合，想进一步了解团队情况。' },
      });
    } else if (has('打分维度')) {
      const keys = [...user.matchAll(/key=([^\s]+)/gu)].map(match => match[1]);
      content = JSON.stringify({ scores: keys.map((key, index) => ({ key, score: 88 - index * 3, reason: '技能重合度高' })) });
    } else if (has('回复 BOSS')) {
      content = '您好，简历我这有完整版，稍后发您。想先了解下这个岗位主要负责的业务方向，谢谢。';
    } else if (has('打招呼语')) {
      content = '您好，我有 5 年前端经验，主导过中台重构并把构建时间从 6 分钟降到 90 秒，看到岗位描述的 TypeScript 与性能优化要求很匹配，想进一步了解团队情况。';
    } else if (has('求职者的问题')) {
      content = '建议先按 JD 里的三个关键词重写最近一段经历。';
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}

module.exports = { callJson, readSse, startBackend, startFakeProvider };
