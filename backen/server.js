'use strict';

/**
 * UP 求职助手 · 本地后端
 *
 * 用 zs-jianli 扩展原本的请求格式，在 127.0.0.1 提供：
 * 简历、求职记录、AI 评分/打招呼/回复/洞察/表单填值、文本助手、简历 PDF/图片导出。
 *
 * 设计取舍：
 * - 只监听回环地址，单用户，默认无登录（扩展直接可用）。
 * - 没有积分与会员：所有接口返回无限额度、终身会员状态。
 * - 模型调用只发生在本地后端 → DeepSeek，密钥不出现在浏览器。
 */

const http = require('node:http');
const { existsSync, statSync, renameSync } = require('node:fs');
const { mkdir, readFile, stat } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { randomUUID } = require('node:crypto');

const {
  HttpError, bad, dataStore, json, label, missing, now, object, readBody, sseHead, sseWrite,
} = require('./lib/core');
const { createLlm } = require('./lib/llm');
const { createLogger, nullLogger } = require('./lib/log');
const { handleAi } = require('./lib/ai');
const { handleRecords } = require('./lib/records');
const { handleWeb } = require('./lib/web');
const { normalizeResumeData, renderPrintHtml, resumeText } = require('./lib/resume');
const { htmlToPdf, htmlToPng } = require('./lib/chrome');

const HOST = '127.0.0.1';

// 后台无窗口运行时 stdout 可能不可写（CreateNoWindow），不要因此让服务崩掉。
process.stdout?.on?.('error', () => {});
process.stderr?.on?.('error', () => {});

const USER = Object.freeze({ id: 'local-user', name: '本地用户', nickname: '本地用户', avatarUrl: null });
const SUBSCRIPTION = Object.freeze({
  isActive: true,
  status: 'active',
  planType: 'lifetime',
  planName: '本地无限版',
  endDate: '2099-12-31T00:00:00.000Z',
});

const HINTS = [
  [/^\/api\/extension\/ai\/boss-job-batch-score$/u, 'ai:score'],
  [/^\/api\/extension\/ai\/boss-job-greeting-batch$/u, 'ai:greeting'],
  [/^\/api\/extension\/ai\/boss-conversation-reply$/u, 'ai:reply'],
  [/^\/api\/extension\/ai\/boss-job-detail-insight(?:\/stream)?$/u, 'ai:insight'],
  [/^\/api\/extension\/ai\/ats-form-fill$/u, 'ai:ats'],
  [/^\/api\/agent-chat\/chat$/u, 'ai:chat'],
  [/^\/api\/resume\/print\//u, 'resume:export'],
  [/^\/api\/resume/u, 'resume'],
  [/^\/api\/extension\/application-records/u, 'records'],
  [/^\/extension\/site-registry\.json$/u, 'registry'],
  [/^\/files\//u, 'export:file'],
  [/^\/healthz$/u, 'health'],
];

function hintOf(path) {
  for (const [pattern, hint] of HINTS) if (pattern.test(path)) return hint;
  return undefined;
}

function createBackend(options = {}) {
  const port = options.port ?? 8787;
  const dataFile = resolve(options.dataFile ?? join(__dirname, 'data', 'workspace.json'));
  const exportDir = resolve(options.exportDir ?? join(__dirname, 'data', 'exports'));
  const store = dataStore(dataFile);
  const log = options.logger ?? nullLogger;
  const llm = options.llm !== undefined ? options.llm : createLlm(options.env ?? process.env, log);

  const server = http.createServer({ requestTimeout: 120_000, headersTimeout: 20_000 }, (req, res) => {
    const startedAt = process.hrtime.bigint();
    const rid = randomUUID().slice(0, 8);
    let finished = false;
    const done = aborted => {
      if (finished) return;
      finished = true;
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      log.request({
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        status: res.statusCode,
        ms,
        origin: req.headers.origin,
        bytes: Number(res.getHeader('Content-Length')) || undefined,
        rid,
        hint: hintOf((req.url ?? '').split('?')[0]),
        aborted,
      });
    };
    res.once('finish', () => done(false));
    res.once('close', () => {
      if (!res.writableFinished) done(true);
    });
    route(req, res, rid).catch(error => fail(req, res, error, log));
  });

  function originAllowed(origin, port) {
    if (!origin) return true;
    const local = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
    if (local.includes(origin)) return true;
    return /^chrome-extension:\/\/[a-p]{32}$/u.test(origin) || origin === 'null';
  }

  function applyCors(req, res, port) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (!originAllowed(origin, port)) return false;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Expose-Headers', 'X-Session-Id, X-Request-ID, X-Diagnostic-Identity');
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    return true;
  }

  async function route(req, res, rid) {
    const actualPort = server.address()?.port ?? port;
    const authority = `${HOST}:${actualPort}`;
    const localOrigin = `http://${authority}`;
    if (req.headers.host && req.headers.host !== authority) {
      throw new HttpError(421, 'INVALID_HOST', `本地后端只接受 ${authority}`);
    }
    if (!req.url?.startsWith('/')) throw new HttpError(400, 'INVALID_URL', '请求地址无效');
    const url = new URL(req.url, localOrigin);
    const path = url.pathname;
    const method = req.method;

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Request-ID', rid);
    res.setHeader('Cache-Control', path.startsWith('/files/') ? 'private, max-age=600' : 'no-store');

    if (!applyCors(req, res, actualPort)) {
      throw new HttpError(403, 'ORIGIN_DENIED', '该来源未获准访问本地后端');
    }
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': [
          'Content-Type', 'X-Client-Platform', 'X-Client-Version', 'X-Diagnostic-Session-ID',
          'X-Operation-ID', 'X-Request-ID', 'X-Local-Token',
        ].join(', '),
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }

    if (path === '/healthz') {
      return json(res, {
        status: 'ok',
        mode: 'local',
        llm: llm ? { enabled: true, model: llm.describe().model } : { enabled: false },
        dataFile,
      });
    }
    if (path === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (path === '/extension/site-registry.json') {
      // 空条目 + 高版本号：扩展会采用内置站点识别库（内置数据始终会合并回来）。
      return json(res, { version: '9999.12.31', entries: [], signature: '' });
    }
    if (path.startsWith('/files/')) return serveExport(req, res, path);

    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    const ctx = { req, res, path, url, store, llm, log, rid, signal: controller.signal, port, user: USER };

    if (!path.startsWith('/api/')) return handleWeb(ctx);
    if (path === '/api/web/structure') {
      if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
      return handleWeb(ctx);
    }

    // 以下都是扩展调用的接口；本地单用户，不做登录校验。
    if (method === 'POST' && (path === '/api/auth/login' || path === '/api/auth/refresh')) {
      await readBody(req).catch(() => ({}));
      return json(res, { ok: true, user: USER });
    }
    if (method === 'POST' && path === '/api/auth/logout') return json(res, { ok: true });
    if (method === 'GET' && path === '/api/user/me') return json(res, USER);
    if (method === 'GET' && path === '/api/credits') {
      return json(res, { balance: 99_999_999, unlimited: true, planType: 'lifetime' });
    }
    if (method === 'GET' && path === '/api/subscription/status') {
      return json(res, { subscription: SUBSCRIPTION });
    }
    const template = /^\/api\/subscription\/check-template\/([^/]+)$/u.exec(path);
    if (method === 'GET' && template) {
      let id;
      try {
        id = decodeURIComponent(template[1]);
      } catch {
        throw bad('模板 ID 无效');
      }
      return json(res, { templateId: id, isPremiumTemplate: false, isAllowed: true });
    }
    if (method === 'POST' && path === '/api/client-diagnostics/events') {
      const body = await readBody(req, 'json', 512 * 1024).catch(() => null);
      const events = Array.isArray(body?.events) ? body.events : [];
      return json(res, {
        acceptedEventIds: events.map(event => event?.eventId).filter(id => typeof id === 'string'),
        rejectedEvents: [],
      }, 202);
    }

    if (path === '/api/resume') {
      if (method === 'GET') {
        const items = await store.read(state => state.resumes.map(summary));
        return json(res, { items });
      }
      if (method === 'POST') {
        const body = await readBody(req);
        const saved = await saveResume(store, body);
        return json(res, saved, 201);
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', '该资源不接受此请求方法');
    }

    const print = /^\/api\/resume\/print\/([^/]+)(\/image)?$/u.exec(path);
    if (method === 'GET' && print) {
      const id = decodePath(print[1]);
      const kind = print[2] ? 'png' : 'pdf';
      const file = await ensureExport(store, id, kind, exportDir, log);
      return json(res, { url: `${localOrigin}/files/${encodeURIComponent(file)}`, kind });
    }

    const resumePath = /^\/api\/resume\/([^/]+)$/u.exec(path);
    if (resumePath) {
      const id = decodePath(resumePath[1]);
      if (method === 'GET') return json(res, await getResume(store, id));
      if (method === 'PUT' || method === 'PATCH') return json(res, await saveResume(store, await readBody(req), id));
      if (method === 'DELETE') {
        await store.update(state => {
          const index = state.resumes.findIndex(item => item.id === id);
          if (index === -1) throw missing('简历不存在');
          state.resumes.splice(index, 1);
        });
        res.writeHead(204);
        return res.end();
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', '该资源不接受此请求方法');
    }

    if (await handleRecords(ctx)) return;
    if (await handleAi(ctx)) return;
    throw missing('本地后端没有该接口');
  }

  async function serveExport(req, res, path) {
    const name = decodePath(path.slice('/files/'.length));
    if (!/^[A-Za-z0-9_-]{1,140}\.(pdf|png)$/u.test(name)) throw bad('文件名无效');
    const file = join(exportDir, name);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) throw missing('文件不存在');
    const type = name.endsWith('.pdf') ? 'application/pdf' : 'image/png';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': info.size,
      'Content-Disposition': `inline; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'private, max-age=600',
    });
    const buffer = await readFile(file);
    res.end(buffer);
  }

  return server;
}

function fail(req, res, error, log) {
  const path = (req?.url ?? '').split('?')[0];
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (res.destroyed) return;
  if (error instanceof HttpError) {
    if (error.status >= 500) log.error('http.error', { path, status: error.status, code: error.code, msg: error.message });
    else if (error.status !== 404) log.warn('http.error', { path, status: error.status, code: error.code, msg: error.message });
    else log.debug('http.404', { path, code: error.code });
    return json(res, { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }, error.status);
  }
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    log.warn('http.error', { path, status, msg: error.message });
    return json(res, { code: 'BAD_REQUEST', message: error.message || '请求无效' }, status);
  }
  log.error('http.500', { path, msg: error?.message, stack: (error?.stack ?? '').split('\n').slice(0, 4).join(' | ') });
  return json(res, { code: 'INTERNAL_ERROR', message: '本地后端处理失败，请查看启动终端日志' }, 500);
}

function decodePath(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw bad('路径编码无效');
  }
}

function summary({ id, title, data, createdAt, updatedAt }) {
  const basics = object(data?.basics) ? data.basics : {};
  return { id, title, name: label(basics.name, 60), updatedAt, createdAt };
}

async function getResume(store, id) {
  const resume = await store.read(state => state.resumes.find(item => item.id === id));
  if (!resume) throw missing('简历不存在');
  return resume;
}

function saveResume(store, body, id) {
  const title = label(body.title, 120);
  if (!title) throw bad('请输入简历标题');
  return store.update(state => {
    const index = id ? state.resumes.findIndex(item => item.id === id) : -1;
    if (id && index === -1) throw missing('简历不存在');
    const previous = index === -1 ? null : state.resumes[index];
    const data = normalizeResumeData(body.data ?? previous?.data ?? {});
    const time = now();
    const item = {
      id: previous?.id ?? randomUUID(),
      title,
      data,
      text: resumeText({ data }, 8000),
      createdAt: previous?.createdAt ?? time,
      updatedAt: time,
    };
    if (index === -1) state.resumes.unshift(item);
    else state.resumes[index] = item;
    if (state.resumes.length > 100) state.resumes.length = 100;
    return item;
  });
}

/** 按简历当前内容生成 PDF/PNG，同一版本只生成一次。 */
async function ensureExport(store, resumeId, kind, exportDir, log) {
  const resume = await getResume(store, resumeId);
  const stamp = Date.parse(resume.updatedAt) || Date.now();
  const safeId = resumeId.replace(/[^A-Za-z0-9_-]/gu, '');
  const name = `${safeId}-${stamp}.${kind}`;
  const file = join(exportDir, name);
  const tag = resumeId.slice(0, 8);
  if (existsSync(file)) {
    log?.debug('resume.export.cached', { kind, resume: tag, file: name });
    return name;
  }
  await mkdir(exportDir, { recursive: true, mode: 0o700 });
  const started = Date.now();
  const html = renderPrintHtml(resume);
  try {
    if (kind === 'pdf') await htmlToPdf(html, file);
    else await htmlToPng(html, file, { width: 900, height: 1280 });
  } catch (error) {
    log?.error('resume.export.fail', { kind, resume: tag, ms: Date.now() - started, msg: error.message });
    throw new HttpError(503, 'EXPORT_UNAVAILABLE', `简历${kind === 'pdf' ? ' PDF' : '图片'}导出失败：${error.message}`);
  }
  const size = await stat(file).then(info => info.size).catch(() => 0);
  log?.info('resume.export', { kind, resume: tag, ms: Date.now() - started, kb: Math.round(size / 1024) });
  return name;
}

if (require.main === module) {
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是 1–65535 的整数');
  const logFile = process.env.LOG_FILE ? resolve(process.env.LOG_FILE) : null;
  if (logFile) {
    try {
      const info = statSync(logFile);
      if (info.size > 5 * 1024 * 1024) renameSync(logFile, `${logFile}.1`);
    } catch {
      /* 文件不存在或没权限，忽略 */
    }
  }
  const logger = createLogger({
    level: process.env.LOG_LEVEL ?? 'info',
    file: logFile,
  });
  let server;
  try {
    server = createBackend({
      port,
      dataFile: process.env.DATA_FILE,
      exportDir: process.env.EXPORT_DIR,
      env: process.env,
      logger,
    });
  } catch (error) {
    logger.error('server.start.fail', { msg: error.message });
    process.exit(1);
  }
  server.once('error', error => {
    logger.error('server.listen.fail', { port, msg: error.code === 'EADDRINUSE' ? '端口已被占用' : error.message });
    process.exitCode = 1;
  });
  server.listen(port, HOST, () => {
    const model = (() => {
      try {
        const llm = createLlm(process.env, logger);
        return llm ? `${llm.describe().model} @ ${llm.describe().baseUrl}` : 'local_rules';
      } catch (error) {
        return `配置有误：${error.message}`;
      }
    })();
    logger.info('server.started', {
      url: `http://${HOST}:${port}`,
      port,
      logLevel: logger.level,
      logFile: logger.file ?? '',
      dataFile: join(__dirname, 'data', 'workspace.json'),
      model,
    });
    console.log('┌──────────────────────────────────────────────');
    console.log(`│ 本地后端：   http://${HOST}:${port}`);
    console.log(`│ 简历工作台： http://${HOST}:${port}/`);
    console.log(`│ 健康检查：   http://${HOST}:${port}/healthz`);
    console.log(`│ 数据文件：   ${join(__dirname, 'data', 'workspace.json')}`);
    console.log(`│ 日志级别：   ${logger.level}${logger.file ? `（同时写入 ${logger.file}）` : ''}`);
    console.log(`│ 模型：       ${model}`);
    console.log('└──────────────────────────────────────────────');
    console.log('');
  });
}

module.exports = { createBackend };
