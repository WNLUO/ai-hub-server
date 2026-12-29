'use strict';

// 2026-12-20：Codex 桌面端不再自动打开/重启，改为 desktopNotice() 给出提示、用户点按钮后
// runNoticeAction() 执行。测试用假 spawn/execFile/launchDesktop 与假后端，不起真实应用、不联网。
// 2026-12-28：需求变更（用户定）：未打开只是中性提醒、文案简短，按新口径更新断言。
// 2026-12-28：审计补守卫：「env 对但服务不可用」「多个主进程」「服务没起来时不自动重开窗口」。
// 2026-12-28：正常加载会话不误报冲突；只在实测到「另一边占着会话」错误时提示，释放改为手动动作。
// 2026-12-30：Windows 执行别名 PID 与真实 ChatGPT.exe PID 不同、tasklist 探测失败的回归守卫；
// 自动重开改为每次确认接上后最多一次，不再无限重试。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  createCodexDesktopAdapter,
  createCodexDesktopBackend,
} = require('../src/vendor-adapters/codex-desktop.js');

const APP_PATH = '/Applications/ChatGPT.app';
const CLI_PATH = path.join(APP_PATH, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex');
const APP_URL = 'ws://127.0.0.1:45678';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-codex-desktop-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createPeer(child) {
  let buffer = '';
  const queue = [];
  const waiters = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try { queue.push(JSON.parse(line)); } catch { /* 坏行忽略 */ }
      }
      index = buffer.indexOf('\n');
    }
    flush();
  });

  function flush() {
    for (let i = 0; i < waiters.length;) {
      const waiter = waiters[i];
      const found = queue.findIndex(waiter.predicate);
      if (found < 0) {
        i += 1;
        continue;
      }
      const [message] = queue.splice(found, 1);
      waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  function wait(predicate, timeoutMs = 1500) {
    const existing = queue.findIndex(predicate);
    if (existing >= 0) return Promise.resolve(queue.splice(existing, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        reject(new Error('等待适配器输出超时'));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  return { wait, send };
}

function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('等待条件超时'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

/**
 * 假 execFile 维护一份进程状态：pgrep / ps / osascript / pkill / tasklist / taskkill 都只读写这份状态。
 * 断言的是调用序列，不会碰真实进程。
 */
function createDesktopHarness(t, {
  platform = 'darwin',
  running = false,
  url = '',
  found = true,
  launchDesktop = null,
  autoReconnect = null,
  autoReconnectIntervalMs = null,
  autoReconnectCooldownMs = null,
  serverProbe = null,
  serverUp = true,
  resumeError = null,
  tasklistFails = false,
} = {}) {
  const dir = tempDir(t);
  const state = { running, url, pid: 7777, aliasPid: 4321, pids: ['4242'], winPids: [], envByPid: {}, serverUp };
  const appPath = platform === 'win32' ? 'C:\\OpenAI\\Codex\\ChatGPT.exe' : APP_PATH;
  const cliPath = platform === 'win32' ? 'C:\\OpenAI\\Codex\\resources\\codex.exe' : CLI_PATH;
  const execCalls = [];
  const execFile = (command, args, _options, callback) => {
    execCalls.push({ command, args });
    let stdout = '';
    if (command === '/usr/bin/pgrep') {
      stdout = state.running ? `${state.pids.join('\n')}\n` : '';
    } else if (command === '/bin/ps') {
      const pid = String(args[2] || '').trim();
      const url = Object.prototype.hasOwnProperty.call(state.envByPid, pid) ? state.envByPid[pid] : state.url;
      stdout = state.running && url ? `CODEX_APP_SERVER_WS_URL=${url}` : '';
    } else if (command === '/usr/bin/osascript' || command === '/usr/bin/pkill' || command === 'taskkill') {
      state.running = false;
      state.url = '';
    } else if (command === 'tasklist') {
      const filter = args[2] || '';
      if (filter.startsWith('PID eq ')) {
        const pid = Number(filter.slice('PID eq '.length).trim());
        stdout = state.running && pid === state.pid ? `ChatGPT.exe ${pid} Console 1 10,000 K\n` : '';
      } else {
        if (tasklistFails) return process.nextTick(callback, new Error('tasklist 探测失败'), '', '');
        const pids = state.running ? (state.winPids.length ? state.winPids : [state.pid]) : [];
        stdout = args.includes('/FO')
          ? pids.map((pid) => `"ChatGPT.exe","${pid}","Console","1","10,000 K"\n`).join('')
          : (pids.length
            ? pids.map((pid) => `ChatGPT.exe ${pid} Console 1 10,000 K\n`).join('')
            : 'INFO: No tasks are running which match the specified criteria.\n');
      }
    }
    if (typeof callback === 'function') process.nextTick(callback, null, stdout, '');
  };

  const spawnCalls = [];
  const spawn = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    const proc = new EventEmitter();
    proc.unref = () => {};
    proc.kill = () => {};
    // Windows 应用执行别名是中转启动器，PID 与真正起来的 ChatGPT.exe 不同。
    proc.pid = platform === 'win32' ? state.aliasPid : state.pid;
    if (command === '/usr/bin/open') {
      // open --env 把地址交给新窗口；之后的 ps 就能读到同一个地址。
      state.running = true;
      state.url = options && options.env ? options.env.CODEX_APP_SERVER_WS_URL || '' : '';
    } else if (platform === 'win32') {
      state.running = true;
      state.url = options && options.env ? options.env.CODEX_APP_SERVER_WS_URL || '' : '';
    }
    setTimeout(() => proc.emit('exit', 0), 0);
    return proc;
  };

  const emitter = new EventEmitter();
  const requests = [];
  const backend = {
    connected: true,
    url: APP_URL,
    connectCount: 0,
    connect: async () => { backend.connectCount += 1; },
    close: async () => {},
    on: emitter.on.bind(emitter),
    request: async (method, params) => {
      requests.push({ method, params });
      if (method === 'thread/resume' && resumeError) throw new Error(resumeError);
      return {};
    },
  };
  backend.requests = requests;

  const detector = () => ({
    found,
    appPath: found ? appPath : null,
    cliPath: found ? cliPath : null,
    appName: 'ChatGPT',
    platform,
    reason: found ? '' : 'app-not-found',
  });

  const adapter = createCodexDesktopAdapter({
    backendFactory: async () => backend,
    detector,
    execFile,
    spawn,
    platform,
    env: {},
    homeDir: dir,
    dataDir: dir,
    launchDesktop,
    serverProbe: serverProbe || (async () => state.serverUp),
    ...(autoReconnect ? { autoReconnect } : {}),
    ...(autoReconnectIntervalMs ? { autoReconnectIntervalMs } : {}),
    ...(autoReconnectCooldownMs ? { autoReconnectCooldownMs } : {}),
  });
  t.after(() => adapter.kill());
  return {
    adapter,
    backend,
    peer: createPeer(adapter),
    state,
    execCalls,
    spawnCalls,
    dir,
  };
}

async function connectPeer(peer, backend) {
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  await waitFor(() => backend.connectCount === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test('connect() 只起自己的 app-server，不再打开或重启桌面端', async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const spawnCalls = [];
  const spawn = (command, args) => {
    spawnCalls.push({ command, args });
    const proc = new EventEmitter();
    proc.kill = () => {};
    return proc;
  };
  const execCalls = [];
  const execFile = (command, args) => { execCalls.push({ command, args }); };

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

  const backend = createCodexDesktopBackend({
    cliPath: CLI_PATH,
    appPath: APP_PATH,
    platform: 'darwin',
    env: {},
    spawn,
    execFile,
    WebSocketImpl: FakeSocket,
    getPort: async () => port,
    startupTimeoutMs: 2000,
    dataDir: dir,
  });
  t.after(() => backend.close());

  await backend.connect();
  assert.equal(backend.connected, true);
  assert.equal(backend.url, `ws://127.0.0.1:${port}`);
  assert.deepEqual(spawnCalls.map((call) => call.command), [CLI_PATH]);
  assert.deepEqual(spawnCalls[0].args, ['app-server', '--listen', `ws://127.0.0.1:${port}`]);
  assert.equal(execCalls.length, 0, 'connect 不再调用 osascript/pkill 去动桌面端');
});

test('macOS 未运行时给出启动提示，动作只负责带地址打开', async (t) => {
  const { adapter, backend, peer } = createDesktopHarness(t, { running: false });
  await connectPeer(peer, backend);
  const notice = await adapter.desktopNotice();
  assert.deepEqual(notice, {
    id: 'codex-desktop-launch',
    tone: 'info',
    title: 'Codex 桌面端还没打开',
    body: '不影响远程使用。想在桌面上也看到，点下面打开就行。',
    action: {
      id: 'launch-codex-desktop',
      label: '打开 Codex 桌面端',
      confirm: {
        title: '打开 Codex 桌面端？',
        body: '会启动 Codex 桌面端，并让它连上这次启动的 Codex 服务。',
        confirmLabel: '打开',
        destructive: false,
      },
    },
  });
});

test('macOS 已连本次地址时不给提示，连别的地址时提示重启', async (t) => {
  const harness = createDesktopHarness(t, { running: true, url: APP_URL });
  await connectPeer(harness.peer, harness.backend);
  assert.equal(await harness.adapter.desktopNotice(), null);

  harness.state.url = 'ws://127.0.0.1:9999';
  const notice = await harness.adapter.desktopNotice();
  assert.equal(notice.id, 'codex-desktop-restart');
  assert.equal(notice.action.id, 'restart-codex-desktop');
  assert.equal(notice.action.confirm.destructive, true);
  assert.match(notice.body, /正在跑的任务会中断/);
});

test('macOS 环境变量对得上但共享服务已不可用：仍提示重启，不假装已接上', async (t) => {
  const harness = createDesktopHarness(t, { running: true, url: APP_URL });
  await connectPeer(harness.peer, harness.backend);
  harness.state.serverUp = false;
  const notice = await harness.adapter.desktopNotice();
  assert.equal(notice.id, 'codex-desktop-restart', '服务死了不能因为 env 没变就报正常');
  assert.equal(notice.action.id, 'restart-codex-desktop');
});

test('macOS pgrep 列出多个进程时逐个查，不因第一个 helper 没地址就误报重启', async (t) => {
  const harness = createDesktopHarness(t, { running: true, url: APP_URL });
  await connectPeer(harness.peer, harness.backend);
  harness.state.pids = ['100', '200'];
  harness.state.envByPid = { '100': '', '200': APP_URL };
  assert.equal(await harness.adapter.desktopNotice(), null, '第二个主进程连着本次地址就算已接上');
  harness.state.envByPid = { '100': '', '200': 'ws://127.0.0.1:9999' };
  assert.equal((await harness.adapter.desktopNotice()).id, 'codex-desktop-restart');
});

test('共享服务没起来时自动接上不重开窗口，避免和用户抢窗口', async (t) => {
  const harness = createDesktopHarness(t, {
    running: true,
    url: 'ws://127.0.0.1:9999',
    autoReconnect: () => true,
    autoReconnectIntervalMs: 20,
    serverUp: false,
  });
  await connectPeer(harness.peer, harness.backend);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(harness.spawnCalls.filter((call) => call.command === '/usr/bin/open').length, 0);
});

test('正常加载会话不算冲突：两边都能用时不给误报提示', async (t) => {
  const harness = createDesktopHarness(t, { running: true, url: APP_URL });
  await connectPeer(harness.peer, harness.backend);

  harness.peer.send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'thread-1' } });
  const loaded = await harness.peer.wait((msg) => msg.id === 2);
  assert.equal(loaded.error, undefined);
  assert.ok(harness.backend.requests.some((call) => call.method === 'thread/resume' && call.params.threadId === 'thread-1'));
  assert.equal(await harness.adapter.desktopNotice(), null, 'thread/resume 成功只是本方加载，不能当成冲突');
  assert.equal(await harness.adapter.releaseHeldThreads(), 1);
  assert.ok(harness.backend.requests.some((call) => call.method === 'thread/unsubscribe' && call.params.threadId === 'thread-1'));
});

test('实测到会话被另一边占着时才提示，点重试后清掉', async (t) => {
  const harness = createDesktopHarness(t, { running: true, url: APP_URL, resumeError: 'Thread is already open in another app' });
  await connectPeer(harness.peer, harness.backend);
  harness.peer.send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'thread-2' } });
  const blocked = await harness.peer.wait((msg) => msg.id === 2);
  assert.ok(blocked.error, '被另一边占着时这边打开失败，不能假装成功');
  const notice = await harness.adapter.desktopNotice();
  assert.equal(notice.id, 'codex-desktop-session-blocked');
  assert.equal(notice.action.id, 'retry-codex-desktop-sessions');
  assert.equal(await harness.adapter.runNoticeAction('retry-codex-desktop-sessions'), null);
  assert.equal(await harness.adapter.desktopNotice(), null);
});

test('会话关闭后释放本方占用记录', async (t) => {
  const harness = createDesktopHarness(t, { running: true, url: APP_URL });
  await connectPeer(harness.peer, harness.backend);
  harness.peer.send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'thread-2' } });
  await harness.peer.wait((msg) => msg.id === 2);

  harness.peer.send({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId: 'thread-2' } });
  await harness.peer.wait((msg) => msg.id === 3);
  assert.equal(await harness.adapter.releaseHeldThreads(), 0);
});

test('没安装、尚未连接、standalone 都不产生提示', async (t) => {
  const missing = createDesktopHarness(t, { found: false, running: true, url: APP_URL });
  await connectPeer(missing.peer, missing.backend);
  assert.equal(await missing.adapter.desktopNotice(), null);

  const idle = createDesktopHarness(t, { running: true, url: APP_URL });
  assert.equal(await idle.adapter.desktopNotice(), null);

  const dir = tempDir(t);
  const emitter = new EventEmitter();
  const standaloneBackend = {
    connected: true,
    url: APP_URL,
    connect: async () => {},
    close: async () => {},
    on: emitter.on.bind(emitter),
    request: async () => ({}),
  };
  const standalone = createCodexDesktopAdapter({
    backendFactory: async () => standaloneBackend,
    detector: () => ({ found: true, appPath: APP_PATH, cliPath: CLI_PATH, platform: 'darwin' }),
    execFile: () => {},
    spawn: () => new EventEmitter(),
    platform: 'darwin',
    env: {},
    homeDir: dir,
    dataDir: dir,
    standalone: true,
  });
  t.after(() => standalone.kill());
  const standalonePeer = createPeer(standalone);
  standalonePeer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await standalonePeer.wait((message) => message.id === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await standalone.desktopNotice(), null);
});

test('Windows 用 tasklist 判断状态：没跑给启动提示，在跑给重启提示', async (t) => {
  const stopped = createDesktopHarness(t, { platform: 'win32', running: false });
  await connectPeer(stopped.peer, stopped.backend);
  const launch = await stopped.adapter.desktopNotice();
  assert.equal(launch.id, 'codex-desktop-launch');
  assert.ok(stopped.execCalls.some((call) => call.command === 'tasklist'));

  const running = createDesktopHarness(t, { platform: 'win32', running: true });
  await connectPeer(running.peer, running.backend);
  const restart = await running.adapter.desktopNotice();
  assert.equal(restart.id, 'codex-desktop-restart');
  assert.equal(restart.action.confirm.destructive, true);
});

test('Windows 点启动后同一进程在跑就不再提示，进程被换掉才提示重启', async (t) => {
  const harness = createDesktopHarness(t, { platform: 'win32', running: false });
  await connectPeer(harness.peer, harness.backend);
  assert.equal((await harness.adapter.desktopNotice()).id, 'codex-desktop-launch');
  assert.equal(await harness.adapter.runNoticeAction('launch-codex-desktop'), null);
  assert.equal(harness.state.url, APP_URL);
  assert.equal(await harness.adapter.desktopNotice(), null);

  harness.state.pid = 8888;
  assert.equal((await harness.adapter.desktopNotice()).id, 'codex-desktop-restart');
});


test('启动动作调用 open --env，执行完重新判断并返回 null', async (t) => {
  const { adapter, backend, peer, state, execCalls, spawnCalls } = createDesktopHarness(t, { running: false });
  await connectPeer(peer, backend);
  assert.equal((await adapter.desktopNotice()).id, 'codex-desktop-launch');

  const notice = await adapter.runNoticeAction('launch-codex-desktop');
  assert.equal(notice, null);
  assert.equal(state.url, APP_URL);
  assert.equal(execCalls.some((call) => call.command === '/usr/bin/osascript'), false);
  const opened = spawnCalls.filter((call) => call.command === '/usr/bin/open');
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].args, ['-na', APP_PATH, '--env', `CODEX_APP_SERVER_WS_URL=${APP_URL}`]);
});

test('重启动作先退出旧实例再带新地址打开，执行完 notice 变成 null', async (t) => {
  const { adapter, backend, peer, execCalls, spawnCalls } = createDesktopHarness(t, {
    running: true,
    url: 'ws://127.0.0.1:9999',
  });
  await connectPeer(peer, backend);
  assert.equal((await adapter.desktopNotice()).id, 'codex-desktop-restart');

  const notice = await adapter.runNoticeAction('restart-codex-desktop');
  assert.equal(notice, null);
  const commands = execCalls.map((call) => call.command);
  assert.ok(commands.includes('/usr/bin/osascript'));
  assert.equal(commands.includes('/usr/bin/pkill'), false, '正常退出时不用强杀');
  assert.ok(commands.indexOf('/usr/bin/osascript') < commands.indexOf('/usr/bin/pgrep', commands.indexOf('/usr/bin/osascript')));
  const opened = spawnCalls.filter((call) => call.command === '/usr/bin/open');
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].args, ['-na', APP_PATH, '--env', `CODEX_APP_SERVER_WS_URL=${APP_URL}`]);
});

test('未知动作抛带 code 的错误', async (t) => {
  const { adapter, backend, peer } = createDesktopHarness(t, { running: false });
  await connectPeer(peer, backend);
  await assert.rejects(
    () => adapter.runNoticeAction('reboot-everything'),
    (error) => {
      assert.equal(error.code, 'UNKNOWN_NOTICE_ACTION');
      assert.match(error.message, /不支持/);
      return true;
    },
  );
});

test('桌面端没连上来时也能给启动提示，地址在连接前就记下了', async (t) => {
  const harness = createDesktopHarness(t, { running: false });
  // 桌面端没被打开，共享服务等不到人连：连接一直失败，这正是「先给提示、用户点了才开」的现场。
  let attempts = 0;
  harness.backend.connect = async () => {
    attempts += 1;
    throw new Error('等不到桌面端连上来');
  };
  const peer = harness.peer;
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  // 一次会话请求会触发连接：失败本身不影响提示，地址必须在这之前就记下。
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
  const failed = await peer.wait((message) => message.id === 2);
  assert.ok(failed.error, '连接失败时要回错误，不能假装成功');
  assert.equal(attempts, 1);

  const notice = await harness.adapter.desktopNotice();
  assert.equal(notice.id, 'codex-desktop-launch');

  // 点了启动：打开带本次地址，并补一次连接（不让下一次会话请求自己再撞超时）。
  const next = await harness.adapter.runNoticeAction('launch-codex-desktop');
  assert.equal(next, null);
  assert.equal(attempts, 2);
});

test('适配器关闭后不再给提示，也不再执行打开/重启动作', async (t) => {
  const { adapter, peer, backend, spawnCalls } = createDesktopHarness(t, { running: false });
  await connectPeer(peer, backend);
  assert.equal((await adapter.desktopNotice()).id, 'codex-desktop-launch');

  adapter.kill();
  assert.equal(await adapter.desktopNotice(), null);
  await assert.rejects(
    () => adapter.runNoticeAction('launch-codex-desktop'),
    (error) => error.code === 'NOTICE_UNAVAILABLE',
  );
  assert.equal(spawnCalls.length, 0);
});

test('自动接上开关关闭时不轮询、不自动重启', async (t) => {
  const harness = createDesktopHarness(t, {
    running: true,
    url: 'ws://127.0.0.1:9999',
    autoReconnect: () => false,
    autoReconnectIntervalMs: 20,
  });
  await connectPeer(harness.peer, harness.backend);
  const before = harness.execCalls.length;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(harness.execCalls.length, before, '开关关着时连进程状态都不查');
  assert.equal(harness.spawnCalls.filter((call) => call.command === '/usr/bin/open').length, 0);
  assert.equal(harness.state.url, 'ws://127.0.0.1:9999');
});

test('自动接上开关打开后，手动打开的 Codex 会被带本次地址重开一次', async (t) => {
  const harness = createDesktopHarness(t, {
    running: true,
    url: 'ws://127.0.0.1:9999',
    autoReconnect: () => true,
    autoReconnectIntervalMs: 20,
  });
  await connectPeer(harness.peer, harness.backend);
  await waitFor(() => harness.state.url === APP_URL, 2000);
  const opened = () => harness.spawnCalls.filter((call) => call.command === '/usr/bin/open').length;
  assert.equal(opened(), 1);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(opened(), 1, '接上之后不再重复重开');
});

test('自动重开一次没接上就收手，不再反复杀窗口', async (t) => {
  let attempts = 0;
  const harness = createDesktopHarness(t, {
    running: true,
    url: 'ws://127.0.0.1:9999',
    autoReconnect: () => true,
    autoReconnectIntervalMs: 10,
    autoReconnectCooldownMs: 5,
    launchDesktop: async () => { attempts += 1; },
  });
  await connectPeer(harness.peer, harness.backend);
  await waitFor(() => attempts >= 1, 2000);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(attempts, 1, '重开后没确认接上，不能再反复重开');
});

test('Windows 执行别名 PID 退出后仍认真实 ChatGPT.exe 为已接上，不反复重开', async (t) => {
  const harness = createDesktopHarness(t, {
    platform: 'win32',
    running: true,
    url: 'ws://127.0.0.1:9999',
    autoReconnect: () => true,
    autoReconnectIntervalMs: 10,
    autoReconnectCooldownMs: 5,
  });
  await connectPeer(harness.peer, harness.backend);
  const kills = () => harness.execCalls.filter((call) => call.command === 'taskkill').length;
  await waitFor(() => kills() >= 1, 2000);
  assert.equal(harness.state.url, APP_URL);
  assert.equal(await harness.adapter.desktopNotice(), null, '真实窗口已带本次地址起来，不能判成还要重启');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(kills(), 1, '只重开一次，别被别名 PID 骗着一直重开');
  assert.equal(harness.state.running, true);
});

test('Windows tasklist 探测失败按状态未知，不提示重启也不自动重开', async (t) => {
  const harness = createDesktopHarness(t, {
    platform: 'win32',
    running: true,
    url: 'ws://127.0.0.1:9999',
    autoReconnect: () => true,
    autoReconnectIntervalMs: 10,
    tasklistFails: true,
  });
  await connectPeer(harness.peer, harness.backend);
  assert.equal(await harness.adapter.desktopNotice(), null);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(harness.execCalls.filter((call) => call.command === 'taskkill').length, 0);
  assert.equal(harness.spawnCalls.length, 0);
});
