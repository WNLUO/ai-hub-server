'use strict';

// 2026-12-13：桌面宿主只读服务补齐的守卫。假体全在本机内存与临时目录，不连后端、不起服务、不碰设备。
// 2026-12-13：补定时任务执行器的换代注入与安全停住，以及 createHostCapabilities 注入面不变。
// 2026-12-23：守插件宿主上下文提供 browse 目录门面与工作区登记，插件的 hostServesBrowse 认得出。
// 2026-12-23：守 server 注入的 ACP 客户端通过 rootsProvider 读到已登记工作区根。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const {
  createSessionMirror,
  createApiProxy,
  startScheduleExecutor,
  stopScheduleExecutor,
} = require('../src/dsh-generation.js');
const { createHostCapabilities, REJECTED_SERVICES } = require('../src/host-capabilities.js');
const { createDesktopScheduleService } = require('../src/host-services/desktop-schedule-service.js');
const { createGatewayShim } = require('../src/desktop-plugin-inventory.js');
const { createWorkspaceBridge } = require('../src/workspace-bridge.js');
const { createPluginHost } = require('../src/plugin-host.js');
const { hostServesBrowse } = require(
  path.resolve(__dirname, '../../../dsh-mobile-plugin/lib/mobile/directory-browse.js'),
);

function registryFake() {
  return {
    list: () => ({
      ok: true,
      items: [{ workspaceId: 'ws-1', path: '/tmp/project', title: '项目', sessionIds: ['s1'] }],
    }),
    roots: () => ['/tmp/project'],
    byId: (id) => (id === 'ws-1' ? { ok: true, item: { workspaceId: 'ws-1', path: '/tmp/project' } } : null),
    archivedSessionIds: () => ['old-1'],
    pinnedSessionIds: () => ['p-1'],
  };
}

function acpFake() {
  const acp = new EventEmitter();
  acp.sessions = [{ sessionId: 's1', cwd: '/tmp/project', title: '会话一' }];
  acp.listSessions = async () => ({ sessions: acp.sessions });
  acp.newSession = async () => ({ sessionId: 's2' });
  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好\n' } } });
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '世界' } } });
    return { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 5 } };
  };
  acp.cancel = async () => {};
  acp.setTitle = async () => {};
  return acp;
}

test('工作区只读 byId / 归档 / 置顶接真，写动词仍一律 host-unavailable', async () => {
  const proxy = createApiProxy({}, () => [], null, registryFake());

  const found = await proxy.workspace.byId({ request: { workspaceId: 'ws-1' } });
  assert.deepEqual(found.result.value, { workspaceId: 'ws-1', path: '/tmp/project' });
  const missing = await proxy.workspace.byId({ workspaceId: 'nope' });
  assert.equal(missing.result.ok, false);
  assert.equal(missing.result.error.code, 'not-found');
  assert.deepEqual((await proxy.workspace.archivedSessionIds({})).result.value, ['old-1']);
  assert.deepEqual((await proxy.workspace.pinnedSessionIds({})).result.value, ['p-1']);

  for (const [method, args] of [
    ['create', { path: '/tmp/new' }], ['register', {}], ['remove', {}],
    ['write', {}], ['rename', {}], ['unregister', {}],
  ]) {
    const out = await proxy.workspace[method](args);
    assert.equal(out.result.error.code, 'host-unavailable', `${method} 必须拒绝`);
  }
});

test('有写桥接时只读 byId 仍取登记，写动词只委托 bridge，表外仍拒绝', async () => {
  const calls = [];
  const bridge = {
    list: () => ({ result: { ok: true, value: { items: [] } } }),
    create: (payload) => { calls.push(['create', payload]); return { result: { ok: true, value: { created: true } } }; },
    listDirectory: () => ({ result: { ok: true, value: { entries: [] } } }),
  };
  const proxy = createApiProxy({}, () => [], null, registryFake(), bridge);

  assert.equal((await proxy.workspace.byId({ workspaceId: 'ws-1' })).result.value.path, '/tmp/project');
  assert.equal((await proxy.workspace.create({ path: '/tmp/new' })).result.value.created, true);
  assert.equal((await proxy.workspace.rename({})).result.error.code, 'host-unavailable');
  assert.deepEqual(calls.map((entry) => entry[0]), ['create']);
});

test('目录浏览按全盘只读，建子目录走 bridge，非法路径仍拒绝', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctx-browse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'child'));
  let deep = root;
  for (let i = 0; i < 9; i += 1) {
    deep = path.join(deep, `d${i}`);
    fs.mkdirSync(deep);
  }

  const reg = {
    roots: () => [root],
    byId: () => ({ ok: true, item: { workspaceId: 'ws', path: root } }),
    list: () => ({ ok: true, items: [{ workspaceId: 'ws', path: root }] }),
  };
  const bridge = createWorkspaceBridge({ registry: reg });
  const picker = {
    capability: () => ({ kind: 'browse' }),
    list: (payload) => bridge.listDirectory(payload),
  };

  assert.deepEqual(picker.capability(), { kind: 'browse' });
  const listed = picker.list({ path: root });
  assert.equal(listed.result.ok, true);
  assert.ok(listed.result.value.entries.some((entry) => entry.name === 'child'));
  assert.equal(picker.list({ path: os.tmpdir() }).result.ok, true);
  assert.equal(picker.list({ path: deep }).result.ok, true);
  assert.equal(picker.list({ path: 'relative' }).result.error.code, 'directory-picker/unreadable');

  const api = createApiProxy({}, () => [root], null, reg, bridge);
  assert.equal((await api.host.listDirectory({ path: root })).result.ok, true);
  assert.deepEqual((await api.host.createDirectory({ path: root, name: '新建' })).result.value, { path: path.join(root, '新建') });
  assert.equal(fs.statSync(path.join(root, '新建')).isDirectory(), true);
  assert.equal((await api.host.createDirectory({ path: root, name: '新建' })).result.error.code, 'directory-picker/exists');
});

test('宿主服务门面放行目录只读，拒绝服务写明原因，能力四项形状不变', () => {
  const picker = { capability: () => ({ kind: 'browse' }), list() {} };
  const facade = createHostCapabilities({
    workspaceRegistry: { list() {}, roots() {} },
    modelCatalog: { providers() {}, models() {} },
    pluginInventory: { list() {} },
    imageStore: { readImage() {} },
    typertGateway: { invoke() {} },
    llm: { complete() {} },
    directoryPicker: picker,
  });

  assert.equal(facade.get('directoryPicker'), picker);
  for (const name of Object.keys(REJECTED_SERVICES)) {
    assert.equal(facade.get(name), null, `${name} 不该放行`);
  }

  const status = facade.status();
  assert.deepEqual(status.capabilities, { images: true, models: true, plugins: true, workspaces: true });
  assert.deepEqual(status.unavailable, {});
  for (const name of Object.keys(REJECTED_SERVICES)) {
    assert.match(status.unavailableServices[name], /桌面端/);
  }
  assert.equal(status.unavailableServices.directoryPicker, undefined);

  const replacement = { capability: () => ({ kind: 'browse' }), list() {} };
  assert.equal(facade.setService('directoryPicker', replacement), true);
  assert.equal(facade.get('directoryPicker'), replacement);
  assert.equal(facade.setService('schedule', {}), false);
  assert.equal(facade.get('schedule'), null);

  const empty = createHostCapabilities().status();
  assert.match(empty.unavailableServices.directoryPicker, /后端还没接上/);
  assert.equal(Object.keys(empty.unavailable).length, 4);
});

test('会话统计耗时保持 0 且给出来源说明，token 仍取 ACP usage，不编数字', async () => {
  const mirror = createSessionMirror(acpFake());
  await mirror.list();
  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '问题' }] });

  const value = (await mirror.projections({ sessionId: 's1' })).result.value;
  for (const key of ['llmMs', 'toolMs', 'ttftMs', 'ttftSteps', 'decodeMs', 'decodeTokens']) {
    assert.equal(value.values.sessionStats[key], 0, `${key} 必须保持 0`);
  }
  assert.equal(value.values.sessionStats.turns, 1);
  assert.equal(value.values.tokenUsage.uncachedInputTokens, 12);
  assert.equal(value.values.tokenUsage.outputTokens, 5);
  assert.ok(value.statsSource && typeof value.statsSource === 'object');
  for (const key of ['llmMs', 'toolMs', 'ttftMs', 'ttftSteps', 'decodeMs', 'decodeTokens', 'tokenUsage']) {
    assert.match(value.statsSource[key], /ACP|0/);
  }
  mirror.dispose();
});

test('网关会话白名单覆盖镜像动词，表外与镜像没有的动词仍结构化拒绝', async () => {
  const mirror = createSessionMirror(acpFake());
  const inventory = {
    list: () => ({ ok: true, entries: [] }),
    listBundles: () => ({ ok: true, items: [] }),
    registries: () => ({ ok: true, registry: null }),
    listVersions: () => ({ ok: true, versions: [] }),
    detail: () => ({ ok: true }),
  };
  const shim = createGatewayShim(inventory, mirror);

  const internal = new Set(['noteExternalPromptStart', 'noteExternalPromptEnd', 'roots', 'dispose']);
  const verbs = Object.keys(mirror).filter((key) => typeof mirror[key] === 'function' && !internal.has(key));
  assert.ok(verbs.length >= 13, `实际会话动词只有 ${verbs.length} 个`);
  for (const method of verbs) {
    const out = await shim.invoke({ namespace: 'session', method, args: { sessionId: 's1', query: '你好' } });
    assert.equal(out.result.ok, true, `${method} 应被网关白名单接受并调到镜像`);
  }

  assert.equal(shim.invoke({ namespace: 'session', method: 'exec', args: {} }).result.error.code, 'host-unavailable');
  // updateQueue 在白名单里但镜像没有实现，仍须结构化拒绝，不能调到 undefined。
  assert.equal(shim.invoke({ namespace: 'session', method: 'updateQueue', args: {} }).result.error.code, 'host-unavailable');
  mirror.dispose();
});

test('换代只向同一个 schedule 实例刷新注入，prompt 走 mirror，无客户端安全停住', async () => {
  const started = [];
  const stopped = [];
  const schedule = {
    start: (deps) => { started.push(deps); return true; },
    stop: () => { stopped.push('live'); return true; },
  };
  const seen = [];
  const mirror = { prompt: async (args) => { seen.push(args); return { result: { ok: true, value: {} } }; } };
  const registry = registryFake();

  assert.equal(startScheduleExecutor(schedule, { acp: acpFake(), mirror, registry }), true);
  assert.equal(started.length, 1);
  const deps = started[0];
  assert.deepEqual(deps.roots(), ['/tmp/project']);
  assert.equal(typeof deps.newSession, 'function');
  await deps.prompt('s1', '到点了');
  assert.deepEqual(seen, [{ sessionId: 's1', content: [{ type: 'text', text: '到点了' }] }]);

  // 换代复用同一实例：再来一次只刷新依赖，不新建 schedule，也不在别处另装定时器。
  startScheduleExecutor(schedule, { acp: acpFake(), mirror, registry });
  assert.equal(started.length, 2);
  assert.equal(stopScheduleExecutor(schedule), undefined);
  assert.deepEqual(stopped, ['live']);

  const quiet = { start: () => { throw new Error('无客户端不该启动'); }, stop: () => { stopped.push('quiet'); } };
  assert.equal(startScheduleExecutor(quiet, { acp: null, mirror: null }), false);
  assert.equal(stopped.at(-1), 'quiet');
});

test('schedule 执行器换代只装一个定时器，停后可再起；无客户端不装也不触发', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ctx-schedule-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let installed = 0;
  let cleared = 0;
  const configPath = path.join(dir, 'schedule.json');
  const service = createDesktopScheduleService({
    configPath,
    now: () => Date.parse('2026-12-13T10:00:00Z'),
    prompt: async () => {},
    setIntervalFn: () => { installed += 1; return installed; },
    clearIntervalFn: () => { cleared += 1; },
  });

  assert.equal(service.start({ prompt: async () => {} }), true);
  assert.equal(service.start({ prompt: async () => {} }), true);
  assert.equal(installed, 1, '换代只刷新依赖，不重建定时器');
  assert.equal(service.executionStatus().running, true);
  assert.equal(service.stop(), true);
  assert.equal(cleared, 1);
  assert.equal(service.stop(), false);
  assert.equal(service.executionStatus().running, false);

  const quiet = createDesktopScheduleService({
    configPath: path.join(dir, 'quiet.json'),
    prompt: null,
    setIntervalFn: () => { throw new Error('无客户端不该装定时器'); },
  });
  assert.equal(quiet.start(), false);
  assert.equal(quiet.executionStatus().running, false);
  assert.deepEqual(await quiet.tick(), []);
});

test('schedule 可选注入仍只在状态表说话，get/setService 白名单不放宽', () => {
  const schedule = { catalog() {}, list() {} };
  const facade = createHostCapabilities({ schedule });
  assert.equal(facade.status().unavailableServices.schedule, undefined);
  assert.equal(facade.get('schedule'), null);
  assert.equal(facade.setService('schedule', schedule), false);
  assert.equal(facade.get('schedule'), null);
});

test('插件宿主上下文提供 browse 目录门面与工作区登记，hostServesBrowse 认得出', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-host-ctx-'));
  t.after(() => {
    delete globalThis.__dshHostCtxProbe;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-host-ctx-probe', version: '0.0.0', type: 'module' }));
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), [
    'export const name = "dsh-host-ctx-probe";',
    'export function apply(ctx) {',
    '  globalThis.__dshHostCtxProbe = { ctx, isolated: ctx.isolate("apiProxy") };',
    '}',
  ].join('\n'));
  const pluginDir = path.resolve(__dirname, '../../../dsh-mobile-plugin');
  const cordisDir = path.dirname(require.resolve('@deepseek-ai/cordis/package.json', { paths: [pluginDir] }));
  fs.mkdirSync(path.join(dir, 'node_modules', '@deepseek-ai'), { recursive: true });
  fs.symlinkSync(cordisDir, path.join(dir, 'node_modules', '@deepseek-ai', 'cordis'), 'dir');

  const picker = { capability: () => ({ kind: 'browse' }), list() {}, createDirectory() {} };
  const registry = registryFake();
  const apiProxy = createApiProxy({}, () => []);
  const gateway = { invoke() {} };
  const host = createPluginHost({
    packageDir: dir,
    logger: { log() {}, error() {}, warn() {} },
    services: { directoryPicker: picker, workspaceRegistry: registry, apiProxy, typertGateway: gateway },
  });

  const state = await host.start();
  assert.equal(state.state, 'ready', state.error || '');
  const probe = globalThis.__dshHostCtxProbe;
  assert.ok(probe, '插件应拿到宿主上下文');
  assert.equal(probe.ctx.get('directoryPicker'), picker);
  assert.equal(probe.ctx.get('workspaceRegistry'), registry);
  assert.equal(typeof probe.ctx.get('apiProxy')?.workspace?.list, 'function');
  assert.equal(probe.ctx.get('typertGateway'), gateway);
  assert.equal(typeof probe.ctx.webServer.register, 'function');
  assert.equal(hostServesBrowse(probe.ctx), true);
  assert.equal(hostServesBrowse(probe.isolated), true, '代作用域隔离 apiProxy 后仍认得 browse');
  await host.dispose();
});

test('server 注入的 ACP 客户端通过 rootsProvider 读到已登记工作区根', async () => {
  const { createServer } = require('../src/server.js');
  const root = path.resolve('/tmp/dsh-acp-server-roots');
  const server = createServer({ deps: { workspaceRegistry: { roots: () => [root] } }, mode: 'device' });
  const agentScript = `
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  const reply = (result, error) => out({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) });
  if (msg.method === 'initialize') {
    reply({ protocolVersion: 2, info: { name: 'roots-agent', version: '2' }, capabilities: { session: {} }, authMethods: [] });
  } else if (msg.method === 'test/call') {
    out({ jsonrpc: '2.0', id: 100, method: msg.params.method, params: msg.params.params });
    callerId = msg.id;
  } else if (msg.id === 100) {
    out({ jsonrpc: '2.0', id: callerId, result: { response: msg.result ?? null, error: msg.error ?? null } });
  }
});
let callerId = null;
`;
  try {
    await server.client.connect({ command: process.execPath, args: ['-e', agentScript] });
    const { response } = await server.client.peer.send('test/call', {
      method: 'fs/workspace/listRoots',
      params: {},
    });
    assert.deepEqual(response, { roots: [{ uri: pathToFileURL(root).href }] });
  } finally {
    server.client.close();
  }
});
