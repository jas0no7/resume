'use strict';

/**
 * 从 zs-jianli/ 生成一份「指向本地后端」的扩展副本。
 *
 * 只改 3 个地方：
 *   1. chunks/api-client.js 里的 apiBaseUrl / webBaseUrl → http://127.0.0.1:PORT
 *   2. background.js 里的远端站点识别库地址 → http://127.0.0.1:PORT/extension/site-registry.json
 *   3. manifest.json 的名称
 * 其余（BOSS 内容脚本、自动投递、悬浮球、弹窗 UI）保持原样，所以自动筛选/投递能力都在。
 *
 * 用法：
 *   node scripts/prepare-extension.cjs [端口] [输出目录]
 */

const fs = require('node:fs');
const path = require('node:path');

const FILES = [
  '_locales', 'icons', 'styles', 'chunks',
  'action-popover.html', 'action-popover.js', 'background.js', 'boss-autopilot-overlay.js',
  'boss-capture.js', 'boss-company-dom-probe-content.js', 'boss-conversation-content.js',
  'boss-current-job-content.js', 'boss-list-score-content.js', 'content.js',
  'diagnostics-content.js', 'diagnostics.html', 'floating-host.js', 'manifest.json',
  'popup.html', 'popup.js', 'send-diagnostic-page.js',
];

function replaceOnce(source, from, to, file) {
  const index = source.indexOf(from);
  if (index < 0 || source.indexOf(from, index + from.length) >= 0) {
    throw new Error(`${file} 中的目标字符串不存在或出现多次，插件版本可能已变化：${from.slice(0, 80)}`);
  }
  return source.slice(0, index) + to + source.slice(index + from.length);
}

function prepareExtension(sourceDir, outputDir, port = '8787') {
  const numeric = Number(port);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) throw new RangeError('端口必须是 1–65535 的整数');
  const origin = `http://127.0.0.1:${numeric}`;

  const manifestPath = path.join(sourceDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.manifest_version !== 3) throw new Error('只支持 Manifest V3 扩展');

  const apiFile = 'chunks/api-client.js';
  const apiSource = replaceOnce(
    fs.readFileSync(path.join(sourceDir, apiFile), 'utf8'),
    '{apiBaseUrl:"https://www.upcv.tech/api",daemonEnabled:"false",webBaseUrl:"https://www.upcv.tech"}',
    `{apiBaseUrl:"${origin}/api",daemonEnabled:"false",webBaseUrl:"${origin}"}`,
    apiFile,
  );

  const workerFile = 'background.js';
  const workerSource = replaceOnce(
    fs.readFileSync(path.join(sourceDir, workerFile), 'utf8'),
    '"https://oss.upcv.tech/extension/site-registry.json"',
    `"${origin}/extension/site-registry.json"`,
    workerFile,
  );

  manifest.name = 'UP 求职助手（本地 AI）';
  manifest.short_name = 'UP 本地版';
  if (manifest.action) manifest.action.default_title = manifest.name;
  manifest.host_permissions = Array.from(new Set([...(manifest.host_permissions ?? []), '*://*/*']));

  try {
    fs.mkdirSync(outputDir);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`输出目录已存在：${outputDir}\n请先删除或移走旧副本再生成`);
    throw error;
  }

  for (const name of FILES) {
    const from = path.join(sourceDir, name);
    if (!fs.existsSync(from)) throw new Error(`缺少文件：${from}`);
    fs.cpSync(from, path.join(outputDir, name), { recursive: true });
  }
  fs.writeFileSync(path.join(outputDir, apiFile), apiSource);
  fs.writeFileSync(path.join(outputDir, workerFile), workerSource);
  fs.writeFileSync(path.join(outputDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { origin, outputDir };
}

if (require.main === module) {
  const port = process.argv[2] ?? '8787';
  const output = path.resolve(process.argv[3] ?? path.join(__dirname, '..', 'frontend-local'));
  const source = path.resolve(__dirname, '..', '..', 'zs-jianli');
  try {
    const result = prepareExtension(source, output, port);
    console.log(`已生成扩展副本：${result.outputDir}`);
    console.log(`后端地址：${result.origin}`);
    console.log('下一步：Chrome → chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选择上面的目录');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { prepareExtension };
