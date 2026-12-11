'use strict';

/**
 * 扩展的 AI 接口实现（对齐 zs-jianli 的请求/响应契约）。
 *
 *   POST /api/agent-chat/chat                        文本助手（SSE 流式）
 *   POST /api/agent-chat/sessions/by-title/list      会话列表
 *   GET  /api/agent-chat/sessions/:id/messages       历史消息
 *   GET  /api/agent-chat/sessions/:id/suggestions    推荐问题
 *   POST /api/extension/ai/boss-job-batch-score      职位批量评分
 *   POST /api/extension/ai/boss-job-greeting-batch   批量打招呼语
 *   POST /api/extension/ai/boss-conversation-reply   聊天回复草稿
 *   POST /api/extension/ai/boss-job-detail-insight   职位洞察（含 /stream）
 *   POST /api/extension/ai/ats-form-fill             网申表单填值
 */

const { randomUUID } = require('node:crypto');
const {
  HttpError, bad, block, json, label, line, missing, now, object, readBody, sseEnd, sseHead, sseWrite,
} = require('./core');
const prompts = require('./prompts');
const { keywordOverlap, keywords, normalizeResumeData, resumeText } = require('./resume');

const AI = '/api/extension/ai';
const AGENT = '/api/agent-chat';
const CHAT_TITLE = 'UP_AGENT';
const MODE_LLM = 'llm';
const MODE_LOCAL = 'local_rules';

// ---------------------------------------------------------------- 通用工具

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function reqId(body) {
  const value = line(body.requestId, 80);
  return value || randomUUID();
}

function textValue(value, name, max = 4000, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw bad(`${name} 缺失`);
    return '';
  }
  if (typeof value !== 'string') throw bad(`${name} 必须是字符串`);
  const text = value.trim();
  if (required && !text) throw bad(`${name} 不能为空`);
  if (text.length > max) throw bad(`${name} 过长`);
  return text;
}

async function resumeById(store, id) {
  const value = typeof id === 'string' ? id.trim() : '';
  if (!value) throw new HttpError(400, 'RESUME_REQUIRED', '请先选择一份简历');
  if (value.length > 200) throw bad('简历 ID 无效');
  const resume = await store.read(state => state.resumes.find(item => item.id === value));
  if (!resume) throw new HttpError(404, 'RESUME_NOT_FOUND', '所选简历不存在，请刷新后重试');
  return resume;
}

function jobInput(value) {
  if (!object(value)) throw bad('职位数据无效');
  return {
    key: line(value.key, 256),
    title: line(value.title, 160),
    company: line(value.company, 160),
    city: line(value.city, 80),
    salary: line(value.salary, 80),
    description: block(value.description ?? value.cardText ?? value.jdExcerpt, 6000),
    tags: Array.isArray(value.tags) ? value.tags.slice(0, 30).map(tag => line(tag, 40)).filter(Boolean) : [],
    experience: line(value.experience, 60),
    degree: line(value.degree, 60),
    companySize: line(value.companySize, 60),
    industry: line(value.industry, 80),
  };
}

/** 打招呼语清洗：去掉联系方式、链接、换行、引号，限制长度。 */
function cleanGreeting(raw) {
  let text = String(raw ?? '').replace(/\r?\n+/gu, ' ').replace(/\s+/gu, ' ').trim();
  text = text.replace(/^[*#\s]*(打招呼语|招呼语|greeting)\s*[:：]\s*/iu, '');
  text = text.replace(/https?:\/\/\S+/giu, '').replace(/www\.\S+/giu, '');
  text = text.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, '');
  text = text.replace(/(?:\+?86[\s-]?)?1[3-9]\d{9}/gu, '');
  text = text.replace(/(?:微信|wechat|vx|wx|qq|电话|手机号?)\s*[:：]?\s*[\w-]{4,}/giu, '');
  text = text.replace(/^["'“”‘’『「]+|["'“”‘’』」]+$/gu, '');
  text = text.replace(/[`*_#>]/gu, '').replace(/\s+/gu, ' ').trim();
  if (Array.from(text).length > 180) {
    const chars = Array.from(text).slice(0, 180);
    const cut = Math.max(chars.lastIndexOf('。'), chars.lastIndexOf('！'), chars.lastIndexOf('？'), chars.lastIndexOf('，'));
    text = (cut > 60 ? chars.slice(0, cut + 1) : chars).join('').trim();
  }
  return text;
}

function cleanReply(raw) {
  let text = String(raw ?? '').replace(/\r?\n+/gu, ' ').replace(/\s+/gu, ' ').trim();
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/gu, '').replace(/[`*_#>]/gu, '');
  text = text.replace(/https?:\/\/\S+/giu, '').replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, '');
  text = text.replace(/(?:\+?86[\s-]?)?1[3-9]\d{9}/gu, '');
  if (Array.from(text).length > 300) text = Array.from(text).slice(0, 300).join('').trim();
  return text;
}

function tagFor(score) {
  if (score >= 80) return 'high';
  if (score >= 60) return 'medium';
  return 'caution';
}

function clampScore(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.min(100, Math.round(number)));
}

// ---------------------------------------------------------------- 批量评分

function localScore(resume, job) {
  const text = [job.title, job.company, job.description, ...job.tags].join(' ');
  const overlap = keywordOverlap(resume, text);
  const resumeSkills = keywords(resume);
  const requested = Math.max(1, Math.min(10, overlap.length + 2));
  const base = Math.round(38 + (overlap.length / requested) * 30 + Math.min(overlap.length, 6) * 2.5);
  const score = Math.max(5, Math.min(88, base));
  const reason = overlap.length
    ? `简历中可见 ${overlap.slice(0, 4).join('、')} 与岗位重合`
    : '简历与岗位描述共同关键词较少，建议人工核对';
  return { score, reason };
}

async function scoreChunk(ctx, resume, chunkJobs) {
  const { llm } = ctx;
  const digest = resumeText(resume, 2800);
  const messages = prompts.scoreMessages({ resumeText: digest, jobs: chunkJobs });
  const data = await llm.completeJson(messages, { temperature: 0.2, maxTokens: 1400, purpose: 'score' });
  const rows = Array.isArray(data?.scores) ? data.scores : Array.isArray(data) ? data : [];
  const map = new Map();
  for (const row of rows) {
    if (!object(row)) continue;
    const key = line(row.key, 256);
    const score = clampScore(row.score);
    if (!key || score === null) continue;
    map.set(key, { score, reason: line(row.reason, 60) });
  }
  return map;
}

async function batchScore(ctx, body) {
  const { store, llm } = ctx;
  const startedAt = Date.now();
  if (!Array.isArray(body.jobs) || body.jobs.length < 1 || body.jobs.length > 40) {
    throw bad('jobs 必须包含 1 至 40 个职位');
  }
  const resume = await resumeById(store, body.resumeId);
  const jobs = body.jobs.map(jobInput);
  if (jobs.some(job => !job.key)) throw bad('职位缺少 key');
  const includeReason = body.options?.includeReason !== false;

  const scored = new Map();
  const errors = [];
  let mode = MODE_LOCAL;

  if (llm) {
    const groups = chunk(jobs, 8);
    await mapLimit(groups, 3, async group => {
      try {
        const result = await scoreChunk(ctx, resume, group);
        for (const [key, value] of result) scored.set(key, value);
      } catch (error) {
        errors.push({ code: error.code ?? 'LLM_ERROR', message: '本批评分失败，已用本地规则补齐' });
      }
    });
    if (scored.size) mode = MODE_LLM;
  }

  // 模型漏项或整批失败时用本地关键词规则补齐，保证待投列表不会因为一次 JSON 抖动而空掉。
  const scores = jobs.map(job => {
    const llmHit = scored.get(job.key);
    const hit = llmHit ?? localScore(resume, job);
    return {
      key: job.key,
      mode: 'screen',
      status: 'scored',
      score: hit.score,
      tag: tagFor(hit.score),
      ...(includeReason
        ? { reason: hit.reason || (llmHit ? '模型未给出理由' : '本地规则：按关键词重合度估算') }
        : {}),
    };
  });

  const warnings = [];
  if (!llm) warnings.push('LLM_DISABLED');
  else if (jobs.some(job => !scored.has(job.key))) warnings.push('LOCAL_FALLBACK');

  ctx.log?.info('ai.score', {
    rid: ctx.rid,
    jobs: jobs.length,
    llm: scored.size,
    fallback: jobs.length - scored.size,
    mode,
    ms: Date.now() - startedAt,
  });

  json(ctx.res, {
    requestId: reqId(body),
    mode,
    scores,
    warnings,
    errors,
  });
}

// ---------------------------------------------------------------- 批量打招呼

const greetingCache = new Map();

function greetingCacheKey(resumeId, job) {
  return [resumeId, job.key, job.title, job.company, job.description.slice(0, 400)].join('|');
}

function localGreeting(resume, job) {
  const skills = keywords(resume).slice(0, 2);
  const data = normalizeResumeData(resume.data);
  const years = data.basics.years ? `${data.basics.years}` : '';
  const title = job.title || '这个岗位';
  const focus = skills.length ? `${skills.join('、')}方向` : '相关方向';
  const prefix = years ? `我有${years}的${focus}经验` : `我一直在${focus}做开发和落地`;
  return `您好，${prefix}，看到「${title}」的岗位描述，里面提到的职责和我的经历比较契合，想进一步了解岗位的具体要求和团队情况，方便的话可以聊聊吗？`;
}

async function greetOne(ctx, resume, job) {
  const { llm } = ctx;
  const key = greetingCacheKey(resume.id, job);
  const cached = greetingCache.get(key);
  if (cached) return { key: job.key, status: 'ok', greeting: cached, cached: true };

  if (!llm) {
    const text = cleanGreeting(localGreeting(resume, job));
    greetingCache.set(key, text);
    return { key: job.key, status: 'ok', greeting: text };
  }

  const messages = prompts.greetingMessages({ resumeText: resumeText(resume, 2400), job });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const raw = await llm.complete(messages, { temperature: attempt ? 0.6 : 0.9, maxTokens: 320, purpose: 'greeting' });
      const text = cleanGreeting(raw);
      if (text.length >= 12) {
        greetingCache.set(key, text);
        if (greetingCache.size > 800) greetingCache.delete(greetingCache.keys().next().value);
        return { key: job.key, status: 'ok', greeting: text };
      }
    } catch {
      /* 重试一次，仍失败则用本地模板兜底 */
    }
  }
  const fallback = cleanGreeting(localGreeting(resume, job));
  return { key: job.key, status: 'ok', greeting: fallback, fallback: true };
}

async function greetingBatch(ctx, body) {
  const { store, llm } = ctx;
  const startedAt = Date.now();
  if (!Array.isArray(body.jobs) || body.jobs.length < 1 || body.jobs.length > 20) {
    throw bad('jobs 必须包含 1 至 20 个职位');
  }
  const resume = await resumeById(store, body.resumeId);
  const jobs = body.jobs.map(jobInput);
  if (jobs.some(job => !job.key)) throw bad('职位缺少 key');

  const results = await mapLimit(jobs, 4, job => greetOne(ctx, resume, job).catch(() => ({ key: job.key, status: 'missing' })));
  const missing = results.filter(item => item.status === 'missing').length;
  const generated = results.some(item => !item.fallback && !item.cached);

  const okCount = results.filter(item => item.status === 'ok').length;
  ctx.log?.info('ai.greeting', {
    rid: ctx.rid,
    jobs: jobs.length,
    ok: okCount,
    missing,
    fallback: results.filter(item => item.fallback).length,
    mode: llm && generated ? MODE_LLM : MODE_LOCAL,
    ms: Date.now() - startedAt,
  });

  json(ctx.res, {
    requestId: reqId(body),
    mode: llm && generated ? MODE_LLM : MODE_LOCAL,
    results,
    warnings: [
      ...(llm ? [] : ['LLM_DISABLED']),
      ...(results.some(item => item.fallback) ? ['LOCAL_TEMPLATE_FALLBACK'] : []),
      ...(missing ? ['PARTIAL_GREETING'] : []),
    ],
    billing: { action: 'EXTENSION_AI_BOSS_JOB_GREETING_BATCH', charged: false },
    errors: [],
  });
}

// ---------------------------------------------------------------- 聊天回复

function normalizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history.slice(-40).flatMap(item => {
    if (!object(item)) return [];
    const raw = item.text ?? item.content ?? item.message ?? '';
    const from = item.from ?? item.role ?? item.sender ?? '';
    const text = line(typeof raw === 'string' ? raw : '', 500);
    if (!text) return [];
    const candidate = ['candidate', 'me', 'self', 'user', 'geek'].includes(String(from).toLowerCase());
    return [{ from: candidate ? 'candidate' : 'recruiter', text }];
  });
}

function localReply(job) {
  const title = job.title || '这个岗位';
  return `您好，感谢您的消息。我对「${title}」很感兴趣，想先了解一下这个岗位目前最看重的核心能力，以及接下来的沟通流程，方便的话麻烦您介绍一下，谢谢。`;
}

async function conversationReply(ctx, body) {
  const { store, llm } = ctx;
  const startedAt = Date.now();
  const resume = await resumeById(store, body.selectedResumeId ?? body.resumeId);
  const job = object(body.job) ? jobInput(body.job) : jobInput({});
  const history = normalizeHistory(body.history);
  const trigger = ['manual', 'auto', 'regenerate'].includes(body.trigger) ? body.trigger : 'manual';
  const schemaVersion = line(body.schemaVersion, 80) || 'boss_conversation_reply_v1';
  const fingerprint = line(body.conversationFingerprint, 200) || 'local';

  let text = '';
  let mode = MODE_LOCAL;
  const warnings = [];
  if (llm) {
    try {
      const raw = await llm.complete(prompts.replyMessages({
        resumeText: resumeText(resume, 1800), job, history, trigger,
      }), { temperature: 0.8, maxTokens: 280, purpose: 'reply' });
      text = cleanReply(raw);
      if (text) mode = MODE_LLM;
    } catch (error) {
      warnings.push('LLM_UNAVAILABLE');
      ctx.lastAiError = error.code;
    }
  }
  if (!text) text = localReply(job);

  ctx.log?.info('ai.reply', {
    rid: ctx.rid,
    trigger,
    mode,
    chars: text.length,
    ms: Date.now() - startedAt,
  });

  json(ctx.res, {
    schemaVersion,
    requestId: reqId(body),
    mode,
    generatedFields: ['reply.text'],
    context: { conversationFingerprint: fingerprint, selectedResumeId: resume.id },
    reply: { text },
    billing: { action: 'EXTENSION_AI_BOSS_CONVERSATION_REPLY', charged: false },
    warnings,
    errors: [],
  });
}

// ---------------------------------------------------------------- 职位洞察

const LEVELS = ['weak', 'medium', 'strong', 'excellent'];
const SECTIONS = new Set(['summary', 'experience', 'projects', 'skills', 'education', 'other']);

function levelFor(score) {
  if (score >= 85) return 'excellent';
  if (score >= 70) return 'strong';
  if (score >= 55) return 'medium';
  return 'weak';
}

function bulletList(value, fallbackTitle) {
  const rows = Array.isArray(value) ? value : [];
  const out = rows.slice(0, 3).flatMap(item => {
    if (!object(item)) return [];
    const detail = line(item.detail ?? item.text ?? item.description, 200);
    if (!detail) return [];
    return [{ label: line(item.label, 12) || fallbackTitle, detail, evidence: line(item.evidence, 160) }];
  });
  return out;
}

function suggestionsOf(value) {
  const rows = Array.isArray(value) ? value : [];
  const out = rows.slice(0, 3).flatMap(item => {
    if (!object(item)) return [];
    const text = line(item.text ?? item.detail ?? item.suggestion, 120);
    if (!text) return [];
    const priority = [1, 2, 3].includes(Number(item.priority)) ? Number(item.priority) : 1;
    const section = SECTIONS.has(item.targetSection) ? item.targetSection : 'experience';
    return [{ priority, targetSection: section, text }];
  });
  return out;
}

function localInsight(resume, job) {
  const overlap = keywordOverlap(resume, [job.title, job.description, ...job.tags].join(' '));
  const score = Math.max(8, Math.min(88, Math.round(40 + overlap.length * 6)));
  return {
    jobSummary: {
      title: job.title || '未命名岗位',
      company: job.company || '',
      city: job.city || '',
      salary: job.salary || '',
      tags: job.tags.slice(0, 4),
      summary: line(job.description, 80) || '岗位描述较短，建议打开详情页确认职责。',
    },
    diagnosis: {
      matchScore: score,
      matchLevel: levelFor(score),
      headline: overlap.length ? `简历与岗位在 ${overlap.slice(0, 3).join('、')} 上有交集` : '共同关键词较少，建议人工核对岗位要求',
      strengths: overlap.length
        ? [{ label: '技能重合', detail: `简历中出现 ${overlap.slice(0, 5).join('、')}`, evidence: '来自简历技能与岗位描述的关键词比对' }]
        : [{ label: '待确认', detail: '简历暂未体现岗位关键词，可补充相关项目', evidence: '' }],
      gaps: [{ label: '需核实', detail: '岗位要求的细分技能与年限需在沟通中确认', evidence: '' }],
      resumeSuggestions: [{ priority: 1, targetSection: 'experience', text: '在最近一段经历补一条与岗位关键词直接相关的成果，写清动作和结果。' }],
    },
    greeting: { text: cleanGreeting(localGreeting(resume, job)) },
  };
}

function normalizeInsight(raw, { resume, job }) {
  const source = object(raw) ? raw : {};
  const summaryIn = object(source.jobSummary) ? source.jobSummary : {};
  const diagnosisIn = object(source.diagnosis) ? source.diagnosis : {};
  const score = clampScore(diagnosisIn.matchScore) ?? 50;
  const level = LEVELS.includes(diagnosisIn.matchLevel) ? diagnosisIn.matchLevel : levelFor(score);
  const jobSummary = {
    title: line(summaryIn.title, 160) || job.title || '未命名岗位',
    company: line(summaryIn.company, 160) || job.company || '',
    city: line(summaryIn.city, 80) || job.city || '',
    salary: line(summaryIn.salary, 80) || job.salary || '',
    tags: Array.isArray(summaryIn.tags)
      ? summaryIn.tags.slice(0, 4).map(tag => line(tag, 20)).filter(Boolean)
      : job.tags.slice(0, 4),
    summary: line(summaryIn.summary, 160) || line(job.description, 100) || '岗位描述较短。',
  };
  const strengths = bulletList(diagnosisIn.strengths, '匹配点');
  const gaps = bulletList(diagnosisIn.gaps, '待补足');
  let suggestions = suggestionsOf(diagnosisIn.resumeSuggestions);
  if (!suggestions.length) {
    suggestions = [{ priority: 1, targetSection: 'experience', text: '针对岗位最看重的能力，在最近一段经历里补一条可量化的成果。' }];
  }
  const greeting = cleanGreeting(source.greeting?.text ?? source.greeting ?? '');
  return {
    jobSummary,
    diagnosis: {
      matchScore: score,
      matchLevel: level,
      headline: line(diagnosisIn.headline, 120) || `匹配度 ${score} 分`,
      strengths: strengths.length ? strengths : [{ label: '待确认', detail: '需要更多岗位信息', evidence: '' }],
      gaps: gaps.length ? gaps : [{ label: '待确认', detail: '岗位未明确要求，建议沟通确认', evidence: '' }],
      resumeSuggestions: suggestions,
    },
    greeting: { text: greeting || cleanGreeting(localGreeting(resume, job)) },
  };
}

function insightPayload(raw, { resume, job, schemaVersion, mode }) {
  const normalized = normalizeInsight(raw, { resume, job });
  return {
    schemaVersion,
    mode,
    insightId: randomUUID(),
    generatedAt: now(),
    jobSummary: normalized.jobSummary,
    diagnosis: normalized.diagnosis,
    greeting: normalized.greeting,
    actions: {
      greetingApply: { available: true, buttonLabel: '使用这段打招呼语沟通' },
      optimizeResume: { available: true, buttonLabel: '在简历工作台优化', openUrl: `/builder/${encodeURIComponent(resume.id)}` },
    },
    billing: { charged: false },
    warnings: [],
    errors: [],
  };
}

async function insight(ctx, body, streaming) {
  const { store, llm } = ctx;
  const startedAt = Date.now();
  if (!object(body.job)) throw new HttpError(400, 'JOB_REQUIRED', '缺少职位信息');
  const job = jobInput(body.job);
  if (!job.title) throw new HttpError(400, 'JOB_TITLE_REQUIRED', '缺少职位名称');
  const platform = body.platform === 'ats' ? 'ats' : 'boss';
  const schemaVersion = line(body.schemaVersion, 80) || 'side_panel_job_detail_v1';
  const resume = await resumeById(store, body.selectedResumeId);

  let raw = null;
  let mode = MODE_LLM;
  let failure = null;
  if (llm) {
    try {
      raw = await llm.completeJson(prompts.insightMessages({
        resumeText: resumeText(resume, 2600), job, platform,
      }), { temperature: 0.5, maxTokens: 1600, purpose: 'insight' });
    } catch (error) {
      failure = error.code ?? 'LLM_ERROR';
    }
  }
  if (!raw) {
    mode = MODE_LOCAL;
    raw = localInsight(resume, job);
  }

  const payload = insightPayload(raw, { resume, job, schemaVersion, mode });
  if (failure) payload.warnings.push(failure);
  ctx.log?.info('ai.insight', {
    rid: ctx.rid,
    platform,
    mode,
    score: payload.diagnosis.matchScore,
    level: payload.diagnosis.matchLevel,
    stream: streaming,
    ms: Date.now() - startedAt,
  });

  if (!streaming) {
    json(ctx.res, payload);
    return;
  }

  sseHead(ctx.res);
  sseWrite(ctx.res, { type: 'meta', sequence: 0, data: { mode, insightId: payload.insightId } });
  sseWrite(ctx.res, {
    type: 'partial',
    sequence: 1,
    data: { jobSummary: payload.jobSummary, diagnosis: payload.diagnosis },
    readySections: ['diagnosis'],
  });
  sseWrite(ctx.res, { type: 'done', sequence: 2, data: payload });
  sseEnd(ctx.res);
}

// ---------------------------------------------------------------- 表单填值

function resumeFacts(resume) {
  const data = normalizeResumeData(resume.data);
  const bas = data.basics;
  const latestEdu = data.education[0] ?? {};
  const latestJob = data.experience[0] ?? {};
  return {
    name: bas.name,
    headline: bas.headline,
    email: bas.email,
    phone: bas.phone,
    location: bas.location,
    years: bas.years,
    links: bas.links,
    education: data.education.slice(0, 3),
    latestCompany: latestJob.company ?? '',
    latestTitle: latestJob.title ?? '',
    skills: data.skills.slice(0, 20),
    summary: data.summary,
    highestDegree: latestEdu.degree ?? '',
    school: latestEdu.school ?? '',
    major: latestEdu.major ?? '',
  };
}

const EMAIL_RE = /^[\w!#$%&'+/=?^`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;
const PHONE_RE = /^\+?[\d\s()-]{7,20}$/u;

function pickOption(field, value) {
  const options = Array.isArray(field.options) ? field.options : [];
  if (!options.length) return null;
  const target = String(value).trim().toLowerCase();
  const exact = options.find(option => String(option.value).toLowerCase() === target);
  if (exact) return exact.value;
  const byLabel = options.find(option => String(option.label).trim().toLowerCase() === target);
  if (byLabel) return byLabel.value;
  const loose = options.find(option => String(option.label).toLowerCase().includes(target) || target.includes(String(option.label).toLowerCase()));
  return loose ? loose.value : null;
}

function validateEntry(field, value) {
  if (['file'].includes(field.type)) return null;
  let text = typeof value === 'boolean' ? String(value) : String(value ?? '').trim();
  if (!text) return null;
  if (['select', 'radio', 'checkbox'].includes(field.type)) {
    if (Array.isArray(field.options) && field.options.length) return pickOption(field, text);
    if (field.type === 'checkbox') return text;
    return null;
  }
  if (field.type === 'email' && !EMAIL_RE.test(text)) return null;
  if (field.type === 'tel' && (!PHONE_RE.test(text) || text.replace(/\D/gu, '').length < 7)) return null;
  if (field.type === 'number') {
    const number = Number(text.replace(/[^\d.-]/gu, ''));
    if (!Number.isFinite(number)) return null;
    text = String(number);
  }
  if (field.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/u.test(text)) return null;
  if (Array.from(text).length > 1200) return null;
  return text;
}

function localAts(facts, fields) {
  const entries = [];
  for (const field of fields) {
    const hint = `${field.label} ${field.placeholder ?? ''} ${field.section ?? ''}`.toLowerCase();
    let value = '';
    if (field.type === 'email' || /邮箱|e-?mail/.test(hint)) value = facts.email;
    else if (field.type === 'tel' || /手机|电话|mobile|phone/.test(hint)) value = facts.phone;
    else if (/姓名|name/.test(hint)) value = facts.name;
    else if (/学校|院校|school/.test(hint)) value = facts.school;
    else if (/专业|major/.test(hint)) value = facts.major;
    else if (/学历|degree/.test(hint)) value = facts.highestDegree;
    else if (/城市|所在地|现居|location|city/.test(hint)) value = facts.location;
    if (!value) continue;
    const valid = validateEntry(field, value);
    if (valid) entries.push({ id: field.id, value: valid });
  }
  return entries;
}

function normalizedFields(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200) {
    throw new HttpError(400, 'INVALID_ATS_FORM_FILL_REQUEST', '字段数量需在 1 至 200 之间');
  }
  return value.map(field => {
    if (!object(field)) throw new HttpError(400, 'INVALID_ATS_FORM_FILL_REQUEST', '字段格式无效');
    const id = line(field.id, 200);
    if (!id) throw new HttpError(400, 'INVALID_ATS_FORM_FILL_REQUEST', '字段缺少 id');
    const type = ['text', 'textarea', 'email', 'tel', 'number', 'date', 'select', 'radio', 'checkbox', 'file'].includes(field.type)
      ? field.type : 'text';
    return {
      id,
      label: line(field.label, 200) || id,
      type,
      required: field.required === true,
      section: line(field.section, 120),
      placeholder: line(field.placeholder, 200),
      options: Array.isArray(field.options)
        ? field.options.slice(0, 100).flatMap(option => (object(option)
          ? [{ label: line(option.label, 200) || line(option.value, 200), value: line(option.value, 200) }]
          : [])).filter(option => option.value)
        : [],
    };
  });
}

async function atsFill(ctx, body) {
  const { store, llm } = ctx;
  const startedAt = Date.now();
  const schemaVersion = line(body.schemaVersion, 80) || 'ats_form_fill_v1';
  const resume = await resumeById(store, body.resumeId);
  const fields = normalizedFields(body.fields);
  const facts = resumeFacts(resume);

  let entries = [];
  let mode = MODE_LOCAL;
  const warnings = [];

  if (llm) {
    mode = MODE_LLM;
    try {
      const data = await llm.completeJson(prompts.atsMessages({
        facts,
        resumeText: resumeText(resume, 2200),
        fields,
        pageContext: object(body.pageContext) ? body.pageContext : {},
      }), { temperature: 0.2, maxTokens: 2000, purpose: 'ats' });
      const rows = Array.isArray(data?.entries) ? data.entries : [];
      const byId = new Map(fields.map(field => [field.id, field]));
      const seen = new Set();
      for (const row of rows) {
        if (!object(row)) continue;
        const id = line(row.id, 200);
        const field = byId.get(id);
        if (!field || seen.has(id)) continue;
        const value = validateEntry(field, row.value);
        if (!value) continue;
        seen.add(id);
        entries.push({ id, value });
      }
    } catch (error) {
      warnings.push(error.code ?? 'ATS_GENERATION_FAILED');
      mode = MODE_LOCAL;
    }
  }

  if (mode === MODE_LOCAL) entries = localAts(facts, fields);

  const filled = new Set(entries.map(entry => entry.id));
  const unresolved = fields
    .filter(field => !filled.has(field.id))
    .map(field => ({
      id: field.id,
      reason: field.required ? '需要你确认或补充这份资料' : '资料中没有可用值，可手动填写',
    }));

  ctx.log?.info('ai.ats', {
    rid: ctx.rid,
    fields: fields.length,
    filled: entries.length,
    unresolved: unresolved.length,
    mode,
    ms: Date.now() - startedAt,
  });

  json(ctx.res, {
    schemaVersion,
    mode,
    entries,
    unresolved,
    repeatGroupGaps: [],
    billing: { action: 'EXTENSION_AI_ATS_FORM_FILL', charged: false },
    warnings,
    errors: [],
  });
}

// ---------------------------------------------------------------- 文本助手

function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!object(message) || message.role !== 'user') continue;
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const text = parts.flatMap(part => (object(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])).join('\n');
    if (text.trim()) return block(text, 8000);
  }
  return '';
}

function chatHistory(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const message of messages.slice(-12)) {
    if (!object(message) || !['user', 'assistant'].includes(message.role)) continue;
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const text = parts.flatMap(part => (object(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])).join('\n');
    if (!text.trim()) continue;
    out.push({ role: message.role, content: block(text, 2500) });
  }
  return out;
}

const SUGGESTIONS = [
  '帮我按这个岗位 JD 改一版简历的开头',
  '写一段 60 秒的自我介绍',
  'HR 问我期望薪资，怎么回比较稳？',
  '这个岗位我该重点突出哪段经历？',
];

async function chat(ctx, body) {
  const { store, llm } = ctx;
  const startedAt = Date.now();
  if (!Array.isArray(body.messages) || !body.messages.length) throw bad('messages 不能为空');
  const question = lastUserText(body.messages);
  if (!question) throw bad('没有找到用户消息');
  const sessionTitle = line(body.sessionTitle, 40) || CHAT_TITLE;
  if (sessionTitle !== CHAT_TITLE) throw bad('会话标题无效');
  const sessionId = line(body.sessionId, 80) || null;
  const resumeId = body.selectResumeId ?? (object(body.metadata) ? body.metadata.selectedResumeId : null);
  const resume = resumeId ? await resumeById(store, resumeId) : null;
  const scene = line(body.metadata?.scene, 40);

  const history = chatHistory(body.messages).slice(0, -1);
  const partId = randomUUID();
  const session = await ensureSession(store, { sessionId, title: sessionTitle, question });
  sseHead(ctx.res, { 'X-Session-Id': session.id });
  sseWrite(ctx.res, { type: 'text-start', id: partId });

  let answer = '';
  let mode = MODE_LLM;
  if (llm) {
    try {
      const llmMessages = [
        ...prompts.chatMessages({ resumeText: resume ? resumeText(resume, 2200) : '', question, scene }),
      ];
      // 把多轮历史拼进最后一条 user 消息，避免重复注入简历摘要。
      const [system, last] = llmMessages;
      const merged = [
        system,
        ...history,
        { role: 'user', content: last.content },
      ];
      for await (const delta of llm.stream(merged, { temperature: 0.75, maxTokens: 1200, signal: ctx.signal, purpose: 'chat' })) {
        answer += delta;
        sseWrite(ctx.res, { type: 'text-delta', id: partId, delta });
      }
    } catch (error) {
      mode = MODE_LOCAL;
      const fallback = localChatAnswer(question, resume);
      answer = fallback;
      sseWrite(ctx.res, { type: 'text-delta', id: partId, delta: fallback });
      ctx.lastAiError = error.code;
    }
  } else {
    mode = MODE_LOCAL;
    answer = localChatAnswer(question, resume);
    sseWrite(ctx.res, { type: 'text-delta', id: partId, delta: answer });
  }

  sseWrite(ctx.res, { type: 'text-end', id: partId });
  sseEnd(ctx.res);

  if (answer.trim()) {
    await persistTurn(store, session.id, { question, answer, mode });
  }
  ctx.log?.info('ai.chat', {
    rid: ctx.rid,
    session: session.id.slice(0, 8),
    mode,
    chars: answer.length,
    ms: Date.now() - startedAt,
  });
}

function localChatAnswer(question, resume) {
  const skills = resume ? keywords(resume).slice(0, 5) : [];
  if (/打招呼|开场|greeting/iu.test(question)) {
    return `可以直接用这条：\n\n您好，我有${skills.length ? skills.slice(0, 2).join('、') + '相关' : ''}经验，看到岗位描述里的职责和我的经历比较契合，想进一步了解岗位的具体要求和团队情况，方便的话可以聊聊吗？\n\n（把"岗位描述里的职责"换成 JD 里真实的一句话， recruiter 的回复率会更高。）`;
  }
  if (/自我介绍|面试|interview/iu.test(question)) {
    return '60 秒自我介绍按这个结构说：\n\n1. 我是谁：一句话说明年限、方向、代表项目。\n2. 我最能打的一件事：背景 → 我的动作 → 结果（带数字）。\n3. 为什么是这个岗位：岗位最看重的两点，分别对上我的哪段经历。\n4. 收尾：表达想进一步聊具体业务。\n\n没有数字就用"负责了什么、交付了什么"，不要编。';
  }
  return `先说结论：把简历里"做了什么"改成"解决的问题 + 采取的动作 + 可验证的结果"，再把 JD 里的关键词原样放进最近一段经历。\n\n${skills.length ? `你现在能打的关键词是：${skills.join('、')}，优先围绕它们组织 bullet。` : ''}如果你想让我直接改某一段经历，把那几句原文发我。`;
}

async function ensureSession(store, { sessionId, title, question }) {
  return store.update(state => {
    let session = sessionId ? state.chats.find(item => item.id === sessionId) : null;
    if (!session) {
      const time = now();
      session = { id: sessionId || randomUUID(), title, metadata: { description: line(question, 60) }, createdAt: time, updatedAt: time, messages: [] };
      state.chats.push(session);
      if (state.chats.length > 200) state.chats.splice(0, state.chats.length - 200);
    }
    return { id: session.id };
  });
}

async function persistTurn(store, sessionId, { question, answer, mode }) {
  await store.update(state => {
    const session = state.chats.find(item => item.id === sessionId);
    if (!session) return;
    session.messages.push(
      { id: randomUUID(), role: 'user', parts: [{ type: 'text', text: question }] },
      { id: randomUUID(), role: 'assistant', parts: [{ type: 'text', text: answer }], metadata: { mode } },
    );
    session.messages = session.messages.slice(-60);
    session.updatedAt = now();
  }).catch(() => {});
}

async function listSessions(ctx, body) {
  const title = line(body.title, 40);
  if (!title) throw bad('title 不能为空');
  const sessions = await ctx.store.read(state => state.chats
    .filter(session => session.title === title)
    .map(({ messages, ...rest }) => rest)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, 100));
  json(ctx.res, { sessions });
}

async function sessionMessages(ctx, id) {
  const session = await ctx.store.read(state => state.chats.find(item => item.id === id));
  if (!session) throw missing('会话不存在');
  json(ctx.res, { messages: session.messages });
}

function sessionSuggestions(ctx) {
  json(ctx.res, { suggestions: SUGGESTIONS });
}

// ---------------------------------------------------------------- 路由

async function handleAi(ctx) {
  const { path } = ctx;
  const method = ctx.req.method;

  if (path === `${AGENT}/chat`) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
    await chat(ctx, await readBody(ctx.req));
    return true;
  }
  if (path === `${AGENT}/sessions/by-title/list`) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
    await listSessions(ctx, await readBody(ctx.req));
    return true;
  }
  const sessionPath = /^\/api\/agent-chat\/sessions\/([^/]+)\/(messages|suggestions)$/u.exec(path);
  if (sessionPath) {
    if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
    let id;
    try {
      id = decodeURIComponent(sessionPath[1]);
    } catch {
      throw bad('会话 ID 无效');
    }
    if (sessionPath[2] === 'messages') await sessionMessages(ctx, id);
    else sessionSuggestions(ctx);
    return true;
  }
  if (path === `${AI}/boss-job-batch-score`) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
    await batchScore(ctx, await readBody(ctx.req));
    return true;
  }
  if (path === `${AI}/boss-job-greeting-batch`) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
    await greetingBatch(ctx, await readBody(ctx.req));
    return true;
  }
  if (path === `${AI}/boss-conversation-reply`) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
    await conversationReply(ctx, await readBody(ctx.req));
    return true;
  }
  if (path === `${AI}/boss-job-detail-insight` || path === `${AI}/boss-job-detail-insight/stream`) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
    await insight(ctx, await readBody(ctx.req), path.endsWith('/stream'));
    return true;
  }
  if (path === `${AI}/ats-form-fill`) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
    await atsFill(ctx, await readBody(ctx.req));
    return true;
  }
  return false;
}

module.exports = { handleAi, cleanGreeting, localAts, localScore, normalizeInsight };
