#!/usr/bin/env node
/**
 * 端到端冒烟：对本机后端把扩展会调用的接口全部跑一遍（会真实调用模型）。
 *
 *   cd backen
 *   npm run smoke                # 默认 http://127.0.0.1:8787
 *   npm run smoke -- 8899        # 指定端口
 *
 * 用 --no-llm 只验证本地规则回退，不消耗模型额度。
 */

const base = `http://127.0.0.1:${process.argv[2] && /^\d+$/.test(process.argv[2]) ? process.argv[2] : process.env.PORT ?? 8787}`;
const skipLlm = process.argv.includes('--no-llm');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, detail = '') {
  passed += 1;
  console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
}
function bad(name, detail) {
  failed += 1;
  failures.push(`${name}: ${detail}`);
  console.log(`  ✗ ${name} — ${detail}`);
}
function assert(name, condition, detail = '') {
  if (condition) ok(name, detail);
  else bad(name, detail || '断言失败');
  return Boolean(condition);
}

async function call(method, path, body, { raw = false } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (raw) return { status: response.status, response };
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, response };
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
      if (!payload) continue;
      if (payload === '[DONE]') continue;
      try {
        events.push(JSON.parse(payload));
      } catch {
        /* ignore */
      }
    }
  }
  return events;
}

const sampleResume = {
  title: '前端工程师-张三',
  data: {
    basics: {
      name: '张三',
      headline: '高级前端工程师',
      email: 'zhangsan@example.com',
      phone: '13800001234',
      location: '上海',
      years: '5 年',
      links: [],
    },
    summary: '5 年前端经验，负责过电商中台与数据可视化，主导过性能优化，首屏时间下降 45%。',
    skills: ['TypeScript', 'React', 'Node.js', 'Webpack', '数据分析'],
    experience: [{
      company: '某电商公司',
      title: '高级前端工程师',
      start: '2021.03',
      end: '至今',
      bullets: ['主导中台重构，构建时间从 6 分钟降到 90 秒', '搭建前端监控体系，线上错误率下降 60%'],
    }],
    projects: [{
      name: '可视化数据看板',
      role: '前端负责人',
      start: '2022.05',
      end: '2022.12',
      bullets: ['用 React + ECharts 支撑 30+ 图表，首屏 1.2s'],
    }],
    education: [{ school: '某某大学', degree: '本科', major: '软件工程', start: '2013.09', end: '2017.06' }],
    certificates: ['CET-6'],
    metadata: { template: 'classic' },
  },
};

const sampleJob = {
  key: 'boss-test-001',
  title: '高级前端工程师',
  company: '某某科技',
  city: '上海',
  salary: '25-40K',
  experience: '3-5年',
  degree: '本科',
  tags: ['TypeScript', 'React', '性能优化'],
  description: '负责公司核心业务前端架构设计，要求精通 TypeScript/React，熟悉 Node.js、构建工具与性能优化，有数据可视化经验优先。',
};

console.log(`\n目标后端：${base}${skipLlm ? '（--no-llm：只验证回退路径）' : ''}\n`);

// 1. 基础
{
  const health = await call('GET', '/healthz');
  assert('GET /healthz', health.status === 200 && health.data?.status === 'ok');
  const me = await call('GET', '/api/user/me');
  assert('GET /api/user/me', me.status === 200 && Boolean(me.data?.id));
  const credits = await call('GET', '/api/credits');
  assert('GET /api/credits 无限额度', credits.status === 200 && credits.data?.balance > 100000);
  const sub = await call('GET', '/api/subscription/status');
  assert('GET /api/subscription/status 终身会员', sub.data?.subscription?.isActive === true && sub.data?.subscription?.planType === 'lifetime');
  const tpl = await call('GET', '/api/subscription/check-template/classic');
  assert('GET /api/subscription/check-template', tpl.data?.isAllowed === true && tpl.data?.isPremiumTemplate === false);
  const registry = await call('GET', '/extension/site-registry.json');
  assert('GET /extension/site-registry.json', registry.status === 200 && Array.isArray(registry.data?.entries));
}

// 2. 简历
let resumeId;
{
  const created = await call('POST', '/api/resume', sampleResume);
  resumeId = created.data?.id;
  assert('POST /api/resume', created.status === 201 && Boolean(resumeId), resumeId ? `id=${resumeId.slice(0, 8)}…` : '');
  const list = await call('GET', '/api/resume');
  assert('GET /api/resume', Array.isArray(list.data?.items) && list.data.items.length > 0);
  const one = await call('GET', `/api/resume/${encodeURIComponent(resumeId)}`);
  assert('GET /api/resume/:id', one.data?.data?.basics?.name === '张三');
}

// 3. 评分
{
  const result = await call('POST', '/api/extension/ai/boss-job-batch-score', {
    resumeId,
    options: { includeReason: true },
    jobs: [sampleJob, { ...sampleJob, key: 'boss-test-002', title: 'Java 后端工程师', description: '要求精通 Java、Spring Boot、MySQL，负责交易系统后端开发。' }],
  });
  const scores = result.data?.scores ?? [];
  const first = scores.find(item => item.key === 'boss-test-001');
  assert('POST boss-job-batch-score', result.status === 200 && scores.length === 2 && first?.status === 'scored', first ? `score=${first.score} tag=${first.tag}` : 'no score');
  assert('评分结果字段完整', typeof first?.score === 'number' && ['high', 'medium', 'caution'].includes(first.tag));
}

// 4. 打招呼语
{
  const result = await call('POST', '/api/extension/ai/boss-job-greeting-batch', {
    resumeId,
    jobs: [{ ...sampleJob, description: sampleJob.description }],
  });
  const item = result.data?.results?.[0];
  assert('POST boss-job-greeting-batch', result.status === 200 && item?.status === 'ok' && item?.greeting?.length > 10, item ? `${item.greeting.slice(0, 40)}…` : '');
  const text = item?.greeting ?? '';
  assert('打招呼语无联系方式/链接', !/https?:\/\/|1[3-9]\d{9}|@\w+\./u.test(text));
}

// 5. 会话回复
{
  const result = await call('POST', '/api/extension/ai/boss-conversation-reply', {
    schemaVersion: 'boss_conversation_reply_v1',
    requestId: 'smoke-reply-1',
    conversationFingerprint: 'fp-smoke',
    selectedResumeId: resumeId,
    platform: 'boss',
    scene: 'conversation-reply',
    trigger: 'manual',
    job: { title: sampleJob.title, company: sampleJob.company, description: sampleJob.description, tags: sampleJob.tags },
    history: [
      { from: 'recruiter', text: '你好，看下你的简历，方便发一份完整版吗？' },
      { from: 'candidate', text: '您好，我这边主要是前端方向，5 年经验。' },
    ],
  });
  assert('POST boss-conversation-reply', result.status === 200 && result.data?.reply?.text?.length > 5, result.data?.reply?.text?.slice(0, 40));
  assert('回复数据契约', result.data?.context?.conversationFingerprint === 'fp-smoke' && result.data?.billing?.action === 'EXTENSION_AI_BOSS_CONVERSATION_REPLY');
}

// 6. 职位洞察（普通 + 流式）
{
  const body = {
    schemaVersion: 'side_panel_job_detail_v1',
    platform: 'boss',
    scene: 'job-detail',
    source: 'detail-url',
    url: 'https://www.zhipin.com/job_detail/abc.html',
    selectedResumeId: resumeId,
    job: {
      title: sampleJob.title,
      company: sampleJob.company,
      city: sampleJob.city,
      salary: sampleJob.salary,
      description: sampleJob.description,
      descriptionLength: sampleJob.description.length,
      descriptionLimit: 3000,
      descriptionTruncated: false,
      detailTextLength: sampleJob.description.length,
      markerCount: 0,
    },
  };
  const result = await call('POST', '/api/extension/ai/boss-job-detail-insight', body);
  const diagnosis = result.data?.diagnosis;
  assert('POST boss-job-detail-insight', result.status === 200 && typeof diagnosis?.matchScore === 'number' && diagnosis?.strengths?.length > 0,
    diagnosis ? `score=${diagnosis.matchScore} level=${diagnosis.matchLevel}` : '');
  assert('洞察 matchLevel 合法', ['weak', 'medium', 'strong', 'excellent'].includes(diagnosis?.matchLevel));
  assert('洞察建议 targetSection 合法', (diagnosis?.resumeSuggestions ?? []).every(item => ['summary', 'experience', 'projects', 'skills', 'education', 'other'].includes(item.targetSection)));
  assert('洞察含打招呼语', result.data?.greeting?.text?.length > 5);

  const streamed = await call('POST', '/api/extension/ai/boss-job-detail-insight/stream', body, { raw: true });
  const events = await readSse(streamed.response);
  const done = events.find(event => event.type === 'done');
  const partial = events.find(event => event.type === 'partial');
  assert('POST boss-job-detail-insight/stream', streamed.status === 200 && Boolean(done) && Boolean(partial));
}

// 7. 表单填值
{
  const result = await call('POST', '/api/extension/ai/ats-form-fill', {
    schemaVersion: 'ats_form_fill_v1',
    resumeId,
    atsType: 'moka',
    pageContext: { pageTitle: '某某科技 - 前端工程师申请' },
    fields: [
      { id: 'f-name', label: '姓名', type: 'text', required: true },
      { id: 'f-phone', label: '手机号', type: 'tel', required: true },
      { id: 'f-email', label: '邮箱', type: 'email', required: true },
      { id: 'f-city', label: '现居城市', type: 'text' },
      { id: 'f-intro', label: '自我介绍', type: 'textarea' },
      { id: 'f-degree', label: '最高学历', type: 'select', options: [{ label: '本科', value: 'bachelor' }, { label: '硕士', value: 'master' }] },
      { id: 'f-file', label: '上传简历', type: 'file' },
    ],
  });
  const entries = result.data?.entries ?? [];
  const byId = new Map(entries.map(item => [item.id, item.value]));
  assert('POST ats-form-fill', result.status === 200 && entries.length >= 3, `filled=${entries.length}`);
  assert('邮箱/电话正确', byId.get('f-email') === 'zhangsan@example.com' && String(byId.get('f-phone')).includes('138'));
  assert('下拉值取 option value', byId.get('f-degree') === 'bachelor' || byId.get('f-degree') === 'master');
  assert('文件字段不填', !byId.has('f-file'));
}

// 8. 文本助手（SSE）
{
  const response = await fetch(`${base}/api/agent-chat/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: '帮我写一段 60 秒自我介绍，我是 5 年前端' }] }],
      sessionTitle: 'UP_AGENT',
      selectResumeId: resumeId,
      metadata: { platform: 'chrome_extension' },
    }),
  });
  const events = await readSse(response);
  const text = events.filter(event => event.type === 'text-delta').map(event => event.delta).join('');
  assert('POST agent-chat/chat 流式', response.status === 200 && text.length > 20, `${text.slice(0, 40)}…`);
  assert('X-Session-Id 返回', Boolean(response.headers.get('x-session-id')));
  const sessionId = response.headers.get('x-session-id');
  const list = await call('POST', '/api/agent-chat/sessions/by-title/list', { title: 'UP_AGENT' });
  assert('会话列表', Array.isArray(list.data?.sessions) && list.data.sessions.some(item => item.id === sessionId));
  const messages = await call('GET', `/api/agent-chat/sessions/${encodeURIComponent(sessionId)}/messages`);
  assert('会话消息', Array.isArray(messages.data?.messages) && messages.data.messages.length >= 2);
}

// 9. 求职记录
{
  const created = await call('POST', '/api/extension/application-records', {
    platform: 'boss',
    externalRef: sampleJob.key,
    titleLabel: sampleJob.title,
    companyLabel: sampleJob.company,
    cityLabel: sampleJob.city,
    salaryLabel: sampleJob.salary,
    selectedResumeId: resumeId,
    sourceAction: 'applied_recorded',
    sourceLabel: 'BOSS直聘',
    sourceType: 'platform_local',
    status: 'applied',
  });
  assert('POST application-records', [200, 201].includes(created.status) && Boolean(created.data?.id), `status=${created.status}`);
  assert('记录状态为 applied', created.data?.status === 'applied');
  const event = await call('POST', `/api/extension/application-records/${encodeURIComponent(created.data.id)}/events`, {
    type: 'message_sent',
    payload: { channel: 'boss', messageKind: 'greeting', platform: 'boss', sourceType: 'platform_local' },
    idempotencyKey: 'smoke-evt-1',
  });
  assert('POST application-records/:id/events', [200, 201].includes(event.status));
  const dup = await call('POST', `/api/extension/application-records/${encodeURIComponent(created.data.id)}/events`, {
    type: 'message_sent',
    payload: { channel: 'boss', messageKind: 'greeting', platform: 'boss', sourceType: 'platform_local' },
    idempotencyKey: 'smoke-evt-1',
  });
  assert('事件幂等去重', dup.status === 200);
}

// 10. 简历 PDF / 图片导出
{
  const pdf = await call('GET', `/api/resume/print/${encodeURIComponent(resumeId)}`);
  assert('GET resume/print → url', pdf.status === 200 && String(pdf.data?.url).includes('/files/'), pdf.data?.url);
  if (pdf.data?.url) {
    const file = await fetch(pdf.data.url);
    const buffer = Buffer.from(await file.arrayBuffer());
    assert('PDF 可下载', file.status === 200 && buffer.length > 2000 && buffer.subarray(0, 4).toString() === '%PDF', `${Math.round(buffer.length / 1024)} KB`);
  }
  const image = await call('GET', `/api/resume/print/${encodeURIComponent(resumeId)}/image`);
  if (image.status === 200 && image.data?.url) {
    const file = await fetch(image.data.url);
    const buffer = Buffer.from(await file.arrayBuffer());
    const isPng = buffer.subarray(1, 4).toString() === 'PNG';
    assert('PNG 简历图片可下载', file.status === 200 && isPng, `${Math.round(buffer.length / 1024)} KB`);
  } else {
    bad('PNG 简历图片可下载', `HTTP ${image.status} ${image.data?.message ?? ''}`);
  }
}

// 11. 诊断上报
{
  const result = await call('POST', '/api/client-diagnostics/events', { schemaVersion: 1, events: [{ eventId: 'e1', event: 'runtime.started' }] });
  assert('POST client-diagnostics/events', result.status === 202 && Array.isArray(result.data?.acceptedEventIds));
}

// 12. 网页工作台
for (const path of ['/', '/job-progress', '/dashboard/settings', '/builder/' + resumeId, '/resume/print/' + resumeId, '/pricing']) {
  const page = await fetch(base + path);
  const html = await page.text();
  assert(`GET ${path}`, page.status === 200 && html.length > 500, `${html.length} bytes`);
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failures.length) {
  console.log('\n失败明细：');
  for (const item of failures) console.log(`  - ${item}`);
  process.exitCode = 1;
}
