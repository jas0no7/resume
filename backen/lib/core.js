'use strict';

/**
 * 基础工具：HTTP 错误、JSON 读写、SSE、工作区存储。
 * 该后端跑在本机 127.0.0.1，只服务本机的扩展与网页工作台。
 */

const { mkdir, readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { dirname } = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const now = () => new Date().toISOString();
const bad = (message, code = 'INVALID_INPUT') => new HttpError(400, code, message);
const missing = (message = '记录不存在') => new HttpError(404, 'NOT_FOUND', message);
const unauthenticated = () => new HttpError(401, 'AUTH_REQUIRED', '请先登录');
const token = (bytes = 24) => randomBytes(bytes).toString('base64url');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 单行化：去掉控制字符，折叠空白，截断。用于所有进入提示词/上游的文本。 */
function line(value, max = 400) {
  if (typeof value !== 'string') return '';
  let text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (Array.from(text).length > max) text = Array.from(text).slice(0, max).join('');
  return text;
}

/** 多行文本：保留换行，去掉控制字符，限制长度。 */
function block(value, max = 6000) {
  if (typeof value !== 'string') return '';
  let text = value.replace(/\r\n?/gu, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/gu, ' ').trim();
  if (Array.from(text).length > max) text = Array.from(text).slice(0, max).join('');
  return text;
}

// ---------------------------------------------------------------- 工作区存储

function emptyState() {
  return { version: 1, resumes: [], records: [], chats: [] };
}

async function load(path) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return emptyState();
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    throw new Error('本地数据文件不是有效 JSON，请先备份后修复');
  }
  if (!object(state) || state.version !== 1) throw new Error('本地数据文件的版本无效');
  const base = emptyState();
  for (const key of ['resumes', 'records', 'chats']) {
    if (!Array.isArray(state[key])) state[key] = base[key];
  }
  return state;
}

/** 串行写入 + 原子替换的 JSON 存储。读取拿到的是深拷贝，避免外部改到缓存。 */
function dataStore(path) {
  let pending = Promise.resolve();
  let state;
  async function getState() {
    return (state ??= await load(path));
  }
  return {
    path,
    async read(select) {
      await pending;
      return select(await getState());
    },
    update(mutate) {
      const operation = pending.then(async () => {
        const copy = structuredClone(await getState());
        const result = mutate(copy);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const temp = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temp, `${JSON.stringify(copy, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
          await rename(temp, path);
        } finally {
          await unlink(temp).catch(() => {});
        }
        state = copy;
        return result;
      });
      pending = operation.catch(() => {});
      return operation;
    },
  };
}

// ---------------------------------------------------------------- HTTP 工具

async function readBody(req, format = 'json', limit = 2 * 1024 * 1024) {
  const type = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  const expected = format === 'form' ? 'application/x-www-form-urlencoded'
    : format === 'text' ? null : 'application/json';
  if (format !== 'text' && type !== expected) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', `请求类型应为 ${expected}`);
  }
  const tooLarge = () => new HttpError(413, 'BODY_TOO_LARGE', '请求数据过大');
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw tooLarge();
  }
  let size = 0;
  const parts = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw tooLarge();
    }
    parts.push(chunk);
  }
  const data = Buffer.concat(parts).toString('utf8');
  if (format === 'form') return Object.fromEntries(new URLSearchParams(data));
  if (format === 'text') return data;
  if (!data.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw bad('JSON 格式无效');
  }
  if (!object(parsed)) throw bad('请求体必须是 JSON 对象');
  return parsed;
}

function json(res, value, status = 200) {
  if (res.headersSent) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sseHead(res, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...headers,
  });
}

function sseWrite(res, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
}

function sseEnd(res) {
  if (res.writableEnded || res.destroyed) return;
  res.end('data: [DONE]\n\n');
}

function sse(res, events, headers = {}) {
  sseHead(res, headers);
  for (const event of events) sseWrite(res, event);
  sseEnd(res);
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function page(res, title, content, status = 200) {
  const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{font:15px/1.65 system-ui,-apple-system,"Microsoft YaHei",sans-serif;margin:0;color:#17202f;background:#f5f7fb}
header{background:#fff;border-bottom:1px solid #e3e8f2;padding:14px 24px;display:flex;gap:18px;align-items:center;flex-wrap:wrap}
header b{font-size:16px}
header nav a{color:#2b52c8;text-decoration:none;margin-right:14px}
header nav a:hover{text-decoration:underline}
main{max-width:960px;margin:26px auto 80px;padding:0 22px}
.card{background:#fff;border:1px solid #e3e8f2;border-radius:14px;padding:20px 22px;margin-bottom:18px;box-shadow:0 1px 2px rgba(20,35,70,.04)}
h1{font-size:21px;margin:0 0 14px}
h2{font-size:16px;margin:0 0 12px}
a{color:#2b52c8}
label{display:block;margin:10px 0 4px;font-weight:600;font-size:13px;color:#3a4661}
input,textarea,select{font:inherit;width:100%;padding:8px 10px;border:1px solid #cdd6e6;border-radius:8px;background:#fff}
textarea{min-height:90px;resize:vertical}
button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #2b52c8;background:#2b52c8;color:#fff;cursor:pointer}
button.ghost{background:#fff;color:#2b52c8}
button:disabled{opacity:.55;cursor:not-allowed}
.row{display:flex;gap:12px;flex-wrap:wrap}
.row>div{flex:1 1 220px}
.muted{color:#6b7893;font-size:13px}
.notice{border-left:3px solid #2b52c8;background:#eef3ff;padding:10px 14px;border-radius:8px;margin:12px 0}
.error{border-left-color:#c33b51;background:#fdeef1}
ul{padding-left:20px}
li{margin:4px 0}
.repeat{border:1px dashed #d6deec;border-radius:10px;padding:12px;margin:10px 0}
.repeat .head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.tag{display:inline-block;background:#eef3ff;color:#2b52c8;border-radius:20px;padding:1px 10px;font-size:12px;margin-right:6px}
@media print{body{background:#fff}header,.no-print{display:none}main{max-width:none;margin:0;padding:0}.card{border:0;box-shadow:none;padding:0}}
</style><main>${content}</main></html>`;
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

module.exports = {
  HttpError, bad, block, dataStore, emptyState, escape, json, label, line, missing,
  now, object, page, readBody, sleep, sse, sseEnd, sseHead, sseWrite, token, unauthenticated,
};
