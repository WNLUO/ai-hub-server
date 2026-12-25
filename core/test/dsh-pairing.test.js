'use strict';

// 2026-12-12：验证桌面端只做配对装配——env 先于插件模块加载、包内七个模块都取到、
// 换码换票一次落盘、凭据按 keyId 查库、deps 不覆盖注册函数、局域网桥只放行手机路径。
// 假包只放七个 stub；每个用例的临时目录自己删，不整目录清。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  prepareDataDir,
  loadRuntime,
  createInvite,
  rotatePairingFor,
  getHistoryKeyFor,
  guardedExtras,
  buildMobileDeps,
  createLanBridge,
} = require('../src/dsh-pairing.js');

const ORIGINAL_ENV = {
  DSH_HOME: process.env.DSH_HOME,
  DEVICE_CREDENTIALS_FILE: process.env.DEVICE_CREDENTIALS_FILE,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function stubRotate(state) {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const home = process.env.DSH_HOME;
  const callsFile = path.join(home, 'calls.json');
  let calls = {};
  try { calls = JSON.parse(fs.readFileSync(callsFile, 'utf8')); } catch {}
  calls.rotatePairing = (calls.rotatePairing || 0) + 1;
  fs.writeFileSync(callsFile, JSON.stringify(calls));
  state.pairingCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  state.pairingTicket = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(home, 'relay.json'), JSON.stringify(state));
  return { pairingCode: state.pairingCode, pairingTicket: state.pairingTicket };
}

function stubEnsureHistoryKey(state) {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const home = process.env.DSH_HOME;
  const callsFile = path.join(home, 'calls.json');
  let calls = {};
  try { calls = JSON.parse(fs.readFileSync(callsFile, 'utf8')); } catch {}
  calls.ensureHistoryKey = (calls.ensureHistoryKey || 0) + 1;
  fs.writeFileSync(callsFile, JSON.stringify(calls));
  if (!state.historyKey) state.historyKey = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(home, 'relay.json'), JSON.stringify(state));
  return state.historyKey;
}

function stubFindByKeyId(instanceId, keyId) {
  if (instanceId !== 'inst-1' || keyId !== 'key-1') return null;
  return { keyId: 'key-1', deviceId: 'phone-1', permissions: ['view'] };
}

function stubPairingPayload(state, lanPort) {
  const crypto = require('node:crypto');
  const code = /^\d{6}$/.test(String(state.pairingCode || ''))
    ? String(state.pairingCode)
    : String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const ticket = typeof state.pairingTicket === 'string' && state.pairingTicket.length === 43
    ? state.pairingTicket
    : crypto.randomBytes(32).toString('base64url');
  const port = Number.isInteger(lanPort) ? lanPort : state.lanPort;
  return {
    payload: {
      type: 'dsh-pair',
      version: 1,
      name: state.name || 'desktop',
      instanceId: state.instanceId,
      code,
      proto: 2,
      ticket,
      relayUrl: state.relayUrl || '',
      lanUrls: state.lanEnabled && port > 0 ? [`http://192.168.1.9:${port}`] : [],
      ipv6Candidates: [],
    },
  };
}

function stubPairingText(payload) {
  return 'dshpair://v1?data=' + encodeURIComponent(JSON.stringify(payload));
}

function stubPairingHasAddress(payload) {
  return Boolean(payload
    && (payload.relayUrl || (Array.isArray(payload.lanUrls) && payload.lanUrls.length > 0)));
}

function stubEvaluate(value) {
  return { approved: value !== 'deny', policy: value === 'deny' ? 'deny' : 'code' };
}

function stubHostPlatform() {
  return { platform: process.platform };
}

function stubReadRawBody() {
  return Buffer.from('raw');
}

function stubResolvePermission() {
  return 'view';
}

function stubHasPermission(record, permission) {
  return Boolean(record && Array.isArray(record.permissions) && record.permissions.includes(permission));
}

function stubLanCandidates(port) {
  return [{ url: `http://192.168.1.9:${port}`, address: '192.168.1.9' }];
}

function stubIpv6Candidates(port) {
  return [{ url: `http://[240e::1]:${port}`, address: '240e::1' }];
}

/** 装一个只有七个 stub 的假包；env 由用例在 loadRuntime 之前调 prepareDataDir 设置。 */
function makeFakePackage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-pairing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, body) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  };
  write('lib/relay/core.js', `'use strict';
exports.rotatePairing = ${stubRotate.toString()};
exports.ensureHistoryKey = ${stubEnsureHistoryKey.toString()};
`);
  write('lib/relay/pairing-payload.cjs', `'use strict';
exports.pairingPayload = ${stubPairingPayload.toString()};
exports.pairingText = ${stubPairingText.toString()};
exports.pairingHasAddress = ${stubPairingHasAddress.toString()};
`);
  write('lib/relay/pairing-policy.js', `'use strict';
exports.evaluate = ${stubEvaluate.toString()};
exports.hostPlatform = ${stubHostPlatform.toString()};
`);
  write('dsh-mobile-credentials/lib/credentials.js', `'use strict';
exports.loadedEnv = { dshHome: process.env.DSH_HOME, credentialsFile: process.env.DEVICE_CREDENTIALS_FILE };
exports.findByKeyId = ${stubFindByKeyId.toString()};
exports.setReadOnly = () => { throw new Error('测试不允许调用 setReadOnly'); };
`);
  write('lib/shared/e2ee-request.js', `'use strict';
exports.readRawBody = ${stubReadRawBody.toString()};
exports.readRawBody.__marker = 'e2ee';
`);
  write('lib/mobile/permissions.js', `'use strict';
exports.resolvePermission = ${stubResolvePermission.toString()};
exports.hasPermission = ${stubHasPermission.toString()};
exports.resolvePermission.__marker = 'permissions';
exports.hasPermission.__marker = 'permissions';
`);
  write('lib/relay/lan-network.cjs', `'use strict';
exports.lanCandidates = ${stubLanCandidates.toString()};
exports.ipv6Candidates = ${stubIpv6Candidates.toString()};
`);
  return dir;
}

test('prepareDataDir 在加载插件模块前把 env 指到桌面自己的目录', (t) => {
  t.after(restoreEnv);
  const dir = makeFakePackage(t);
  const home = path.resolve(dir);
  const file = path.join(home, 'relay-device-credentials.json');

  assert.equal(prepareDataDir(dir), dir);
  assert.equal(process.env.DSH_HOME, home);
  assert.equal(process.env.DEVICE_CREDENTIALS_FILE, file);
  assert.notEqual(process.env.DSH_HOME, path.join(os.homedir(), '.dsh'));

  const runtime = loadRuntime({ dir });
  assert.deepEqual(runtime.credentials.loadedEnv, { dshHome: home, credentialsFile: file });
});

test('loadRuntime 取到函数，缺文件时明确报错', (t) => {
  t.after(restoreEnv);
  const dir = makeFakePackage(t);
  prepareDataDir(dir);
  const runtime = loadRuntime({ dir });

  assert.equal(typeof runtime.core.rotatePairing, 'function');
  assert.equal(typeof runtime.core.ensureHistoryKey, 'function');
  assert.equal(typeof runtime.credentials.findByKeyId, 'function');
  assert.equal(typeof runtime.pairingApproval.evaluate, 'function');
  for (const name of ['lanCandidates', 'ipv6Candidates', 'createInvite', 'rotatePairingFor',
    'getHistoryKeyFor', 'guardedExtras']) {
    assert.equal(typeof runtime[name], 'function', name);
  }
  assert.throws(
    () => loadRuntime({ dir: path.join(dir, 'missing') }),
    (err) => err.message.includes('lib/relay/core.js') && err.message.includes('缺少模块'),
  );
});

test('createInvite 文本形状、proto 与 hasAddress', (t) => {
  t.after(restoreEnv);
  const dir = makeFakePackage(t);
  prepareDataDir(dir);
  const runtime = loadRuntime({ dir });
  const state = {
    instanceId: 'inst-1',
    name: 'desktop',
    pairingCode: '123456',
    pairingTicket: crypto.randomBytes(32).toString('base64url'),
    relayUrl: '',
    lanEnabled: true,
    lanPort: 51887,
  };

  const pairingPayload = require(path.join(dir, 'lib/relay/pairing-payload.cjs'));
  const invite = createInvite(state, state.lanPort, { pairingPayload });
  const bound = runtime.createInvite(state, state.lanPort);
  assert.deepEqual(bound, invite);

  assert.ok(bound.text.startsWith('dshpair://v1?data='));
  assert.deepEqual(JSON.parse(decodeURIComponent(bound.text.slice('dshpair://v1?data='.length))), bound.payload);
  assert.equal(bound.payload.proto, 2);
  assert.match(bound.payload.code, /^\d{6}$/);
  assert.match(bound.payload.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(bound.payload.ticket, 'base64url').length, 32);
  assert.equal(bound.hasAddress, true);

  const noAddress = runtime.createInvite({ ...state, lanEnabled: false, relayUrl: '' }, 0);
  assert.equal(noAddress.hasAddress, false);
});

test('rotatePairingFor 一次换码 + 换票据并落盘', (t) => {
  t.after(restoreEnv);
  const dir = makeFakePackage(t);
  prepareDataDir(dir);
  const runtime = loadRuntime({ dir });
  const state = {
    instanceId: 'inst-1',
    pairingCode: '000000',
    pairingTicket: 'A'.repeat(43),
    relayUrls: [],
    relayUrl: '',
  };

  const result = rotatePairingFor(state, { core: runtime.core });
  assert.equal(result.pairingCode, state.pairingCode);
  assert.equal(result.pairingTicket, state.pairingTicket);
  assert.notEqual(state.pairingCode, '000000');
  assert.notEqual(state.pairingTicket, 'A'.repeat(43));
  assert.match(state.pairingCode, /^\d{6}$/);
  assert.equal(Buffer.from(state.pairingTicket, 'base64url').length, 32);

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'relay.json'), 'utf8'));
  assert.equal(saved.pairingCode, state.pairingCode);
  assert.equal(saved.pairingTicket, state.pairingTicket);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'calls.json'), 'utf8')), { rotatePairing: 1 });
});

test('getHistoryKeyFor 落盘且每次拿同一把', (t) => {
  t.after(restoreEnv);
  const dir = makeFakePackage(t);
  prepareDataDir(dir);
  const runtime = loadRuntime({ dir });
  const state = { instanceId: 'inst-1' };

  const key = getHistoryKeyFor(state, { core: runtime.core });
  assert.equal(runtime.getHistoryKeyFor(state), key);
  assert.equal(key.length, 43);
  assert.equal(Buffer.from(key, 'base64url').length, 32);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'relay.json'), 'utf8')).historyKey, key);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'calls.json'), 'utf8')).ensureHistoryKey, 2);
});

test('guardedExtras.keyFor 走凭据库，读写钩子是包里的实现', (t) => {
  t.after(restoreEnv);
  const dir = makeFakePackage(t);
  prepareDataDir(dir);
  const runtime = loadRuntime({ dir });
  const state = { instanceId: 'inst-1' };

  const extras = guardedExtras(runtime, state);
  const bound = runtime.guardedExtras(state);
  const integrator = runtime.guardedExtras(runtime, state, runtime.credentials);
  assert.equal(integrator.envelope.readBody, bound.envelope.readBody);
  assert.equal(integrator.envelope.keyFor('key-1').deviceId, 'phone-1');
  assert.equal(bound.envelope.readBody, extras.envelope.readBody);
  assert.equal(bound.envelope.readBody.__marker, 'e2ee');
  assert.equal(bound.permission.resolve, extras.permission.resolve);
  assert.equal(bound.permission.has, extras.permission.has);
  assert.equal(bound.permission.resolve.__marker, 'permissions');

  assert.equal(bound.envelope.keyFor('key-1').deviceId, 'phone-1');
  assert.equal(bound.envelope.keyFor('unknown'), null);
  assert.equal(bound.permission.has(bound.envelope.keyFor('key-1'), 'view'), true);
  assert.equal(bound.permission.resolve('/api/mobile/v1/status', 'GET'), 'view');
});

test('buildMobileDeps 不覆盖已有 registerRoute / guarded，补齐配对依赖', (t) => {
  t.after(restoreEnv);
  const dir = makeFakePackage(t);
  prepareDataDir(dir);
  const runtime = loadRuntime({ dir });
  const state = { instanceId: 'inst-1', lanPort: 51887, pairingCode: '111111', pairingTicket: 'B'.repeat(43) };
  const registerRoute = () => {};
  const registerUpgradeRoute = () => {};
  const guarded = () => {};
  const base = { registerRoute, registerUpgradeRoute, guarded, extra: 'keep' };

  const deps = buildMobileDeps(base, runtime, state);
  assert.equal(deps.registerRoute, registerRoute);
  assert.equal(deps.registerUpgradeRoute, registerUpgradeRoute);
  assert.equal(deps.guarded, guarded);
  assert.equal(deps.extra, 'keep');
  assert.equal(deps.state, state);
  assert.equal(deps.core, runtime.core);
  assert.equal(deps.pairingApproval, runtime.pairingApproval);
  assert.equal(deps.credentials, runtime.credentials);
  assert.equal(deps.lanCandidates(99)[0].url, 'http://192.168.1.9:99');
  assert.equal(deps.safeIpv6Candidates(99)[0].url, 'http://[240e::1]:99');
  assert.equal(deps.lanPortInUse(), 51887);
  assert.equal(deps.rotatePairing().pairingCode, state.pairingCode);
  assert.equal(deps.getHistoryKey(), state.historyKey);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'calls.json'), 'utf8')), {
    rotatePairing: 1,
    ensureHistoryKey: 1,
  });

  // 生成层现在的调用形状：pairing.buildMobileDeps(deps, pairing, pairing.state)。
  runtime.state = state;
  const viaRuntime = runtime.buildMobileDeps(base, runtime, runtime.state);
  assert.equal(viaRuntime.registerRoute, registerRoute);
  assert.equal(viaRuntime.guarded, guarded);
  assert.equal(viaRuntime.state, state);
  assert.equal(typeof viaRuntime.rotatePairing, 'function');
});

test('createLanBridge 只放行手机路径并拿到真实端口', async (t) => {
  const seen = [];
  const bridge = createLanBridge({
    handler: (req, res) => {
      seen.push(String(req.url || '').split('?')[0]);
      res.statusCode = 200;
      res.end('handled');
    },
  });
  t.after(async () => { await bridge.close(); });

  const port = await bridge.listen();
  assert.ok(port > 0);
  assert.equal(bridge.server.address().port, port);
  assert.equal(bridge.port, port);
  const base = `http://127.0.0.1:${port}`;

  const status = await fetch(`${base}/api/mobile/v1/status`);
  assert.equal(status.status, 200);
  assert.equal(await status.text(), 'handled');
  const pair = await fetch(`${base}/__lan_pair`, { method: 'POST' });
  assert.equal(pair.status, 200);

  for (const pathname of ['/api/relay/config', '/dsh-market/api/v1/x', '/api/mobile/v2/status', '/']) {
    const denied = await fetch(base + pathname);
    assert.equal(denied.status, 404, pathname);
  }
  assert.deepEqual(seen, ['/api/mobile/v1/status', '/__lan_pair']);
});
