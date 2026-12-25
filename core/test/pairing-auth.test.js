'use strict';

// 2026-12-12：验证桌面端把移动接口守卫接到插件包的设备凭据校验上，
// 而不是开发期那种「一律放行」。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { create } = require('../src/dsh-generation.js');

/** 装一个最小假包：守卫与凭据校验都是包里的模块，桌面端只负责接线。 */
function makePackage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pairing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lib', 'mobile'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fake-dsh-plugin', version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'lib', 'routes', 'mobile-api.js'), `
    exports.registerMobileRoutes = (deps) => {
      deps.registerRoute({ kind: 'exact', path: '/api/mobile/v1/status', handler: deps.guarded(async (ctx, req, res) => {
        res.end('ok');
      }) });
    };
  `);
  fs.writeFileSync(path.join(dir, 'lib', 'mobile', 'guarded.js'), `
    exports.createGuarded = (ctx, authorized) => (handler) => async (req, res) => {
      const outcome = authorized(req);
      if (outcome !== true && !(outcome && typeof outcome === 'object' && outcome.ok === true)) {
        res.end(JSON.stringify({ ok: false, error: { code: outcome && outcome.reason || 'unauthorized' } }));
        return;
      }
      return handler(ctx, req, res);
    };
  `);
  fs.writeFileSync(path.join(dir, 'lib', 'mobile', 'auth.js'), `
    exports.authOutcome = (req) => (req.headers['x-test-credential'] === 'valid'
      ? { ok: true, record: { deviceId: 'phone-1' } }
      : { ok: false, reason: 'credential-unknown' });
  `);
  return dir;
}

function response() {
  return {
    body: '',
    end(chunk) { this.body += String(chunk); },
  };
}

test('移动接口必须过包里的设备凭据校验，未配对一律拒绝', async (t) => {
  const dir = makePackage(t);
  const routes = new Map();
  const shell = {
    services: {},
    registerGenerationRoute: (id, route) => routes.set(route.path, route),
  };
  const pkg = { name: 'fake-dsh-plugin', version: '1.0.0' };
  const generation = await create({ dir, pkg, shell, id: 'gen-1' });

  const handler = routes.get('/api/mobile/v1/status').handler;
  assert.equal(typeof handler, 'function');

  const denied = response();
  await handler({ method: 'POST', url: '/api/mobile/v1/status', headers: {} }, denied);
  assert.deepEqual(JSON.parse(denied.body), { ok: false, error: { code: 'credential-unknown' } });

  const allowed = response();
  await handler({
    method: 'POST',
    url: '/api/mobile/v1/status',
    headers: { 'x-test-credential': 'valid' },
  }, allowed);
  assert.equal(allowed.body, 'ok');

  assert.equal((await generation.health()).ok, true);
  await generation.dispose();
});
