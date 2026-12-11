'use strict';

/**
 * 简历模型：规范化、纯文本摘要（给模型看）、A4 打印 HTML。
 *
 * 存储结构（宽容）：
 * {
 *   basics: { name, headline, email, phone, location, years, links: [{label, url}] },
 *   summary: string,
 *   skills: [string],
 *   experience: [{ company, title, start, end, location, bullets: [string] }],
 *   projects: [{ name, role, start, end, bullets: [string] }],
 *   education: [{ school, degree, major, start, end }],
 *   certificates: [string],
 *   metadata: { template: 'classic' }
 * }
 * 未知字段原样保留，不影响读写。
 */

const { block, escape, label, object } = require('./core');

const MAX_ITEMS = 30;
const MAX_BULLETS = 12;

const str = (value, max = 400) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function list(value, max = MAX_ITEMS) {
  if (Array.isArray(value)) return value.map(item => str(item, 600)).filter(Boolean).slice(0, max);
  if (typeof value === 'string') {
    return value.split(/[\r\n,，、;；|/]+/u).map(item => item.trim()).filter(Boolean).slice(0, max);
  }
  return [];
}

function bullets(value) {
  if (Array.isArray(value)) return value.map(item => str(item, 600)).filter(Boolean).slice(0, MAX_BULLETS);
  if (typeof value === 'string') {
    return value.split(/\r?\n/u).map(item => item.replace(/^[\s•·\-*]+/u, '').trim()).filter(Boolean).slice(0, MAX_BULLETS);
  }
  return [];
}

function entry(value, fields) {
  if (!object(value)) return null;
  const out = {};
  let has = false;
  for (const [key, max] of Object.entries(fields)) {
    const text = str(value[key], max);
    if (text) {
      out[key] = text;
      has = true;
    }
  }
  const lines = bullets(value.bullets ?? value.highlights ?? value.details ?? value.description);
  if (lines.length) {
    out.bullets = lines;
    has = true;
  }
  return has ? out : null;
}

function compact(array) {
  return (Array.isArray(array) ? array : []).filter(Boolean).slice(0, MAX_ITEMS);
}

function normalizeResumeData(input) {
  const source = object(input) ? input : {};
  const basicsIn = object(source.basics) ? source.basics : {};
  const links = Array.isArray(basicsIn.links)
    ? basicsIn.links.map(item => (object(item)
      ? { label: str(item.label, 40) || '链接', url: str(item.url, 300) }
      : { label: '链接', url: str(item, 300) })).filter(item => item.url).slice(0, 6)
    : list(basicsIn.links, 6).map(url => ({ label: '链接', url }));

  const data = {
    ...source,
    basics: {
      name: str(basicsIn.name, 60),
      headline: str(basicsIn.headline ?? basicsIn.title, 120),
      email: str(basicsIn.email, 120),
      phone: str(basicsIn.phone, 40),
      location: str(basicsIn.location ?? basicsIn.city, 80),
      years: str(basicsIn.years ?? basicsIn.experience, 40),
      links,
    },
    summary: block(source.summary ?? source.about ?? source.intro, 4000),
    skills: list(source.skills ?? source.skill, 40),
    experience: compact((source.experience ?? source.work ?? source.workExperience ?? []).map(item =>
      entry(item, { company: 120, title: 120, start: 40, end: 40, location: 80 }))),
    projects: compact((source.projects ?? source.project ?? []).map(item =>
      entry(item, { name: 120, role: 80, start: 40, end: 40, link: 300 }))),
    education: compact((source.education ?? source.edus ?? []).map(item =>
      entry(item, { school: 120, degree: 80, major: 120, start: 40, end: 40 }))),
    certificates: list(source.certificates ?? source.certs, 20),
    metadata: object(source.metadata) ? { ...source.metadata, template: str(source.metadata.template, 60) || 'classic' } : { template: 'classic' },
  };
  return data;
}

function emptyResumeData() {
  return normalizeResumeData({});
}

/** 递归收集任意结构里的字符串，便于兼容历史/导入数据。 */
function collectStrings(value, out, depth = 0) {
  if (out.joined.length > 20_000 || depth > 6) return;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text) out.joined.push(text);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 60)) collectStrings(item, out, depth + 1);
    return;
  }
  if (object(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (['metadata', 'template', 'id', 'createdAt', 'updatedAt', 'ownerId'].includes(key)) continue;
      collectStrings(item, out, depth + 1);
    }
  }
}

function hasContent(data) {
  const out = { joined: [] };
  collectStrings(data, out);
  return out.joined.length > 0;
}

/** 给模型看的简历摘要：优先用结构化字段，缺失时回退到全文。 */
function resumeText(resume, limit = 3500) {
  const data = object(resume?.data) ? resume.data : {};
  const bas = object(data.basics) ? data.basics : {};
  const parts = [];
  const head = [bas.name, bas.headline, bas.years ? `${bas.years}` : ''].filter(Boolean).join(' | ');
  if (head) parts.push(head);
  const contact = [bas.email, bas.phone, bas.location].filter(Boolean).join(' | ');
  if (contact) parts.push(contact);
  if (object(data.basics) && Array.isArray(bas.links) && bas.links.length) {
    parts.push(`链接：${bas.links.map(item => `${item.label || '链接'} ${item.url}`).join('；')}`);
  }
  if (data.summary) parts.push(`个人简介：${data.summary}`);
  if (Array.isArray(data.skills) && data.skills.length) parts.push(`技能：${data.skills.join('、')}`);
  const sections = [
    ['experience', '工作经历', item => [item.company, item.title, [item.start, item.end].filter(Boolean).join('-')].filter(Boolean).join(' | '), item => item.bullets],
    ['projects', '项目经历', item => [item.name, item.role, [item.start, item.end].filter(Boolean).join('-')].filter(Boolean).join(' | '), item => item.bullets],
    ['education', '教育经历', item => [item.school, item.degree, item.major, [item.start, item.end].filter(Boolean).join('-')].filter(Boolean).join(' | '), null],
  ];
  for (const [key, title, headOf, bulletsOf] of sections) {
    const items = Array.isArray(data[key]) ? data[key] : [];
    if (!items.length) continue;
    const lines = [`${title}：`];
    for (const item of items) {
      lines.push(`- ${headOf(item)}`);
      const lines2 = bulletsOf ? bulletsOf(item) : [];
      for (const bullet of lines2) lines.push(`  · ${bullet}`);
    }
    parts.push(lines.join('\n'));
  }
  if (Array.isArray(data.certificates) && data.certificates.length) parts.push(`证书：${data.certificates.join('、')}`);
  let text = parts.join('\n').trim();
  if (!text || text.length < 20) {
    const out = { joined: [] };
    collectStrings(data, out);
    text = out.joined.join('\n');
  }
  if (resume?.text) text = `${text}\n${resume.text}`;
  return block(text, limit);
}

const TECH_TERMS = [
  'JavaScript', 'TypeScript', 'Node.js', 'React', 'Vue', 'Angular', 'Next.js', 'Nuxt', 'Webpack', 'Vite',
  'Python', 'Java', 'Go', 'Rust', 'C++', 'C#', 'PHP', 'Ruby', 'Kotlin', 'Swift', 'Scala',
  'Spring', 'Django', 'Flask', 'FastAPI', 'Express', 'NestJS', 'MyBatis', '微服务', '分布式',
  'MySQL', 'PostgreSQL', 'Redis', 'MongoDB', 'Elasticsearch', 'ClickHouse', 'Kafka', 'RabbitMQ',
  'Docker', 'Kubernetes', 'K8s', 'Linux', 'Git', 'CI/CD', 'Jenkins', 'Nginx', 'AWS', '阿里云',
  '机器学习', '深度学习', '大模型', 'LLM', 'NLP', '推荐系统', '数据分析', '数据挖掘', 'Spark', 'Flink',
  '产品设计', '需求分析', '项目管理', '用户增长', '运营', '销售', '财务分析', '供应链', '人力资源',
  'Figma', 'Sketch', 'Photoshop', 'Axure', 'SQL', 'Excel', 'Tableau', 'Power BI',
];

function keywords(resume) {
  const text = resumeText(resume, 12_000).toLowerCase();
  const found = new Set();
  for (const term of TECH_TERMS) {
    if (text.includes(term.toLowerCase())) found.add(term);
  }
  const data = object(resume?.data) ? resume.data : {};
  if (Array.isArray(data.skills)) for (const skill of data.skills.slice(0, 30)) {
    const clean = label(skill, 40);
    if (clean) found.add(clean);
  }
  return [...found].slice(0, 40);
}

function keywordOverlap(resume, jobText) {
  const haystack = String(jobText ?? '').toLowerCase();
  return keywords(resume).filter(term => haystack.includes(term.toLowerCase()));
}

// ---------------------------------------------------------------- 打印 HTML

function esc(value) {
  return escape(value).replace(/\n/gu, '<br>');
}

function renderPrintHtml(resume, { accent = '#1f3a8a' } = {}) {
  const data = normalizeResumeData(resume?.data);
  const bas = data.basics;
  const blocks = [];
  const head = [];
  if (bas.name) head.push(`<h1>${esc(bas.name)}</h1>`);
  if (bas.headline) head.push(`<p class="headline">${esc(bas.headline)}</p>`);
  const contact = [bas.phone, bas.email, bas.location, ...(bas.links ?? []).map(item => item.url)].filter(Boolean);
  if (contact.length) head.push(`<p class="contact">${contact.map(item => `<span>${esc(item)}</span>`).join('')}</p>`);
  if (head.length) blocks.push(`<header>${head.join('')}</header>`);

  const section = (title, body) => body ? `<section><h2>${esc(title)}</h2>${body}</section>` : '';

  blocks.push(section('个人简介', data.summary ? `<p>${esc(data.summary)}</p>` : ''));
  blocks.push(section('技能特长', data.skills.length
    ? `<p class="skills">${data.skills.map(item => `<span class="chip">${esc(item)}</span>`).join('')}</p>` : ''));

  blocks.push(section('工作经历', data.experience.map(item => `
    <article>
      <div class="line"><strong>${esc(item.company || '')}</strong><span>${esc([item.start, item.end].filter(Boolean).join(' – '))}</span></div>
      ${item.title ? `<div class="sub">${esc(item.title)}${item.location ? ` · ${esc(item.location)}` : ''}</div>` : ''}
      ${item.bullets?.length ? `<ul>${item.bullets.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
    </article>`).join('')));

  blocks.push(section('项目经历', data.projects.map(item => `
    <article>
      <div class="line"><strong>${esc(item.name || '')}</strong><span>${esc([item.start, item.end].filter(Boolean).join(' – '))}</span></div>
      ${item.role ? `<div class="sub">${esc(item.role)}</div>` : ''}
      ${item.bullets?.length ? `<ul>${item.bullets.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
    </article>`).join('')));

  blocks.push(section('教育经历', data.education.map(item => `
    <article>
      <div class="line"><strong>${esc(item.school || '')}</strong><span>${esc([item.start, item.end].filter(Boolean).join(' – '))}</span></div>
      ${[item.degree, item.major].filter(Boolean).length ? `<div class="sub">${esc([item.degree, item.major].filter(Boolean).join(' · '))}</div>` : ''}
    </article>`).join('')));

  blocks.push(section('证书与其他', data.certificates.length
    ? `<p>${data.certificates.map(esc).join(' · ')}</p>` : ''));

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${esc(resume?.title || bas.name || '简历')}</title>
<style>
@page{size:A4;margin:14mm 15mm}
*{box-sizing:border-box}
body{margin:0;font:13.5px/1.62 "Microsoft YaHei","PingFang SC","Noto Sans SC",system-ui,sans-serif;color:#1c2434;background:#fff}
main{max-width:780px;margin:0 auto;padding:36px 40px;overflow-wrap:anywhere}
@media print{main{max-width:none;padding:0}}
header{border-bottom:2.5px solid ${accent};padding-bottom:10px;margin-bottom:16px}
h1{font-size:25px;margin:0 0 4px;letter-spacing:.5px}
.headline{margin:0 0 6px;font-size:14px;color:${accent};font-weight:600}
.contact{margin:0;font-size:12px;color:#4a5567;display:flex;flex-wrap:wrap;gap:4px 14px}
h2{font-size:14px;color:${accent};margin:18px 0 8px;padding-left:9px;border-left:3.5px solid ${accent};line-height:1.3}
section{break-inside:avoid-page}
article{margin:0 0 11px}
.line{display:flex;justify-content:space-between;gap:12px;font-size:13.5px}
.line span{color:#66718a;font-size:12px;white-space:nowrap}
.sub{color:#3d4759;font-size:12.5px;margin-top:1px}
ul{margin:5px 0 0;padding-left:17px}
li{margin:2px 0}
.skills{display:flex;flex-wrap:wrap;gap:6px;margin:0}
.chip{border:1px solid #d7deec;border-radius:11px;padding:0 9px;font-size:12px;color:#33405a;background:#f7f9fd}
p{margin:0}
</style>
<main>${blocks.join('')}</main></html>`;
}

/** 生成一个可读的纯文本版本（无浏览器导出时兜底）。 */
function resumePlainText(resume) {
  return `${resume?.title ?? ''}\n\n${resumeText(resume, 8000)}`;
}

module.exports = {
  emptyResumeData, hasContent, keywordOverlap, keywords, normalizeResumeData, renderPrintHtml,
  resumePlainText, resumeText,
};
