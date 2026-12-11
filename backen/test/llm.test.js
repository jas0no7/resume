'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { createLlm, parseJsonLoose } = require('../lib/llm');
const { startFakeProvider } = require('../test-support/helpers');

test('parseJsonLoose 能处理代码块、前后废话和尾逗号', () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('好的，结果如下：{"a":[1,2,]}'), { a: [1, 2] });
  assert.deepEqual(parseJsonLoose('[{"key":"k","score":80}]'), [{ key: 'k', score: 80 }]);
  assert.throws(() => parseJsonLoose('完全不是 JSON'), /JSON/u);
});

test('LLM_PROVIDER=rules 时不创建模型客户端', () => {
  assert.equal(createLlm({ LLM_PROVIDER: 'rules' }), null);
  assert.equal(createLlm({ LLM_PROVIDER: 'none' }), null);
  assert.equal(createLlm({}), null, '没配置 provider 和 key 时静默走本地规则');
});

test('远端服务缺少密钥或使用 http 时拒绝启动', () => {
  assert.throws(() => createLlm({ LLM_PROVIDER: 'deepseek', LLM_BASE_URL: 'https://api.deepseek.com', LLM_API_KEY: '' }), /LLM_API_KEY/u);
  assert.throws(() => createLlm({ LLM_PROVIDER: 'deepseek', LLM_BASE_URL: 'http://api.example.com', LLM_API_KEY: 'k' }), /HTTPS/u);
  assert.throws(() => createLlm({ LLM_PROVIDER: 'openai', LLM_BASE_URL: 'not-a-url', LLM_API_KEY: 'k' }), /URL/u);
});

test('complete / completeJson / stream 走通（假服务）', async t => {
  const provider = await startFakeProvider();
  t.after(() => provider.close());
  const llm = createLlm({ LLM_PROVIDER: 'deepseek', LLM_BASE_URL: provider.baseUrl, LLM_API_KEY: 'k', LLM_MODEL: 'fake' });

  const text = await llm.complete([{ role: 'user', content: '你好' }]);
  assert.equal(text, '正常');

  const json = await llm.completeJson([
    { role: 'system', content: '请输出结构化 JSON' },
    { role: 'user', content: '随便' },
  ]);
  assert.equal(json.basics.name, '李四');

  const pieces = [];
  for await (const delta of llm.stream([{ role: 'user', content: '你好' }])) pieces.push(delta);
  assert.equal(pieces.join(''), '你好，这是流式回复。');
});

test('上游 5xx 会重试，最终成功', async t => {
  let attempts = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    attempts += 1;
    if (attempts < 3) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":"boom"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '第三次成功' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const llm = createLlm({
    LLM_PROVIDER: 'deepseek',
    LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    LLM_API_KEY: 'k',
    LLM_MODEL: 'fake',
  });
  const text = await llm.complete([{ role: 'user', content: 'hi' }]);
  assert.equal(text, '第三次成功');
  assert.equal(attempts, 3);
});

test('并发上限会排队而不是直接报错', async t => {
  let active = 0;
  let peak = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 60));
    active -= 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const llm = createLlm({
    LLM_PROVIDER: 'deepseek',
    LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    LLM_API_KEY: 'k',
    LLM_MODEL: 'fake',
    LLM_MAX_CONCURRENCY: '2',
  });
  const answers = await Promise.all(Array.from({ length: 5 }, () => llm.complete([{ role: 'user', content: 'hi' }])));
  assert.equal(answers.length, 5);
  assert.ok(peak <= 2, `并发峰值 ${peak}`);
});

test('模型返回空内容时报错而不是写空字符串', async t => {
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '   ' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const llm = createLlm({
    LLM_PROVIDER: 'deepseek',
    LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    LLM_API_KEY: 'k',
    LLM_MODEL: 'fake',
  });
  await assert.rejects(() => llm.complete([{ role: 'user', content: 'hi' }]), error => error.code === 'LLM_EMPTY_OUTPUT');
});
