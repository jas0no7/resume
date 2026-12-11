'use strict';

/**
 * 所有提示词集中在这里，方便统一调优。
 * 原则：模型只做文本生成与匹配判断，不接触任何账号凭据；
 * 所有输入都截断，输出都做结构校验。
 */

const { label, line } = require('./core');

const PERSONA = '你是一位资深的中国互联网招聘顾问，熟悉 BOSS 直聘、猎聘、智联招聘的岗位描述和求职者沟通习惯。';

function jobBrief(job, { descriptionLimit = 1600, withTags = true } = {}) {
  const rows = [];
  if (job.title) rows.push(`岗位：${line(job.title, 160)}`);
  if (job.company) rows.push(`公司：${line(job.company, 120)}`);
  const meta = [job.city, job.salary, job.experience, job.degree, job.companySize, job.industry,
    Array.isArray(job.tags) ? job.tags.slice(0, 10).map(tag => label(tag, 30)).filter(Boolean).join('/') : '']
    .filter(Boolean).map(item => line(item, 120));
  if (meta.length && withTags) rows.push(`条件：${meta.join(' · ')}`);
  if (job.description) rows.push(`岗位描述：\n${String(job.description).slice(0, descriptionLimit)}`);
  return rows.join('\n');
}

function greetingMessages({ resumeText, job }) {
  return [
    {
      role: 'system',
      content: `${PERSONA}
现在为求职者写一条发给招聘方的「打招呼语」，会通过 BOSS 直聘聊天窗口直接发送。

硬性要求：
1. 中文，第一人称，40–120 字，一段话，不要换行、不要表情符号、不要 Markdown、不要引号包裹。
2. 必须体现该岗位真实要求与候选人简历里真实存在的经验/技能，至少一个具体点（技术栈、业务、成果或年限）。
3. 严禁编造简历中没有的经历、学历、公司、数字、成果；简历里没有的就不要提。
4. 严禁出现手机号、邮箱、微信、QQ、链接、身份证等联系方式。
5. 不要用"贵司""您好，我看到贵公司的招聘信息"这类空话开头堆砌；直接以"您好"开头，第二句就要给匹配理由。
6. 不要承诺到岗时间、薪资期望等无法确认的信息。
7. 只输出打招呼语正文，不要解释，不要加"打招呼语："前缀。`,
    },
    {
      role: 'user',
      content: `【候选人简历】\n${resumeText}\n\n【目标岗位】\n${jobBrief(job)}\n\n请输出一条打招呼语。`,
    },
  ];
}

function scoreMessages({ resumeText, jobs }) {
  const list = jobs.map((job, index) => `#${index + 1} key=${job.key}\n${jobBrief(job, { descriptionLimit: 900 })}`).join('\n\n');
  return [
    {
      role: 'system',
      content: `${PERSONA}
你要评估「这批岗位」和「这位候选人」的匹配度，用于给求职者排序，决定优先投递哪些岗位。

打分维度（合计 100）：
- 硬技能与岗位技术要求重合度 40 分
- 工作/项目经验的相关度与深度 25 分
- 行业、业务场景、产品类型的相近度 15 分
- 学历、年限、职级等硬性门槛 10 分
- 城市、薪资、工作方式等客观条件 10 分

规则：
1. 只依据提供的简历和岗位描述判断，不臆测。
2. 岗位要求与简历明显不重合就压低分，不要为了好看给高分。
3. 80 分以上代表"条件高度匹配，值得优先投递"；60–79 代表"可以投但需要补充说明"；60 以下代表"匹配不足"。
4. reason 用一句中文说明关键依据（不超过 40 字）。

只输出 JSON，格式：
{"scores":[{"key":"岗位 key 原样回填","score":0-100 的整数,"reason":"一句话依据"}]}
jobs 里的每个 key 都必须出现一次，不要新增 key。`,
    },
    {
      role: 'user',
      content: `【候选人简历】\n${resumeText}\n\n【待评估岗位】\n${list}`,
    },
  ];
}

function insightMessages({ resumeText, job, platform }) {
  const source = platform === 'ats' ? '企业网申页面' : 'BOSS 直聘职位详情页';
  return [
    {
      role: 'system',
      content: `${PERSONA}
求职者正在看一个岗位（来源：${source}），你要给出「匹配诊断 + 简历建议 + 一条打招呼语」。

输出严格 JSON：
{
  "jobSummary": {"title":"", "company":"", "city":"", "salary":"", "tags":["最多4个"], "summary":"一句话概括岗位重点，60字内"},
  "diagnosis": {
    "matchScore": 0-100 整数,
    "matchLevel": "excellent|strong|medium|weak",
    "headline": "一句话结论，40字内，说明匹配在哪、差在哪",
    "strengths": [{"label":"6字内小标题","detail":"简历里的具体依据，可引用项目/技能","evidence":"引用的原文片段，可留空"}],
    "gaps": [{"label":"6字内小标题","detail":"岗位要求中候选人缺失或未体现的点，说明如何补","evidence":""}],
    "resumeSuggestions": [{"priority":1,"targetSection":"summary|experience|projects|skills|education|other","text":"可直接照做的修改建议，40字内"}]
  },
  "greeting": {"text":"40-120字打招呼语，同打招呼语规范：不得含联系方式、不得编造经历"}
}

规则：
- strengths 2–3 条，gaps 2–3 条，resumeSuggestions 2–3 条。
- matchLevel 与 matchScore 必须一致：>=85 excellent，>=70 strong，>=55 medium，其余 weak。
- 只依据提供的简历与岗位信息，缺口要写"未体现"，不要断言候选人不会。
- 全部中文。只输出 JSON。`,
    },
    {
      role: 'user',
      content: `【候选人简历】\n${resumeText}\n\n【岗位信息】\n${jobBrief(job, { descriptionLimit: 2200 })}\n\n请输出诊断 JSON。`,
    },
  ];
}

function replyMessages({ resumeText, job, history, trigger }) {
  const rows = history.slice(-14).map(item => `${item.from === 'candidate' ? '我' : '招聘方'}：${line(item.text, 400)}`).join('\n');
  const triggerHint = trigger === 'auto'
    ? '这是自动草稿：招聘方刚发来消息，需要一条可以直接发送的简短回复。'
    : trigger === 'regenerate'
      ? '这是重新生成：换一个更自然、更适合推进沟通的说法。'
      : '这是手动生成：求职者需要一条可以自己再修改的回复草稿。';
  return [
    {
      role: 'system',
      content: `${PERSONA}
你在帮求职者回复 BOSS 直聘上的招聘方消息。

要求：
1. 中文口语，30–120 字，一段话，不要换行、不要 Markdown、不要引号。
2. 针对招聘方最后一条消息作答；信息不足时礼貌询问岗位职责、团队情况或下一步流程。
3. 可以自然带出简历里真实存在的技能/经验，不得编造；不得出现手机号、邮箱、微信、链接。
4. 不要过度承诺（到岗时间、薪资底线、offer 决定）。
5. ${triggerHint}
6. 只输出回复正文。`,
    },
    {
      role: 'user',
      content: `【候选人简历摘要】\n${resumeText}\n\n【岗位】\n${jobBrief(job, { descriptionLimit: 800, withTags: false })}\n\n【聊天记录】\n${rows || '（暂无历史消息，这是第一条消息）'}\n\n请输出回复。`,
    },
  ];
}

function atsMessages({ facts, resumeText, fields, pageContext }) {
  const schema = fields.map(field => ({
    id: field.id,
    label: field.label,
    type: field.type,
    ...(field.section ? { section: field.section } : {}),
    ...(field.placeholder ? { placeholder: field.placeholder } : {}),
    ...(field.required ? { required: true } : {}),
    ...(Array.isArray(field.options) && field.options.length
      ? { options: field.options.slice(0, 40).map(option => ({ label: option.label, value: option.value })) }
      : {}),
  }));
  return [
    {
      role: 'system',
      content: `${PERSONA}
你在为求职者填写企业网申表单。你只能使用"候选人资料"里明确给出的事实，不能编造。

输出严格 JSON：
{"entries":[{"id":"字段 id 原样","value":"要填入的值"}]}

规则：
1. 只处理能从资料里确定的字段；不确定、需要主观判断且资料不足的字段不要输出。
2. type 为 select/radio/checkbox 时，value 必须是 options 里的某个 value（原样复制），并与 label 语义一致。
3. type 为 email 只能填邮箱，tel 只能填电话，number 只填数字，date 用 YYYY-MM-DD。
4. 个人简介/自我介绍类字段：用候选人简历写 80–160 字第一人称介绍，不得虚构。
5. 期望薪资类：资料没写就跳过，不要自己编一个数字。
6. 同意条款/隐私政策类复选框：只有语义是"我已阅读并同意"时才填 true 对应的选项值，其余跳过。
7. 不要输出文件字段（type=file）。
8. 不要输出解释文字，只输出 JSON。`,
    },
    {
      role: 'user',
      content: `【候选人资料】\n${JSON.stringify(facts, null, 2)}\n\n【简历摘要】\n${resumeText}\n\n【页面】\n${line(pageContext?.pageTitle, 160)}${pageContext?.sourceUrl ? `\n${line(pageContext.sourceUrl, 300)}` : ''}\n\n【待填字段】\n${JSON.stringify(schema)}`,
    },
  ];
}

function chatMessages({ resumeText, question, scene }) {
  const sceneHint = {
    resume: '用户正在简历编辑页，重点是帮他把经历写清楚、量化、贴合目标岗位。',
    job: '用户正在看岗位详情，重点是判断匹配度、怎么投、怎么聊。',
    ats: '用户正在填网申表单，重点是告诉他每个字段该怎么填。',
  }[scene] ?? '';
  return [
    {
      role: 'system',
      content: `${PERSONA}
你在"UP 求职助手"里回答求职者的问题，像一位耐心、直接、懂行的朋友。

要求：
1. 中文，先给结论，再给可执行的做法；能用列表就用短列表。
2. 需要文案（打招呼语、自我介绍、简历 bullet、回复 HR）时，直接给出可以复制粘贴的成品，不要只讲方法。
3. 只用用户提供的信息，不编造公司、学历、数字；缺信息就说明缺什么。
4. 不承诺任何录用结果，不讨论与求职无关的敏感话题。
5. 回复控制在 400 字内，除非用户明确要求长文。${sceneHint ? `\n6. ${sceneHint}` : ''}`,
    },
    {
      role: 'user',
      content: `${resumeText ? `【我的简历摘要】\n${resumeText}\n\n` : ''}${question}`,
    },
  ];
}

function structureMessages({ raw }) {
  return [
    {
      role: 'system',
      content: `把用户粘贴的简历原文整理成结构化 JSON。只输出 JSON：
{"basics":{"name":"","headline":"求职意向/岗位","email":"","phone":"","location":"","years":""},
 "summary":"个人简介，原文没有就留空",
 "skills":["技能"],
 "experience":[{"company":"","title":"","start":"","end":"","bullets":["职责/成果"]}],
 "projects":[{"name":"","role":"","start":"","end":"","bullets":[""]}],
 "education":[{"school":"","degree":"","major":"","start":"","end":""}],
 "certificates":[""]}
规则：只做归位和轻微润色，不新增原文没有的经历；日期保留原格式（如 2021.03）；bullets 尽量保留原有量化数据。`,
    },
    { role: 'user', content: raw.slice(0, 12_000) },
  ];
}

module.exports = { atsMessages, chatMessages, greetingMessages, insightMessages, jobBrief, replyMessages, scoreMessages, structureMessages };
