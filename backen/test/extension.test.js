'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, stat } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { prepareExtension } = require('../scripts/prepare-extension.cjs');

const SOURCE = resolve(__dirname, '..', '..', 'zs-jianli');

test('prepare-extension 生成指向本地后端的副本，并保留自动投递内容脚本', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'upcv-ext-'));
  t.after(() => rm(parent, { recursive: true, force: true }).catch(() => {}));
  const output = join(parent, 'frontend-local');

  const result = prepareExtension(SOURCE, output, '8899');
  assert.equal(result.origin, 'http://127.0.0.1:8899');

  const api = await readFile(join(output, 'chunks', 'api-client.js'), 'utf8');
  assert.match(api, /apiBaseUrl:"http:\/\/127\.0\.0\.1:8899\/api"/u);
  assert.match(api, /webBaseUrl:"http:\/\/127\.0\.0\.1:8899"/u);
  assert.doesNotMatch(api, /https:\/\/www\.upcv\.tech\/api/u);

  const worker = await readFile(join(output, 'background.js'), 'utf8');
  assert.match(worker, /"http:\/\/127\.0\.0\.1:8899\/extension\/site-registry\.json"/u);
  assert.doesNotMatch(worker, /oss\.upcv\.tech\/extension\/site-registry\.json/u);

  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.match(manifest.name, /本地/u);
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length >= 5, '保留了 BOSS 内容脚本');
  assert.ok(manifest.content_scripts.some(script => script.js?.includes('boss-capture.js')));
  assert.ok(manifest.host_permissions.includes('*://*/*'));
  assert.ok(manifest.web_accessible_resources?.length > 0);

  for (const name of ['boss-capture.js', 'boss-autopilot-overlay.js', 'popup.html', 'popup.js', 'floating-host.js', 'chunks/boss-autopilot-cart.js']) {
    assert.ok(existsSync(join(output, name)), `缺少 ${name}`);
  }

  const originalApi = await readFile(join(SOURCE, 'chunks', 'api-client.js'), 'utf8');
  assert.match(originalApi, /https:\/\/www\.upcv\.tech\/api/u, '原目录未被修改');
});

test('prepare-extension 拒绝覆盖已存在的目录', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'upcv-ext-'));
  t.after(() => rm(parent, { recursive: true, force: true }).catch(() => {}));
  const output = join(parent, 'frontend-local');
  prepareExtension(SOURCE, output, '8787');
  assert.ok((await stat(output)).isDirectory());
  assert.throws(() => prepareExtension(SOURCE, output, '8787'), /已存在/u);
});

test('prepare-extension 拒绝非法端口', async () => {
  await assert.rejects(async () => prepareExtension(SOURCE, join(tmpdir(), 'nope'), '0'), /端口/u);
  await assert.rejects(async () => prepareExtension(SOURCE, join(tmpdir(), 'nope'), 'abc'), /端口/u);
});
