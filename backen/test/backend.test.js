'use strict';

const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { callJson, readSse, startBackend, startFakeProvider } = require('../test-support/helpers');

const RESUME = {
  title: '前端工程师-张三',
  data: {
    basics: { name: '张三', headline: '高级前端工程师', email: 'zhangsan@example.com', phone: '13800001234', location: '上海', years: '5 年', links: [] },
    summary: '5 年前端经验，主导过电商中台重构与性能优化，首屏时间下降 45%。',
    skills: ['TypeScript', 'React', 'Node.js', 'Webpack'],
    experience: [{ company: '某电商公司', title: '高级前端工程师', start: '2021.03', end: '至今', bullets: ['主导中台重构，构建时间从 6 分钟降到 90 秒'] }],
    projects: [{ name: '数据看板', role: '前端负责人', start: '2022.05', end: '2022.12', bullets: ['支撑 30+ 图表'] }],
    education: [{ school: '某某大学', degree: '本科', major: '软件工程', start: '2013.09', end: '2017.06' }],
    certificates: ['CET-6'],
    metadata: { template: 'classic' },
  },
};

const JOB = {
  key: 'job-1',
  title: '高级前端工程师',
  company: '某某科技',
  city: '上海',
  salary: '25-40K',
  tags: ['TypeScript', 'React', '性能优化'],
  description: '负责核心业务前端架构设计，要求精通 TypeScript/React，熟悉 Node.js 与性能优化。',
};

describe('本地后端（规则模式，不调用模型）', () => {
  let ctx;
  let resumeId;

  before(async () => {
    ctx = await startBackend({ llm: null });
    const created = await callJson(ctx.base, 'POST', '/api/resume', RESUME);
    assert.equal(created.status, 201);
    resumeId = created.data.id;
  });

  after(async () => {
    await ctx.close();
  });

  test('账户、积分、会员全部解锁且无需登录', async () => {
    const me = await callJson(ctx.base, 'GET', '/api/user/me');
    assert.equal(me.status, 200);
    assert.ok(me.data.id);

    const credits = await callJson(ctx.base, 'GET', '/api/credits');
    assert.ok(credits.data.balance > 1_000_000);
    assert.equal(credits.data.unlimited, true);

    const sub = await callJson(ctx.base, 'GET', '/api/subscription/status');
    assert.equal(sub.data.subscription.isActive, true);
    assert.equal(sub.data.subscription.planType, 'lifetime');
    assert.equal(sub.data.subscription.status, 'active');

    const template = await callJson(ctx.base, 'GET', '/api/subscription/check-template/premium-01');
    assert.deepEqual(template.data.isPremiumTemplate, false);
    assert.deepEqual(template.data.isAllowed, true);
  });

  test('简历 CRUD 与列表摘要', async () => {
    const list = await callJson(ctx.base, 'GET', '/api/resume');
    assert.ok(list.data.items.some(item => item.id === resumeId));

    const updated = await callJson(ctx.base, 'PUT', `/api/resume/${resumeId}`, { title: '前端-张三-2026', data: RESUME.data });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.title, '前端-张三-2026');
    assert.equal(updated.data.data.basics.name, '张三');

    const third = await callJson(ctx.base, 'POST', '/api/resume', { title: '临时简历', data: {} });
    assert.equal(third.status, 201);
    const removed = await callJson(ctx.base, 'DELETE', `/api/resume/${third.data.id}`);
    assert.equal(removed.status, 204);

    const missing = await callJson(ctx.base, 'GET', '/api/resume/not-exist');
    assert.equal(missing.status, 404);
    assert.equal(missing.data.code, 'NOT_FOUND');
  });

  test('批量评分：规则模式下也能给出合法分数与标签', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-batch-score', {
      resumeId,
      options: { includeReason: true },
      jobs: [JOB, { ...JOB, key: 'job-2', title: 'Java 后端', description: '要求精通 Java、Spring、MySQL。' }],
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.scores.length, 2);
    for (const score of result.data.scores) {
      assert.ok(['scored', 'missing'].includes(score.status));
      if (score.status === 'scored') {
        assert.ok(Number.isInteger(score.score) && score.score >= 0 && score.score <= 100);
        assert.ok(['high', 'medium', 'caution'].includes(score.tag));
      }
    }
    assert.equal(result.data.mode, 'local_rules');
  });

  test('评分：非法输入被拒', async () => {
    const empty = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-batch-score', { resumeId, jobs: [] });
    assert.equal(empty.status, 400);
    const tooMany = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-batch-score', {
      resumeId, jobs: Array.from({ length: 41 }, (_, index) => ({ ...JOB, key: `k${index}` })),
    });
    assert.equal(tooMany.status, 400);
    const noResume = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-batch-score', { jobs: [JOB] });
    assert.equal(noResume.status, 400);
    assert.equal(noResume.data.code, 'RESUME_REQUIRED');
  });

  test('批量打招呼：文本干净且状态为 ok', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-greeting-batch', {
      resumeId,
      jobs: [JOB, { ...JOB, key: 'job-2', title: '前端专家' }],
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.results.length, 2);
    for (const item of result.data.results) {
      assert.equal(item.status, 'ok');
      assert.ok(item.greeting.length >= 12);
      assert.doesNotMatch(item.greeting, /https?:\/\/|1[3-9]\d{9}|@\w+\./u);
      assert.doesNotMatch(item.greeting, /\n/u);
    }
  });

  test('聊天回复：回显 schemaVersion 并带 billing action', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-conversation-reply', {
      schemaVersion: 'boss_conversation_reply_v2',
      requestId: 'req-1',
      conversationFingerprint: 'fp-1',
      selectedResumeId: resumeId,
      job: { title: JOB.title, description: JOB.description },
      trigger: 'manual',
      history: [{ from: 'recruiter', text: '方便发份简历吗？' }],
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.schemaVersion, 'boss_conversation_reply_v2');
    assert.equal(result.data.requestId, 'req-1');
    assert.equal(result.data.context.conversationFingerprint, 'fp-1');
    assert.equal(result.data.context.selectedResumeId, resumeId);
    assert.ok(result.data.reply.text.length > 5);
    assert.equal(result.data.billing.action, 'EXTENSION_AI_BOSS_CONVERSATION_REPLY');
    assert.equal(result.data.billing.charged, false);
  });

  test('职位洞察：诊断字段满足扩展校验', async () => {
    const body = {
      schemaVersion: 'side_panel_job_detail_v1',
      platform: 'boss',
      scene: 'job-detail',
      selectedResumeId: resumeId,
      job: { ...JOB, descriptionLength: JOB.description.length, detailTextLength: JOB.description.length, markerCount: 0 },
    };
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-detail-insight', body);
    assert.equal(result.status, 200);
    const diagnosis = result.data.diagnosis;
    assert.ok(diagnosis.matchScore >= 0 && diagnosis.matchScore <= 100);
    assert.ok(['weak', 'medium', 'strong', 'excellent'].includes(diagnosis.matchLevel));
    assert.ok(diagnosis.strengths.length >= 1 && diagnosis.gaps.length >= 1);
    for (const suggestion of diagnosis.resumeSuggestions) {
      assert.ok([1, 2, 3].includes(suggestion.priority));
      assert.ok(['summary', 'experience', 'projects', 'skills', 'education', 'other'].includes(suggestion.targetSection));
    }
    assert.equal(result.data.actions.greetingApply.available, true);
    assert.ok(result.data.greeting.text.length > 5);

    const streamed = await fetch(`${ctx.base}/api/extension/ai/boss-job-detail-insight/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const events = await readSse(streamed);
    const partial = events.find(event => event.type === 'partial');
    const done = events.find(event => event.type === 'done');
    assert.ok(partial?.data?.diagnosis);
    assert.equal(done?.data?.schemaVersion, 'side_panel_job_detail_v1');
  });

  test('表单填值：本地规则只填确定字段，文件字段留空', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/ats-form-fill', {
      schemaVersion: 'ats_form_fill_v1',
      resumeId,
      fields: [
        { id: 'name', label: '姓名', type: 'text' },
        { id: 'email', label: '邮箱', type: 'email' },
        { id: 'phone', label: '手机号', type: 'tel' },
        { id: 'upload', label: '上传简历', type: 'file' },
        { id: 'salary', label: '期望薪资', type: 'text' },
      ],
    });
    assert.equal(result.status, 200);
    const map = new Map(result.data.entries.map(entry => [entry.id, entry.value]));
    assert.equal(map.get('name'), '张三');
    assert.equal(map.get('email'), 'zhangsan@example.com');
    assert.ok(map.get('phone').includes('138'));
    assert.equal(map.has('upload'), false);
    assert.equal(map.has('salary'), false);
    assert.equal(result.data.billing.action, 'EXTENSION_AI_ATS_FORM_FILL');
  });

  test('文本助手：SSE 事件序列与会话落库', async () => {
    const response = await fetch(`${ctx.base}/api/agent-chat/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ id: 'm-1', role: 'user', parts: [{ type: 'text', text: '帮我写一段自我介绍' }] }],
        sessionTitle: 'UP_AGENT',
        selectResumeId: resumeId,
      }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/u);
    const sessionId = response.headers.get('x-session-id');
    assert.ok(sessionId);
    const events = await readSse(response);
    assert.equal(events[0].type, 'text-start');
    assert.ok(events.some(event => event.type === 'text-delta' && event.delta.length > 0));
    assert.equal(events.at(-1).type, 'text-end');

    const sessions = await callJson(ctx.base, 'POST', '/api/agent-chat/sessions/by-title/list', { title: 'UP_AGENT' });
    assert.ok(sessions.data.sessions.some(item => item.id === sessionId));
    const messages = await callJson(ctx.base, 'GET', `/api/agent-chat/sessions/${encodeURIComponent(sessionId)}/messages`);
    assert.equal(messages.data.messages.length, 2);
    const suggestions = await callJson(ctx.base, 'GET', `/api/agent-chat/sessions/${encodeURIComponent(sessionId)}/suggestions`);
    assert.ok(suggestions.data.suggestions.length > 0);
  });

  test('求职记录：状态、去重与事件幂等', async () => {
    const body = {
      platform: 'boss',
      externalRef: 'boss-job-88',
      titleLabel: '高级前端工程师',
      companyLabel: '某某科技',
      cityLabel: '上海',
      salaryLabel: '25-40K',
      selectedResumeId: resumeId,
      sourceAction: 'applied_recorded',
      sourceLabel: 'BOSS直聘',
      sourceType: 'platform_local',
      status: 'applied',
    };
    const created = await callJson(ctx.base, 'POST', '/api/extension/application-records', body);
    assert.equal(created.status, 201);
    assert.equal(created.data.status, 'applied');
    assert.equal(created.data.companyLabel, '某某科技');

    const duplicated = await callJson(ctx.base, 'POST', '/api/extension/application-records', { ...body, salaryLabel: '30-45K' });
    assert.equal(duplicated.status, 200);
    assert.equal(duplicated.data.id, created.data.id);
    assert.equal(duplicated.data.salaryLabel, '30-45K');

    const event = await callJson(ctx.base, 'POST', `/api/extension/application-records/${created.data.id}/events`, {
      type: 'message_sent',
      payload: { channel: 'boss', messageKind: 'greeting', platform: 'boss', sourceType: 'platform_local' },
      idempotencyKey: 'idem-1',
    });
    assert.equal(event.status, 201);
    const again = await callJson(ctx.base, 'POST', `/api/extension/application-records/${created.data.id}/events`, {
      type: 'message_sent',
      payload: { channel: 'boss', messageKind: 'greeting', platform: 'boss', sourceType: 'platform_local' },
      idempotencyKey: 'idem-1',
    });
    assert.equal(again.status, 200);
    assert.equal(again.data.id, event.data.id);

    const listed = await callJson(ctx.base, 'GET', '/api/extension/application-records?status=applied');
    assert.ok(listed.data.items.some(item => item.id === created.data.id));
  });

  test('诊断上报返回 202 且不落盘', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/client-diagnostics/events', {
      schemaVersion: 1,
      events: [{ eventId: 'e-1', event: 'runtime.started' }],
    });
    assert.equal(result.status, 202);
    assert.deepEqual(result.data.acceptedEventIds, ['e-1']);
  });

  test('站点识别库返回可被扩展接受的空文档', async () => {
    const result = await callJson(ctx.base, 'GET', '/extension/site-registry.json');
    assert.equal(result.status, 200);
    assert.equal(typeof result.data.version, 'string');
    assert.ok(Array.isArray(result.data.entries));
    assert.equal(result.data.signature, '');
  });

  test('CORS：扩展来源可带凭据访问，陌生网页被拒', async () => {
    const allowed = await fetch(`${ctx.base}/api/user/me`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
    assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

    const denied = await fetch(`${ctx.base}/api/user/me`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(denied.status, 403);

    const preflight = await fetch(`${ctx.base}/api/extension/ai/boss-job-batch-score`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-client-platform',
      },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-client-platform/iu);
  });

  test('网页工作台页面可访问', async () => {
    for (const path of ['/', '/job-progress', '/dashboard/settings', '/pricing', '/auth/wechat', `/builder/${resumeId}`, `/resume/print/${resumeId}`]) {
      const response = await fetch(ctx.base + path, { redirect: 'manual' });
      assert.ok([200, 303].includes(response.status), `${path} → ${response.status}`);
    }
  });
});

describe('本地后端（模型故障时的降级路径）', () => {
  let ctx;
  let resumeId;

  const broken = {
    describe: () => ({ provider: 'openai-compatible', model: 'broken', baseUrl: 'http://127.0.0.1:1' }),
    async complete() {
      throw Object.assign(new Error('模型不可用'), { code: 'LLM_UNAVAILABLE' });
    },
    async completeJson() {
      throw Object.assign(new Error('模型返回的 JSON 无法解析'), { code: 'LLM_INVALID_JSON' });
    },
    async *stream() {
      throw Object.assign(new Error('模型不可用'), { code: 'LLM_UNAVAILABLE' });
    },
  };

  before(async () => {
    ctx = await startBackend({ llm: broken });
    const created = await callJson(ctx.base, 'POST', '/api/resume', RESUME);
    resumeId = created.data.id;
  });

  after(async () => {
    await ctx.close();
  });

  test('评分整批失败时用本地规则补齐，不返回 missing', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-batch-score', {
      resumeId,
      options: { includeReason: true },
      jobs: [JOB, { ...JOB, key: 'job-2' }],
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.mode, 'local_rules');
    assert.ok(result.data.scores.every(item => item.status === 'scored'));
    assert.ok(result.data.warnings.includes('LOCAL_FALLBACK'));
    assert.ok(result.data.errors.length >= 1);
  });

  test('打招呼语退化为本地模板但仍是可直接发送的文本', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-greeting-batch', { resumeId, jobs: [JOB] });
    assert.equal(result.data.results[0].status, 'ok');
    assert.ok(result.data.results[0].greeting.length > 20);
    assert.ok(result.data.warnings.includes('LOCAL_TEMPLATE_FALLBACK'));
  });

  test('洞察退化为本地规则且结构完整', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-detail-insight', {
      schemaVersion: 'side_panel_job_detail_v1',
      platform: 'boss',
      selectedResumeId: resumeId,
      job: { title: JOB.title, description: JOB.description },
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.mode, 'local_rules');
    assert.ok(result.data.diagnosis.strengths.length >= 1);
    assert.ok(result.data.warnings.includes('LLM_INVALID_JSON'));
  });

  test('表单填值退化为本地字段映射', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/ats-form-fill', {
      schemaVersion: 'ats_form_fill_v1',
      resumeId,
      fields: [{ id: 'f-email', label: '邮箱', type: 'email' }],
    });
    assert.equal(result.data.mode, 'local_rules');
    assert.equal(result.data.entries[0].value, 'zhangsan@example.com');
  });

  test('聊天回复退化为礼貌模板', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-conversation-reply', {
      schemaVersion: 'boss_conversation_reply_v1',
      selectedResumeId: resumeId,
      conversationFingerprint: 'fp-x',
      trigger: 'manual',
      job: { title: JOB.title },
      history: [{ from: 'recruiter', text: '方便聊聊吗？' }],
    });
    assert.equal(result.data.mode, 'local_rules');
    assert.ok(result.data.reply.text.length > 10);
    assert.ok(result.data.warnings.includes('LLM_UNAVAILABLE'));
  });

  test('文本助手退化为本地建议，SSE 仍然完整', async () => {
    const response = await fetch(`${ctx.base}/api/agent-chat/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ id: 'x', role: 'user', parts: [{ type: 'text', text: '帮我写打招呼语' }] }] }),
    });
    const events = await readSse(response);
    const text = events.filter(event => event.type === 'text-delta').map(event => event.delta).join('');
    assert.ok(text.length > 20);
    assert.equal(events.at(-1).type, 'text-end');
  });
});

describe('本地后端（假模型服务，验证 JSON 与流式链路）', () => {
  let ctx;
  let provider;
  let resumeId;

  before(async () => {
    provider = await startFakeProvider();
    const { createLlm } = require('../lib/llm');
    const llm = createLlm({ LLM_PROVIDER: 'deepseek', LLM_BASE_URL: provider.baseUrl, LLM_API_KEY: 'test-key', LLM_MODEL: 'fake-model' });
    ctx = await startBackend({ llm });
    const created = await callJson(ctx.base, 'POST', '/api/resume', RESUME);
    resumeId = created.data.id;
  });

  after(async () => {
    await ctx.close();
    await provider.close();
  });

  test('批量评分走模型并映射分数', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-batch-score', {
      resumeId,
      options: { includeReason: true },
      jobs: [JOB, { ...JOB, key: 'job-2' }],
    });
    assert.equal(result.data.mode, 'llm');
    assert.equal(result.data.scores.length, 2);
    assert.equal(result.data.scores[0].status, 'scored');
    assert.equal(result.data.scores[0].score, 88);
    assert.equal(result.data.scores[0].tag, 'high');
  });

  test('打招呼语走模型并清洗', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-greeting-batch', { resumeId, jobs: [JOB] });
    assert.equal(result.data.mode, 'llm');
    assert.equal(result.data.results[0].status, 'ok');
    assert.match(result.data.results[0].greeting, /^您好/u);
  });

  test('职位洞察走模型并保留结构', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/boss-job-detail-insight', {
      schemaVersion: 'side_panel_job_detail_v1',
      platform: 'boss',
      selectedResumeId: resumeId,
      job: { title: JOB.title, description: JOB.description },
    });
    assert.equal(result.data.mode, 'llm');
    assert.equal(result.data.diagnosis.matchLevel, 'excellent');
    assert.equal(result.data.diagnosis.strengths[0].label, '性能优化');
  });

  test('表单填值走模型并按 option 值校验', async () => {
    const result = await callJson(ctx.base, 'POST', '/api/extension/ai/ats-form-fill', {
      schemaVersion: 'ats_form_fill_v1',
      resumeId,
      fields: [
        { id: 'f-name', label: '姓名', type: 'text' },
        { id: 'f-email', label: '邮箱', type: 'email' },
        { id: 'f-degree', label: '学历', type: 'select', options: [{ label: '本科', value: 'bachelor' }] },
      ],
    });
    assert.equal(result.data.mode, 'llm');
    const map = new Map(result.data.entries.map(entry => [entry.id, entry.value]));
    assert.equal(map.get('f-name'), '张三');
    assert.equal(map.get('f-email'), 'zhangsan@example.com');
    assert.equal(map.get('f-degree'), 'bachelor');
  });

  test('文本助手流式透传模型片段', async () => {
    const response = await fetch(`${ctx.base}/api/agent-chat/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ id: 'x', role: 'user', parts: [{ type: 'text', text: '你好' }] }] }),
    });
    const events = await readSse(response);
    const text = events.filter(event => event.type === 'text-delta').map(event => event.delta).join('');
    assert.equal(text, '你好，这是流式回复。');
  });

  test('简历结构化接口走模型', async () => {
    const response = await fetch(`${ctx.base}/api/web/structure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '李四 后端工程师 4 年 Java' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.basics.name, '李四');
    assert.equal(body.data.basics.phone, '13900001111');
  });
});
