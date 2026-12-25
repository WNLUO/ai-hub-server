'use strict';

// 2026-12-13：总控订阅腿的定向测试。连接、时钟、插件包全是假体；封面按历史 blob 的
// AES-256-GCM 信封自封自解，绝不连总控、不起服务、不碰设备。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createDirectorySubscription, decodeDirectoryPayload, directoryWsUrl, WATCH_FRAME,
} = require('../src/directory-subscription.js');
const {
  prepareDataDir, loadRuntime, createInvite, buildMobileDeps,
} = require('../src/dsh-pairing.js');

const INSTANCE = 'inst-remote-1';
const HISTORY_KEY = crypto.randomBytes(32).toString('base64url');
const DIRECTORY_TOKEN = 'dir-read-token-SECRET';
const DIRECTORY_BASE = 'https://directory.example.com/findme';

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

function sealControl(plain, instanceId = INSTANCE, hk = HISTORY_KEY) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(hk, 'base64url'), nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(`dsh-history-v1|control|${instanceId}`));
  const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plain))), cipher.final()]);
  return JSON.stringify({
    v: 1,
    z: 0,
    n: nonce.toString('base64url'),
    c: Buffer.concat([body, cipher.getAuthTag()]).toString('base64url'),
  });
}

function routeFixture() {
  return {
    addresses: [
      { kind: 'relay', url: 'wss://relay.example.com/tunnel' },
      { kind: 'lan', url: 'http://192.168.1.20:18787' },
      { kind: 'direct', url: 'https://direct.example.com' },
      { kind: 'cf', url: 'https://quick.example.com' },
      { kind: 'ipv6', url: 'http://[240e::20]:18787' },
      { kind: 'tcp', url: 'tcp.example.com:9000' },
      { kind: 'custom', url: 'https://provider.example.com', name: 'ZeroNews', transport: 'http' },
      { kind: 'custom', url: 'frp.example.com:7000', name: 'FRP', transport: 'tcp' },
      { kind: 'unknown-kind', url: 'http://tail.example.com' },
    ],
    meta: { connectedRelay: 'https://relay.example.com/', relayConnected: true, at: 123456 },
  };
}

function fakeSocket() {
  const listeners = new Map();
  const socket = {
    readyState: 0,
    sent: [],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    send(frame) { socket.sent.push(String(frame)); },
    close() { socket.readyState = 3; },
    emit(type, data) { for (const fn of listeners.get(type) || []) fn(data); },
    open() { socket.readyState = 1; socket.emit('open'); },
  };
  return socket;
}

function subscriptionWith(sockets, calls, overrides = {}) {
  return createDirectorySubscription({
    instanceId: INSTANCE,
    baseUrl: DIRECTORY_BASE,
    token: DIRECTORY_TOKEN,
    historyKey: HISTORY_KEY,
    cooldownMs: 0,
    connect: (args) => {
      calls.push(args);
      const socket = fakeSocket();
      sockets.push(socket);
      return socket;
    },
    ...overrides,
  });
}

function snapshotFrame(payload, online = true) {
  return JSON.stringify({ type: 'snapshot', instance_id: INSTANCE, online, payload });
}

test('密文信封只认 control scope、实例号与 HK，解出线路分组与健康状态', () => {
  const decoded = decodeDirectoryPayload(sealControl(routeFixture()), INSTANCE, HISTORY_KEY);
  assert.ok(decoded);
  assert.deepEqual(decoded.routes.relay, ['wss://relay.example.com/tunnel']);
  assert.deepEqual(decoded.routes.lan, ['http://192.168.1.20:18787']);
  assert.deepEqual(decoded.routes.ipv6, ['http://[240e::20]:18787']);
  assert.deepEqual(decoded.routes.direct, ['https://direct.example.com']);
  assert.deepEqual(decoded.routes.cf, ['https://quick.example.com']);
  assert.deepEqual(decoded.routes.tcp, ['tcp.example.com:9000']);
  assert.deepEqual(decoded.routes.custom, [
    { url: 'https://provider.example.com', name: 'ZeroNews', transport: 'http' },
    { url: 'frp.example.com:7000', name: 'FRP', transport: 'tcp' },
  ]);
  assert.deepEqual(decoded.routes.other, ['http://tail.example.com']);
  assert.deepEqual(decoded.health, {
    connectedRelay: 'https://relay.example.com', relayConnected: true, at: 123456,
  });

  const wrongKey = decodeDirectoryPayload(sealControl(routeFixture()), INSTANCE, crypto.randomBytes(32).toString('base64url'));
  assert.equal(wrongKey, null);
  const wrongInstance = decodeDirectoryPayload(sealControl(routeFixture(), 'other-instance'), INSTANCE, HISTORY_KEY);
  assert.equal(wrongInstance, null);
  assert.equal(decodeDirectoryPayload('{bad json', INSTANCE, HISTORY_KEY), null);
  const envelope = JSON.parse(sealControl(routeFixture()));
  envelope.v = 2;
  assert.equal(decodeDirectoryPayload(JSON.stringify(envelope), INSTANCE, HISTORY_KEY), null);
  assert.equal(decodeDirectoryPayload(JSON.stringify({ ...envelope, v: 1 }), INSTANCE, 'short'), null);
});

test('watch 首份快照 + 增量替换；表外线路排最后；令牌不进 URL 与状态', async () => {
  const sockets = [];
  const calls = [];
  const sub = subscriptionWith(sockets, calls);
  assert.equal(directoryWsUrl(DIRECTORY_BASE), 'wss://directory.example.com/findme');

  assert.equal(await sub.refresh('startup'), true);
  const socket = sockets[0];
  socket.open();
  assert.deepEqual(socket.sent, [WATCH_FRAME]);
  assert.equal(calls[0].url, 'wss://directory.example.com/findme/ws/app?instanceId=inst-remote-1');
  assert.equal(calls[0].url.includes(DIRECTORY_TOKEN), false);
  assert.equal(calls[0].token, DIRECTORY_TOKEN);

  socket.emit('message', snapshotFrame(sealControl(routeFixture())));
  let candidates = sub.candidates();
  assert.deepEqual(candidates.lan.map((row) => row.url), [
    'http://192.168.1.20:18787', 'https://direct.example.com', 'https://quick.example.com',
    'https://provider.example.com', 'http://tail.example.com',
  ]);
  assert.equal(candidates.lan[0].address, '192.168.1.20');
  assert.equal(candidates.lan[3].name, 'ZeroNews');
  assert.deepEqual(candidates.ipv6.map((row) => row.url), ['http://[240e::20]:18787']);
  assert.deepEqual(candidates.relay, ['wss://relay.example.com/tunnel']);
  assert.deepEqual(candidates.tcp, ['tcp.example.com:9000']);
  assert.equal(sub.status().online, true);
  assert.equal(sub.status().health.relayConnected, true);
  assert.equal(JSON.stringify(sub.status()).includes(DIRECTORY_TOKEN), false);
  assert.equal(JSON.stringify(sub.status()).includes(HISTORY_KEY), false);

  const next = { addresses: [{ kind: 'lan', url: 'http://10.0.0.8:18787' }], meta: {} };
  socket.emit('message', JSON.stringify({ type: 'update', instance_id: INSTANCE, payload: sealControl(next) }));
  candidates = sub.candidates();
  assert.deepEqual(candidates.lan.map((row) => row.url), ['http://10.0.0.8:18787']);
  assert.deepEqual(candidates.ipv6, []);
});

test('离线与「总控里没有这台设备」都清空目录候选，配置缺失时静默降级', async () => {
  const sockets = [];
  const calls = [];
  const sub = subscriptionWith(sockets, calls);
  await sub.refresh('startup');
  sockets[0].open();
  sockets[0].emit('message', snapshotFrame(sealControl(routeFixture())));
  assert.equal(sub.candidates().lan.length > 0, true);

  sockets[0].emit('message', JSON.stringify({ type: 'offline', instance_id: INSTANCE }));
  assert.equal(sub.status().offline, true);
  assert.equal(sub.status().online, false);
  assert.deepEqual(sub.candidates(), { lan: [], ipv6: [], relay: [], tcp: [] });

  const absentSockets = [];
  const absent = subscriptionWith(absentSockets, []);
  await absent.refresh('startup');
  absentSockets[0].open();
  absentSockets[0].emit('message', snapshotFrame(null, false));
  assert.equal(absent.status().offline, true);
  assert.equal(absent.status().reason, 'absent');
  assert.deepEqual(absent.candidates(), { lan: [], ipv6: [], relay: [], tcp: [] });
  absent.close();

  const bareCalls = [];
  const noConfig = createDirectorySubscription({
    instanceId: INSTANCE, token: DIRECTORY_TOKEN, historyKey: HISTORY_KEY,
    connect: (args) => { bareCalls.push(args); return fakeSocket(); },
  });
  assert.equal(noConfig.configured, false);
  assert.equal(await noConfig.refresh('startup'), false);
  assert.equal(bareCalls.length, 0);
  assert.equal(noConfig.status().reason, 'idle');
});

test('总控订阅只在触发时拨号，窗口内合并触发，close 后不再重连', async () => {
  const sockets = [];
  const calls = [];
  const sub = createDirectorySubscription({
    instanceId: INSTANCE, baseUrl: DIRECTORY_BASE, token: DIRECTORY_TOKEN, historyKey: HISTORY_KEY,
    cooldownMs: 1000,
    connect: (args) => { calls.push(args); const socket = fakeSocket(); sockets.push(socket); return socket; },
  });
  assert.equal(await sub.refresh('startup'), true);
  assert.equal(await sub.refresh('network-change'), false);
  assert.equal(calls.length, 1);
  await sub.refresh('routes-exhausted', { force: true });
  assert.equal(calls.length, 2);
  sub.close();
  assert.equal(await sub.refresh('network-change'), false);
  assert.equal(calls.length, 2);
  assert.equal(sub.status().configured, true);
});

function stubRotate(state) {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  state.pairingCode = '123456';
  state.pairingTicket = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(process.env.DSH_HOME, 'relay.json'), JSON.stringify(state));
  return { pairingCode: state.pairingCode, pairingTicket: state.pairingTicket };
}

function stubEnsureHistoryKey(state) {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  if (!state.historyKey) state.historyKey = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(process.env.DSH_HOME, 'relay.json'), JSON.stringify(state));
  return state.historyKey;
}

function stubPairingPayload(state, lanPort) {
  const payload = {
    type: 'dsh-pair', version: 1, instanceId: state.instanceId, code: state.pairingCode,
    ticket: state.pairingTicket, relayUrl: '', lanUrls: [], ipv6Candidates: [],
  };
  return {
    payload,
    text: `dshpair://v1?data=${encodeURIComponent(JSON.stringify(payload))}`,
    ...(state.pairingReplyDirectory ? { directory: state.pairingReplyDirectory } : {}),
  };
}

function fakePackage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-remote-dir-'));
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
exports.pairingText = (payload) => 'dshpair://v1?data=' + encodeURIComponent(JSON.stringify(payload));
exports.pairingHasAddress = () => true;
`);
  write('lib/relay/pairing-policy.js', `'use strict';
exports.evaluate = () => ({ approved: true });
exports.hostPlatform = () => ({ platform: 'darwin' });
`);
  write('dsh-mobile-credentials/lib/credentials.js', `'use strict';
exports.findByKeyId = () => null;
exports.setReadOnly = () => { throw new Error('不允许调用 setReadOnly'); };
`);
  write('lib/shared/e2ee-request.js', `'use strict';
exports.readRawBody = () => Buffer.from('raw');
`);
  write('lib/mobile/permissions.js', `'use strict';
exports.resolvePermission = () => 'view';
exports.hasPermission = () => true;
`);
  write('lib/relay/lan-network.cjs', `'use strict';
exports.lanCandidates = (port) => [{ url: 'http://192.168.1.9:' + port, address: '192.168.1.9' }];
exports.ipv6Candidates = (port) => [{ url: 'http://[240e::9]:' + port, address: '240e::9' }];
`);
  return dir;
}

test('装配层从回包落凭据，把目录线路合进候选，离线退回局域网；导出与 needFn 不变', async (t) => {
  t.after(restoreEnv);
  const dir = fakePackage(t);
  prepareDataDir(dir);
  const sockets = [];
  const calls = [];
  const runtime = loadRuntime({
    dir, directoryCooldownMs: 0,
    connect: (args) => { calls.push(args); const socket = fakeSocket(); sockets.push(socket); return socket; },
  });

  const state = {
    instanceId: INSTANCE, name: 'desktop', pairingCode: '000000', pairingTicket: 'A'.repeat(43),
    lanEnabled: true, lanPort: 18787,
    pairingReplyDirectory: { baseUrl: DIRECTORY_BASE, token: DIRECTORY_TOKEN, historyKey: HISTORY_KEY },
  };
  const invite = createInvite(state, state.lanPort, runtime);
  assert.equal(invite.directory, undefined);
  const decoded = JSON.parse(decodeURIComponent(invite.text.slice('dshpair://v1?data='.length)));
  assert.equal(JSON.stringify(decoded).includes(DIRECTORY_TOKEN), false);
  assert.equal(JSON.stringify(decoded).includes(HISTORY_KEY), false);
  const credentialFile = path.join(dir, 'directory-credentials.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(credentialFile, 'utf8')), {
    baseUrl: DIRECTORY_BASE, token: DIRECTORY_TOKEN, historyKey: HISTORY_KEY,
  });
  assert.equal(fs.statSync(credentialFile).mode & 0o777, 0o600);

  const base = { registerRoute: () => {}, registerUpgradeRoute: () => {}, guarded: () => {} };
  const deps = buildMobileDeps(base, runtime, state);
  assert.equal(deps.registerRoute, base.registerRoute);
  assert.equal(deps.registerUpgradeRoute, base.registerUpgradeRoute);
  assert.equal(deps.guarded, base.guarded);
  assert.equal(deps.safeLanCandidates, deps.lanCandidates);
  assert.equal(deps.safeIpv6Candidates, deps.ipv6Candidates);
  assert.equal(calls.length, 1);
  await Promise.resolve();
  sockets[0].open();
  assert.deepEqual(sockets[0].sent, [WATCH_FRAME]);

  const local = deps.lanCandidates(18787);
  assert.deepEqual(local.map((row) => row.url), ['http://192.168.1.9:18787']);
  sockets[0].emit('message', snapshotFrame(sealControl(routeFixture())));
  assert.deepEqual(deps.lanCandidates(18787).map((row) => row.url), [
    'http://192.168.1.9:18787', 'http://192.168.1.20:18787', 'https://direct.example.com',
    'https://quick.example.com', 'https://provider.example.com', 'http://tail.example.com',
  ]);
  assert.deepEqual(deps.ipv6Candidates(18787).map((row) => row.url), [
    'http://[240e::9]:18787', 'http://[240e::20]:18787',
  ]);
  const status = runtime.directoryStatus();
  assert.equal(status.online, true);
  assert.equal(JSON.stringify(status).includes(DIRECTORY_TOKEN), false);
  assert.equal(JSON.stringify(status).includes(HISTORY_KEY), false);

  sockets[0].emit('message', JSON.stringify({ type: 'offline', instance_id: INSTANCE }));
  assert.deepEqual(deps.lanCandidates(18787).map((row) => row.url), ['http://192.168.1.9:18787']);
  assert.deepEqual(deps.ipv6Candidates(18787).map((row) => row.url), ['http://[240e::9]:18787']);
  assert.equal(runtime.directoryStatus().offline, true);
  assert.equal(runtime.directoryStatus().reason, 'offline');

  const broken = makeBrokenPackage(t);
  assert.throws(() => loadRuntime({ dir: broken }), /lanCandidates 不是函数/);
});

function makeBrokenPackage(t) {
  const dir = fakePackage(t);
  fs.writeFileSync(path.join(dir, 'lib/relay/lan-network.cjs'), "'use strict';\nexports.ipv6Candidates = () => [];\n");
  return dir;
}

test('插件 pairingPayload 的 directory 是返回值可选字段，邀请串逐字不变', () => {
  const payloadModule = require(path.join(path.dirname(require.resolve('dsh-mobile-plugin/package.json')), 'lib/relay/pairing-payload.cjs'));
  const state = {
    instanceId: INSTANCE, name: 'desktop', pairingCode: '123456', pairingTicket: 'A'.repeat(43),
    relayUrl: 'https://relay.example.com', lanEnabled: false, lanPort: 0,
  };
  const plain = payloadModule.pairingPayload(state, 0);
  const withDirectory = payloadModule.pairingPayload({
    ...state,
    directory: { baseUrl: DIRECTORY_BASE, token: DIRECTORY_TOKEN, historyKey: HISTORY_KEY },
  }, 0);
  assert.deepEqual(withDirectory.directory, {
    baseUrl: DIRECTORY_BASE, token: DIRECTORY_TOKEN, historyKey: HISTORY_KEY,
  });
  assert.equal(withDirectory.text, plain.text);
  assert.deepEqual(withDirectory.payload, plain.payload);
  assert.equal(withDirectory.text.includes(DIRECTORY_TOKEN), false);
  assert.equal(withDirectory.text.includes(HISTORY_KEY), false);
  assert.equal('directory' in plain, false);

  const partial = payloadModule.pairingPayload({
    ...state, directory: { baseUrl: DIRECTORY_BASE, token: DIRECTORY_TOKEN },
  }, 0);
  assert.equal('directory' in partial, false);
});
