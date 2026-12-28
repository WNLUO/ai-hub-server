'use strict';

// 2026-12-20：Codex 桌面端端口接管测试。注入假 socket、假进程与端口探测，
// 不起真实 Codex 进程、不改本机端口。
// 2026-12-28：需求变更（审计收口）：只接管带本方归属标记的服务，并验证 detached 保活。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createCodexDesktopBackend } = require('../src/vendor-adapters/codex-desktop.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-codex-port-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const OWNER = 'dsh-owner-token-test';

function writePortFile(dir, port, owner = OWNER) {
  fs.writeFileSync(path.join(dir, 'codex-app-server.json'), `${JSON.stringify({ port, owner })}\n`, 'utf8');
}

function readPortFile(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'codex-app-server.json'), 'utf8')).port;
}

function readPortOwner(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'codex-app-server.json'), 'utf8')).owner;
}

function ownerExecFile(owner = OWNER) {
  return (command, args, _options, callback) => {
    let stdout = '';
    if (command === '/bin/ps' && args[0] === 'eww') stdout = `DSH_CODEX_APP_SERVER_OWNER=${owner}`;
    if (typeof callback === 'function') process.nextTick(callback, null, stdout, '');
  };
}

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    setTimeout(() => this.emit('open', {}), 0);
  }
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(fn);
  }
  emit(name, event) {
    for (const fn of this.listeners.get(name) || []) fn(event);
  }
  send(raw) {
    const message = JSON.parse(raw);
    if (message.id === undefined) return;
    setTimeout(() => this.emit('message', { data: JSON.stringify({ id: message.id, result: {} }) }), 0);
  }
  close() {}
}

function spawnSpy(calls) {
  return (command, args) => {
    calls.push({ command, args });
    const proc = new EventEmitter();
    proc.kill = () => {};
    return proc;
  };
}

test('端口被我们上次的服务占着：直接接管，不新起进程也不换地址', async (t) => {
  const dir = tempDir(t);
  const port = 4545;
  writePortFile(dir, port);
  const spawnCalls = [];
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex',
    platform: 'darwin',
    env: {},
    spawn: spawnSpy(spawnCalls),
    execFile: ownerExecFile(),
    WebSocketImpl: FakeSocket,
    getPort: async () => 9999,
    isPortFree: async () => false,
    portOwner: async () => ({ pid: 42, command: `/usr/local/bin/codex app-server --listen ws://127.0.0.1:${port}` }),
    dataDir: dir,
  });
  t.after(() => backend.close());

  await backend.connect();

  assert.equal(backend.connected, true);
  assert.equal(backend.url, `ws://127.0.0.1:${port}`);
  assert.equal(spawnCalls.length, 0, '接管不该再起一个 app-server');
  assert.equal(readPortFile(dir), port);
});

test('端口被外部 Codex app-server 占着（无本方归属标记）：不接管，换端口自己起', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, 4550);
  const spawnCalls = [];
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex',
    platform: 'darwin',
    env: {},
    spawn: spawnSpy(spawnCalls),
    execFile: ownerExecFile('some-other-app'),
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    isPortFree: async () => false,
    portOwner: async () => ({ pid: 42, command: '/usr/local/bin/codex app-server --listen ws://127.0.0.1:4550' }),
    dataDir: dir,
    startupTimeoutMs: 1500,
  });
  t.after(() => backend.close());

  await backend.connect();

  assert.equal(backend.url, `ws://127.0.0.1:${port}`);
  assert.equal(spawnCalls.length, 1, '别人的 codex app-server 不能认领');
  assert.equal(readPortFile(dir), port);
  assert.ok(readPortOwner(dir), '新端口要写下本方归属标记');
});

test('共享服务写归属标记并 detached 保活，桌面核心退出后不随进程组被收走', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, port);
  const spawnCalls = [];
  let unrefCount = 0;
  const spawn = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    const proc = new EventEmitter();
    proc.kill = () => {};
    proc.unref = () => { unrefCount += 1; };
    return proc;
  };
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex',
    platform: 'darwin',
    env: {},
    spawn,
    execFile: ownerExecFile(),
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    isPortFree: async () => true,
    portOwner: async () => null,
    dataDir: dir,
    keepServerOnClose: true,
    startupTimeoutMs: 1500,
  });
  t.after(() => backend.close());

  await backend.connect();

  assert.equal(spawnCalls[0].options.detached, true);
  assert.equal(spawnCalls[0].options.env.DSH_CODEX_APP_SERVER_OWNER, OWNER);
  assert.ok(unrefCount >= 1);
});

test('Windows 读不到服务环境变量，保存端口被占时不认领', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, 4552);
  const spawnCalls = [];
  const backend = createCodexDesktopBackend({
    cliPath: 'C:\\Codex\\codex.exe',
    platform: 'win32',
    env: {},
    spawn: spawnSpy(spawnCalls),
    execFile: ownerExecFile(),
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    isPortFree: async () => false,
    portOwner: async () => ({ pid: 42, command: 'C:\\Codex\\codex.exe app-server --listen ws://127.0.0.1:4552' }),
    dataDir: dir,
    startupTimeoutMs: 1500,
  });
  t.after(() => backend.close());

  await backend.connect();

  assert.equal(spawnCalls.length, 1, 'Windows 不能只凭命令行相似就接管');
  assert.equal(backend.url, `ws://127.0.0.1:${port}`);
});

test('端口被别的程序占着：换端口并起自己的服务', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, 4546);
  const spawnCalls = [];
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex',
    platform: 'darwin',
    env: {},
    spawn: spawnSpy(spawnCalls),
    execFile: () => {},
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    isPortFree: async () => false,
    portOwner: async () => ({ pid: 7, command: '/usr/bin/python3 /srv/app-server.py' }),
    dataDir: dir,
    startupTimeoutMs: 1500,
  });
  t.after(() => backend.close());

  await backend.connect();

  assert.equal(backend.connected, true);
  assert.equal(backend.url, `ws://127.0.0.1:${port}`);
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0].args, ['app-server', '--listen', `ws://127.0.0.1:${port}`]);
  assert.equal(readPortFile(dir), port);
});

test('占着端口的是 Codex 服务但接管失败：退回新端口自己起', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, 4547);
  const spawnCalls = [];
  // 接管那条连接失败，换成自己的端口后要能连上。
  class BrokenOnSavedPort extends FakeSocket {
    constructor(url) {
      if (url === 'ws://127.0.0.1:4547') throw new Error('connect ECONNREFUSED');
      super(url);
    }
  }
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex',
    platform: 'darwin',
    env: {},
    spawn: spawnSpy(spawnCalls),
    execFile: () => {},
    WebSocketImpl: BrokenOnSavedPort,
    getPort: async () => port,
    isPortFree: async () => false,
    portOwner: async () => ({ pid: 42, command: '/usr/local/bin/codex app-server' }),
    dataDir: dir,
    startupTimeoutMs: 1500,
  });
  t.after(() => backend.close());

  await backend.connect();

  assert.equal(backend.connected, true);
  assert.equal(backend.url, `ws://127.0.0.1:${port}`);
  assert.equal(spawnCalls.length, 1);
});

test('独立 CLI 用单独的端口文件，且看见共享服务也不接管', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, 4548);
  fs.writeFileSync(path.join(dir, 'codex-cli-app-server.json'), `${JSON.stringify({ port: 4548 })}\n`, 'utf8');
  const spawnCalls = [];
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex-cli',
    platform: 'darwin',
    env: {},
    spawn: spawnSpy(spawnCalls),
    execFile: () => {},
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    isPortFree: async (value) => value === port,
    portOwner: async () => ({ pid: 42, command: '/usr/local/bin/codex app-server --listen ws://127.0.0.1:4548' }),
    dataDir: dir,
    portFileName: 'codex-cli-app-server.json',
    allowAdopt: false,
    startupTimeoutMs: 1500,
  });
  t.after(() => backend.close());

  await backend.connect();

  assert.equal(backend.url, `ws://127.0.0.1:${port}`);
  assert.equal(spawnCalls.length, 1, '独立会话必须自己起 CLI，不接管共享服务');
  assert.equal(readPortFile(dir), 4548, '共享桌面端的端口记录保持不变');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'codex-cli-app-server.json'), 'utf8')).port, port);
});

test('共享桌面服务普通 close 只断连接，不杀桌面窗口还在用的 app-server', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, 4599);
  const spawnCalls = [];
  const kills = [];
  const spawn = (command, args) => {
    spawnCalls.push({ command, args });
    const proc = new EventEmitter();
    proc.kill = (signal) => { kills.push(signal); return true; };
    proc.unref = () => {};
    return proc;
  };
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex',
    platform: 'darwin',
    env: {},
    spawn,
    execFile: () => {},
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    isPortFree: async () => false,
    portOwner: async () => ({ pid: 7, command: '/usr/bin/python3 /srv/app-server.py' }),
    dataDir: dir,
    startupTimeoutMs: 1500,
    keepServerOnClose: true,
  });

  await backend.connect();
  assert.equal(spawnCalls.length, 1);
  await backend.close();
  assert.equal(kills.length, 0, '共享服务归桌面窗口所有，适配器换代时不能把它杀掉');
  assert.equal(backend.connected, false);
});

test('独立 CLI 的后台仍由适配器自己回收', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  writePortFile(dir, 4600);
  const kills = [];
  const spawn = () => {
    const proc = new EventEmitter();
    proc.kill = (signal) => { kills.push(signal); return true; };
    proc.unref = () => {};
    return proc;
  };
  const backend = createCodexDesktopBackend({
    cliPath: '/fake/codex-cli',
    platform: 'darwin',
    env: {},
    spawn,
    execFile: () => {},
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    isPortFree: async () => false,
    portOwner: async () => ({ pid: 7, command: '/usr/bin/python3 /srv/app-server.py' }),
    dataDir: dir,
    portFileName: 'codex-cli-app-server.json',
    allowAdopt: false,
    startupTimeoutMs: 1500,
  });

  await backend.connect();
  await backend.close();
  assert.ok(kills.includes('SIGTERM'), '独立 CLI 的后台不该泄漏');
});
