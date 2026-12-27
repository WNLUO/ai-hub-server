'use strict';

// 2026-12-26：登录自启的定向测试。HOME 与数据目录逐条用临时目录替换，命令执行器全部是
// 记录调用的假体，不跑真实 launchctl / reg，也不碰用户主目录。顺带覆盖 /api/desktop/*
// 的契约和 /api/health 的 pairing 真读数。
// 2026-12-27：桌面状态多了 codexDesktop 读数，这里注入假体并把断言补齐（不再依赖本机真实设置）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createAutostart } = require('../src/autostart.js');
const { createServer } = require('../src/server.js');
const { health } = require('../src/diagnostics.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autostart-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t, options = {}) {
  const root = tempDir(t, options.label || 'home');
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const calls = [];
  const appPath = options.appPath === undefined ? '/Applications/AI-HUB Server.app' : options.appPath;
  const platform = options.platform || 'darwin';
  const runCommand = async (command, args, opts) => {
    calls.push({ command, args, opts });
    if (options.fail && options.fail(command, args)) throw new Error('命令执行失败');
    return '';
  };
  const create = (overrides = {}) => createAutostart({
    appPath,
    platform,
    homeDir,
    dataDir,
    uid: 501,
    runCommand,
    ...overrides,
  });
  return { homeDir, dataDir, calls, create, service: create(), appPath, platform };
}

async function startServer(t, deps, mode) {
  const server = createServer({ deps, ...(mode ? { mode } : {}) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function call(base, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(`${base}${pathname}`, {
      method,
      headers: {
        ...(payload === null ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }),
        ...(method !== 'GET' && method !== 'OPTIONS' ? { origin: 'http://127.0.0.1:5173' } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('无 APP_PATH 时 supported=false，启用不写任何文件', async (t) => {
  const env = setup(t, { appPath: '', platform: 'darwin' });
  assert.deepEqual(env.service.status(), { supported: false, enabled: false, startHidden: false, error: '' });
  const result = await env.service.set({ enabled: true, startHidden: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /不支持/);
  assert.deepEqual(env.calls, []);
  assert.equal(fs.existsSync(env.dataDir), false);
  assert.equal(fs.existsSync(env.homeDir), false);
  assert.deepEqual(env.service.status(), { supported: false, enabled: false, startHidden: false, error: result.error });
});

test('不认识的平台 supported=false，同样不落地', async (t) => {
  const env = setup(t, { platform: 'freebsd', appPath: '/usr/local/bin/ai-hub-server' });
  assert.equal(env.service.status().supported, false);
  const result = await env.service.set({ enabled: true });
  assert.equal(result.ok, false);
  assert.deepEqual(env.calls, []);
  assert.equal(fs.existsSync(env.dataDir), false);
});

test('macOS 写 LaunchAgent 并 bootstrap，关闭后删文件并 bootout', async (t) => {
  const env = setup(t);
  const plistFile = path.join(env.homeDir, 'Library', 'LaunchAgents', 'com.dsh.desktop.autostart.plist');
  const enabled = await env.service.set({ enabled: true });
  assert.deepEqual(enabled, { ok: true, error: '' });

  const plist = fs.readFileSync(plistFile, 'utf8');
  assert.match(plist, /<key>Label<\/key>\s*<string>com\.dsh\.desktop\.autostart<\/string>/);
  assert.match(plist, /<string>\/usr\/bin\/open<\/string>/);
  assert.match(plist, /<string>-a<\/string>/);
  assert.ok(plist.includes('<string>/Applications/AI-HUB Server.app</string>'));
  assert.doesNotMatch(plist, /--hidden/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.deepEqual(env.calls.map(({ command, args }) => [command, args]), [
    ['launchctl', ['bootstrap', 'gui/501', plistFile]],
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.dataDir, 'autostart.json'), 'utf8')), {
    enabled: true,
    startHidden: false,
  });
  assert.deepEqual(env.service.status(), { supported: true, enabled: true, startHidden: false, error: '' });

  // 已启用时再切 startHidden：先 bootout 旧的再 bootstrap 新的，不能卡在 already loaded。
  env.calls.length = 0;
  const toggled = await env.service.set({ startHidden: true });
  assert.deepEqual(toggled, { ok: true, error: '' });
  const updated = fs.readFileSync(plistFile, 'utf8');
  assert.match(updated, /<string>--args<\/string>\s*<string>--hidden<\/string>/);
  assert.deepEqual(env.calls.map(({ command, args }) => [command, args]), [
    ['launchctl', ['bootout', 'gui/501', plistFile]],
    ['launchctl', ['bootstrap', 'gui/501', plistFile]],
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.dataDir, 'autostart.json'), 'utf8')), {
    enabled: true,
    startHidden: true,
  });

  env.calls.length = 0;
  const disabled = await env.service.set({ enabled: false });
  assert.deepEqual(disabled, { ok: true, error: '' });
  assert.equal(fs.existsSync(plistFile), false);
  assert.deepEqual(env.calls[0].args, ['bootout', 'gui/501', plistFile]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.dataDir, 'autostart.json'), 'utf8')), {
    enabled: false,
    startHidden: true,
  });
});

test('macOS bootstrap/bootout 失败时退回 load -w / unload', async (t) => {
  const env = setup(t, { fail: (_command, args) => args[0] === 'bootstrap' || args[0] === 'bootout' });
  const enabled = await env.service.set({ enabled: true, startHidden: true });
  assert.equal(enabled.ok, true);
  assert.deepEqual(env.calls.map((call) => call.args[0]), ['bootstrap', 'load']);
  assert.equal(env.calls[1].args[1], '-w');

  env.calls.length = 0;
  const disabled = await env.service.set({ enabled: false });
  assert.equal(disabled.ok, true);
  assert.deepEqual(env.calls.map((call) => call.args[0]), ['bootout', 'unload']);
});

test('Windows 写 HKCU Run 的带引号命令，关闭时 reg delete', async (t) => {
  const exe = 'C:\\Program Files\\AI-HUB Server\\ai-hub-server.exe';
  const env = setup(t, { platform: 'win32', appPath: exe });
  const enabled = await env.service.set({ enabled: true, startHidden: true });
  assert.deepEqual(enabled, { ok: true, error: '' });
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].command, 'reg');
  const add = env.calls[0].args;
  assert.equal(add[0], 'add');
  assert.equal(add[1], 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
  assert.equal(add[add.indexOf('/v') + 1], 'AI-HUB Server');
  assert.equal(add[add.indexOf('/t') + 1], 'REG_SZ');
  assert.equal(add[add.indexOf('/d') + 1], `"${exe}" --hidden`);
  assert.equal(add[add.length - 1], '/f');
  assert.equal(fs.existsSync(path.join(env.homeDir, '.config')), false);

  env.calls.length = 0;
  const visible = await env.service.set({ startHidden: false });
  assert.equal(visible.ok, true);
  assert.equal(env.calls[0].args[0], 'add');
  assert.equal(env.calls[0].args[env.calls[0].args.indexOf('/d') + 1], `"${exe}"`);

  env.calls.length = 0;
  const disabled = await env.service.set({ enabled: false });
  assert.equal(disabled.ok, true);
  assert.equal(env.calls[0].command, 'reg');
  assert.equal(env.calls[0].args[0], 'delete');
  assert.equal(env.calls[0].args[1], 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
  assert.equal(env.calls[0].args[env.calls[0].args.indexOf('/v') + 1], 'AI-HUB Server');
});

test('Linux 写 XDG autostart 文件，关闭后删除', async (t) => {
  const env = setup(t, { platform: 'linux', appPath: '/opt/ai-hub/ai-hub-server' });
  const enabled = await env.service.set({ enabled: true, startHidden: true });
  assert.equal(enabled.ok, true);
  const file = path.join(env.homeDir, '.config', 'autostart', 'ai-hub-server.desktop');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^\[Desktop Entry\]$/m);
  assert.match(text, /^Type=Application$/m);
  assert.match(text, /^Exec=\/opt\/ai-hub\/ai-hub-server --hidden$/m);
  assert.match(text, /^X-GNOME-Autostart-enabled=true$/m);
  assert.deepEqual(env.calls, []);

  const visible = await env.service.set({ startHidden: false });
  assert.equal(visible.ok, true);
  assert.match(fs.readFileSync(file, 'utf8'), /^Exec=\/opt\/ai-hub\/ai-hub-server$/m);

  const disabled = await env.service.set({ enabled: false });
  assert.equal(disabled.ok, true);
  assert.equal(fs.existsSync(file), false);
});

test('配置读写往返：startHidden 变化落盘，换实例后仍能读回', async (t) => {
  const env = setup(t, { platform: 'linux', appPath: '/opt/ai-hub/ai-hub-server' });
  assert.deepEqual(env.service.status(), { supported: true, enabled: false, startHidden: false, error: '' });
  assert.equal((await env.service.set({ startHidden: true })).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.dataDir, 'autostart.json'), 'utf8')), {
    enabled: false,
    startHidden: true,
  });

  const again = env.create();
  assert.deepEqual(again.status(), { supported: true, enabled: false, startHidden: true, error: '' });
  assert.equal((await again.set({ enabled: true })).ok, true);
  assert.deepEqual(env.create().status(), { supported: true, enabled: true, startHidden: true, error: '' });
  assert.equal((await again.set({ startHidden: false })).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.dataDir, 'autostart.json'), 'utf8')), {
    enabled: true,
    startHidden: false,
  });
});

test('模块层拒绝非布尔参数，不改配置也不跑命令', async (t) => {
  const env = setup(t, { platform: 'linux', appPath: '/opt/ai-hub/ai-hub-server' });
  for (const bad of [{ enabled: 'yes' }, { startHidden: 1 }]) {
    const result = await env.service.set(bad);
    assert.equal(result.ok, false);
    assert.match(result.error, /布尔值/);
  }
  assert.equal(fs.existsSync(path.join(env.dataDir, 'autostart.json')), false);
  assert.deepEqual(env.calls, []);
});

test('命令执行失败返回 error 而不抛出，配置不标成已启用', async (t) => {
  const env = setup(t, { fail: () => true });
  const result = await env.service.set({ enabled: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /注册登录项失败/);
  assert.equal(fs.existsSync(path.join(env.dataDir, 'autostart.json')), false);
  const status = env.service.status();
  assert.equal(status.enabled, false);
  assert.equal(status.error, result.error);
  assert.equal(fs.existsSync(path.join(env.homeDir, 'Library', 'LaunchAgents', 'com.dsh.desktop.autostart.plist')), true);
  assert.equal(env.calls.length, 2);
});

test('/api/desktop/status 与 /api/desktop/autostart 按契约转发，参数不合法回 400', async (t) => {
  const prevVersion = process.env.DSH_DESKTOP_SHELL_VERSION;
  const prevPath = process.env.DSH_DESKTOP_APP_PATH;
  process.env.DSH_DESKTOP_SHELL_VERSION = '1.2.3';
  process.env.DSH_DESKTOP_APP_PATH = '/Applications/AI-HUB Server.app';
  t.after(() => {
    if (prevVersion === undefined) delete process.env.DSH_DESKTOP_SHELL_VERSION;
    else process.env.DSH_DESKTOP_SHELL_VERSION = prevVersion;
    if (prevPath === undefined) delete process.env.DSH_DESKTOP_APP_PATH;
    else process.env.DSH_DESKTOP_APP_PATH = prevPath;
  });

  const calls = [];
  let state = { supported: true, enabled: false, startHidden: false, error: '' };
  let failure = '';
  const autostart = {
    status: () => ({ ...state }),
    set: async (patch) => {
      calls.push(patch);
      if (failure) return { ok: false, error: failure };
      state = { ...state, ...patch, error: '' };
      return { ok: true, error: '' };
    },
  };
  const codexDesktop = {
    status: () => ({ supported: true, platform: 'darwin', autoReconnect: false }),
    set: (patch) => ({ supported: true, platform: 'darwin', autoReconnect: false, ...patch }),
  };
  const base = await startServer(t, { autostart, codexDesktop });

  const status = await call(base, 'GET', '/api/desktop/status');
  assert.equal(status.status, 200);
  assert.deepEqual(status.json, {
    ok: true,
    shellVersion: '1.2.3',
    platform: process.platform,
    appPath: '/Applications/AI-HUB Server.app',
    autostart: { supported: true, enabled: false, startHidden: false, error: '' },
    codexDesktop: { supported: true, platform: 'darwin', autoReconnect: false },
    pluginHost: null,
  });

  const toggled = await call(base, 'POST', '/api/desktop/autostart', { enabled: true, startHidden: true });
  assert.equal(toggled.status, 200);
  assert.deepEqual(toggled.json, {
    ok: true,
    autostart: { supported: true, enabled: true, startHidden: true, error: '' },
  });
  assert.deepEqual(calls, [{ enabled: true, startHidden: true }]);

  const bad = await call(base, 'POST', '/api/desktop/autostart', { enabled: 'yes' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  assert.match(bad.json.error, /布尔/);

  failure = '写入登录项失败：磁盘只读';
  const failed = await call(base, 'POST', '/api/desktop/autostart', { enabled: true });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.json, { ok: false, error: failure });
  assert.equal(calls.length, 2);
});

test('/api/health 设备模式 pairing 读 pairingManager 真读数', async (t) => {
  const prevLan = process.env.DSH_DESKTOP_LAN_PORT;
  process.env.DSH_DESKTOP_LAN_PORT = '40000';
  t.after(() => {
    if (prevLan === undefined) delete process.env.DSH_DESKTOP_LAN_PORT;
    else process.env.DSH_DESKTOP_LAN_PORT = prevLan;
  });

  const base = await startServer(t, {
    diagnostics: { health },
    pairingManager: {
      status: async () => ({ ok: true, paired: true, devices: [{ deviceId: 'a' }, { deviceId: 'b' }] }),
    },
  });
  const res = await call(base, 'GET', '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.services.pairing, { healthy: true, paired: true, deviceCount: 2 });
});

test('/api/health 总控模式 pairing 仍按设备数组计数', async (t) => {
  const base = await startServer(t, {
    diagnostics: { health },
    deviceSupervisor: {
      list: () => ({ ok: true, devices: [{ id: 'd1', status: 'running' }, { id: 'd2', status: 'running' }] }),
    },
  }, 'supervisor');
  const res = await call(base, 'GET', '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.services.pairing, { healthy: true, paired: false, deviceCount: 2 });
});
