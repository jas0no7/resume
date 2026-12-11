'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createLogger } = require('../lib/log');
const { callJson, startBackend } = require('../test-support/helpers');

function capture() {
  const lines = [];
  return {
    lines,
    stream: {
      write(chunk) {
        lines.push(String(chunk));
      },
    },
  };
}

test('日志行格式：时间 级别 消息 字段', () => {
  const sink = capture();
  const log = createLogger({ level: 'info', stream: sink.stream });
  log.info('server.started', { url: 'http://127.0.0.1:8787', level: 'info' });
  assert.equal(sink.lines.length, 1);
  assert.match(sink.lines[0], /^\d{2}:\d{2}:\d{2}\.\d{3} INFO  server\.started url=http:\/\/127\.0\.0\.1:8787 level=info\n$/u);
});

test('debug 在 info 级别下被丢弃，warn/error 保留', () => {
  const sink = capture();
  const log = createLogger({ level: 'info', stream: sink.stream });
  log.debug('nope');
  log.warn('careful', { code: 'X' });
  log.error('boom', { status: 500 });
  assert.equal(sink.lines.length, 2);
  assert.match(sink.lines[0], /WARN {2}careful code=X/u);
  assert.match(sink.lines[1], /ERROR boom status=500/u);
});

test('带空格的值会加引号，长文本会截断', () => {
  const sink = capture();
  const log = createLogger({ level: 'info', stream: sink.stream });
  log.info('msg', { text: 'hello world', long: 'x'.repeat(400) });
  assert.match(sink.lines[0], /text="hello world"/u);
  assert.ok(sink.lines[0].length < 400, '长字段被截断');
});

test('请求日志包含状态、耗时、来源与 rid', () => {
  const sink = capture();
  const log = createLogger({ level: 'info', stream: sink.stream });
  log.request({
    method: 'POST',
    path: '/api/extension/ai/boss-job-batch-score',
    status: 200,
    ms: 3120,
    origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    rid: '3f2a1b9c',
    hint: 'ai:score',
  });
  const line = sink.lines[0];
  assert.match(line, /POST \/api\/extension\/ai\/boss-job-batch-score 200/u);
  assert.match(line, /ms=3120/u);
  assert.match(line, /from=ext:abcdefgh/u);
  assert.match(line, /rid=3f2a1b9c/u);
  assert.match(line, /hint=ai:score/u);
});

test('4xx 记 warn，5xx 记 error，中断记 ABORT', () => {
  const sink = capture();
  const log = createLogger({ level: 'debug', stream: sink.stream });
  log.request({ method: 'GET', path: '/api/nope', status: 404, ms: 3, rid: 'r1' });
  log.request({ method: 'POST', path: '/api/x', status: 500, ms: 9, rid: 'r2' });
  log.request({ method: 'POST', path: '/api/y', status: 200, ms: 30, rid: 'r3', aborted: true });
  assert.match(sink.lines[0], /WARN {2}GET \/api\/nope 404/u);
  assert.match(sink.lines[1], /ERROR POST \/api\/x 500/u);
  assert.match(sink.lines[2], /WARN {2}POST \/api\/y ABORT/u);
});

test('LOG_FILE 会写 JSONL', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'upcv-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const file = join(dir, 'backend.log');
  const log = createLogger({ level: 'info', file, stream: capture().stream });
  log.info('hello', { a: 1 });
  log.request({ method: 'GET', path: '/healthz', status: 200, ms: 1, rid: 'r' });
  let lines = [];
  for (let i = 0; i < 40; i += 1) {
    try {
      lines = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
      if (lines.length >= 2) break;
    } catch {
      /* 还没写出来 */
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(lines.length, 2);
  assert.equal(lines[0].message, 'hello');
  assert.equal(lines[1].fields.status, 200);
});

test('后端请求会出现在日志里', async t => {
  const sink = capture();
  const log = createLogger({ level: 'info', stream: sink.stream });
  const ctx = await startBackend({ llm: null, logger: log });
  t.after(() => ctx.close());

  const created = await callJson(ctx.base, 'POST', '/api/resume', { title: '日志测试', data: {} });
  assert.equal(created.status, 201);

  const line = sink.lines.find(item => item.includes('POST /api/resume 201'));
  assert.ok(line, `没有找到请求日志：\n${sink.lines.join('')}`);
  assert.match(line, /hint=resume/u);
  assert.match(line, /rid=[0-9a-f]{8}/u);

  const health = await callJson(ctx.base, 'GET', '/healthz');
  assert.equal(health.status, 200);
  assert.ok(sink.lines.some(item => item.includes('GET /healthz 200')));
});

test('规则模式下 AI 接口会打印结果摘要', async t => {
  const sink = capture();
  const log = createLogger({ level: 'info', stream: sink.stream });
  const ctx = await startBackend({ llm: null, logger: log });
  t.after(() => ctx.close());

  const resume = await callJson(ctx.base, 'POST', '/api/resume', {
    title: '前端',
    data: { basics: { name: '张三' }, skills: ['TypeScript'], experience: [] },
  });
  const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-batch-score', {
    resumeId: resume.data.id,
    jobs: [{ key: 'k1', title: '前端工程师', description: '要求 TypeScript' }],
  });
  assert.equal(result.status, 200);
  const line = sink.lines.find(item => item.includes('ai.score'));
  assert.ok(line, sink.lines.join(''));
  assert.match(line, /jobs=1/u);
  assert.match(line, /mode=local_rules/u);
});
