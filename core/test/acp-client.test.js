'use strict';

// 2026-12-29：普通 ACP 只能按会话取消，派单的定向停止不得向它发送通知。
// 2026-12-13：覆盖可选能力门控、版本协商回退、目录合成、exit 事件与关闭后的请求拒绝；
// 同日补 setConfigOption 与宿主侧 setModel 翻译的用例。
// 同日再补：v2 握手形状、prompt 的 idle 生命周期、cancel/error 收尾、session/resume、鉴权与 idempotencyKey。
// 2026-12-23：补 initializeParams 的客户端 fs 能力声明与 fs/workspace/listRoots、fs/read_text_file、
// fs/write_text_file 的响应形状、越界与无 roots 行为守卫。
// 2026-12-26：补 v2 并发拒绝/isBusy、退出清理、v1 能力声明兼容、目录回退、审批兜底与坏行日志守卫。
// 2026-12-27：未连接时的错误带 agent-not-connected，界面与手机据此说「Agent 没启动」。
// 2026-12-27：补 project/list|create|update|delete|move 的能力闸与参数守卫。
// 2026-12-29：独立项目请求的后一页失败或损坏时，客户端保留此前完整的清单。

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { AcpClient } = require('../src/acp-client.js');
const { JsonRpcPeer } = require('../src/jsonrpc.js');

const MOCK = path.resolve(__dirname, '..', 'src', 'mock-agent.js');

function stubClient(caps, send = async () => ({})) {
  const client = new AcpClient();
  const calls = [];
  const peer = new EventEmitter();
  peer.send = async (method, params, options) => {
    calls.push({ method, params, options });
    return send(method, params, options);
  };
  peer.notify = async (method, params) => {
    calls.push({ method, params, notification: true });
    return undefined;
  };
  client.peer = peer;
  client.capabilities = caps;
  client.protocolVersion = 1;
  return { client, calls, peer };
}

function agentScript(body) {
  return `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const reply = (result, error) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) }) + '\\n');
  ${body}
});
`;
}

// v2 Agent 假体：握手返回 v2 形状，prompt 回包只确认插入，完成由 idle state_update 决定。
function v2AgentScript({ caps = { session: {} }, authMethods = [], prompt = 'end_turn', latency = 60 } = {}) {
  return `
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const reply = (result, error) => out({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) });
  const state = (sessionId, value) => out({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'state_update', ...value } },
  });
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === 'session/cancel') state(msg.params.sessionId, { state: 'idle', stopReason: 'cancelled' });
    return;
  }
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: 2,
      info: { name: 'v2-test-agent', version: '2.0' },
      capabilities: ${JSON.stringify(caps)},
      authMethods: ${JSON.stringify(authMethods)},
    });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    reply({
      sessionId: msg.params.sessionId || 'v2-1',
      configOptions: [{ id: 'model', category: 'model', currentValue: 'm1', options: [{ id: 'm1', value: 'm1', name: '一号' }] }],
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    reply({ messageId: 'ack-1' });
    state(msg.params.sessionId, { state: 'running' });
    setTimeout(() => {
      const mode = ${JSON.stringify(prompt)};
      if (mode === 'error') state(msg.params.sessionId, { state: 'idle', stopReason: 'error', error: { code: -32001, message: 'token=SECRET' } });
      else if (mode !== 'wait-cancel') state(msg.params.sessionId, { state: 'idle', stopReason: mode });
    }, ${latency});
    return;
  }
  if (msg.method === 'session/close' || msg.method === 'session/list') { reply({ ok: true }); return; }
  if (msg.method === 'auth/login') { reply({ ok: true, methodId: msg.params.methodId }); return; }
  if (msg.method === 'auth/logout') { reply({ ok: true }); return; }
  if (msg.method === 'auth/status') { reply({ authenticated: false }); return; }
  reply(undefined, { code: -32601, message: 'unknown method' });
});
`;
}

test('ACP 回环：初始化、建会话、列会话、流式、审批、停止', async () => {
  const client = new AcpClient();
  const updates = [];
  const permissions = [];
  client.on('update', (value) => updates.push(value));
  client.on('permission', (request) => {
    permissions.push(request);
    request.respond('allow');
  });

  await client.connect({ command: process.execPath, args: [MOCK] });
  assert.equal(client.protocolVersion, 1);
  assert.equal(client.agentInfo.name, 'mock-acp-agent');

  const created = await client.newSession({ cwd: process.cwd() });
  assert.match(created.sessionId, /^mock-\d+$/);

  const listed = await client.listSessions();
  assert.ok(listed.sessions.some((row) => row.sessionId === created.sessionId));

  const result = await client.prompt(created.sessionId, '你好');
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(permissions.length, 1);
  assert.equal(permissions[0].sessionId, created.sessionId);
  assert.ok(updates.some((u) => u.update?.sessionUpdate === 'agent_message_chunk' && String(u.update.content.text).includes('收到：你好')));
  assert.ok(updates.some((u) => u.update?.sessionUpdate === 'tool_call_update' && u.update.status === 'completed'));
  assert.ok(updates.some((u) => u.update?.sessionUpdate === 'agent_message_chunk' && String(u.update.content.text).includes('工具已执行')));

  client.close();
});

test('没有审批处理器时默认拒绝工具调用', async () => {
  const client = new AcpClient();
  const updates = [];
  client.on('update', (value) => updates.push(value));

  await client.connect({ command: process.execPath, args: [MOCK] });
  const created = await client.newSession({ cwd: process.cwd() });
  await client.prompt(created.sessionId, '试试');

  assert.ok(updates.some((u) => u.update?.sessionUpdate === 'tool_call_update' && u.update.status === 'failed'));
  assert.ok(updates.some((u) => u.update?.sessionUpdate === 'agent_message_chunk' && String(u.update.content.text).includes('工具被拒绝')));

  client.close();
});

test('可选能力未声明时本地拦住，不发到 Agent', async () => {
  const { client, calls } = stubClient({ session: { list: true, load: true } });
  assert.equal(client.can('session/list'), true);
  assert.equal(client.can('session/load'), true);
  assert.equal(client.can('session/new'), true);
  assert.equal(client.can('session/fork'), false);
  assert.equal(client.can('session/set_model'), false);
  assert.equal(client.can('auth/status'), false);
  assert.equal(client.can('authenticate'), false);

  await assert.rejects(() => client.forkSession({ sessionId: 's1' }), /未声明可选能力 session\/fork/);
  // 切模型改为宿主侧翻译：本地没有 model 配置且 Agent 未声明 setModel 时直接本地拒绝。
  await assert.rejects(() => client.setModel('s1', 'm1'), /这个 Agent 不支持切换模型/);
  await assert.rejects(() => client.authStatus(), /未声明可选能力 auth\/status/);
  await assert.rejects(() => client.closeSession('s1'), /未声明可选能力 session\/close/);
  const error = await client.authenticate({ token: 'SECRET' }).then(() => null, (value) => value);
  assert.match(error.message, /未声明可选能力 authenticate/);
  assert.doesNotMatch(error.message, /SECRET/);
  assert.equal(calls.length, 0);
  client.close();
});

test('声明过的可选能力会发出请求，Agent 错误原文不外泄', async () => {
  const { client, calls } = stubClient({
    session: { fork: true, setModel: true, close: true },
    auth: { status: true, authenticate: true },
  }, async (method) => {
    if (method === 'authenticate') throw Object.assign(new Error('token=SECRET'), { code: -32001 });
    return { ok: true, method };
  });

  assert.equal(client.can('session/fork'), true);
  assert.equal(client.can('session/set_model'), true);
  assert.equal(client.can('session/close'), true);
  assert.equal(client.can('auth/status'), true);
  assert.equal(client.can('authenticate'), true);
  await client.forkSession('s1');
  await client.setModel({ sessionId: 's1', model: 'm1' });
  await client.authStatus();
  await client.closeSession('s1');
  assert.deepEqual(calls.map((call) => call.method), [
    'session/fork', 'session/set_model', 'auth/status', 'session/close',
  ]);
  assert.deepEqual(calls[1].params, { sessionId: 's1', model: 'm1' });

  const error = await client.authenticate({ token: 'SECRET' }).then(() => null, (value) => value);
  assert.equal(calls[4].method, 'authenticate');
  assert.match(error.message, /ACP 请求 authenticate 失败/);
  assert.match(error.message, /错误码 -32001/);
  assert.doesNotMatch(error.message, /SECRET/);
  client.close();
});

test('initialize 注入 preferredVersion=2 时按 v2 握手，不声明 v2 专有能力', async () => {
  const client = new AcpClient();
  await client.connect({ command: process.execPath, args: [MOCK], preferredVersion: 2 });
  assert.equal(client.protocolVersion, 2);
  assert.equal(client.capabilitySnapshot.protocolVersion, 2);
  assert.equal(client.can('session/prompt'), true);
  assert.equal(client.can('session/fork'), false);
  client.close();
});

test('initialize 优先版本失败后回退到可用版本', async () => {
  const script = agentScript(`
if (msg.method === 'initialize') {
  if (msg.params.protocolVersion === 2) reply(undefined, { code: -32602, message: 'unsupported 2' });
  else reply({ protocolVersion: 1, agentInfo: { name: 'fallback-agent' }, agentCapabilities: { session: { list: true } } });
}
`);
  const client = new AcpClient();
  await client.connect({ command: process.execPath, args: ['-e', script], preferredVersion: 2 });
  assert.equal(client.protocolVersion, 1);
  assert.equal(client.agentInfo.name, 'fallback-agent');
  assert.deepEqual(client.capabilities, { session: { list: true } });
  assert.equal(client.capabilitySnapshot.agentCapabilities.session.list, true);
  assert.equal(client.connected, true);
  client.close();
});

test('initialize 全部版本失败时关闭连接并给出中文错误', async () => {
  const script = agentScript(`if (msg.method === 'initialize') reply(undefined, { code: -32602, message: 'token=SECRET' });`);
  const client = new AcpClient();
  const error = await client.connect({ command: process.execPath, args: ['-e', script] })
    .then(() => null, (value) => value);
  assert.match(error.message, /ACP 初始化失败/);
  assert.match(error.message, /协议版本 1、2/);
  assert.doesNotMatch(error.message, /SECRET/);
  assert.equal(client.connected, false);
});

test('sessions() 返回与 listSessions 相同的形状', async () => {
  const client = new AcpClient();
  await client.connect({ command: process.execPath, args: [MOCK] });
  const created = await client.newSession({ cwd: process.cwd() });
  const listed = await client.listSessions();
  const alias = await client.sessions();
  assert.deepEqual(alias, listed);
  assert.ok(alias.sessions.some((row) => row.sessionId === created.sessionId));
  client.close();
});

test('session/new 与 session/load 原样保留 configOptions/modes，并合成只读目录', async () => {
  const rawOptions = [
    {
      id: 'model',
      name: '模型',
      type: 'select',
      currentValue: 'm1',
      options: [
        { value: 'm1', name: '一号模型', provider: 'p1' },
        { value: 'm2', name: '二号模型' },
      ],
    },
    { id: 'mode', name: '模式', options: [{ value: 'fast', name: '快速' }] },
  ];
  const rawModes = { currentModeId: 'fast', availableModes: [{ id: 'fast', name: '快速' }] };
  const { client } = stubClient({ session: { list: true, load: true } }, async (method) => {
    if (method === 'session/new' || method === 'session/load') {
      return { sessionId: 's1', configOptions: rawOptions, modes: rawModes };
    }
    return {};
  });

  const created = await client.newSession({ cwd: process.cwd() });
  assert.deepEqual(created.configOptions, rawOptions);
  assert.deepEqual(created.modes, rawModes);
  const loaded = await client.loadSession({ sessionId: 's1', cwd: process.cwd() });
  assert.deepEqual(loaded.configOptions, rawOptions);

  const expectedGroups = [{
    id: 'model',
    name: '模型',
    models: [
      { id: 'm1', name: '一号模型', provider: 'p1' },
      { id: 'm2', name: '二号模型' },
    ],
  }];
  const view = client.configOptions('s1');
  assert.equal(view.ok, true);
  assert.equal(view.sessionId, 's1');
  assert.deepEqual(view.configOptions, rawOptions);
  assert.deepEqual(view.modes, rawModes);
  assert.deepEqual(view.groups, expectedGroups);
  assert.equal(view.current, 'm1');
  assert.deepEqual(client.models(), { ok: true, groups: expectedGroups, current: 'm1' });
  assert.deepEqual(client.configOptions('missing').groups, []);
  client.close();
});

test('模型目录不编造 id：没有 id 的选项被跳过', async () => {
  const { client } = stubClient({}, async (method) => {
    if (method === 'session/new') {
      return {
        sessionId: 's2',
        configOptions: [{ id: 'model', options: [{ name: '无名' }, { value: 'ok', name: '有效' }] }],
      };
    }
    return {};
  });
  await client.newSession({ cwd: process.cwd() });
  assert.deepEqual(client.models().groups[0].models, [{ id: 'ok', name: '有效' }]);
  client.close();
});

test('prompt 接受字符串与块数组，块数组原样透传', async () => {
  const { client, calls } = stubClient({});
  const blocks = [
    { type: 'text', text: '看这张图' },
    { type: 'image', data: 'AAA', mimeType: 'image/png' },
  ];
  await client.prompt('s1', blocks);
  assert.strictEqual(calls[0].params.prompt, blocks);
  assert.equal(calls[0].params.sessionId, 's1');
  assert.deepEqual(calls[0].options, { timeoutMs: 0 });
  await client.prompt('s1', '你好');
  assert.deepEqual(calls[1].params.prompt, [{ type: 'text', text: '你好' }]);
  client.close();
});

test('子进程退出与主动 close 都发出 exit，且不重复', async () => {
  const client = new AcpClient();
  const exits = [];
  client.on('exit', (info) => exits.push(info));
  await client.connect({ command: process.execPath, args: [MOCK] });
  client.child.kill('SIGTERM');
  await new Promise((resolve) => client.once('exit', resolve));
  assert.equal(exits.length, 1);
  assert.equal(exits[0].signal, 'SIGTERM');
  client.close();
  assert.equal(exits.length, 1);
});

test('close() 主动销毁 peer 时发出 exit', async () => {
  const client = new AcpClient();
  const exits = [];
  client.on('exit', (info) => exits.push(info));
  await client.connect({ command: process.execPath, args: [MOCK] });
  client.close();
  assert.equal(exits.length, 1);
  assert.equal(exits[0].reason, 'client-closed');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(exits.length, 1);
});

test('close() 后不再发请求或通知', async () => {
  const client = new AcpClient();
  await client.connect({ command: process.execPath, args: [MOCK] });
  client.close();
  for (const call of [
    () => client.listSessions(),
    () => client.sessions(),
    () => client.newSession({ cwd: process.cwd() }),
    () => client.prompt('s1', 'hi'),
    () => client.cancel('s1'),
    () => client.authStatus(),
    () => client.forkSession('s1'),
  ]) {
    await assert.rejects(call, /未连接或已关闭/);
  }
});

test('setConfigOption 写配置：params 正确、回包 configOptions 覆盖本地缓存', async () => {
  const first = [
    { id: 'model', category: 'model', currentValue: 'm1', options: [{ id: 'm1', name: '一号' }] },
  ];
  const second = [
    { id: 'model', category: 'model', currentValue: 'm2', options: [{ id: 'm1', name: '一号' }, { id: 'm2', name: '二号' }] },
  ];
  const { client, calls } = stubClient({ session: { set_config_option: true } }, async (method) => {
    if (method === 'session/new') return { sessionId: 's1', configOptions: first, modes: { currentModeId: 'fast' } };
    return { configOptions: second, modes: { currentModeId: 'slow' } };
  });
  assert.equal(client.can('setConfigOption'), true);
  assert.equal(client.can('session/set_config_option'), true);
  await client.newSession({ cwd: process.cwd() });

  const result = await client.setConfigOption({ sessionId: 's1', configId: 'model', value: 'm2' });
  assert.deepEqual(result, { ok: true, value: 'm2' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'session/set_config_option');
  assert.deepEqual(calls[1].params, { sessionId: 's1', configId: 'model', value: 'm2' });
  const view = client.configOptions('s1');
  assert.deepEqual(view.configOptions, second);
  assert.deepEqual(view.modes, { currentModeId: 'fast' });
  assert.equal(view.current, 'm2');
  client.close();
});

test('setConfigOption 无 configOptions 能力时本地报错且不发 RPC', async () => {
  const { client, calls } = stubClient({ session: { list: true } });
  const error = await client.setConfigOption({ sessionId: 's1', configId: 'model', value: 'm2' })
    .then(() => null, (value) => value);
  assert.match(error.message, /不支持设置配置项/);
  assert.doesNotMatch(error.message, /SECRET/);
  assert.equal(calls.length, 0);
  client.close();
});

test('setModel 命中 model 配置时改走 set_config_option，并更新缓存', async () => {
  const options = [{
    id: 'model',
    category: 'model',
    currentValue: 'm1',
    options: [
      { id: 'p1:m1', value: 'm1', name: '一号模型', provider: 'p1' },
      { id: 'p2:m2', value: 'm2', name: '二号模型', provider: 'p2' },
    ],
  }];
  const updated = [{
    id: 'model',
    category: 'model',
    currentValue: 'm2',
    options: options[0].options,
  }];
  const { client, calls } = stubClient({ session: { set_config_option: true } }, async (method) => {
    if (method === 'session/new') return { sessionId: 's1', configOptions: options };
    return { configOptions: updated };
  });
  await client.newSession({ cwd: process.cwd() });

  const result = await client.setModel('s1', 'm2');
  assert.deepEqual(result, { ok: true, selected: { provider: 'p2', model: 'm2' } });
  assert.deepEqual(calls.map((call) => call.method), ['session/new', 'session/set_config_option']);
  assert.deepEqual(calls[1].params, { sessionId: 's1', configId: 'model', value: 'm2' });
  assert.equal(client.configOptions('s1').current, 'm2');
  client.close();
});

test('setModel 找不到配置且 Agent 未声明 setModel 时明确失败且不发 RPC', async () => {
  const { client, calls } = stubClient({ session: { set_config_option: true } }, async (method) => {
    if (method === 'session/new') {
      return { sessionId: 's1', configOptions: [{ id: 'mode', category: 'mode', options: [{ id: 'fast', value: 'fast' }] }] };
    }
    return {};
  });
  await client.newSession({ cwd: process.cwd() });

  const error = await client.setModel('s1', 'm9').then(() => null, (value) => value);
  assert.match(error.message, /这个 Agent 不支持切换模型/);
  assert.equal(calls.length, 1);
  client.close();
});

test('v2 写配置带 type：字符串为 id，布尔为 boolean', async () => {
  const { client, calls } = stubClient({ session: { set_config_option: true } });
  client.protocolVersion = 2;
  await client.setConfigOption({ sessionId: 's1', configId: 'model', value: 'm2' });
  await client.setConfigOption({ sessionId: 's1', configId: 'thinking', value: true });
  assert.deepEqual(calls[0].params, { sessionId: 's1', configId: 'model', value: 'm2', type: 'id' });
  assert.deepEqual(calls[1].params, { sessionId: 's1', configId: 'thinking', value: true, type: 'boolean' });
  client.close();
});

test('setModel 映射 reasoningEffort，映射不到就忽略', async () => {
  const options = [
    { id: 'model', category: 'model', currentValue: 'm1', options: [{ id: 'm1', value: 'm1', name: '一号', provider: 'p1' }] },
    { id: 'thought_level', category: 'thought_level', options: [{ id: 'low', value: 'low' }, { id: 'high', value: 'high' }] },
    { id: 'model_config', category: 'model_config', options: [{ id: 'verbose', value: true }] },
  ];
  const { client, calls } = stubClient({ session: { set_config_option: true } }, async (method) => {
    if (method === 'session/new') return { sessionId: 's1', configOptions: options };
    return {};
  });
  await client.newSession({ cwd: process.cwd() });

  const result = await client.setModel({ sessionId: 's1', provider: 'p1', model: 'm1', reasoningEffort: 'high' });
  assert.deepEqual(result, { ok: true, selected: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } });
  assert.deepEqual(calls.slice(1).map((call) => call.params.configId), ['model', 'thought_level']);
  assert.deepEqual(calls[2].params.value, 'high');

  const ignored = await client.setModel({ sessionId: 's1', provider: 'p1', model: 'm1', reasoningEffort: '没有这项' });
  assert.deepEqual(ignored, { ok: true, selected: { provider: 'p1', model: 'm1' } });
  assert.equal(calls.length, 4);
  client.close();
});

test('setModel 按 name 命中模型，provider 缺省时用 configId', async () => {
  const { client, calls } = stubClient({ session: { set_config_option: true } }, async (method) => {
    if (method === 'session/new') {
      return { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', options: [{ id: 'x1', name: '一号模型' }] }] };
    }
    return {};
  });
  await client.newSession({ cwd: process.cwd() });
  const result = await client.setModel('s1', '一号模型');
  assert.deepEqual(result, { ok: true, selected: { provider: 'model', model: 'x1' } });
  assert.deepEqual(calls[1].params, { sessionId: 's1', configId: 'model', value: 'x1' });
  client.close();
});

test('v2 握手按 info/capabilities 解析，不把 v2-only Agent 当 v1', async () => {
  const caps = { session: { prompt: { image: {} }, mcp: { http: {} } }, auth: { status: {} } };
  const authMethods = [
    { methodId: 'agent-login', type: 'agent', name: '登录' },
    { methodId: 'term', type: 'terminal', args: ['--login'], env: [{ name: 'K', value: 'V' }] },
  ];
  const client = new AcpClient();
  await client.connect({
    command: process.execPath,
    args: ['-e', v2AgentScript({ caps, authMethods })],
    preferredVersion: 2,
  });
  assert.equal(client.protocolVersion, 2);
  assert.equal(client.agentInfo.name, 'v2-test-agent');
  assert.deepEqual(client.capabilities, caps);
  assert.equal(client.capabilitySnapshot.protocolVersion, 2);
  assert.deepEqual(client.capabilitySnapshot.capabilities, caps);
  assert.deepEqual(client.capabilitySnapshot.info, { name: 'v2-test-agent', version: '2.0' });
  assert.equal(client.capabilitySnapshot.agentCapabilities, null);
  assert.deepEqual(client.authMethods, authMethods);
  // 基线方法不需要标记；对象标记按存在即支持判断。
  assert.equal(client.can('session/list'), true);
  assert.equal(client.can('session/resume'), true);
  assert.equal(client.can('session/close'), true);
  assert.equal(client.can('session/prompt/image'), true);
  assert.equal(client.can('session/mcp/sse'), false);
  assert.equal(client.can('auth/status'), true);
  client.close();
});

test('v2 prompt 回包只是插入确认，等 idle state_update 才返回', async () => {
  const client = new AcpClient();
  const states = [];
  const updates = [];
  client.on('state', (value) => states.push(value));
  client.on('update', (value) => updates.push(value));
  await client.connect({
    command: process.execPath,
    args: ['-e', v2AgentScript({ prompt: 'end_turn', latency: 80 })],
    preferredVersion: 2,
  });
  let settled = false;
  const pending = client.prompt('s1', '你好');
  pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, 'idle 到达前不应 settle');
  assert.deepEqual(states, [{ state: 'running', stopReason: null, sessionId: 's1' }]);
  const result = await pending;
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.messageId, 'ack-1');
  assert.deepEqual(states.map((value) => value.state), ['running', 'idle']);
  assert.deepEqual(states[1], { state: 'idle', stopReason: 'end_turn', sessionId: 's1' });
  assert.ok(updates.some((u) => u.update?.sessionUpdate === 'state_update' && u.update.state === 'running'));
  assert.ok(updates.some((u) => u.update?.sessionUpdate === 'state_update' && u.update.stopReason === 'end_turn'));
  client.close();
});

test('v2 idle 的 error 收尾按中文错误拒绝，不外泄原文', async () => {
  const client = new AcpClient();
  await client.connect({
    command: process.execPath,
    args: ['-e', v2AgentScript({ prompt: 'error', latency: 30 })],
    preferredVersion: 2,
  });
  const error = await client.prompt('s1', '坏请求').then(() => null, (value) => value);
  assert.ok(error);
  assert.match(error.message, /轮次失败/);
  assert.match(error.message, /错误码 -32001/);
  assert.doesNotMatch(error.message, /SECRET/);
  client.close();
});

test('标准 ACP 即使声明 cancel，也不把限定原投递的请求降级为会话通知', async () => {
  const { client, calls } = stubClient({ session: { cancel: true } });
  client.child = {};
  assert.equal(await client.cancelPromptIfCurrent('s1', 'mobile:A'), false);
  assert.deepEqual(calls, []);
  await client.cancel('s1');
  assert.deepEqual(calls, [{ method: 'session/cancel', params: { sessionId: 's1' }, notification: true }]);
});

test('v2 session/cancel 后由 idle cancelled 收尾', async () => {
  const client = new AcpClient();
  await client.connect({
    command: process.execPath,
    args: ['-e', v2AgentScript({ prompt: 'wait-cancel' })],
    preferredVersion: 2,
  });
  let settled = false;
  const pending = client.prompt('s1', '长任务');
  pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  await client.cancel('s1');
  const result = await pending;
  assert.equal(result.stopReason, 'cancelled');
  client.close();
});

test('v2 session/resume 带 replayFrom，configOptions 仍缓存；loadSession 作 v1 别名也能走 resume', async () => {
  const { client, calls } = stubClient({ session: {} }, async (method) => {
    if (method === 'session/resume') {
      return {
        sessionId: 's1',
        configOptions: [{ id: 'model', category: 'model', currentValue: 'm1', options: [{ id: 'm1', value: 'm1', name: '一号' }] }],
      };
    }
    return {};
  });
  client.protocolVersion = 2;
  const result = await client.resumeSession({ sessionId: 's1', replayFrom: { type: 'start' }, cwd: '/tmp' });
  assert.equal(result.sessionId, 's1');
  assert.equal(calls[0].method, 'session/resume');
  assert.equal(calls[0].params.sessionId, 's1');
  assert.deepEqual(calls[0].params.replayFrom, { type: 'start' });
  assert.equal(calls[0].params.cwd, '/tmp');
  assert.equal(client.configOptions('s1').current, 'm1');
  await client.loadSession({ sessionId: 's1' });
  assert.equal(calls[1].method, 'session/resume');
  client.close();
});

test('v2 鉴权走 auth/login 与 auth/logout，methodId/type/env 形状保留', async () => {
  const authMethods = [
    { methodId: 'agent-login', type: 'agent', name: '登录' },
    { methodId: 'term', type: 'terminal', args: ['--login'], env: [{ name: 'K', value: 'V' }] },
  ];
  const client = new AcpClient();
  await client.connect({
    command: process.execPath,
    args: ['-e', v2AgentScript({ authMethods })],
    preferredVersion: 2,
  });
  assert.equal(client.can('auth/login'), true);
  assert.equal(client.can('auth/logout'), true);
  assert.deepEqual(client.authMethods, authMethods);
  assert.equal(client.authMethods[0].methodId, 'agent-login');
  assert.equal(client.authMethods[1].type, 'terminal');
  assert.ok(Array.isArray(client.authMethods[1].env));
  const login = await client.authLogin('agent-login');
  assert.equal(login.methodId, 'agent-login');
  assert.equal((await client.authLogout()).ok, true);
  // authenticate 在 v2 下翻译为 auth/login，v1 仍保留原名。
  assert.equal((await client.authenticate({ methodId: 'agent-login' })).methodId, 'agent-login');
  client.close();
});

test('v2 can() 认对象标记与点号/斜杠/camelCase，null/缺失不支持', async () => {
  const { client } = stubClient({
    session: { prompt: { image: {}, audio: null }, mcp: { 'set-config-option': {} } },
    auth: { status: {} },
  });
  client.protocolVersion = 2;
  assert.equal(client.can('session/prompt/image'), true);
  assert.equal(client.can('session.prompt.image'), true);
  assert.equal(client.can('session/prompt/audio'), false);
  assert.equal(client.can('session/mcp/setConfigOption'), true);
  assert.equal(client.can('auth/status'), true);
  assert.equal(client.can('session/fork'), false);
  client.close();
});

test('prompt 透传可选 idempotencyKey', async () => {
  const { client, calls } = stubClient({});
  await client.prompt('s1', 'hi', { idempotencyKey: 'key-1' });
  assert.equal(calls[0].params.idempotencyKey, 'key-1');
  await client.prompt({ sessionId: 's2', prompt: [{ type: 'text', text: 'yo' }], idempotencyKey: 'key-2' });
  assert.equal(calls[1].params.idempotencyKey, 'key-2');
  assert.deepEqual(calls[1].params.prompt, [{ type: 'text', text: 'yo' }]);
  client.close();
});

test('通用交互请求走独立的 interaction 事件，回包只发一次', async () => {
  const script = `
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = require('node:readline').createInterface({ input: process.stdin });
let sid = 's1';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const reply = (result, error) => out({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) });
  if (msg.method === 'initialize') {
    reply({ protocolVersion: 2, info: { name: 'interaction-agent', version: '2' }, capabilities: { session: {} }, authMethods: [] });
    return;
  }
  if (msg.method === 'session/new') {
    sid = msg.params.sessionId || 's1';
    reply({ sessionId: sid });
    return;
  }
  if (msg.method === 'session/prompt') {
    sid = msg.params.sessionId;
    reply({ messageId: 'ack' });
    out({ jsonrpc: '2.0', id: 900, method: 'dsh/interaction/request', params: {
      sessionId: sid,
      questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '继续' }, { label: '停' }] }],
    } });
    return;
  }
  if (msg.id === 900 && msg.result) {
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } } });
    return;
  }
  reply(undefined, { code: -32601, message: 'unknown' });
});
`;
  const client = new AcpClient();
  const interactions = [];
  client.on('interaction', (request) => {
    interactions.push(request);
    request.respond({ q1: '继续' });
    request.respond({ q1: '重复' });
  });
  await client.connect({ command: process.execPath, args: ['-e', script], preferredVersion: 2 });
  const result = await client.prompt('s1', '开始');
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(interactions.length, 1);
  assert.equal(interactions[0].sessionId, 's1');
  assert.equal(interactions[0].questions[0].id, 'q1');
  client.close();
});

test('没有交互处理器时明确回 declined，不把厂商那一轮挂死', async () => {
  const script = `
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const reply = (result, error) => out({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) });
  if (msg.method === 'initialize') {
    reply({ protocolVersion: 2, info: { name: 'interaction-agent', version: '2' }, capabilities: { session: {} }, authMethods: [] });
    return;
  }
  if (msg.method === 'session/prompt') {
    reply({ messageId: 'ack' });
    out({ jsonrpc: '2.0', id: 901, method: 'dsh/interaction/request', params: {
      sessionId: msg.params.sessionId,
      questions: [{ id: 'q1', question: '继续吗？' }],
    } });
    return;
  }
  if (msg.id === 901 && msg.result) {
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.result && 's1', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: msg.result.outcome === 'declined' ? 'end_turn' : 'error' } } });
    return;
  }
  reply(undefined, { code: -32601, message: 'unknown' });
});
`;
  const client = new AcpClient();
  await client.connect({ command: process.execPath, args: ['-e', script], preferredVersion: 2 });
  const result = await client.prompt('s1', '开始');
  assert.equal(result.stopReason, 'end_turn');
  client.close();
});

// ACP Agent 假体：记录 initialize 参数，并把 test/call 指定的 Agent→Client 请求回环给客户端。
function fsAgentScript(protocolVersion = 2) {
  const initReply = protocolVersion === 2
    ? `{ protocolVersion: 2, info: { name: 'fs-agent', version: '2' }, capabilities: { session: {} }, authMethods: [] }`
    : `{ protocolVersion: 1, agentInfo: { name: 'fs-agent', version: '1' }, agentCapabilities: { session: {} } }`;
  return `
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = require('node:readline').createInterface({ input: process.stdin });
let initParams = null;
let seq = 100;
const pending = new Map();
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const reply = (result, error) => out({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) });
  if (msg.method === 'initialize') {
    initParams = msg.params;
    reply(${initReply});
    return;
  }
  if (msg.method === 'test/initParams') { reply(initParams); return; }
  if (msg.method === 'test/call') {
    const id = ++seq;
    pending.set(id, msg.id);
    out({ jsonrpc: '2.0', id, method: msg.params.method, params: msg.params.params });
    return;
  }
  if (pending.has(msg.id)) {
    const callerId = pending.get(msg.id);
    pending.delete(msg.id);
    out({ jsonrpc: '2.0', id: callerId, result: { response: msg.result ?? null, error: msg.error ?? null } });
    return;
  }
  if (msg.id !== undefined && msg.id !== null) reply(undefined, { code: -32601, message: 'unsupported' });
});
`;
}

async function agentCall(client, method, params = {}) {
  const { response, error } = await client.peer.send('test/call', { method, params });
  if (error) throw Object.assign(new Error(error.message || 'ACP error'), { code: error.code });
  return response;
}

const CLIENT_FS_CAPS = {
  readTextFile: true,
  writeTextFile: true,
  workspace: { listRoots: true },
};

test('initializeParams 在 v1/v2 下都声明客户端 fs 能力', async () => {
  const v2 = new AcpClient();
  try {
    await v2.connect({ command: process.execPath, args: ['-e', fsAgentScript(2)], preferredVersion: 2 });
    const v2Params = await v2.peer.send('test/initParams');
    assert.equal(v2Params.protocolVersion, 2);
    assert.deepEqual(v2Params.capabilities, {
      interactions: { request: true },
      fs: CLIENT_FS_CAPS,
    });
  } finally {
    v2.close();
  }

  const v1 = new AcpClient();
  try {
    await v1.connect({ command: process.execPath, args: ['-e', fsAgentScript(1)] });
    const v1Params = await v1.peer.send('test/initParams');
    assert.equal(v1Params.protocolVersion, 1);
    assert.deepEqual(v1Params.clientCapabilities, {
      interactions: { request: true },
      fs: CLIENT_FS_CAPS,
    });
    assert.equal(v1Params.capabilities, undefined);
  } finally {
    v1.close();
  }
});

test('fs/workspace/listRoots 返回已登记根；无 roots 或 provider 失败时返回空列表', async () => {
  const a = path.resolve('/tmp/dsh-acp-roots/a');
  const b = path.resolve('/tmp/dsh-acp-roots/b');
  const c = path.resolve('/tmp/dsh-acp-roots/c');
  const client = new AcpClient({
    rootsProvider: async () => [
      a,
      { path: b, name: 'B' },
      { uri: pathToFileURL(c).href, name: 'C' },
      a,
      'relative/not-a-root',
    ],
  });
  try {
    await client.connect({ command: process.execPath, args: ['-e', fsAgentScript(2)], preferredVersion: 2 });
    assert.deepEqual(await agentCall(client, 'fs/workspace/listRoots'), {
      roots: [
        { uri: pathToFileURL(a).href },
        { uri: pathToFileURL(b).href, name: 'B' },
        { uri: pathToFileURL(c).href, name: 'C' },
      ],
    });
  } finally {
    client.close();
  }

  const empty = new AcpClient();
  try {
    await empty.connect({ command: process.execPath, args: ['-e', fsAgentScript(2)], preferredVersion: 2 });
    assert.deepEqual(await agentCall(empty, 'fs/workspace/listRoots'), { roots: [] });
    const error = await agentCall(empty, 'fs/read_text_file', { path: a }).then(() => null, (value) => value);
    assert.equal(error.code, -32602);
  } finally {
    empty.close();
  }

  const broken = new AcpClient({ rootsProvider: () => { throw new Error('workspace unavailable'); } });
  try {
    await broken.connect({ command: process.execPath, args: ['-e', fsAgentScript(2)], preferredVersion: 2 });
    assert.deepEqual(await agentCall(broken, 'fs/workspace/listRoots'), { roots: [] });
  } finally {
    broken.close();
  }
});

test('fs/read_text_file 与 fs/write_text_file 仅限已登记根，越界与未知 fs 方法按错误码拒绝', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-acp-fs-'));
  const root = path.join(base, 'workspace');
  const outside = path.join(base, 'outside.txt');
  const prefixSibling = `${root}-other`;
  const client = new AcpClient({ rootsProvider: [root] });
  await client.connect({ command: process.execPath, args: ['-e', fsAgentScript(2)], preferredVersion: 2 });
  try {
    const inside = path.join(root, 'nested', 'note.txt');
    assert.deepEqual(await agentCall(client, 'fs/write_text_file', {
      sessionId: 's1', path: inside, content: 'one\ntwo\nthree\n',
    }), {});
    assert.deepEqual(await agentCall(client, 'fs/read_text_file', {
      sessionId: 's1', path: inside,
    }), { content: 'one\ntwo\nthree\n' });
    assert.deepEqual(await agentCall(client, 'fs/read_text_file', {
      sessionId: 's1', path: inside, line: 2, limit: 1,
    }), { content: 'two' });

    const missing = await agentCall(client, 'fs/read_text_file', {
      sessionId: 's1', path: path.join(root, 'missing.txt'),
    }).then(() => null, (value) => value);
    assert.equal(missing.code, -32002);

    for (const target of [outside, prefixSibling, path.join(root, '..', 'escape.txt'), 'relative.txt']) {
      const readError = await agentCall(client, 'fs/read_text_file', { path: target })
        .then(() => null, (value) => value);
      assert.equal(readError.code, -32602);
      const writeError = await agentCall(client, 'fs/write_text_file', { path: target, content: 'x' })
        .then(() => null, (value) => value);
      assert.equal(writeError.code, -32602);
    }
    const unknown = await agentCall(client, 'fs/read_directory', { path: root })
      .then(() => null, (value) => value);
    assert.equal(unknown.code, -32601);
  } finally {
    client.close();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('v2 同会话并发 prompt 被拒绝，先来的轮次不被覆盖', async () => {
  const client = new AcpClient();
  await client.connect({
    command: process.execPath,
    args: ['-e', v2AgentScript({ prompt: 'wait-cancel' })],
    preferredVersion: 2,
  });
  const first = client.prompt('s1', '先来的');
  assert.equal(client.isBusy('s1'), true);
  const busy = await client.prompt('s1', '后来的').then(() => null, (error) => error);
  assert.equal(busy.code, 'session-busy');
  assert.equal(client.isBusy('s1'), true);
  await client.cancel('s1');
  const result = await first;
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(client.isBusy('s1'), false);
  client.close();
});

test('子进程退出后在途轮次失败，连接状态清空且后续请求立刻失败', async () => {
  const client = new AcpClient();
  const exits = [];
  client.on('exit', (info) => exits.push(info));
  await client.connect({
    command: process.execPath,
    args: ['-e', v2AgentScript({ prompt: 'wait-cancel' })],
    preferredVersion: 2,
  });
  const exited = new Promise((resolve) => client.once('exit', resolve));
  const running = new Promise((resolve) => client.once('state', resolve));
  const pending = client.prompt('s1', '长任务');
  assert.equal(client.isBusy('s1'), true);
  await running;
  client.child.kill('SIGTERM');
  const error = await pending.then(() => null, (value) => value);
  assert.ok(error);
  assert.match(error.message, /进程已退出|轮次取消/);
  assert.equal(error.code, 'agent-exited');
  await exited;
  assert.equal(client.connected, false);
  assert.equal(client.isBusy('s1'), false);
  assert.equal(exits.length, 1);
  const next = await client.prompt('s1', '再来').then(() => null, (value) => value);
  assert.match(next.message, /未连接或已关闭/);
});

test('v1 能力门控兼容 loadSession 与 sessionCapabilities 写法', () => {
  const { client } = stubClient({ loadSession: true, sessionCapabilities: { list: {}, resume: {} } });
  assert.equal(client.can('session/list'), true);
  assert.equal(client.can('session/load'), true);
  assert.equal(client.can('session/resume'), true);
  assert.equal(client.can('session/fork'), false);
  client.close();
});

test('setModel 在会话配置为空时回退 session/list 返回的目录', async () => {
  const { client, calls } = stubClient({ session: { list: true, set_config_option: true } }, async (method) => {
    if (method === 'session/list') {
      return {
        sessions: [],
        configOptions: [{
          id: 'model',
          category: 'model',
          currentValue: 'm1',
          options: [
            { id: 'm1', value: 'm1', name: '一号' },
            { id: 'm2', value: 'm2', name: '二号', provider: 'p2' },
          ],
        }],
      };
    }
    return {};
  });
  await client.listSessions();
  const result = await client.setModel('s1', 'm2');
  assert.deepEqual(result, { ok: true, selected: { provider: 'p2', model: 'm2' } });
  assert.deepEqual(calls.map((call) => call.method), ['session/list', 'session/set_config_option']);
  assert.deepEqual(calls[1].params, { sessionId: 's1', configId: 'model', value: 'm2' });
  client.close();
});

test('没有审批处理器时只选拒绝项，没有拒绝项也不回 allow', async () => {
  const client = new AcpClient();
  await client.connect({ command: process.execPath, args: [MOCK] });
  const responses = [];
  const request = (id, options) => client.peer.emit('request', {
    id,
    method: 'session/request_permission',
    params: { sessionId: 's1', options },
    respond: (result, error) => responses.push({ result, error }),
  });
  request(41, [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'deny', kind: 'reject_once' },
  ]);
  assert.deepEqual(responses[0].result, { optionId: 'deny' });
  request(42, [{ optionId: 'allow', kind: 'allow_once' }]);
  assert.equal(responses[1].result, undefined);
  assert.equal(responses[1].error.code, -32000);
  client.close();
});

test('JSON-RPC 坏行通过日志可见，进程退出后 send 立刻失败', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(_chunk, _enc, callback) { callback(); } });
  const logs = [];
  const peer = new JsonRpcPeer(child, { onLog: (value) => logs.push(String(value)) });
  child.stdout.write('not-json\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(logs.some((line) => line.includes('解析失败')));
  child.emit('exit', 1, null);
  const error = await peer.send('ping', {}).then(() => null, (value) => value);
  assert.match(error.message, /进程已退出|连接已关闭/);
  assert.equal(peer.exited, true);
});

test('promptCapabilities 只读：v1/v2 两套声明都认，未声明的格子是 null 不是 false', () => {
  const v1 = stubClient({ promptCapabilities: { image: false, audio: true } }).client;
  assert.deepEqual(v1.promptCapabilities(), { image: false, audio: true, embeddedContext: null });
  const v2 = stubClient({ prompt: { image: true, embeddedContext: false } }).client;
  v2.protocolVersion = 2;
  assert.deepEqual(v2.promptCapabilities(), { image: true, audio: null, embeddedContext: false });
  const unknown = stubClient({}).client;
  assert.deepEqual(unknown.promptCapabilities(), { image: null, audio: null, embeddedContext: null });
  const empty = new AcpClient();
  assert.deepEqual(empty.promptCapabilities(), { image: null, audio: null, embeddedContext: null });
});

test('未连接时抛 agent-not-connected，不把协议内部说法当成人话', async () => {
  const client = new AcpClient();
  const error = await client.newSession({ cwd: '/tmp' }).then(() => null, (value) => value);
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'agent-not-connected');
});

test('项目读取保留末页身份，后续坏页不能替换缓存', async () => {
  const first = { id: 'first', name: '第一页', paths: [path.resolve('first')] };
  const second = { id: 'second', name: '末页', paths: [path.resolve('second')] };
  let last = { projects: [second] };
  const { client } = stubClient({ project: { list: true } }, async (_method, { cursor }) => {
    if (!cursor) return { projects: [first], nextCursor: 'last' };
    assert.equal(cursor, 'last');
    if (last instanceof Error) throw last;
    return last;
  });
  assert.deepEqual(await client.listProjects(), [first, second]);
  for (last of [null, {}, { projects: [null] }, { projects: [first] },
    { projects: [], hasMore: true }, { projects: [], nextCursor: 'last' }, new Error('断线')]) {
    await assert.rejects(client.listProjects(), /项目清单|project\/list/);
    assert.deepEqual(client.projects(), [first, second]);
  }
});

test('项目能力：未声明时 listProjects 回 null；声明后清单与写请求都走能力闸', async () => {
  const unsupported = stubClient({}).client;
  assert.equal(await unsupported.listProjects(), null);
  const denied = await unsupported.createProject({ path: '/tmp' }).then(() => null, (value) => value);
  assert.ok(denied instanceof Error);
  assert.match(denied.message, /未声明可选能力 project\/create/);

  const { client, calls } = stubClient(
    { project: { list: true, create: true, update: true, delete: true, move: true } },
    async (method, params) => {
      if (method === 'project/list') {
        return { projects: [{ id: 'p1', name: '一', paths: ['/tmp/a '] }] };
      }
      return { project: { id: params.projectId || 'p2', name: params.name || '', paths: params.paths || [] } };
    },
  );
  const listed = await client.listProjects();
  assert.deepEqual(listed, [{ id: 'p1', name: '一', paths: ['/tmp/a '] }]);
  assert.deepEqual(client.projects(), listed);
  await client.createProject({ path: '/tmp/b', title: '乙' });
  await client.updateProject({ projectId: 'p1', name: '新名', paths: ['/tmp/b'] });
  await client.deleteProject('p1');
  await client.moveProject({ projectId: 'p1', beforeProjectId: 'p0' });
  assert.deepEqual(
    calls.filter((call) => call.method.startsWith('project/')).map((call) => [call.method, call.params]),
    [
      ['project/list', {}],
      ['project/create', { path: '/tmp/b', title: '乙' }],
      ['project/update', { projectId: 'p1', name: '新名', paths: ['/tmp/b'] }],
      ['project/delete', { projectId: 'p1' }],
      ['project/move', { projectId: 'p1', beforeProjectId: 'p0' }],
    ],
  );
});
