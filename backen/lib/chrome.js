'use strict';

/**
 * 用本机 Chrome/Edge 的无头模式把简历 HTML 导出成 PDF / PNG。
 * 只在需要「发送简历附件」「生成简历图片」时才会启动浏览器进程，
 * 进程串行执行并带超时，不会常驻。
 */

const { spawn } = require('node:child_process');
const { mkdtemp, rm, stat, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

let cachedPath;
function chromePath() {
  if (cachedPath !== undefined) return cachedPath;
  for (const candidate of CANDIDATES) {
    if (candidate && existsSync(candidate)) {
      cachedPath = candidate;
      return cachedPath;
    }
  }
  cachedPath = null;
  return cachedPath;
}

let chain = Promise.resolve();
function serialize(task) {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

function runChrome(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(chromePath(), args, { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Object.assign(new Error('浏览器导出超时'), { code: 'EXPORT_TIMEOUT' }));
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(Object.assign(new Error(`浏览器导出失败（退出码 ${code}）`), { code: 'EXPORT_FAILED' }));
    });
  });
}

async function withTempHtml(html, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'upcv-export-'));
  try {
    const file = join(dir, 'page.html');
    await writeFile(file, html, 'utf8');
    return await fn({ dir, url: `file:///${file.replace(/\\/g, '/')}` });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureOutput(path) {
  const info = await stat(path).catch(() => null);
  if (!info || info.size < 512) {
    throw Object.assign(new Error('浏览器没有生成有效文件'), { code: 'EXPORT_EMPTY' });
  }
  return path;
}

const BASE_FLAGS = [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--metrics-recording-only',
  '--mute-audio',
  '--no-sandbox',
];

/** HTML → PDF，返回输出文件绝对路径。 */
async function htmlToPdf(html, outPath, { timeoutMs = 60_000 } = {}) {
  return serialize(async () => {
    if (!chromePath()) throw Object.assign(new Error('未找到 Chrome/Edge，请在 .env 设置 CHROME_PATH'), { code: 'CHROME_NOT_FOUND' });
    return withTempHtml(html, async ({ dir, url }) => {
      await runChrome([
        ...BASE_FLAGS,
        `--user-data-dir=${join(dir, 'profile')}`,
        '--virtual-time-budget=4000',
        '--run-all-compositor-stages-before-draw',
        '--no-pdf-header-footer',
        `--print-to-pdf=${outPath}`,
        url,
      ], timeoutMs);
      return ensureOutput(outPath);
    });
  });
}

/** HTML → PNG（简历图片，用于 BOSS 图片消息）。 */
async function htmlToPng(html, outPath, { width = 1000, height = 1414, timeoutMs = 60_000 } = {}) {
  return serialize(async () => {
    if (!chromePath()) throw Object.assign(new Error('未找到 Chrome/Edge，请在 .env 设置 CHROME_PATH'), { code: 'CHROME_NOT_FOUND' });
    return withTempHtml(html, async ({ dir, url }) => {
      await runChrome([
        ...BASE_FLAGS,
        `--user-data-dir=${join(dir, 'profile')}`,
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        `--window-size=${width},${height}`,
        '--virtual-time-budget=4000',
        `--screenshot=${outPath}`,
        url,
      ], timeoutMs);
      return ensureOutput(outPath);
    });
  });
}

async function exportResumeImage(html, outDir) {
  const out = join(outDir, `${randomUUID()}.png`);
  await htmlToPng(html, out, { width: 900, height: 1280 });
  return out;
}

module.exports = { chromePath, exportResumeImage, htmlToPdf, htmlToPng };
