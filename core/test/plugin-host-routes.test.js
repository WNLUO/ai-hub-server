'use strict';

// 2026-12-26：插件宿主不只接 /api/relay/*：高级设置里从面板复制过来的 /api/cloudflare/*
// 等插件路由也要能落到插件；移动 API 仍由当前一代的适配层处理。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPluginHost } = require('../src/plugin-host.js');

test('插件宿主转发非移动的插件路由，移动 API 留给换代适配层', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-host-routes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-host-routes-probe',
    version: '0.0.0',
    type: 'module',
  }));
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), [
    'export const name = "dsh-host-routes-probe";',
    'export function apply(ctx) {',
    '  const respond = (_req, res, body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };',
    '  ctx.webServer.register({ path: "/api/cloudflare/probe", auth: "local", handler: (req, res) => respond(req, res, { ok: true, route: "cloudflare" }) });',
    '  ctx.webServer.register({ path: "/api/mobile/v1/probe", auth: "local", handler: (req, res) => respond(req, res, { ok: true, route: "mobile" }) });',
    '}',
  ].join('\n'));

  const pluginDir = path.dirname(require.resolve('dsh-mobile-plugin/package.json'));
  const cordisDir = path.dirname(require.resolve('@deepseek-ai/cordis/package.json', { paths: [pluginDir] }));
  fs.mkdirSync(path.join(dir, 'node_modules', '@deepseek-ai'), { recursive: true });
  fs.symlinkSync(cordisDir, path.join(dir, 'node_modules', '@deepseek-ai', 'cordis'), 'dir');

  const host = createPluginHost({
    packageDir: dir,
    server: {},
    logger: { log() {}, error() {}, warn() {} },
  });
  const state = await host.start();
  assert.equal(state.state, 'ready', state.error || '');

  function request(url) {
    let status = 0;
    let body = '';
    const res = {
      writeHead(code) { status = code; },
      end(text) { body = String(text || ''); },
    };
    const handled = host.handle({ url, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res);
    return { handled, status, body };
  }

  const cloudflare = request('/api/cloudflare/probe');
  assert.equal(cloudflare.handled, true);
  assert.equal(cloudflare.status, 200);
  assert.deepEqual(JSON.parse(cloudflare.body), { ok: true, route: 'cloudflare' });

  const mobile = request('/api/mobile/v1/probe');
  assert.equal(mobile.handled, false);
  await host.dispose();
});
