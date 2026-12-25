'use strict';

// 宿主升级装配单测：假包验证绝对路径加载与 deps 透传，兜底 501/503，危险目标与鉴权钩子。
// 真实插件包只加载服务、不执行握手。临时目录只清本文件创建的那一处。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHostUpgradeServices } = require('../src/host-upgrade-services.js');

const GLOBAL_PREFIX = 'dshHostUpgradeTest:';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-host-upgrade-'));

test.after(() => {
  for (const key of Object.keys(globalThis)) if (key.startsWith(GLOBAL_PREFIX)) delete globalThis[key];
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeFakePackage(name, files) {
  const dir = path.join(tmpRoot, name);
  for (const [relative, source] of Object.entries(files)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source, 'utf8');
  }
  return dir;
}

function previewFake(key) {
  const k = JSON.stringify(key);
  const count = JSON.stringify(`${key}:factory`);
  return `'use strict';
globalThis[${count}] = (globalThis[${count}] || 0) + 1;
module.exports.createPreviewService = (opts) => {
  const probe = { opts, calls: 0, upgrades: [] };
  globalThis[${k}] = probe;
  const service = {
    handleUpgrade: (req, socket) => {
      probe.calls += 1;
      probe.lastAuth = opts.authorized(req);
      if (!probe.lastAuth) {
        socket.write('HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\n\\r\\n');
        if (socket.end) socket.end();
        return;
      }
      probe.upgrades.push(req.url);
      probe.record = req.__dshRecord;
      probe.instanceId = req.__dshInstanceId;
      probe.protected = [...opts.protectedPorts()];
      probe.ownPort = opts.ownWebPort();
      probe.ownHost = opts.ownWebHost();
    },
    reassignInstance: (...args) => { probe.reassign = args; },
    dropDevice: (...args) => { probe.dropDevice = args; return args.length; },
    dropAll: (...args) => { probe.dropAll = args; return args.length; },
    grants: () => [],
    stats: () => ({ activeStreams: 0, maxStreams: 32 }),
    close: () => { probe.closed = true; },
  };
  probe.service = service;
  return service;
};
`;
}

function muxFake(key) {
  const k = JSON.stringify(key);
  const count = JSON.stringify(`${key}:factory`);
  return `'use strict';
globalThis[${count}] = (globalThis[${count}] || 0) + 1;
module.exports.createMuxService = (opts) => {
  const probe = { opts, calls: 0, auths: [], upgrades: [] };
  globalThis[${k}] = probe;
  return {
    handleUpgrade: (req, socket) => {
      probe.calls += 1;
      const allowed = opts.authorize(req);
      probe.auths.push({ url: req.url, allowed, record: req.__dshRecord });
      if (!allowed) {
        socket.write('HTTP/1.1 401 Unauthorized\\r\\nContent-Length: 0\\r\\n\\r\\n');
        if (socket.end) socket.end();
        return;
      }
      probe.upgrades.push(req.url);
    },
    reassignInstance: () => {},
    dropDevice: () => 0,
    dropAll: () => 0,
    connectionCount: () => 0,
    connectedDeviceIds: () => [],
  };
};
`;
}

function fakeSocket() {
  const socket = { writes: [], destroyed: false };
  socket.write = (chunk) => {
    socket.writes.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    return true;
  };
  socket.end = () => { socket.ended = true; };
  socket.destroy = () => { socket.destroyed = true; };
  return socket;
}

const text = (socket) => socket.writes.join('');
const req = (url) => ({ url, headers: {} });

function makeDeps() {
  const calls = { authorized: [], recordOf: [], resolve: [], has: [] };
  const record = { deviceId: 'dev-1', instanceId: 'ins-1', permissions: ['view'] };
  const deps = {
    authorized: (request) => { calls.authorized.push(request.url); return true; },
    recordOf: (request) => { calls.recordOf.push(request.url); return record; },
    protectedPorts: () => [37811, 0, 50945],
    ownWebPort: () => 3080,
    ownWebHost: () => '127.0.0.1',
    upstreamHost: '127.0.0.1',
    upstreamPort: 3080,
    resolvePermission: (p, m) => { calls.resolve.push([p, m]); return 'view'; },
    hasPermission: (rec, need) => { calls.has.push([rec, need]); return true; },
    credentials: {},
    instanceId: 'ins-1',
  };
  return { deps, calls, record };
}

function fakePackageDir() {
  const previewKey = `${GLOBAL_PREFIX}preview:${Math.random()}`;
  const muxKey = `${GLOBAL_PREFIX}mux:${Math.random()}`;
  return {
    dir: writeFakePackage(`pkg-${Math.random()}`, {
      'lib/relay/preview.js': previewFake(previewKey),
      'lib/mobile/mux.js': muxFake(muxKey),
    }),
    previewKey,
    muxKey,
  };
}

function voiceFake(key) {
  const k = JSON.stringify(key);
  return `'use strict';
module.exports.createVoiceStreamService = (opts) => ({
  handleUpgrade: (req, socket, head, ctx) => {
    globalThis[${k}] = { url: req.url, head: head.length, ctx, log: opts.log };
  },
  close: () => { globalThis[${k}].closed = true; },
});
`;
}

function probeOf(key) {
  return globalThis[key];
}

test('从绝对路径加载假 preview/mux，deps 原样透传并返回完整服务对象', () => {
  const { dir, previewKey, muxKey } = fakePackageDir();
  const { deps } = makeDeps();
  const services = createHostUpgradeServices({ packageDir: dir, deps, logger: { info() {}, warn() {} } });

  const previewProbe = probeOf(previewKey);
  const muxProbe = probeOf(muxKey);
  assert.ok(previewProbe, '按 <packageDir>/lib/relay/preview.js 加载');
  assert.ok(muxProbe, '按 <packageDir>/lib/mobile/mux.js 加载');
  assert.equal(previewProbe.opts.quicDialer, null);
  assert.equal(typeof previewProbe.opts.authorized, 'function');
  assert.deepEqual([...previewProbe.opts.protectedPorts()], [37811, 50945]);
  assert.equal(previewProbe.opts.ownWebPort(), 3080);
  assert.equal(previewProbe.opts.ownWebHost(), '127.0.0.1');
  assert.equal(previewProbe.opts.permission.resolve, deps.resolvePermission);
  assert.equal(previewProbe.opts.permission.has, deps.hasPermission);
  assert.equal(previewProbe.opts.permission.recordOf, deps.recordOf);
  assert.deepEqual(muxProbe.opts.upstream, { host: '127.0.0.1', port: 3080 });
  assert.equal(typeof muxProbe.opts.authorize, 'function');

  for (const name of ['handleUpgrade', 'reassignInstance', 'dropDevice', 'dropAll', 'grants', 'stats', 'close']) {
    assert.equal(typeof services.preview[name], 'function', `preview.${name}`);
  }
  for (const name of ['handleUpgrade', 'reassignInstance', 'dropDevice', 'dropAll', 'connectionCount']) {
    assert.equal(typeof services.mux[name], 'function', `mux.${name}`);
  }
  assert.equal(services.voice.enabled, false);
});

test('服务只创建一次：多次升级不重建工厂（换代不摘已建立连接）', () => {
  const { dir, previewKey, muxKey } = fakePackageDir();
  const { deps } = makeDeps();
  const services = createHostUpgradeServices({ packageDir: dir, deps });

  const url = '/api/mobile/v1/preview?port=3001';
  services.preview.handleUpgrade(req(url), fakeSocket(), Buffer.alloc(0));
  services.preview.handleUpgrade(req(url), fakeSocket(), Buffer.alloc(0));
  services.mux.handleUpgrade(req('/api/mobile/v1/mux'), fakeSocket(), Buffer.alloc(0));
  services.mux.handleUpgrade(req('/api/mobile/v1/mux'), fakeSocket(), Buffer.alloc(0));

  assert.equal(probeOf(`${previewKey}:factory`), 1);
  assert.equal(probeOf(`${muxKey}:factory`), 1);
  assert.equal(probeOf(previewKey).calls, 2);
  assert.equal(probeOf(muxKey).calls, 2);
});

test('preview 鉴权钩子被调用并盖章，放行时握手前不写拒绝', () => {
  const { dir, previewKey } = fakePackageDir();
  const { deps, calls, record } = makeDeps();
  const services = createHostUpgradeServices({ packageDir: dir, deps });
  const socket = fakeSocket();
  const url = '/api/mobile/v1/preview?port=3001';

  services.preview.handleUpgrade(req(url), socket, Buffer.alloc(0));

  assert.deepEqual(calls.authorized, [url]);
  assert.deepEqual(calls.recordOf, [url]);
  const probe = probeOf(previewKey);
  assert.deepEqual(probe.upgrades, [url]);
  assert.equal(probe.record, record);
  assert.equal(probe.instanceId, 'ins-1');
  assert.deepEqual(probe.protected, [37811, 50945]);
  assert.equal(socket.writes.length, 0);
});

test('preview 危险端口与公网主机在握手前被拒，保留 webapp 的窄例外', () => {
  const { dir, previewKey } = fakePackageDir();
  const { deps } = makeDeps();
  const services = createHostUpgradeServices({ packageDir: dir, deps });

  for (const url of [
    '/api/mobile/v1/preview?port=37811',
    '/api/mobile/v1/preview?port=3001&host=example.com',
    '/api/mobile/v1/preview?port=3001&host=8.8.8.8',
  ]) {
    const socket = fakeSocket();
    services.preview.handleUpgrade(req(url), socket, Buffer.alloc(0));
    assert.match(text(socket), /^HTTP\/1\.1 403 Forbidden\r\n/);
    assert.equal(probeOf(previewKey).lastAuth, false, url);
  }
  assert.deepEqual(probeOf(previewKey).upgrades, []);

  const webapp = '/api/mobile/v1/preview?port=3080&host=127.0.0.1&mode=webapp';
  const socket = fakeSocket();
  services.preview.handleUpgrade(req(webapp), socket, Buffer.alloc(0));
  assert.equal(socket.writes.length, 0);
  assert.deepEqual(probeOf(previewKey).upgrades, [webapp]);
});

test('mux 鉴权与权限钩子被调用；失败回 401 且不建连接', () => {
  const { dir, muxKey } = fakePackageDir();
  const { deps, calls, record } = makeDeps();
  let allow = true;
  const authDeps = { ...deps, authorized: (request) => { calls.authorized.push(request.url); return allow; } };
  const services = createHostUpgradeServices({ packageDir: dir, deps: authDeps });

  const okSocket = fakeSocket();
  services.mux.handleUpgrade(req('/api/mobile/v1/mux'), okSocket, Buffer.alloc(0));
  assert.deepEqual(calls.resolve, [['/api/mobile/v1/mux', 'GET']]);
  assert.deepEqual(calls.has, [[record, 'view']]);
  assert.equal(probeOf(muxKey).auths[0].allowed, true);
  assert.equal(okSocket.writes.length, 0);

  allow = false;
  const denied = fakeSocket();
  services.mux.handleUpgrade(req('/api/mobile/v1/mux'), denied, Buffer.alloc(0));
  assert.match(text(denied), /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.deepEqual(probeOf(muxKey).upgrades, ['/api/mobile/v1/mux']);
});

test('mux 权限位不足同样拒绝', () => {
  const { dir, muxKey } = fakePackageDir();
  const { deps } = makeDeps();
  const services = createHostUpgradeServices({ packageDir: dir, deps: { ...deps, hasPermission: () => false } });
  const socket = fakeSocket();

  services.mux.handleUpgrade(req('/api/mobile/v1/mux'), socket, Buffer.alloc(0));

  assert.match(text(socket), /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.equal(probeOf(muxKey).auths[0].allowed, false);
  assert.deepEqual(probeOf(muxKey).upgrades, []);
});

test('模块加载失败：preview/mux 兜底 501 中文说明，不转发到任何端口', () => {
  const warnings = [];
  const missing = path.join(tmpRoot, 'no-such-package');
  const services = createHostUpgradeServices({
    packageDir: missing,
    deps: makeDeps().deps,
    logger: { warn: (line) => warnings.push(line) },
  });

  const previewSocket = fakeSocket();
  services.preview.handleUpgrade(req('/api/mobile/v1/preview?port=37811'), previewSocket, Buffer.alloc(0));
  assert.match(text(previewSocket), /^HTTP\/1\.1 501 Not Implemented\r\n/);
  assert.match(text(previewSocket), /预览链路未接入/);
  assert.equal(previewSocket.destroyed, true);

  const muxSocket = fakeSocket();
  services.mux.handleUpgrade(req('/api/mobile/v1/mux'), muxSocket, Buffer.alloc(0));
  assert.match(text(muxSocket), /^HTTP\/1\.1 501 Not Implemented\r\n/);
  assert.match(text(muxSocket), /对话长连接未接入/);

  assert.ok(warnings.length >= 2);
  assert.deepEqual(services.preview.grants(), []);
  assert.equal(services.preview.stats().activeStreams, 0);
  assert.doesNotThrow(() => {
    services.preview.reassignInstance('a', 'b');
    services.preview.dropDevice('d');
    services.preview.dropAll();
    services.preview.close();
    services.mux.reassignInstance('a', 'b');
    assert.equal(services.mux.connectionCount(), 0);
  });
});

test('voice 明确不可用，503 中文说明且不影响另外两条流', () => {
  const { dir, previewKey, muxKey } = fakePackageDir();
  const { deps } = makeDeps();
  const services = createHostUpgradeServices({ packageDir: dir, deps });

  const socket = fakeSocket();
  services.voice.handleUpgrade(req('/api/mobile/v1/voice/stream'), socket, Buffer.alloc(0));

  assert.equal(services.voice.enabled, false);
  assert.match(text(socket), /^HTTP\/1\.1 503 Service Unavailable\r\n/);
  assert.match(text(socket), /语音流/);
  assert.equal(probeOf(previewKey).calls, 0);
  assert.equal(probeOf(muxKey).calls, 0);
});

test('无参数调用也返回三件可用的兜底对象', () => {
  const services = createHostUpgradeServices();
  assert.equal(services.voice.enabled, false);

  for (const [service, url, status] of [
    [services.preview, '/api/mobile/v1/preview?port=3001', '501 Not Implemented'],
    [services.mux, '/api/mobile/v1/mux', '501 Not Implemented'],
    [services.voice, '/api/mobile/v1/voice/stream', '503 Service Unavailable'],
  ]) {
    const socket = fakeSocket();
    service.handleUpgrade(req(url), socket, Buffer.alloc(0));
    assert.match(text(socket), new RegExp(`^HTTP/1\\.1 ${status}\\r\\n`));
  }
});

test('真实插件包路径存在时只读加载，不执行握手', (t) => {
  const realDir = path.resolve(__dirname, '..', '..', '.dsh-desktop', 'dev-packages', 'plugin-0.5.182');
  if (!fs.existsSync(path.join(realDir, 'lib', 'relay', 'preview.js'))
    || !fs.existsSync(path.join(realDir, 'lib', 'mobile', 'mux.js'))) {
    t.skip('当前安装里没有这份插件包');
    return;
  }

  const services = createHostUpgradeServices({ packageDir: realDir, deps: makeDeps().deps });

  for (const name of ['handleUpgrade', 'reassignInstance', 'dropDevice', 'dropAll', 'grants', 'stats', 'close']) {
    assert.equal(typeof services.preview[name], 'function', `preview.${name}`);
  }
  assert.equal(typeof services.mux.handleUpgrade, 'function');
  assert.equal(typeof services.mux.reassignInstance, 'function');
  assert.equal(services.voice.enabled, false);
  assert.equal(typeof services.preview.stats().activeStreams, 'number');
  assert.ok(Array.isArray(services.preview.grants()));
  assert.equal(typeof services.mux.connectionCount(), 'number');
  services.preview.close();
});

test('配置好 speechToText 后语音升级走插件流式服务并拿到 ctx', () => {
  const voiceKey = `${GLOBAL_PREFIX}voice:${Math.random()}`;
  const dir = writeFakePackage(`voice-pkg-${Math.random()}`, {
    'lib/relay/preview.js': previewFake(`${voiceKey}:preview`),
    'lib/mobile/mux.js': muxFake(`${voiceKey}:mux`),
    'lib/mobile/voice/stream.js': voiceFake(voiceKey),
  });
  const { deps } = makeDeps();
  const speech = { resolve: () => ({ ok: true, provider: { id: 'aliyun' } }) };
  deps.speechToText = speech;
  const services = createHostUpgradeServices({ packageDir: dir, deps, logger: { info() {}, warn() {} } });
  assert.equal(services.voice.enabled, true);
  const ctx = { speechToText: speech };
  services.voice.handleUpgrade(req('/api/mobile/v1/voice/stream'), fakeSocket(), Buffer.from('head'), ctx);
  const probe = probeOf(voiceKey);
  assert.equal(probe.url, '/api/mobile/v1/voice/stream');
  assert.equal(probe.head, 4);
  assert.equal(probe.ctx, ctx);
  services.voice.close();
  assert.equal(probe.closed, true);
});

test('getter 换代：新升级走新工厂，老实例保留且老 handler 仍可调', () => {
  const p1 = `${GLOBAL_PREFIX}gen1-preview:${Math.random()}`;
  const p2 = `${GLOBAL_PREFIX}gen2-preview:${Math.random()}`;
  const m1 = `${GLOBAL_PREFIX}gen1-mux:${Math.random()}`;
  const m2 = `${GLOBAL_PREFIX}gen2-mux:${Math.random()}`;
  const dir1 = writeFakePackage(`gen1-${Math.random()}`, {
    'lib/relay/preview.js': previewFake(p1),
    'lib/mobile/mux.js': muxFake(m1),
  });
  const dir2 = writeFakePackage(`gen2-${Math.random()}`, {
    'lib/relay/preview.js': previewFake(p2),
    'lib/mobile/mux.js': muxFake(m2),
  });
  let packageDirNow = dir1;
  const first = makeDeps();
  first.deps.instanceId = 'gen-1';
  const second = makeDeps();
  second.deps.instanceId = 'gen-2';
  let depsNow = first.deps;
  const services = createHostUpgradeServices({
    packageDir: () => packageDirNow,
    deps: () => depsNow,
  });

  const url = '/api/mobile/v1/preview?port=3001';
  services.preview.handleUpgrade(req(url), fakeSocket(), Buffer.alloc(0));
  assert.equal(probeOf(`${p1}:factory`), 1);
  assert.equal(probeOf(p1).calls, 1);
  assert.equal(probeOf(p1).instanceId, 'gen-1');
  assert.equal(probeOf(`${p2}:factory`), undefined);

  packageDirNow = dir2;
  depsNow = second.deps;
  services.preview.handleUpgrade(req(url), fakeSocket(), Buffer.alloc(0));
  assert.equal(probeOf(`${p2}:factory`), 1);
  assert.equal(probeOf(p2).calls, 1);
  assert.equal(probeOf(p2).instanceId, 'gen-2');
  assert.equal(probeOf(`${p1}:factory`), 1, '老实例没被重建');
  assert.equal(probeOf(p1).closed, undefined, '老连接没被摘');

  probeOf(p1).service.handleUpgrade(req(url), fakeSocket(), Buffer.alloc(0));
  assert.equal(probeOf(p1).calls, 2, '老实例的 handler 仍可调');

  services.mux.handleUpgrade(req('/api/mobile/v1/mux'), fakeSocket(), Buffer.alloc(0));
  assert.equal(probeOf(m2).calls, 1, 'mux 新请求走新代');
  assert.equal(probeOf(m1).calls, 0);
});

test('管理动作覆盖全部实例，close 关闭全部实例', () => {
  const p1 = `${GLOBAL_PREFIX}all-preview1:${Math.random()}`;
  const p2 = `${GLOBAL_PREFIX}all-preview2:${Math.random()}`;
  const v1 = `${GLOBAL_PREFIX}all-voice1:${Math.random()}`;
  const v2 = `${GLOBAL_PREFIX}all-voice2:${Math.random()}`;
  const speech = { resolve: () => ({ ok: true }) };
  const dir1 = writeFakePackage(`all1-${Math.random()}`, {
    'lib/relay/preview.js': previewFake(p1),
    'lib/mobile/mux.js': muxFake(`${GLOBAL_PREFIX}all-mux1:${Math.random()}`),
    'lib/mobile/voice/stream.js': voiceFake(v1),
  });
  const dir2 = writeFakePackage(`all2-${Math.random()}`, {
    'lib/relay/preview.js': previewFake(p2),
    'lib/mobile/mux.js': muxFake(`${GLOBAL_PREFIX}all-mux2:${Math.random()}`),
    'lib/mobile/voice/stream.js': voiceFake(v2),
  });
  let packageDirNow = dir1;
  const bare = makeDeps().deps;
  let depsNow = { ...bare, speechToText: speech };
  const services = createHostUpgradeServices({ packageDir: () => packageDirNow, deps: () => depsNow });

  const voiceUrl = '/api/mobile/v1/voice/stream';
  services.voice.handleUpgrade(req(voiceUrl), fakeSocket(), Buffer.alloc(0), {});
  packageDirNow = dir2;
  depsNow = { ...bare, speechToText: speech };
  services.voice.handleUpgrade(req(voiceUrl), fakeSocket(), Buffer.alloc(0), {});
  assert.equal(services.voice.enabled, true);
  assert.equal(probeOf(`${p2}:factory`), 1);

  assert.equal(services.preview.dropDevice('d'), 2, '两实例各返回一个，聚合为 2');
  assert.deepEqual(probeOf(p1).dropDevice, ['d']);
  assert.deepEqual(probeOf(p2).dropDevice, ['d']);
  services.preview.reassignInstance('a', 'b');
  assert.deepEqual(probeOf(p1).reassign, ['a', 'b']);
  assert.deepEqual(probeOf(p2).reassign, ['a', 'b']);
  services.preview.dropAll();
  assert.ok(Array.isArray(probeOf(p1).dropAll));
  assert.ok(Array.isArray(probeOf(p2).dropAll));
  assert.deepEqual(services.preview.grants(), []);
  assert.equal(services.preview.stats().maxStreams, 32);
  assert.equal(services.mux.connectionCount(), 0);

  services.preview.close();
  assert.equal(probeOf(p1).closed, true);
  assert.equal(probeOf(p2).closed, true);
  services.voice.close();
  assert.equal(probeOf(v1).closed, true);
  assert.equal(probeOf(v2).closed, true);
});

test('getter 换代：未配 speechToText 走 503，配置后走当前包的 voice/stream.js', () => {
  const voiceKey = `${GLOBAL_PREFIX}gen2-voice:${Math.random()}`;
  const dir1 = writeFakePackage(`voice-off-${Math.random()}`, {
    'lib/relay/preview.js': previewFake(`${voiceKey}:preview1`),
    'lib/mobile/mux.js': muxFake(`${voiceKey}:mux1`),
  });
  const dir2 = writeFakePackage(`voice-on-${Math.random()}`, {
    'lib/relay/preview.js': previewFake(`${voiceKey}:preview2`),
    'lib/mobile/mux.js': muxFake(`${voiceKey}:mux2`),
    'lib/mobile/voice/stream.js': voiceFake(voiceKey),
  });
  let packageDirNow = dir1;
  const bare = makeDeps().deps;
  let depsNow = bare;
  const services = createHostUpgradeServices({ packageDir: () => packageDirNow, deps: () => depsNow });

  const url = '/api/mobile/v1/voice/stream';
  const denied = fakeSocket();
  services.voice.handleUpgrade(req(url), denied, Buffer.alloc(0));
  assert.equal(services.voice.enabled, false);
  assert.match(text(denied), /^HTTP\/1\.1 503 Service Unavailable\r\n/);

  const speech = { resolve: () => ({ ok: true, provider: { id: 'aliyun' } }) };
  depsNow = { ...bare, speechToText: speech };
  packageDirNow = dir2;
  const ctx = { speechToText: speech };
  services.voice.handleUpgrade(req(url), fakeSocket(), Buffer.from('hi'), ctx);
  assert.equal(services.voice.enabled, true);
  const probe = probeOf(voiceKey);
  assert.equal(probe.url, url);
  assert.equal(probe.head, 2);
  assert.equal(probe.ctx, ctx);
});
