'use strict';

// 换代升级服务的补充守卫：QUIC 只在证据充分时才允许注入、兜底原因可诊断、真包三条服务的装载。
// 只写本文件创建的临时目录，不连网络、不起设备。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHostUpgradeServices } = require('../src/host-upgrade-services.js');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upgrade-host-'));

test.after(() => {
  for (const key of Object.keys(globalThis)) if (key.startsWith('dshUpgradeHost:')) delete globalThis[key];
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function fakeSocket() {
  const socket = { writes: [], destroyed: false };
  socket.write = (chunk) => { socket.writes.push(String(chunk)); return true; };
  socket.end = () => { socket.ended = true; };
  socket.destroy = () => { socket.destroyed = true; };
  return socket;
}

function writeFakeSite(name, { permission = true } = {}) {
  const dir = path.join(tmpRoot, name);
  const key = `dshUpgradeHost:${name}`;
  const write = (relative, source) => {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source, 'utf8');
  };
  write('lib/relay/preview.js', `'use strict';
module.exports.createPreviewService = (opts) => {
  globalThis[${JSON.stringify(key)}] = opts;
  return {
    handleUpgrade: (req, socket) => {
      if (!opts.authorized(req)) socket.write('HTTP/1.1 401 Unauthorized\\r\\nContent-Length: 0\\r\\n\\r\\n');
    },
    reassignInstance() {}, dropDevice: () => 0, dropAll: () => 0,
    grants: () => [], stats: () => ({ activeStreams: 0, maxStreams: 32 }), close() {},
  };
};
`);
  write('lib/mobile/mux.js', `'use strict';
module.exports.createMuxService = (opts) => ({
  handleUpgrade(req, socket) { if (!opts.authorize(req)) socket.write('HTTP/1.1 401 Unauthorized\\r\\nContent-Length: 0\\r\\n\\r\\n'); },
  reassignInstance() {}, dropDevice: () => 0, dropAll: () => 0, connectionCount: () => 0, connectedDeviceIds: () => [],
});
`);
  if (permission) write('lib/mobile/voice/stream.js', `'use strict';
module.exports.createVoiceStreamService = () => ({ handleUpgrade() {}, close() {} });
`);
  return { dir, key };
}

function deps() {
  return {
    authorized: () => true,
    recordOf: () => ({ deviceId: 'd1' }),
    protectedPorts: () => [37811],
    ownWebPort: () => 3080,
    ownWebHost: () => '127.0.0.1',
    resolvePermission: () => 'view',
    hasPermission: () => true,
    instanceId: 'ins-1',
    upstreamHost: '127.0.0.1',
    upstreamPort: 3080,
  };
}

test('预览工厂虽接 quicDialer，桌面没有中转地址/密钥/试点开关时保持 null，不造假对象', () => {
  const { dir, key } = writeFakeSite('quic-null');
  const supplied = deps();
  // 即便宿主误传了几个长得像的字段，也不能拼一个不完整拨号器进去。
  supplied.relayUrl = 'wss://relay.example.com';
  supplied.relayAuthority = 'relay.example.com:7844';
  const services = createHostUpgradeServices({ packageDir: dir, deps: supplied });
  const opts = globalThis[key];
  assert.ok(opts, '假包工厂确实被加载');
  assert.equal(opts.quicDialer, null);
  services.preview.handleUpgrade({ url: '/api/mobile/v1/preview?port=3001', headers: {} }, fakeSocket(), Buffer.alloc(0));
  assert.equal(globalThis[key].quicDialer, null);
});

test('兜底原因写进日志：包缺失、导出缺失、权限钩子缺失都能诊断', () => {
  const warn = [];
  const info = [];
  const dir = path.join(tmpRoot, 'no-site');
  createHostUpgradeServices({
    packageDir: dir,
    deps: deps(),
    logger: { warn: (line) => warn.push(line), info: (line) => info.push(line) },
  });
  assert.ok(warn.some((line) => line.includes('无法加载 lib/relay/preview.js')), '预览工厂加载失败有日志');
  assert.ok(warn.some((line) => line.includes('无法加载 lib/mobile/mux.js')), 'mux 工厂加载失败有日志');
  assert.ok(info.some((line) => line.includes('preview=fallback-501') && line.includes('mux=fallback-501')));

  const broken = path.join(tmpRoot, 'broken-site');
  for (const relative of ['lib/relay/preview.js', 'lib/mobile/mux.js']) {
    const target = path.join(broken, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "'use strict'; module.exports = {};\n", 'utf8');
  }
  const exportWarn = [];
  createHostUpgradeServices({ packageDir: broken, deps: deps(), logger: { warn: (line) => exportWarn.push(line) } });
  assert.ok(exportWarn.some((line) => line.includes('没有导出 createPreviewService')));
  assert.ok(exportWarn.some((line) => line.includes('没有导出 createMuxService')));

  const { dir: fullDir } = writeFakeSite('hooks-missing');
  const hookWarn = [];
  const bare = deps();
  delete bare.resolvePermission;
  delete bare.hasPermission;
  delete bare.recordOf;
  createHostUpgradeServices({ packageDir: fullDir, deps: bare, logger: { warn: (line) => hookWarn.push(line) } });
  assert.ok(hookWarn.some((line) => line.includes('preview 权限钩子缺失')), 'preview 跳过鉴权的缺口有日志');
  assert.ok(hookWarn.some((line) => line.includes('mux 权限钩子缺失')), 'mux 判不了权限的缺口有日志');
});

test('装了完整插件包且配了转写时，三条服务都从真工厂建起来', (t) => {
  // 用工作树里的完整插件包（含依赖）作「装好了」的样本；仅解包、没装依赖的包见下一条。
  const realDir = path.dirname(require.resolve('dsh-mobile-plugin/package.json'));
  if (!['lib/relay/preview.js', 'lib/mobile/mux.js', 'lib/mobile/voice/stream.js']
    .every((relative) => fs.existsSync(path.join(realDir, relative)))) {
    t.skip('当前 checkout 没有完整插件包');
    return;
  }
  const info = [];
  const warn = [];
  const supplied = deps();
  supplied.speechToText = { resolve: () => ({ ok: true, provider: { id: 'aliyun' } }) };
  const services = createHostUpgradeServices({
    packageDir: realDir,
    deps: supplied,
    logger: { info: (line) => info.push(line), warn: (line) => warn.push(line) },
  });
  assert.ok(info.some((line) => line.includes('preview=factory') && line.includes('mux=factory') && line.includes('voice=enabled')), info.join('\n'));
  assert.equal(services.voice.enabled, true);
  assert.equal(services.preview.stats().maxStreams, 32, '真预览服务的上限不是兜底的全零');
  assert.equal(warn.filter((line) => line.includes('落到 501 兜底') || line.includes('落到 503 兜底')).length, 0);
  services.close();
});

test('只解包、没装依赖的插件包落入兜底时，日志点得出缺哪个模块', () => {
  const dir = path.resolve(__dirname, '..', '..', '.dsh-desktop', 'dev-packages', 'plugin-0.5.182');
  if (!fs.existsSync(path.join(dir, 'lib', 'relay', 'preview.js'))) return;
  const warn = [];
  const services = createHostUpgradeServices({ packageDir: dir, deps: deps(), logger: { warn: (line) => warn.push(line) } });
  assert.ok(warn.some((line) => line.includes('无法加载 lib/relay/preview.js')), warn.join('\n'));
  assert.ok(warn.some((line) => line.includes('落到 501 兜底')), '兜底落点有日志');
  assert.equal(services.voice.enabled, false);
});

test('换代后新增实例也带同一套诊断与 null 拨号器，旧实例不被重建', () => {
  const one = writeFakeSite('gen-one');
  const two = writeFakeSite('gen-two');
  let dir = one.dir;
  const stable = deps();
  const info = [];
  const services = createHostUpgradeServices({
    packageDir: () => dir,
    deps: () => stable,
    logger: { info: (line) => info.push(line) },
  });
  const req = { url: '/api/mobile/v1/preview?port=3001', headers: {} };
  services.preview.handleUpgrade(req, fakeSocket(), Buffer.alloc(0));
  dir = two.dir;
  services.preview.handleUpgrade({ ...req }, fakeSocket(), Buffer.alloc(0));
  assert.ok(globalThis[one.key], '第一代工厂只建一次');
  assert.ok(globalThis[two.key], '第二代工厂被建起来');
  assert.equal(globalThis[one.key].quicDialer, null);
  assert.equal(globalThis[two.key].quicDialer, null);
  assert.equal(info.filter((line) => line.includes('服务装载结果')).length, 2);
  services.close();
});

test('预览安全判据不放宽：公网与受保护端口仍拒，webapp 仍只认宿主自己的端口', () => {
  const { dir, key } = writeFakeSite('safe-targets');
  const services = createHostUpgradeServices({ packageDir: dir, deps: deps() });
  for (const url of [
    '/api/mobile/v1/preview?port=3001&host=8.8.8.8',
    '/api/mobile/v1/preview?port=3001&host=example.com',
    '/api/mobile/v1/preview?port=37811',
    '/api/mobile/v1/preview?port=3099&host=127.0.0.1&mode=webapp',
  ]) {
    const socket = fakeSocket();
    services.preview.handleUpgrade({ url, headers: {} }, socket, Buffer.alloc(0));
    assert.match(socket.writes.join(''), /^HTTP\/1\.1 401 Unauthorized\r\n/, `${url} 应在握手前被拒`);
  }
  const ok = fakeSocket();
  services.preview.handleUpgrade(
    { url: '/api/mobile/v1/preview?port=3080&host=127.0.0.1&mode=webapp', headers: {} },
    ok,
    Buffer.alloc(0),
  );
  assert.equal(ok.writes.length, 0);
  assert.equal(globalThis[key].quicDialer, null);
});
