'use strict';

// 2026-12-12：配置面接口用真实 http 请求打在临时端口上验证，deps 全部注入假体。
// 2026-12-13：补本机只读会话与 ACP 会话的合并去重；手机路径判定与总控设备口保持原样。
// 2026-12-13：Agent 列表按配对与设备槽位投影 version / connectedToApp，补接入状态守卫。
// 2026-12-23：桌面端不再提供用户本机 DSH 的检测与借用入口，补路由移除守卫。
// 2026-12-24：无头独立部署不能关掉插件自带自动更新，否则只发插件版时永远停在旧版。
// 2026-12-24：普通 Agent 不随槽位自启，App 点一次设备提示才启动；Codex 桌面端只起共享服务。
// 2026-12-25：外链转系统浏览器只收 http/https，非法协议与乱码直接 400。
// 2026-12-26：总控槽位的看门狗优先盯 SUPERVISOR_PID，不被继承的 PARENT_PID 抢走。
// 2026-12-26：/api/agent-catalog/refresh 也走同一份接入状态投影。
// 2026-12-27：设备模式的接入标记只认当前激活的 Agent，不再按「已配对 + 已安装」全量打标。
// 2026-12-27：补 Codex 桌面端自动接上开关的状态读取与写入守卫。
// 2026-12-27：补「记住上次选的 Agent / 重启自动连 / 没配对不白起」与 Agent 连接状态接口的守卫。
// 2026-12-27：补 /api/workspaces 读取前按 Codex 项目清单对齐的守卫。
// 2026-12-30：核心服务自动更新常开、不设关停开关的守卫。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer, shouldDisablePluginSelfUpdate, watchdogPidOf, useReachableDownloadUrl } = require('../src/server.js');
const { targetKey } = require('../src/package-manager.js');
const { createCodexDesktopPrefs } = require('../src/codex-desktop-prefs.js');

async function startServer(t, options = {}) {
  const server = options.bare ? createServer() : createServer({ deps: options.deps || {}, mode: options.mode });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function call(base, method, pathname, body, options = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : (options.raw ? String(body) : JSON.stringify(body));
    const req = http.request(`${base}${pathname}`, {
      method,
      headers: {
        ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(method !== 'GET' && method !== 'OPTIONS' && !options.noOrigin
          ? { origin: 'http://127.0.0.1:5173' } : {}),
        ...(options.headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function makeDeps() {
  const calls = [];
  const deps = {
    calls,
    pairingManager: {
      status: async () => ({ ok: true, paired: false, devices: [] }),
      createCode: async ({ ttlMs }) => { calls.push(['createCode', { ttlMs }]); return { ok: true, code: 'PAIR-42', ttlMs }; },
      revoke: async ({ deviceId }) => { calls.push(['revoke', { deviceId }]); return { ok: true }; },
    },
    packageManager: {
      status: async () => ({ ok: true, installed: [] }),
      check: async ({ name }) => { calls.push(['check', { name }]); return { ok: true, name: name || null, update: null }; },
      install: async (spec) => { calls.push(['install', spec]); return { ok: true, spec }; },
    },
    agentRegistry: {
      list: async () => ({ ok: true, presets: [{ id: 'preset-1' }] }),
      add: async (preset) => { calls.push(['add', preset]); return { ok: true, preset }; },
      activate: async (id) => { calls.push(['activate', id]); return { ok: true, id }; },
      remove: async (id) => { calls.push(['remove', id]); return { ok: true, id }; },
    },
    // 记住上次选的 Agent 也要假体：不然测到激活路径会写进真实的 ~/.dsh-desktop。
    agentChoice: { read: () => '', remember: (id) => id },
    historyStore: {
      read: async (sessionId, opts) => { calls.push(['read', sessionId, opts]); return { ok: true, messages: [] }; },
    },
    hostCapabilities: {
      status: async () => ({ ok: true, capabilities: ['chat'] }),
    },
  };
  return deps;
}

function useClient(server, sessions) {
  Object.defineProperty(server.client, 'connected', { value: true, configurable: true });
  server.client.listSessions = async () => ({ sessions });
}

function connectionDeps({ paired = false, slots = null, presets = [], agents = null } = {}) {
  const deps = makeDeps();
  deps.pairingManager.status = async () => ({ ok: true, paired, devices: [] });
  deps.agentRegistry.list = async () => ({ ok: true, presets, agents: presets });
  deps.agentCatalog = { list: async () => ({ ok: true, agents: agents || presets }) };
  if (slots !== null) deps.deviceSupervisor = { list: () => ({ ok: true, devices: slots }) };
  return deps;
}

test('status 类接口返回统一形状', async (t) => {
  const deps = makeDeps();
  const { base } = await startServer(t, { deps });

  const pairing = await call(base, 'GET', '/api/pairing/status');
  assert.equal(pairing.status, 200);
  assert.equal(pairing.json.ok, true);
  assert.equal(pairing.json.paired, false);

  const packages = await call(base, 'GET', '/api/packages/status');
  assert.equal(packages.status, 200);
  assert.deepEqual(packages.json.installed, []);

  const presets = await call(base, 'GET', '/api/agent-presets');
  assert.equal(presets.status, 200);
  assert.deepEqual(presets.json.presets, [{ id: 'preset-1', version: '', connectedToApp: false }]);

  const capabilities = await call(base, 'GET', '/api/host/capabilities');
  assert.equal(capabilities.status, 200);
  assert.deepEqual(capabilities.json.capabilities, ['chat']);
});

test('/api/workspaces 读取前按 Codex 项目清单对齐再回', async (t) => {
  const deps = makeDeps();
  const projects = [{ id: 'p1', name: 'Codex 项目', paths: ['/tmp/codex'] }];
  deps.workspaceRegistry = {
    list: () => ({ ok: true, items: [{ workspaceId: 'w1', path: '/tmp/codex', title: 'Codex 项目' }] }),
    reconcileProjects: (rows) => {
      deps.calls.push(['reconcile', rows]);
      return { ok: true, changed: true };
    },
  };
  const { server, base } = await startServer(t, { deps });
  server.client.capabilities = { project: { list: true } };
  server.client.listProjects = async () => projects;

  const res = await call(base, 'GET', '/api/workspaces');
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.items.map((item) => item.path), ['/tmp/codex']);
  assert.deepEqual(deps.calls.find((entry) => entry[0] === 'reconcile')?.[1], projects);
});

test('Codex 桌面端自动接上开关：状态里能读、接口能写', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-codex-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deps = {
    ...makeDeps(),
    codexDesktop: createCodexDesktopPrefs({ dataDir: dir, platform: 'darwin' }),
  };
  const { base } = await startServer(t, { deps });

  const before = await call(base, 'GET', '/api/desktop/status');
  assert.equal(before.status, 200);
  assert.deepEqual(before.json.codexDesktop, { supported: true, platform: 'darwin', autoReconnect: false });

  const set = await call(base, 'POST', '/api/desktop/codex-desktop', { autoReconnect: true });
  assert.equal(set.status, 200);
  assert.equal(set.json.codexDesktop.autoReconnect, true);

  const after = await call(base, 'GET', '/api/desktop/status');
  assert.equal(after.json.codexDesktop.autoReconnect, true);

  const bad = await call(base, 'POST', '/api/desktop/codex-desktop', { autoReconnect: 'yes' });
  assert.equal(bad.status, 400);
});

test('核心服务自动更新常开：旧配置文件与关停请求都不能把它关掉', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-core-auto-update-'));
  const previous = process.env.DSH_DESKTOP_HOME;
  process.env.DSH_DESKTOP_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_DESKTOP_HOME;
    else process.env.DSH_DESKTOP_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'auto-update.json'), JSON.stringify({ service: false, intervalMs: 3600000 }), 'utf8');
  const { base } = await startServer(t, { deps: makeDeps() });

  const before = await call(base, 'GET', '/api/update/auto');
  assert.equal(before.status, 200);
  assert.equal(before.json.service, true, '配置文件里的 service:false 不再生效');
  assert.equal(before.json.intervalMs, 3600000, '检查间隔仍照旧读取');

  const off = await call(base, 'POST', '/api/update/auto', { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.json.service, true, '关停请求不能再关掉核心自动更新');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'auto-update.json'), 'utf8'));
  assert.equal(saved.service, true, '落盘也不能留关停值');
});

test('activate 与预设增删把 POST 参数原样传给 deps', async (t) => {
  const deps = makeDeps();
  const { base } = await startServer(t, { deps });

  const activate = await call(base, 'POST', '/api/agent-presets/activate', { id: 'preset-9' });
  assert.equal(activate.status, 200);
  assert.deepEqual(deps.calls.find(([name]) => name === 'activate'), ['activate', 'preset-9']);

  const add = await call(base, 'POST', '/api/agent-presets', { preset: { id: 'preset-9', command: 'node' } });
  assert.equal(add.status, 200);
  assert.deepEqual(deps.calls.find(([name]) => name === 'add'), ['add', { id: 'preset-9', command: 'node' }]);

  const remove = await call(base, 'POST', '/api/agent-presets/preset%2F9/remove', {});
  assert.equal(remove.status, 200);
  assert.deepEqual(deps.calls.find(([name]) => name === 'remove'), ['remove', 'preset/9']);
});

test('pairing 的参数传递', async (t) => {
  const deps = makeDeps();
  const { base } = await startServer(t, { deps });

  const code = await call(base, 'POST', '/api/pairing/code', { ttlMs: 60000 });
  assert.equal(code.status, 200);
  assert.equal(code.json.code, 'PAIR-42');
  assert.deepEqual(deps.calls.find(([name]) => name === 'createCode'), ['createCode', { ttlMs: 60000 }]);

  const revoke = await call(base, 'POST', '/api/pairing/revoke', { deviceId: 'phone-1' });
  assert.equal(revoke.status, 200);
  assert.deepEqual(deps.calls.find(([name]) => name === 'revoke'), ['revoke', { deviceId: 'phone-1' }]);

});

test('不再提供从 npm 查/装核心包的入口', async (t) => {
  const deps = makeDeps();
  const { base } = await startServer(t, { deps });
  for (const url of ['/api/packages/check', '/api/packages/install']) {
    const res = await call(base, 'POST', url, { spec: 'dsh-mobile-plugin@1.2.3', name: 'demo' });
    assert.equal(res.status, 404, url);
  }
  assert.equal(deps.calls.some(([name]) => name === 'check' || name === 'install'), false);
});

test('history 把查询串解析成数字参数', async (t) => {
  const deps = makeDeps();
  const { base } = await startServer(t, { deps });

  const history = await call(base, 'GET', '/api/sessions/session%201/history?maxMessages=5&beforeSeq=9');
  assert.equal(history.status, 200);
  assert.equal(history.json.ok, true);
  assert.deepEqual(deps.calls.find(([name]) => name === 'read'), ['read', 'session 1', { maxMessages: 5, beforeSeq: 9 }]);

  const plain = await call(base, 'GET', '/api/sessions/s1/history');
  assert.equal(plain.status, 200);
  assert.deepEqual(deps.calls.filter(([name]) => name === 'read').pop(), ['read', 's1', {}]);
});

test('/api/sessions/:id/history 优先走当前一代会话镜像', async (t) => {
  const deps = makeDeps();
  const { server, base } = await startServer(t, { deps });
  server.shell.services.sessionMirror = {
    history: async (args) => {
      deps.calls.push(['mirror-history', args]);
      return { result: { ok: true, value: { events: [{ seq: 7 }], hasMore: true } } };
    },
  };
  const res = await call(base, 'GET', '/api/sessions/s1/history?maxMessages=5&beforeSeq=9');
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.events, [{ seq: 7 }]);
  assert.equal(res.json.hasMore, true);
  assert.equal(deps.calls.some(([name]) => name === 'read'), false);
});

test('/api/sessions/:id/prompt 的 ACP 抛错也会补轮次收尾', async (t) => {
  const deps = makeDeps();
  const { server, base } = await startServer(t, { deps });
  const calls = [];
  server.shell.services.sessionMirror = {
    noteExternalPromptStart() { calls.push('start'); },
    noteExternalPromptEnd(sessionId, reason) { calls.push(['end', sessionId, reason]); },
  };
  server.client.prompt = async () => { throw new Error('boom'); };
  const res = await call(base, 'POST', '/api/sessions/s1/prompt', { text: 'hi' });
  assert.equal(res.status, 500);
  assert.deepEqual(calls, ['start', ['end', 's1', 'error']]);
});

test('deps 缺省或没有对应方法时不 500', async (t) => {
  const bare = await startServer(t, { bare: true });
  const endpoints = [
    ['GET', '/api/pairing/status'],
    ['GET', '/api/packages/status'],
    ['GET', '/api/agent-presets'],
    ['GET', '/api/sessions/s1/history'],
    ['GET', '/api/host/capabilities'],
  ];
  for (const [method, url] of endpoints) {
    const res = await call(bare.base, method, url);
    assert.equal(res.status, 200, `${method} ${url} 不应是 500`);
    assert.equal(typeof res.json.ok, 'boolean');
  }

  const empty = await startServer(t, { deps: {
    pairingManager: {}, packageManager: {}, agentRegistry: {}, historyStore: {}, hostCapabilities: {},
  } });
  const missing = await call(empty.base, 'GET', '/api/pairing/status');
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.json, { ok: false, error: 'backend-unavailable' });
  const post = await call(empty.base, 'POST', '/api/agent-presets/activate', { id: 'x' });
  assert.equal(post.status, 200);
  assert.deepEqual(post.json, { ok: false, error: 'backend-unavailable' });
});

test('OPTIONS、健康检查与换代路径保持原样', async (t) => {
  const { base } = await startServer(t, { bare: true });

  const options = await call(base, 'OPTIONS', '/api/pairing/status');
  assert.equal(options.status, 204);
  assert.equal(options.headers['access-control-allow-origin'], '*');

  const health = await call(base, 'GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.service, 'dsh-desktop');

  const generation = await call(base, 'GET', '/api/generation/status');
  assert.equal(generation.status, 200);
  assert.equal(generation.json.ok, true);
  assert.equal(generation.json.loaded, false);
});

test('请求体仍限 1MB', async (t) => {
  const { base } = await startServer(t, { bare: true });
  const res = await call(base, 'POST', '/api/pairing/code', 'x'.repeat(1024 * 1024 + 1), { raw: true });
  assert.equal(res.status, 400);
  assert.equal(res.json.ok, false);
});

test('用户本机 DSH 的检测、借用与插件升级入口已移除', async (t) => {
  const { base } = await startServer(t, { bare: true });
  const dshStatus = await call(base, 'GET', '/api/dsh/status');
  assert.equal(dshStatus.status, 404);
  const upgradeStatus = await call(base, 'GET', '/api/dsh/plugin-upgrade/status');
  assert.equal(upgradeStatus.status, 404);
  const upgradeCheck = await call(base, 'POST', '/api/dsh/plugin-upgrade/check', { profile: 'desktop' });
  assert.equal(upgradeCheck.status, 404);
  const modeWrite = await call(base, 'POST', '/api/mode', { mode: 'borrow' });
  assert.equal(modeWrite.status, 404);
  const mode = await call(base, 'GET', '/api/mode');
  assert.equal(mode.status, 200);
  assert.equal('desktopMode' in mode.json, false);
});

test('/api/sessions 合并 ACP 与注入的本机会话，按 sessionId 去重', async (t) => {
  const deps = makeDeps();
  deps.claudeSessions = {
    list: () => [
      { sessionId: 'acp-1', title: '厂商重复', source: 'claude-code' },
      { sessionId: 'local-2', title: '本机发现', cwd: '/work', mtime: 2, source: 'claude-code' },
    ],
  };
  const { server, base } = await startServer(t, { deps });
  useClient(server, [{ sessionId: 'acp-1', title: '在线会话' }, { sessionId: 'acp-0', title: '另一个' }]);

  const res = await call(base, 'GET', '/api/sessions');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.sessions.map((item) => item.sessionId), ['acp-1', 'acp-0', 'local-2']);
  assert.equal(res.json.sessions.find((item) => item.sessionId === 'acp-1').title, '在线会话');
  assert.deepEqual(res.json.sessions.find((item) => item.sessionId === 'local-2'), deps.claudeSessions.list()[1]);
});

test('/api/sessions 任一侧异常如实报错，不再伪装成空列表', async (t) => {
  const deps = makeDeps();
  const { server, base } = await startServer(t, { deps });
  useClient(server, []);
  server.client.listSessions = async () => { throw new Error('acp down'); };
  const acpFailure = await call(base, 'GET', '/api/sessions');
  assert.equal(acpFailure.status, 500);
  assert.equal(acpFailure.json.ok, false);
  assert.equal(acpFailure.json.error, '读取会话失败');

  const other = makeDeps();
  other.claudeSessions = { list: () => { throw new Error('discovery down'); } };
  const second = await startServer(t, { deps: other });
  useClient(second.server, [{ sessionId: 'acp-1' }]);
  const discoveryFailure = await call(second.base, 'GET', '/api/sessions');
  assert.equal(discoveryFailure.status, 500);
  assert.equal(discoveryFailure.json.ok, false);
  assert.equal(discoveryFailure.json.error, '读取会话失败');
});

test('手机路径没被放宽，控制口仍拦跨源写，总控设备口仍 404', async (t) => {
  const { base } = await startServer(t, { deps: makeDeps() });
  const evil = { headers: { origin: 'http://evil.example' } };
  const mobile = await call(base, 'POST', '/api/mobile/v1/probe', {}, evil);
  assert.notEqual(mobile.status, 401);
  assert.equal(mobile.status, 404);

  const guarded = await call(base, 'POST', '/api/pairing/code', {}, evil);
  assert.equal(guarded.status, 401);

  const supervisor = createServer({ mode: 'supervisor', deps: makeDeps() });
  await new Promise((resolve) => supervisor.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    supervisor.closeAllConnections();
    supervisor.close(resolve);
  }));
  const supBase = `http://127.0.0.1:${supervisor.address().port}`;
  const sessions = await call(supBase, 'GET', '/api/sessions');
  assert.equal(sessions.status, 404);
});

test('/api/permissions 带出工具名与工具调用信息，审批不再是盲批', async (t) => {
  const { server, base } = await startServer(t, { deps: makeDeps() });
  server.client.emit('permission', {
    id: 'perm-1',
    sessionId: 's1',
    options: [{ optionId: 'allow-once', kind: 'allow_once', name: '允许一次' }],
    toolCall: { toolCallId: 'tc-1', title: '读取文件', kind: 'read' },
  });

  const res = await call(base, 'GET', '/api/permissions');
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.pending, [{
    id: 'perm-1',
    sessionId: 's1',
    options: [{ optionId: 'allow-once', kind: 'allow_once', name: '允许一次' }],
    toolName: '读取文件',
    toolKind: 'read',
    toolCallId: 'tc-1',
  }]);
});

test('Agent 列表未配对时接入状态全为 false，version 字段存在', async (t) => {
  const deps = connectionDeps({
    presets: [
      { id: 'claude-code', installed: true },
      { id: 'codex', installed: false },
    ],
  });
  const { base } = await startServer(t, { deps });

  const res = await call(base, 'GET', '/api/agent-presets');
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.presets.length, 2);
  for (const row of res.json.presets) {
    assert.equal(typeof row.version, 'string');
    assert.equal(row.connectedToApp, false);
  }
});

test('设备模式已配对但没激活 Agent 时不标接入', async (t) => {
  const deps = connectionDeps({
    paired: true,
    presets: [
      { id: 'claude-code', installed: true },
      { id: 'codex', installed: false },
    ],
  });
  const { base } = await startServer(t, { deps });

  const res = await call(base, 'GET', '/api/agent-presets');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.presets.map(({ id, connectedToApp }) => ({ id, connectedToApp })), [
    { id: 'claude-code', connectedToApp: false },
    { id: 'codex', connectedToApp: false },
  ]);
  for (const row of res.json.presets) assert.equal(typeof row.version, 'string');
});

test('设备模式只把当前激活的 Agent 标成接入', async (t) => {
  const deps = connectionDeps({
    paired: true,
    presets: [
      { id: 'claude-code', installed: true },
      { id: 'codex', installed: true },
    ],
  });
  deps.agentRegistry.activate = async (id) => ({ ok: true, id, command: 'node' });
  const { server, base } = await startServer(t, { deps });
  Object.defineProperty(server.client, 'connected', { value: true, configurable: true });
  server.client.connect = async () => ({ agentInfo: null });
  server.client.close = () => {};

  assert.equal((await call(base, 'POST', '/api/agent-presets/activate', { id: 'codex' })).status, 200);
  const afterCodex = await call(base, 'GET', '/api/agent-presets');
  assert.deepEqual(afterCodex.json.presets.map(({ id, connectedToApp }) => ({ id, connectedToApp })), [
    { id: 'claude-code', connectedToApp: false },
    { id: 'codex', connectedToApp: true },
  ]);

  assert.equal((await call(base, 'POST', '/api/agent-presets/activate', { id: 'claude-code' })).status, 200);
  const afterClaude = await call(base, 'GET', '/api/agent-presets');
  assert.deepEqual(afterClaude.json.presets.map(({ id, connectedToApp }) => ({ id, connectedToApp })), [
    { id: 'claude-code', connectedToApp: true },
    { id: 'codex', connectedToApp: false },
  ]);
});

test('总控有启用槽位时只认对应 agent，未启用与其它 agent 都不接入', async (t) => {
  const deps = connectionDeps({
    paired: true,
    slots: [
      { id: 'slot-1', agentId: 'claude-code', enabled: true },
      { id: 'slot-2', agentId: 'codex', enabled: false },
    ],
    presets: [
      { id: 'claude-code', installed: true },
      { id: 'codex', installed: true },
      { id: 'my-agent', installed: true },
    ],
  });
  const { base } = await startServer(t, { deps });

  const res = await call(base, 'GET', '/api/agent-presets');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.fromEntries(res.json.presets.map((row) => [row.id, row.connectedToApp])), {
    'claude-code': true,
    codex: false,
    'my-agent': false,
  });
  for (const row of res.json.presets) assert.equal(typeof row.version, 'string');
});

test('/api/agent-catalog 也带接入字段，依赖异常按未接入降级', async (t) => {
  const deps = connectionDeps({
    paired: true,
    slots: [{ id: 'slot-1', agentId: 'claude-code', enabled: true }],
    presets: [{ id: 'claude-code', installed: true }],
    agents: [
      { id: 'claude-code', installed: true, version: '2.1.318' },
      { id: 'codex', installed: true },
    ],
  });
  const { base } = await startServer(t, { deps, mode: 'supervisor' });

  const ok = await call(base, 'GET', '/api/agent-catalog');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.agents.map(({ id, version, connectedToApp }) => ({ id, version, connectedToApp })), [
    { id: 'claude-code', version: '2.1.318', connectedToApp: true },
    { id: 'codex', version: '', connectedToApp: false },
  ]);

  deps.pairingManager.status = async () => { throw new Error('pairing down'); };
  deps.deviceSupervisor.list = () => { throw new Error('slots down'); };
  const degraded = await call(base, 'GET', '/api/agent-catalog');
  assert.equal(degraded.status, 200);
  assert.equal(degraded.json.ok, true);
  assert.ok(degraded.json.agents.every((row) => row.connectedToApp === false && typeof row.version === 'string'));
});

test('/api/agent-catalog/refresh 与 GET 一样投影 version / connectedToApp', async (t) => {
  const deps = connectionDeps({
    paired: true,
    presets: [{ id: 'claude-code', installed: true }],
  });
  deps.agentRegistry.activate = async (id) => ({ ok: true, id, command: 'node' });
  deps.agentCatalog.refresh = async () => ({
    ok: true,
    agents: [{ id: 'claude-code', installed: true, version: '2.1.318' }],
  });
  const { server, base } = await startServer(t, { deps });
  Object.defineProperty(server.client, 'connected', { value: true, configurable: true });
  server.client.connect = async () => ({ agentInfo: null });
  server.client.close = () => {};
  assert.equal((await call(base, 'POST', '/api/agent-presets/activate', { id: 'claude-code' })).status, 200);

  const res = await call(base, 'POST', '/api/agent-catalog/refresh', {});
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.agents.map(({ id, version, connectedToApp }) => ({ id, version, connectedToApp })), [
    { id: 'claude-code', version: '2.1.318', connectedToApp: true },
  ]);
});

test('只有桌面外壳拉起的核心才关掉插件自带自动更新', () => {
  assert.equal(shouldDisablePluginSelfUpdate({ DSH_DESKTOP_PARENT_PID: '12345' }), true);
  assert.equal(shouldDisablePluginSelfUpdate({}), false);
  assert.equal(shouldDisablePluginSelfUpdate({ DSH_DESKTOP_PARENT_PID: '0' }), false);
});

test('总控槽位的看门狗只盯总控，不被继承的外壳父进程号抢走', () => {
  assert.equal(watchdogPidOf({ DSH_DESKTOP_PARENT_PID: '12345', DSH_DESKTOP_SUPERVISOR_PID: '67890' }), 67890);
  assert.equal(watchdogPidOf({ DSH_DESKTOP_PARENT_PID: '12345' }), 12345);
  assert.equal(watchdogPidOf({}), 0);
});

test('桌面更新清单按实测速度选最快线路，不只认能连通的那条', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const slow = url.includes('github.com');
    const size = slow ? 1024 : 256 * 1024;
    const delay = slow ? 5 : 25;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return {
      ok: true, status: 206,
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => (sent ? { done: true } : (sent = true, { done: false, value: Buffer.alloc(size) })),
          };
        },
      },
    };
  };
  try {
    const target = targetKey(process.platform, process.arch);
    const asset = 'AI-HUB-Server-1.0.0-x.AppImage';
    const body = { platforms: { [target]: { url: `https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/${asset}` } } };
    await useReachableDownloadUrl(body, ['https://fast.example/d/server']);
    assert.equal(body.platforms[target].url, `https://fast.example/d/server/${asset}`);
  } finally {
    globalThis.fetch = original;
  }
});

test('普通 Agent 不随槽位自启，App 点一次设备提示才启动', async (t) => {
  const prev = process.env.DSH_DESKTOP_AGENT;
  process.env.DSH_DESKTOP_AGENT = JSON.stringify({ agentId: 'codex-cli', command: 'codex', args: ['app-server'], cwd: '/tmp' });
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_DESKTOP_AGENT;
    else process.env.DSH_DESKTOP_AGENT = prev;
  });
  let connected = false;
  let connectCount = 0;
  const { server, base } = await startServer(t, {
    mode: 'device',
    deps: {
      ...makeDeps(),
      agentCatalog: { get: () => ({ agent: { vendor: 'codex-cli' } }) },
      agentLauncher: { resolve: (spec) => ({ ok: true, launch: spec }) },
    },
  });
  Object.defineProperty(server.client, 'connected', { get: () => connected, configurable: true });
  Object.defineProperty(server.client, 'connect', {
    value: async () => { connectCount += 1; connected = true; },
    configurable: true,
  });

  server.bootstrapAgent();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connectCount, 0);
  const before = await call(base, 'GET', '/api/host-notice');
  assert.equal(before.status, 200);
  assert.equal(before.json.notice.id, 'agent-start');
  const act = await call(base, 'POST', '/api/host-notice/action', { noticeId: 'agent-start', actionId: 'start-agent' });
  assert.equal(act.status, 200);
  assert.equal(connectCount, 1);
  const after = await call(base, 'GET', '/api/host-notice');
  assert.equal(after.json.notice, null);
});

test('Codex 桌面端共享服务仍随槽位启动，不碰桌面窗口', async (t) => {
  const prev = process.env.DSH_DESKTOP_AGENT;
  process.env.DSH_DESKTOP_AGENT = JSON.stringify({ agentId: 'codex-desktop', command: 'codex', args: ['app-server'], cwd: '/tmp' });
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_DESKTOP_AGENT;
    else process.env.DSH_DESKTOP_AGENT = prev;
  });
  let connectCount = 0;
  const { server } = await startServer(t, {
    mode: 'device',
    deps: {
      ...makeDeps(),
      agentCatalog: { get: () => ({ agent: { vendor: 'codex-desktop' } }) },
      agentLauncher: { resolve: (spec) => ({ ok: true, launch: spec }) },
    },
  });
  Object.defineProperty(server.client, 'connected', { value: false, configurable: true });
  Object.defineProperty(server.client, 'connect', {
    value: async () => { connectCount += 1; },
    configurable: true,
  });
  server.bootstrapAgent();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connectCount, 1);
});

test('Cursor 桌面端共享服务随槽位启动，不碰桌面窗口', async (t) => {
  const prev = process.env.DSH_DESKTOP_AGENT;
  process.env.DSH_DESKTOP_AGENT = JSON.stringify({ agentId: 'cursor-desktop', command: 'grok', args: [], cwd: '/tmp' });
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_DESKTOP_AGENT;
    else process.env.DSH_DESKTOP_AGENT = prev;
  });
  let connectCount = 0;
  const { server } = await startServer(t, {
    mode: 'device',
    deps: {
      ...makeDeps(),
      agentCatalog: { get: () => ({ agent: { vendor: 'cursor-desktop' } }) },
      agentLauncher: { resolve: (spec) => ({ ok: true, launch: spec }) },
    },
  });
  Object.defineProperty(server.client, 'connected', { value: false, configurable: true });
  Object.defineProperty(server.client, 'connect', {
    value: async () => { connectCount += 1; },
    configurable: true,
  });
  server.bootstrapAgent();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connectCount, 1);
});

test('Agent 连接状态接口给出连没连上、上次选的是谁', async (t) => {
  const deps = makeDeps();
  deps.agentChoice = { read: () => 'preset-1', remember: (id) => id };
  deps.agentRegistry.list = async () => ({ ok: true, presets: [{ id: 'preset-1', name: '一号' }] });
  const { server, base } = await startServer(t, { deps });

  const disconnected = await call(base, 'GET', '/api/agent/status');
  assert.equal(disconnected.status, 200);
  assert.deepEqual(disconnected.json, {
    ok: true, connected: false, activeId: null, lastAgentId: 'preset-1', lastAgentName: '一号',
  });

  Object.defineProperty(server.client, 'connected', { value: true, configurable: true });
  const connected = await call(base, 'GET', '/api/agent/status');
  assert.equal(connected.json.connected, true);
});

test('激活成功记下选中的 Agent，重启后据此自动连', async (t) => {
  const remembered = [];
  const deps = makeDeps();
  deps.agentChoice = { read: () => '', remember: (id) => { remembered.push(id); return id; } };
  deps.agentRegistry.activate = async () => ({ ok: true, command: 'node', args: [] });
  const { server, base } = await startServer(t, { deps, mode: 'device' });
  Object.defineProperty(server.client, 'connect', { value: async () => ({ agentInfo: null }), configurable: true });

  const res = await call(base, 'POST', '/api/agent-presets/activate', { id: 'preset-9' });
  assert.equal(res.status, 200);
  assert.deepEqual(remembered, ['preset-9']);
});

test('设备模式重启后按上次选的 Agent 自动连回来', async (t) => {
  let connectCount = 0;
  const deps = makeDeps();
  deps.agentChoice = { read: () => 'claude', remember: (id) => id };
  deps.pairingManager.status = async () => ({ ok: true, paired: true, devices: [{ deviceId: 'phone-1' }] });
  deps.agentRegistry.activate = async () => ({ ok: true, command: 'claude', args: [] });
  const { server } = await startServer(t, { deps, mode: 'device' });
  Object.defineProperty(server.client, 'connected', { get: () => connectCount > 0, configurable: true });
  Object.defineProperty(server.client, 'connect', {
    value: async () => { connectCount += 1; },
    configurable: true,
  });

  server.bootstrapAgent();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(connectCount, 1);
});

test('没配过手机就不白起 Agent', async (t) => {
  let connectCount = 0;
  const deps = makeDeps();
  deps.agentChoice = { read: () => 'claude', remember: (id) => id };
  deps.agentRegistry.activate = async () => ({ ok: true, command: 'claude', args: [] });
  const { server } = await startServer(t, { deps, mode: 'device' });
  Object.defineProperty(server.client, 'connected', { value: false, configurable: true });
  Object.defineProperty(server.client, 'connect', {
    value: async () => { connectCount += 1; },
    configurable: true,
  });

  server.bootstrapAgent();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(connectCount, 0);
});

test('上次选的是桌面端也自动连共享服务（不碰窗口）', async (t) => {
  let connectCount = 0;
  const deps = makeDeps();
  deps.agentChoice = { read: () => 'codex-desktop', remember: (id) => id };
  deps.pairingManager.status = async () => ({ ok: true, paired: true, devices: [{ deviceId: 'phone-1' }] });
  deps.agentRegistry.activate = async () => ({ ok: true, command: 'codex', args: ['app-server'] });
  deps.agentCatalog = { get: () => ({ agent: { vendor: 'codex-desktop' } }) };
  const { server, base } = await startServer(t, { deps, mode: 'device' });
  Object.defineProperty(server.client, 'connected', { get: () => connectCount > 0, configurable: true });
  Object.defineProperty(server.client, 'connect', {
    value: async () => { connectCount += 1; },
    configurable: true,
  });

  server.bootstrapAgent();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(connectCount, 1);
  // 共享服务连上之后不该再摆「Agent 还没启动」那条提示。
  const notice = await call(base, 'GET', '/api/host-notice');
  assert.equal(notice.json.notice, null);
});

test('外链转系统浏览器只收 http/https', async (t) => {
  const { base } = await startServer(t);
  const script = await call(base, 'POST', '/api/open-external', { url: 'javascript:alert(1)' });
  assert.equal(script.status, 400);
  const malformed = await call(base, 'POST', '/api/open-external', { url: 'not a url' });
  assert.equal(malformed.status, 400);
});
