'use strict';

/**
 * 本机网页工作台：简历管理、编辑、打印预览、求职记录、模型设置。
 * 扩展里的「编辑简历」「优化简历」「登录」等链接都指向这里。
 */

const { randomUUID } = require('node:crypto');
const { escape, json, label, line, missing, readBody } = require('./core');
const { emptyResumeData, keywords, normalizeResumeData, renderPrintHtml, resumeText } = require('./resume');
const prompts = require('./prompts');

const CSS = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{font:15px/1.65 system-ui,-apple-system,"Microsoft YaHei",sans-serif;margin:0;color:#17202f;background:#f4f6fb}
a{color:#2b52c8;text-decoration:none}
a:hover{text-decoration:underline}
header.top{background:#fff;border-bottom:1px solid #e3e8f2;padding:0 24px;height:56px;display:flex;align-items:center;gap:22px;position:sticky;top:0;z-index:5}
header.top b{font-size:16px;letter-spacing:.2px}
header.top nav{display:flex;gap:16px;font-size:14px}
header.top .spacer{flex:1}
header.top .badge{font-size:12px;color:#1b6b3a;background:#e8f7ee;border:1px solid #bfe7cf;border-radius:20px;padding:2px 10px}
main{max-width:1000px;margin:26px auto 90px;padding:0 22px}
h1{font-size:22px;margin:0 0 6px}
h2{font-size:16px;margin:0 0 14px}
.card{background:#fff;border:1px solid #e3e8f2;border-radius:14px;padding:20px 22px;margin-bottom:18px;box-shadow:0 1px 2px rgba(20,35,70,.04)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
.tile{border:1px solid #e6ebf5;border-radius:12px;padding:14px 16px;background:#fbfcff}
.tile b{display:block;margin-bottom:4px}
label{display:block;margin:12px 0 5px;font-weight:600;font-size:13px;color:#3a4661}
input,textarea,select{font:inherit;width:100%;padding:8px 10px;border:1px solid #cdd6e6;border-radius:8px;background:#fff}
textarea{min-height:88px;resize:vertical}
button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #2b52c8;background:#2b52c8;color:#fff;cursor:pointer}
button.ghost{background:#fff;color:#2b52c8}
button:disabled{opacity:.55;cursor:not-allowed}
button.link{border:0;background:none;color:#c33b51;padding:0;font-size:13px;text-decoration:underline}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start}
.row>div{flex:1 1 150px}
.muted{color:#6b7893;font-size:13px}
.notice{border-left:3px solid #2b52c8;background:#eef3ff;padding:10px 14px;border-radius:8px;margin:12px 0;font-size:14px}
.notice.error{border-color:#c33b51;background:#fdeef1}
.repeat{border:1px dashed #d6deec;border-radius:10px;padding:12px 14px;margin:12px 0;background:#fcfdff}
.repeat .head{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;font-size:13px;color:#5b6880}
.tag{display:inline-block;background:#eef3ff;color:#2b52c8;border-radius:20px;padding:1px 10px;font-size:12px;margin:0 6px 6px 0}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #eef1f7}
th{color:#6b7893;font-weight:600;font-size:13px}
.empty{color:#8492aa;padding:18px 0}
`;

function layout(title, body, { port = 8787, active = '' } = {}) {
  const nav = [
    ['/', '简历工作台'],
    ['/job-progress', '求职记录'],
    ['/dashboard/settings', '模型设置'],
  ].map(([href, text]) => `<a href="${href}"${href === active ? ' style="font-weight:700"' : ''}>${text}</a>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>${CSS}</style>
<header class="top"><b>UP 求职助手 · 本地版</b><nav>${nav}</nav><span class="spacer"></span>
<span class="badge">127.0.0.1:${port} · 无需登录</span></header>
<main>${body}</main></html>`;
}

function sendHtml(res, html, status = 200) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
  res.end(html);
}

function redirect(res, location) {
  res.writeHead(303, { Location: location });
  res.end();
}

// ---------------------------------------------------------------- 仪表盘

function resumeCard(resume) {
  const data = normalizeResumeData(resume.data);
  const skills = keywords(resume).slice(0, 5);
  const updated = String(resume.updatedAt ?? '').slice(0, 16).replace('T', ' ');
  return `<div class="tile">
    <b><a href="/builder/${encodeURIComponent(resume.id)}">${escape(resume.title)}</a></b>
    <div class="muted">${escape(data.basics.name || '未填写姓名')}${data.basics.headline ? ` · ${escape(data.basics.headline)}` : ''}</div>
    <div class="muted">更新于 ${escape(updated)}</div>
    <div style="margin-top:8px">${skills.map(skill => `<span class="tag">${escape(skill)}</span>`).join('')}</div>
    <div style="margin-top:10px;display:flex;gap:12px;font-size:13px">
      <a href="/builder/${encodeURIComponent(resume.id)}">编辑</a>
      <a href="/resume/print/${encodeURIComponent(resume.id)}" target="_blank">打印 / PDF</a>
    </div>
  </div>`;
}

function dashboardPage({ resumes, records, llm, port }) {
  const applied = records.filter(item => item.status === 'applied').length;
  const cards = resumes.length
    ? resumes.map(resumeCard).join('')
    : '<p class="empty">还没有简历。点「新建简历」，或直接粘贴一份简历文本让 AI 整理。</p>';
  return layout('简历工作台', `
    <h1>简历工作台</h1>
    <p class="muted">这里保存的简历会被扩展用于：职位匹配评分、打招呼语、聊天回复、网申表单填写、自动投递时发送附件。</p>
    <div class="card">
      <div class="row">
        <div style="flex:0 0 auto"><a href="/builder/new?paste=1"><button>粘贴文本 · 新建简历</button></a></div>
        <div style="flex:0 0 auto"><a href="/builder/new"><button class="ghost">空白简历</button></a></div>
        <div style="flex:0 0 auto"><a href="/job-progress"><button class="ghost">求职记录</button></a></div>
        <div style="flex:1"></div>
        <div class="muted" style="flex:0 0 auto">模型：${llm ? escape(llm.describe().model) : '未启用（本地规则）'} · 已投递 ${applied} 条</div>
      </div>
    </div>
    <h2>我的简历（${resumes.length}）</h2>
    <div class="grid">${cards}</div>
    <div class="card" style="margin-top:22px">
      <h2>使用流程</h2>
      <ol class="muted" style="margin:0;padding-left:20px">
        <li>在这里建一份简历（AI 可以从你粘贴的文本里抽出结构）。</li>
        <li>打开扩展弹窗，选中这份简历。</li>
        <li>BOSS 职位列表点「AI 评分」；职位详情页点「分析匹配度 / 生成打招呼语」。</li>
        <li>自动投递：扩展里设好筛选条件 → 开始 → 评分 → 生成打招呼语 → 勾选确认 → 投递。</li>
      </ol>
    </div>
  `, { port, active: '/' });
}

// ---------------------------------------------------------------- 简历编辑器

const esc = value => escape(value ?? '');

function inputField(name, labelText, value, { type = 'text', hint = '', width = '' } = {}) {
  return `<div${width ? ` style="flex:0 0 ${width}"` : ''}><label>${esc(labelText)}</label>
    <input name="${name}" value="${esc(value)}" type="${type}" autocomplete="off">
    ${hint ? `<div class="muted">${esc(hint)}</div>` : ''}</div>`;
}

function repeatRow(kind, item = {}) {
  const bullets = Array.isArray(item.bullets) ? item.bullets.join('\n') : '';
  if (kind === 'experience') {
    return `<div class="repeat" data-kind="experience">
      <div class="head"><span>工作经历</span><button type="button" class="link" data-remove>删除</button></div>
      <div class="row">
        <div><label>公司</label><input data-k="company" value="${esc(item.company)}"></div>
        <div><label>职位</label><input data-k="title" value="${esc(item.title)}"></div>
        <div style="flex:0 0 100px"><label>开始</label><input data-k="start" value="${esc(item.start)}" placeholder="2021.03"></div>
        <div style="flex:0 0 100px"><label>结束</label><input data-k="end" value="${esc(item.end)}" placeholder="至今"></div>
      </div>
      <label>工作内容（每行一条，写清动作和结果）</label>
      <textarea data-k="bullets" rows="4">${esc(bullets)}</textarea>
    </div>`;
  }
  if (kind === 'projects') {
    return `<div class="repeat" data-kind="projects">
      <div class="head"><span>项目经历</span><button type="button" class="link" data-remove>删除</button></div>
      <div class="row">
        <div><label>项目名</label><input data-k="name" value="${esc(item.name)}"></div>
        <div><label>你的角色</label><input data-k="role" value="${esc(item.role)}"></div>
        <div style="flex:0 0 100px"><label>开始</label><input data-k="start" value="${esc(item.start)}"></div>
        <div style="flex:0 0 100px"><label>结束</label><input data-k="end" value="${esc(item.end)}"></div>
      </div>
      <label>项目内容（每行一条）</label>
      <textarea data-k="bullets" rows="4">${esc(bullets)}</textarea>
    </div>`;
  }
  return `<div class="repeat" data-kind="education">
      <div class="head"><span>教育经历</span><button type="button" class="link" data-remove>删除</button></div>
      <div class="row">
        <div><label>学校</label><input data-k="school" value="${esc(item.school)}"></div>
        <div><label>学历</label><input data-k="degree" value="${esc(item.degree)}" placeholder="本科 / 硕士"></div>
        <div><label>专业</label><input data-k="major" value="${esc(item.major)}"></div>
        <div style="flex:0 0 100px"><label>开始</label><input data-k="start" value="${esc(item.start)}"></div>
        <div style="flex:0 0 100px"><label>结束</label><input data-k="end" value="${esc(item.end)}"></div>
      </div>
    </div>`;
}

function builderPage({ resume, port, paste }) {
  const data = normalizeResumeData(resume?.data ?? emptyResumeData());
  const id = resume?.id ?? 'new';
  const action = `/builder/${id === 'new' ? 'new' : encodeURIComponent(id)}`;
  const experience = data.experience.length ? data.experience.map(item => repeatRow('experience', item)).join('') : repeatRow('experience');
  const projects = data.projects.length ? data.projects.map(item => repeatRow('projects', item)).join('') : '';
  const education = data.education.length ? data.education.map(item => repeatRow('education', item)).join('') : repeatRow('education');
  const metadata = JSON.stringify(data.metadata ?? { template: 'classic' }).replace(/</gu, '\\u003c');

  return layout(resume ? '编辑简历' : '新建简历', `
  <h1>${resume ? '编辑简历' : '新建简历'}</h1>
  <p class="muted">保存后扩展立即可用。导出 PDF / 图片时会用当前内容生成 A4 版式。</p>
  ${paste ? `<div class="card">
    <h2>① 粘贴简历原文，让 AI 抽出结构</h2>
    <p class="muted">把旧简历里复制出来的文字粘进来（PDF、Word 都行），点「AI 生成结构」，下面的表单会自动填好。</p>
    <textarea id="paste-text" rows="8" placeholder="张三 / 前端工程师 / 5 年经验"></textarea>
    <div class="row" style="margin-top:10px">
      <div style="flex:0 0 auto"><button type="button" id="paste-run">AI 生成结构</button></div>
      <div style="flex:1" class="muted" id="paste-status"></div>
    </div>
  </div>` : ''}
  <form method="post" action="${action}" id="resume-form" class="card">
    <h2>② 基本信息</h2>
    <label>简历名称（只给自己看）</label>
    <input name="title" value="${esc(resume?.title ?? '')}" required maxlength="120" placeholder="前端工程师-张三">
    <div class="row">
      ${inputField('basics_name', '姓名', data.basics.name)}
      ${inputField('basics_headline', '求职意向 / 头衔', data.basics.headline, { hint: '例：高级前端工程师' })}
    </div>
    <div class="row">
      ${inputField('basics_phone', '手机', data.basics.phone)}
      ${inputField('basics_email', '邮箱', data.basics.email, { type: 'email' })}
      ${inputField('basics_location', '城市', data.basics.location)}
      ${inputField('basics_years', '工作年限', data.basics.years, { hint: '例：5 年' })}
    </div>
    <label>个人简介</label>
    <textarea name="summary" rows="4" placeholder="3–5 句：年限、方向、最能打的项目、想找什么岗位">${esc(data.summary)}</textarea>
    <label>技能标签（逗号或顿号分隔）</label>
    <input name="skills" value="${esc(data.skills.join('、'))}">
    <label>证书 / 其他（逗号分隔）</label>
    <input name="certificates" value="${esc(data.certificates.join('、'))}">

    <h2 style="margin-top:26px">③ 工作经历</h2>
    <div id="experience-list">${experience}</div>
    <button type="button" class="ghost" data-add="experience">+ 添加一段工作经历</button>

    <h2 style="margin-top:26px">④ 项目经历</h2>
    <div id="projects-list">${projects}</div>
    <button type="button" class="ghost" data-add="projects">+ 添加一段项目经历</button>

    <h2 style="margin-top:26px">⑤ 教育经历</h2>
    <div id="education-list">${education}</div>
    <button type="button" class="ghost" data-add="education">+ 添加一段教育经历</button>

    <input type="hidden" name="data" id="data-input">
    <div class="row" style="margin-top:26px">
      <div style="flex:0 0 auto"><button type="submit">保存简历</button></div>
      ${resume ? `<div style="flex:0 0 auto"><a href="/resume/print/${encodeURIComponent(resume.id)}" target="_blank"><button type="button" class="ghost">打印预览</button></a></div>` : ''}
      <div style="flex:1"></div>
      <div style="flex:0 0 auto"><a href="/" class="muted">返回工作台</a></div>
    </div>
  </form>
  <template id="tpl-experience">${repeatRow('experience')}</template>
  <template id="tpl-projects">${repeatRow('projects')}</template>
  <template id="tpl-education">${repeatRow('education')}</template>
  <script>
  (function(){
    function bindRemove(scope){
      scope.querySelectorAll('[data-remove]').forEach(function(btn){
        btn.addEventListener('click', function(){ btn.closest('.repeat').remove(); });
      });
    }
    document.querySelectorAll('.repeat').forEach(bindRemove);
    document.querySelectorAll('[data-add]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var kind = btn.getAttribute('data-add');
        var tpl = document.getElementById('tpl-' + kind);
        var list = document.getElementById(kind + '-list');
        if (!tpl || !list) return;
        var row = tpl.content.firstElementChild.cloneNode(true);
        list.appendChild(row);
        bindRemove(row);
        var first = row.querySelector('input');
        if (first) first.focus();
      });
    });
    function collect(kind){
      return Array.prototype.map.call(document.querySelectorAll('[data-kind="' + kind + '"]'), function(row){
        var out = { bullets: [] };
        Array.prototype.forEach.call(row.querySelectorAll('[data-k]'), function(input){
          var key = input.getAttribute('data-k');
          if (key === 'bullets') {
            out.bullets = input.value.split('\\n').map(function(text){
              return text.replace(/^[\\s•·\\-*]+/, '').trim();
            }).filter(Boolean);
          } else {
            out[key] = input.value.trim();
          }
        });
        return out;
      }).filter(function(item){
        return Object.keys(item).some(function(key){ return key !== 'bullets' && item[key]; });
      });
    }
    var form = document.getElementById('resume-form');
    form.addEventListener('submit', function(){
      function value(name){
        var el = form.querySelector('[name="' + name + '"]');
        return el ? el.value.trim() : '';
      }
      function split(text){
        return text.split(/[\\n,，、;；|]+/).map(function(item){ return item.trim(); }).filter(Boolean);
      }
      var payload = {
        basics: {
          name: value('basics_name'),
          headline: value('basics_headline'),
          phone: value('basics_phone'),
          email: value('basics_email'),
          location: value('basics_location'),
          years: value('basics_years'),
          links: []
        },
        summary: value('summary'),
        skills: split(value('skills')),
        certificates: split(value('certificates')),
        experience: collect('experience'),
        projects: collect('projects'),
        education: collect('education'),
        metadata: ${metadata}
      };
      document.getElementById('data-input').value = JSON.stringify(payload);
    });

    var run = document.getElementById('paste-run');
    if (run) run.addEventListener('click', async function(){
      var box = document.getElementById('paste-text');
      var status = document.getElementById('paste-status');
      var text = box.value.trim();
      if (!text) { status.textContent = '先粘贴简历文本'; return; }
      run.disabled = true;
      status.textContent = 'AI 整理中…';
      try {
        var res = await fetch('/api/web/structure', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: text })
        });
        var body = await res.json();
        if (!res.ok) throw new Error(body.message || ('HTTP ' + res.status));
        fill(body.data || {});
        status.textContent = '已填入下方表单，检查后点保存。';
      } catch (error) {
        status.textContent = '整理失败：' + error.message;
      } finally {
        run.disabled = false;
      }
    });

    function fill(data){
      function set(name, value){
        var el = document.querySelector('[name="' + name + '"]');
        if (el && value) el.value = value;
      }
      var b = data.basics || {};
      set('basics_name', b.name);
      set('basics_headline', b.headline);
      set('basics_phone', b.phone);
      set('basics_email', b.email);
      set('basics_location', b.location);
      set('basics_years', b.years);
      set('summary', data.summary);
      if (Array.isArray(data.skills)) set('skills', data.skills.join('、'));
      if (Array.isArray(data.certificates)) set('certificates', data.certificates.join('、'));
      var titleEl = document.querySelector('[name="title"]');
      if (titleEl && !titleEl.value) titleEl.value = [b.name, b.headline].filter(Boolean).join('-') || '我的简历';
      rebuild('experience', data.experience);
      rebuild('projects', data.projects);
      rebuild('education', data.education);
    }
    function rebuild(kind, items){
      if (!Array.isArray(items) || !items.length) return;
      var list = document.getElementById(kind + '-list');
      var tpl = document.getElementById('tpl-' + kind);
      if (!list || !tpl) return;
      list.innerHTML = '';
      items.forEach(function(item){
        var row = tpl.content.firstElementChild.cloneNode(true);
        Array.prototype.forEach.call(row.querySelectorAll('[data-k]'), function(input){
          var key = input.getAttribute('data-k');
          if (key === 'bullets') input.value = (item.bullets || []).join('\\n');
          else if (item[key]) input.value = item[key];
        });
        list.appendChild(row);
        bindRemove(row);
      });
    }
  })();
  </script>
  `, { port, active: '/' });
}

// ---------------------------------------------------------------- 其它页面

function progressPage({ records, port }) {
  const statusText = {
    to_apply: '待投递', preparing: '准备中', applied: '已投递', interviewing: '面试中', interview: '面试中',
    offer: 'Offer', accepted: '已接受', rejected: '未通过', withdrawn: '已撤回', archived: '已归档',
  };
  const rows = records.slice(0, 200).map(record => `<tr>
    <td>${esc(record.companyLabel)}</td>
    <td>${esc(record.titleLabel)}</td>
    <td>${esc(record.cityLabel ?? '')}</td>
    <td>${esc(record.salaryLabel ?? '')}</td>
    <td>${esc(statusText[record.status] ?? record.status)}</td>
    <td class="muted">${esc(String(record.updatedAt ?? '').slice(0, 16).replace('T', ' '))}</td>
  </tr>`).join('');
  return layout('求职记录', `
    <h1>求职记录</h1>
    <p class="muted">自动投递每成功一条，扩展会把岗位、公司、时间和状态写回这里（同一岗位自动去重）。</p>
    <div class="card">
      ${records.length
        ? `<table><thead><tr><th>公司</th><th>岗位</th><th>城市</th><th>薪资</th><th>状态</th><th>更新时间</th></tr></thead><tbody>${rows}</tbody></table>`
        : '<p class="empty">还没有记录。投递成功后会自动出现在这里。</p>'}
    </div>
  `, { port, active: '/job-progress' });
}

function settingsPage({ llm, port, result }) {
  return layout('模型设置', `
    <h1>模型设置</h1>
    <div class="card">
      <h2>当前模式</h2>
      ${llm ? `
        <p>已启用模型：<b>${esc(llm.describe().model)}</b></p>
        <p class="muted">接口：${esc(llm.describe().baseUrl)}（Chat Completions 协议）</p>
        <p class="muted">评分、打招呼语、聊天回复、职位洞察、表单填写都会走这个模型。密钥只保存在后端 .env，不会出现在网页或扩展里。</p>
        <form method="post" action="/dashboard/settings/test-model"><button>测试模型连接</button></form>
        ${result ? `<div class="notice ${result.ok ? '' : 'error'}">${esc(result.message)}</div>` : ''}
      ` : `
        <p>当前使用<b>本地规则</b>：不调用任何模型，评分与打招呼语用关键词和模板生成。</p>
        <p class="muted">在 <code>backen/.env</code> 设置 <code>LLM_PROVIDER=deepseek</code>、<code>LLM_API_KEY</code>、<code>LLM_MODEL=deepseek-chat</code>，重启后端即可。</p>
      `}
    </div>
    <div class="card">
      <h2>额度</h2>
      <p>本地版没有积分、会员、付费墙：所有功能不限次数，直接使用你自己的模型 Key，费用由模型服务商按调用量计。</p>
    </div>
  `, { port, active: '/dashboard/settings' });
}

function pricingPage({ port }) {
  return layout('本地版', `
    <h1>本地版不含任何付费项</h1>
    <div class="card">
      <p>这个后端替代了原插件的云端服务：评分、打招呼、聊天回复、表单填值都不限次数，也没有会员模板限制。</p>
      <p class="muted">原插件里的「积分不足」「开通会员」提示，在本地版不会再出现。</p>
      <p><a href="/">回到简历工作台</a></p>
    </div>
  `, { port });
}

// ---------------------------------------------------------------- AI 结构调整

function localStructure(text) {
  const lines = String(text).split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  const data = emptyResumeData();
  data.basics.email = (text.match(/[\w.+-]+@[\w-]+\.[\w.]+/u) ?? [''])[0];
  data.basics.phone = (text.match(/(?:\+?86[-\s]?)?1[3-9]\d{9}/u) ?? [''])[0];
  data.basics.name = line(lines[0] ?? '', 30);
  data.basics.headline = line(lines[1] ?? '', 60);
  data.summary = lines.slice(2, 6).join(' ');
  const skills = line(text.match(/技能[:：]\s*(.+)/u)?.[1] ?? '', 300);
  data.skills = skills.split(/[、,，\s]+/u).filter(Boolean).slice(0, 20);
  return data;
}

async function structure(ctx, body) {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw Object.assign(new Error('请粘贴简历文本'), { status: 400 });
  if (text.length > 20_000) throw Object.assign(new Error('文本过长（最多 20000 字）'), { status: 400 });
  let data;
  if (ctx.llm) {
    try {
      data = await ctx.llm.completeJson(prompts.structureMessages({ raw: text }), { temperature: 0.1, maxTokens: 2400, purpose: 'structure' });
    } catch {
      data = localStructure(text);
    }
  } else {
    data = localStructure(text);
  }
  json(ctx.res, { data: normalizeResumeData(data) });
}

// ---------------------------------------------------------------- 路由

async function handleWeb(ctx) {
  const { req, res, path, store, llm, port } = ctx;
  const method = req.method;

  if (path === '/api/web/structure') {
    if (method !== 'POST') throw missing('页面不存在');
    await structure(ctx, await readBody(req));
    return true;
  }
  if (path === '/auth/wechat') {
    if (method === 'POST') await readBody(req, 'form', 4096).catch(() => ({}));
    return redirect(res, '/');
  }
  if (path === '/auth/logout' && method === 'POST') return redirect(res, '/');

  if (method !== 'GET' && !(method === 'POST' && /^\/builder\//u.test(path))) {
    throw missing('页面不存在');
  }

  if (path === '/' || path === '/dashboard' || path === '/resumes' || path === '/dashboard/resumes') {
    const resumes = await store.read(state => state.resumes);
    const records = await store.read(state => state.records);
    return sendHtml(res, dashboardPage({ resumes, records, llm, port }));
  }
  if (path === '/job-progress') {
    const records = await store.read(state => state.records);
    return sendHtml(res, progressPage({ records, port }));
  }
  if (path === '/pricing') return sendHtml(res, pricingPage({ port }));
  if (path === '/dashboard/settings') return sendHtml(res, settingsPage({ llm, port }));
  if (path === '/dashboard/settings/test-model' && method === 'POST') {
    let result;
    if (!llm) result = { ok: false, message: '当前是本地规则模式，未启用模型。' };
    else {
      try {
        const reply = await llm.complete([{ role: 'user', content: '只回复两个字：正常' }], { maxTokens: 32, temperature: 0, purpose: 'test' });
        result = { ok: true, message: `连接成功，模型回复：${reply.slice(0, 40)}` };
      } catch (error) {
        result = { ok: false, message: `连接失败：${error.message}` };
      }
    }
    return sendHtml(res, settingsPage({ llm, port, result }));
  }

  const builder = /^\/builder\/([^/]+)$/u.exec(path);
  if (builder) {
    const raw = builder[1] === 'new' ? null : decodeURIComponent(builder[1]);
    if (method === 'GET') {
      const resume = raw ? await store.read(state => state.resumes.find(item => item.id === raw)) : null;
      if (raw && !resume) throw missing('简历不存在');
      const paste = new URL(req.url, 'http://127.0.0.1').searchParams.get('paste') === '1';
      return sendHtml(res, builderPage({ resume, port, paste: paste || !raw }));
    }
    const form = await readBody(req, 'form', 2 * 1024 * 1024);
    let data;
    try {
      data = JSON.parse(form.data || '{}');
    } catch {
      data = {};
    }
    const title = label(form.title, 120) || '未命名简历';
    const saved = await saveResumeFromForm(store, { id: raw, title, data });
    return redirect(res, `/builder/${encodeURIComponent(saved.id)}`);
  }

  const print = /^\/resume\/print\/([^/]+)$/u.exec(path);
  if (print) {
    const id = decodeURIComponent(print[1]);
    const resume = await store.read(state => state.resumes.find(item => item.id === id));
    if (!resume) throw missing('简历不存在');
    return sendHtml(res, renderPrintHtml(resume));
  }

  throw missing('页面不存在');
}

async function saveResumeFromForm(store, { id, title, data }) {
  const normalized = normalizeResumeData(data);
  return store.update(state => {
    const index = id ? state.resumes.findIndex(item => item.id === id) : -1;
    if (id && index === -1) throw missing('简历不存在');
    const time = new Date().toISOString();
    if (index === -1) {
      const item = {
        id: id || randomUUID(),
        title,
        data: normalized,
        text: resumeText({ data: normalized }, 8000),
        createdAt: time,
        updatedAt: time,
      };
      state.resumes.unshift(item);
      return item;
    }
    const item = state.resumes[index];
    item.title = title;
    item.data = normalized;
    item.text = resumeText({ data: normalized }, 8000);
    item.updatedAt = time;
    return item;
  });
}

module.exports = { handleWeb, layout, saveResumeFromForm, sendHtml };
