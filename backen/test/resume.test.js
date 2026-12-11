'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  emptyResumeData, keywordOverlap, keywords, normalizeResumeData, renderPrintHtml, resumeText,
} = require('../lib/resume');

const LOOSE = {
  basics: { name: '张三', title: '前端工程师', email: 'a@b.com', city: '上海', experience: '5 年' },
  about: '五年经验',
  skills: 'TypeScript、React, Node.js',
  work: [{ company: 'A 公司', position: '前端', bullets: '• 做了 X\n• 做了 Y' }],
  projects: [{ name: 'P', role: '负责人', details: ['支撑 30 图'] }],
  education: [{ school: 'S 大学', degree: '本科', major: '软件工程' }],
  certs: 'CET-6',
  metadata: { template: 'classic', extra: 1 },
};

test('normalizeResumeData 兼容旧字段与字符串列表', () => {
  const data = normalizeResumeData(LOOSE);
  assert.equal(data.basics.name, '张三');
  assert.equal(data.basics.headline, '前端工程师');
  assert.equal(data.basics.location, '上海');
  assert.equal(data.basics.years, '5 年');
  assert.equal(data.summary, '五年经验');
  assert.deepEqual(data.skills, ['TypeScript', 'React', 'Node.js']);
  assert.equal(data.experience[0].company, 'A 公司');
  assert.equal(data.experience[0].bullets.length, 2);
  assert.deepEqual(data.projects[0].bullets, ['支撑 30 图']);
  assert.deepEqual(data.certificates, ['CET-6']);
  assert.equal(data.metadata.template, 'classic');
  assert.equal(data.metadata.extra, 1);
});

test('空简历有稳定的默认结构', () => {
  const data = emptyResumeData();
  assert.equal(data.basics.name, '');
  assert.deepEqual(data.experience, []);
  assert.equal(data.metadata.template, 'classic');
});

test('resumeText 输出给模型的可读摘要', () => {
  const text = resumeText({ data: normalizeResumeData(LOOSE) }, 4000);
  assert.match(text, /张三/u);
  assert.match(text, /技能：TypeScript、React、Node\.js/u);
  assert.match(text, /工作经历/u);
  assert.match(text, /A 公司/u);
  assert.match(text, /教育经历/u);
});

test('没有结构化字段时回退到全文抽取', () => {
  const text = resumeText({ data: { legacy: { nested: ['一段很长的历史经历描述，包含项目与职责'] } } });
  assert.match(text, /历史经历/u);
});

test('keywords / keywordOverlap 命中技术词', () => {
  const resume = { data: normalizeResumeData({ skills: ['TypeScript', 'React'], summary: '做过 Node.js 服务' }) };
  const words = keywords(resume);
  assert.ok(words.includes('TypeScript'));
  assert.ok(words.includes('React'));
  const overlap = keywordOverlap(resume, '要求精通 TypeScript 与 React，了解 Vue');
  assert.deepEqual(overlap.sort(), ['React', 'TypeScript']);
});

test('renderPrintHtml 转义 HTML 并包含各分节', () => {
  const html = renderPrintHtml({ title: '简历', data: normalizeResumeData({ ...LOOSE, summary: '<script>alert(1)</script>' }) });
  assert.match(html, /<h1>张三<\/h1>/u);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/u);
  assert.match(html, /工作经历/u);
  assert.match(html, /项目经历/u);
  assert.match(html, /教育经历/u);
  assert.match(html, /@page\{size:A4/u);
});
