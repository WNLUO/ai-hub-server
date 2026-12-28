'use strict';

// 2026-12-27：补 session/archive 翻 thread/archive、清单按需带回归档线程、归档通知清缓存行。
// 2026-12-16：补权限授予、模型切换、断线重连、历史翻页与工具回放的用例。
// 同日再补：交互请求映射、表单/链接 elicitation、审批展示字段、文件路径缓存与撤销用例。
// 2026-12-15：Codex 桌面端 ACP 适配器测试。注入假 Codex 后端，只走 stdio JSON-RPC，
// 不启动 Codex 进程、不联网、不读真实会话。
// 2026-12-27：补项目清单与 project/create|update|delete|move 的能力与协议翻译守卫。
// 2026-12-28：补 Windows 桌面端经应用执行别名重启、结束与检测仍按真实进程名的守卫。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createCodexDesktopAdapter } = require('../src/vendor-adapters/codex-desktop.js');

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII=';

function createFakeBackend(handlers = {}) {
  const emitter = new EventEmitter();
  const calls = [];
  const backend = {
    connect: async () => {},
    close: async () => {},
    on: emitter.on.bind(emitter),
    request: async (method, params) => {
      calls.push({ method, params });
      const handler = handlers[method];
      if (typeof handler === 'function') return handler(params);
      if (handler !== undefined) return handler;
      return {};
    },
  };
  return { backend, emitter, calls };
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

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-codex-desktop-adapter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mount(t, handlers, options = {}) {
  const dir = tempDir(t);
  const fake = createFakeBackend(handlers);
  const child = createCodexDesktopAdapter({
    backendFactory: async () => fake.backend,
    dataDir: dir,
    env: {},
    platform: 'darwin',
    homeDir: dir,
    ...options,
  });
  t.after(() => child.kill());
  return { dir, fake, child, peer: createPeer(child) };
}

async function initialize(peer, capabilities = {}, id = 1) {
  peer.send({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: 2, capabilities },
  });
  return peer.wait((message) => message.id === id);
}

function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = predicate();
      if (value) {
        resolve(value);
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

test('项目接口：清单翻页与创建/改名/删除/排序翻成 Codex 项目请求', async (t) => {
  const { fake, peer } = mount(t, {
    'project/list': (params) => {
      if (!params.cursor) {
        return {
          data: [{ id: 'p1', name: '项目一', roots: [{ path: '/tmp/project ' }] }],
          nextCursor: 'page-2',
        };
      }
      return {
        data: [{ id: 'p2', name: '项目二', roots: [{ path: '/tmp/project2' }] }],
        nextCursor: null,
      };
    },
    'project/create': (params) => ({
      project: { id: 'p3', name: params.name, roots: params.roots },
    }),
    'project/update': (params) => ({
      project: { id: params.projectId, name: params.name, roots: params.roots || [] },
    }),
    'project/delete': {},
    'project/move': {},
  });
  const init = await initialize(peer);
  assert.equal(init.result.capabilities.project.list, true);
  assert.equal(init.result.capabilities.project.create, true);
  assert.equal(init.result.capabilities.project.update, true);
  assert.equal(init.result.capabilities.project.delete, true);
  assert.equal(init.result.capabilities.project.move, true);

  peer.send({ jsonrpc: '2.0', id: 2, method: 'project/list', params: {} });
  const listed = await peer.wait((message) => message.id === 2);
  assert.deepEqual(listed.result.projects.map((project) => project.paths), [
    ['/tmp/project '],
    ['/tmp/project2'],
  ]);
  const listCalls = fake.calls.filter((call) => call.method === 'project/list');
  assert.equal(listCalls.length, 2);
  assert.equal(listCalls[0].params.cursor, undefined);
  assert.equal(listCalls[1].params.cursor, 'page-2');

  // 已有同根项目不再新建，直接回现有那条。
  peer.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'project/create',
    params: { path: '/tmp/project ', title: '重复' },
  });
  const existing = await peer.wait((message) => message.id === 3);
  assert.equal(existing.result.project.id, 'p1');
  assert.equal(fake.calls.filter((call) => call.method === 'project/create').length, 0);

  peer.send({
    jsonrpc: '2.0',
    id: 4,
    method: 'project/create',
    params: { path: '/tmp/new', title: '新的' },
  });
  const created = await peer.wait((message) => message.id === 4);
  assert.equal(created.result.project.id, 'p3');
  assert.deepEqual(created.result.project.paths, ['/tmp/new']);
  const createCall = fake.calls.find((call) => call.method === 'project/create');
  assert.equal(createCall.params.name, '新的');
  assert.deepEqual(createCall.params.roots, [{ path: '/tmp/new' }]);
  assert.equal(typeof createCall.params.idempotencyKey, 'string');
  assert.ok(createCall.params.idempotencyKey.length > 0);

  peer.send({
    jsonrpc: '2.0',
    id: 5,
    method: 'project/update',
    params: { projectId: 'p3', name: '改名', paths: ['/tmp/renamed'] },
  });
  const updated = await peer.wait((message) => message.id === 5);
  assert.equal(updated.result.project.name, '改名');
  const updateCall = fake.calls.find((call) => call.method === 'project/update');
  assert.deepEqual(updateCall.params, {
    projectId: 'p3',
    name: '改名',
    roots: [{ path: '/tmp/renamed' }],
  });

  peer.send({
    jsonrpc: '2.0',
    id: 6,
    method: 'project/delete',
    params: { projectId: 'p3' },
  });
  await peer.wait((message) => message.id === 6);
  assert.deepEqual(fake.calls.find((call) => call.method === 'project/delete').params, { projectId: 'p3' });

  peer.send({
    jsonrpc: '2.0',
    id: 7,
    method: 'project/move',
    params: { projectId: 'p3', beforeProjectId: 'p1' },
  });
  await peer.wait((message) => message.id === 7);
  assert.deepEqual(fake.calls.find((call) => call.method === 'project/move').params, {
    projectId: 'p3',
    beforeProjectId: 'p1',
  });
});

async function expectNoMessage(peer, predicate, timeoutMs = 120) {
  let found = false;
  try {
    await peer.wait(predicate, timeoutMs);
    found = true;
  } catch {
    // 等待超时就说明适配器没有发这类消息。
  }
  assert.equal(found, false);
}

const MODELS = {
  data: [
    {
      id: 'gpt-6-luna',
      name: 'GPT-6 Luna',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'high' },
      ],
    },
  ],
};

const THREAD = {
  thread: {
    id: 'thread-1',
    cwd: '/tmp/project',
    model: 'gpt-6-luna',
    reasoningEffort: 'low',
  },
};

test('initialize 只接受 ACP v2，并返回会话与配置能力', async (t) => {
  const { peer } = mount(t, { 'model/list': MODELS });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const rejected = await peer.wait((message) => message.id === 1);
  assert.ok(rejected.error);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: 2 } });
  const ok = await peer.wait((message) => message.id === 2);
  assert.equal(ok.result.protocolVersion, 2);
  assert.equal(ok.result.capabilities.session.set_config_option, true);
  assert.equal(ok.result.capabilities.session.list, true);
});

test('session/new、发图提交、模型配置与流式回复', async (t) => {
  const { dir, fake, peer } = mount(t, {
    'model/list': MODELS,
    'thread/start': THREAD,
    'turn/start': { turn: { id: 'turn-1', status: 'inProgress' } },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);

  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project' } });
  const created = await peer.wait((message) => message.id === 2);
  assert.equal(created.result.sessionId, 'thread-1');
  assert.equal(created.result.configOptions.find((item) => item.id === 'codex').currentValue, 'gpt-6-luna');
  assert.equal(created.result.configOptions.find((item) => item.id === 'effort').currentValue, 'low');

  peer.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: {
      sessionId: 'thread-1',
      prompt: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: PNG_1X1 },
      ],
    },
  });
  const ack = await peer.wait((message) => message.id === 3);
  assert.equal(ack.result.messageId, 'turn-1');
  const turnCall = fake.calls.find((call) => call.method === 'turn/start');
  assert.ok(turnCall);
  assert.equal(turnCall.params.input[0].type, 'text');
  assert.equal(turnCall.params.input[1].type, 'localImage');
  assert.ok(fs.existsSync(turnCall.params.input[1].path));
  assert.ok(turnCall.params.input[1].path.startsWith(path.join(dir, 'codex-attachments')));

  fake.emitter.emit('notification', {
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: '你好' },
  });
  const chunk = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'agent_message_chunk');
  assert.equal(chunk.params.sessionId, 'thread-1');
  assert.equal(chunk.params.update.content.text, '你好');

  fake.emitter.emit('notification', {
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { id: 'msg-1', type: 'agentMessage', text: '你好' },
    },
  });
  const whole = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'agent_message');
  assert.equal(whole.params.update.content[0].text, '你好');

  fake.emitter.emit('notification', {
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
  });
  const idle = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'state_update');
  assert.equal(idle.params.update.state, 'idle');
  assert.equal(idle.params.update.stopReason, 'end_turn');
});

test('Codex 命令审批转成 ACP permission，并回传用户选择', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': MODELS,
    'thread/start': THREAD,
    'turn/start': { turn: { id: 'turn-2', status: 'inProgress' } },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
    sessionId: 'thread-1',
    prompt: [{ type: 'text', text: 'run' }],
  } });
  await peer.wait((message) => message.id === 2);

  let settled;
  const decision = new Promise((resolve) => { settled = resolve; });
  fake.emitter.emit('request', {
    id: 77,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-1', itemId: 'exec-1', command: 'echo hi', cwd: '/tmp/project' },
    respond: (result) => settled(result),
  });
  const permission = await peer.wait((message) => message.method === 'session/request_permission');
  assert.equal(permission.params.sessionId, 'thread-1');
  assert.equal(permission.params.toolCall.toolCallId, 'exec-1');
  assert.equal(permission.params.toolCall.name, '命令执行');
  assert.equal(permission.params.command, 'echo hi');
  assert.equal(permission.params.options[0].kind, 'allow_once');
  peer.send({
    jsonrpc: '2.0',
    id: permission.id,
    result: { outcome: { outcome: 'selected', optionId: 'allow' } },
  });
  assert.deepEqual(await decision, { decision: 'accept' });
});

test('session/resume 会把 Codex 历史补成 ACP 消息更新', async (t) => {
  const { peer } = mount(t, {
    'model/list': MODELS,
    'thread/resume': {},
    'thread/read': THREAD,
    'thread/turns/list': {
      data: [
        {
          id: 'old-turn',
          items: [
            { id: 'u-old', type: 'userMessage', content: [{ type: 'text', text: '旧问题' }] },
            { id: 'a-old', type: 'agentMessage', text: '旧回答' },
          ],
        },
      ],
    },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/resume', params: { sessionId: 'thread-1' } });
  const user = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'user_message');
  assert.equal(user.params.update.content[0].text, '旧问题');
  const agent = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'agent_message');
  assert.equal(agent.params.update.content[0].text, '旧回答');
  const done = await peer.wait((message) => message.id === 2);
  assert.equal(done.result.sessionId, 'thread-1');
});

test('权限提升请求按用户选择原样授予，拒绝时不给权限', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': MODELS,
    'turn/start': { turn: { id: 'turn-3', status: 'inProgress' } },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
    sessionId: 'thread-1',
    prompt: [{ type: 'text', text: 'write' }],
  } });
  await peer.wait((message) => message.id === 2);

  const answers = [];
  const request = (id, permissions) => fake.emitter.emit('request', {
    id,
    method: 'item/permissions/requestApproval',
    params: { threadId: 'thread-1', itemId: `perm-${id}`, permissions, reason: '需要写文件' },
    respond: (result) => answers.push({ id, result }),
  });
  request(81, { fileSystem: { write: ['/tmp/project'] }, network: { enabled: false } });
  const granted = await peer.wait((message) => message.method === 'session/request_permission');
  peer.send({
    jsonrpc: '2.0',
    id: granted.id,
    result: { outcome: { outcome: 'selected', optionId: 'allow' } },
  });
  request(82, { fileSystem: { write: ['/tmp/project'] } });
  const declined = await peer.wait((message) => message.method === 'session/request_permission');
  peer.send({
    jsonrpc: '2.0',
    id: declined.id,
    result: { outcome: { outcome: 'selected', optionId: 'reject' } },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(answers.find((item) => item.id === 81).result, {
    permissions: { fileSystem: { write: ['/tmp/project'] }, network: { enabled: false } },
    scope: 'turn',
  });
  assert.deepEqual(answers.find((item) => item.id === 82).result, { permissions: {}, scope: 'turn' });
});

test('切换模型与推理强度后，下一轮 turn/start 带上选择', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': {
      data: [
        { id: 'gpt-6-luna', name: 'Luna', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
        { id: 'gpt-6-sol', name: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
      ],
    },
    'thread/start': THREAD,
    'turn/start': { turn: { id: 'turn-4', status: 'inProgress' } },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project' } });
  await peer.wait((message) => message.id === 2);
  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'codex', value: 'gpt-6-sol',
  } });
  const modelSet = await peer.wait((message) => message.id === 3);
  assert.equal(modelSet.result.configOptions.find((item) => item.id === 'codex').currentValue, 'gpt-6-sol');
  peer.send({ jsonrpc: '2.0', id: 4, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'effort', value: 'high',
  } });
  await peer.wait((message) => message.id === 4);
  peer.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: {
    sessionId: 'thread-1', prompt: [{ type: 'text', text: '继续' }],
  } });
  await peer.wait((message) => message.id === 5);
  const turnCall = fake.calls.find((call) => call.method === 'turn/start');
  assert.equal(turnCall.params.model, 'gpt-6-sol');
  assert.equal(turnCall.params.effort, 'high');
  assert.equal(fake.calls.some((call) => call.method === 'thread/settings/update'), false);
});

test('Codex 快速模式：按模型可用档出开关，切换写线程设置并同步到下一轮', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': {
      data: [
        {
          id: 'gpt-6-luna', name: 'Luna', isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
          serviceTiers: [
            { id: 'standard', name: 'Standard', description: '默认速度' },
            { id: 'fast', name: 'Fast', description: '更快' },
          ],
        },
        { id: 'gpt-6-sol', name: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
      ],
    },
    'thread/start': THREAD,
    'thread/settings/update': {},
    'turn/start': { turn: { id: 'turn-fast', status: 'inProgress' } },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project' } });
  const created = await peer.wait((message) => message.id === 2);
  assert.deepEqual(created.result.configOptions.find((item) => item.id === 'fastMode'), {
    id: 'fastMode',
    name: '快速模式',
    category: 'speed',
    type: 'boolean',
    currentValue: false,
  });

  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'codex', value: 'gpt-6-sol',
  } });
  const sol = await peer.wait((message) => message.id === 3);
  assert.equal(sol.result.configOptions.some((item) => item.id === 'fastMode'), false,
    '没有 fast 档的模型不出快速开关');
  peer.send({ jsonrpc: '2.0', id: 4, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'codex', value: 'gpt-6-luna',
  } });
  await peer.wait((message) => message.id === 4);

  peer.send({ jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'fastMode', value: true,
  } });
  const fast = await peer.wait((message) => message.id === 5);
  assert.equal(fast.result.configOptions.find((item) => item.id === 'fastMode').currentValue, true);
  assert.deepEqual(
    fake.calls.find((call) => call.method === 'thread/settings/update').params,
    { threadId: 'thread-1', serviceTier: 'fast' },
  );

  peer.send({ jsonrpc: '2.0', id: 6, method: 'session/prompt', params: {
    sessionId: 'thread-1', prompt: [{ type: 'text', text: '快一点' }],
  } });
  await peer.wait((message) => message.id === 6);
  const turns = fake.calls.filter((call) => call.method === 'turn/start');
  assert.equal(turns.at(-1).params.serviceTier, 'fast');

  peer.send({ jsonrpc: '2.0', id: 7, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'fastMode', value: false,
  } });
  const off = await peer.wait((message) => message.id === 7);
  assert.equal(off.result.configOptions.find((item) => item.id === 'fastMode').currentValue, false);
  assert.deepEqual(
    fake.calls.filter((call) => call.method === 'thread/settings/update').at(-1).params,
    { threadId: 'thread-1', serviceTier: null },
  );

  fake.emitter.emit('notification', {
    method: 'thread/settings/updated',
    params: { threadId: 'thread-1', threadSettings: { model: 'gpt-6-luna', serviceTier: 'fast' } },
  });
  peer.send({ jsonrpc: '2.0', id: 8, method: 'session/prompt', params: {
    sessionId: 'thread-1', prompt: [{ type: 'text', text: '桌面端刚打开快速' }],
  } });
  await peer.wait((message) => message.id === 8);
  assert.equal(fake.calls.filter((call) => call.method === 'turn/start').at(-1).params.serviceTier, 'fast');
});

test('Codex 管理要求禁用快速模式时，即使模型有 fast 档也不出开关', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': {
      data: [{
        id: 'gpt-6-luna', name: 'Luna', isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        serviceTiers: [{ id: 'fast', name: 'Fast', description: '更快' }],
      }],
    },
    'thread/start': THREAD,
    'configRequirements/read': { requirements: { featureRequirements: { fast_mode: false } } },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project' } });
  const created = await peer.wait((message) => message.id === 2);
  assert.equal(created.result.configOptions.some((item) => item.id === 'fastMode'), false);
  assert.ok(fake.calls.some((call) => call.method === 'configRequirements/read'),
    '开关可见性要按 Codex 自己的 featureRequirements.fast_mode 判');
});

test('Codex 新建会话可带快速模式：thread/start 带 serviceTier，配置行直接显示开', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': {
      data: [{
        id: 'gpt-6-luna', name: 'Luna', isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        serviceTiers: [{ id: 'priority', name: 'Fast' }],
      }],
    },
    'thread/start': (params) => ({
      thread: { id: 'thread-fast-new', cwd: '/tmp/project', model: 'gpt-6-luna', reasoningEffort: 'low' },
      model: 'gpt-6-luna',
      reasoningEffort: 'low',
      serviceTier: params.serviceTier ?? null,
    }),
    'configRequirements/read': {},
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', fastMode: true } });
  const created = await peer.wait((message) => message.id === 2);
  assert.equal(created.result.sessionId, 'thread-fast-new');
  assert.equal(fake.calls.find((call) => call.method === 'thread/start').params.serviceTier, 'priority');
  assert.equal(created.result.configOptions.find((item) => item.id === 'fastMode').currentValue, true);
});

test('Codex 共享服务断开后自动重新连接', async (t) => {
  const dir = tempDir(t);
  const created = [];
  const child = createCodexDesktopAdapter({
    backendFactory: async () => {
      const fake = createFakeBackend({
        'model/list': MODELS,
        'thread/list': { data: [] },
      });
      fake.backend.connected = true;
      created.push(fake);
      return fake.backend;
    },
    dataDir: dir,
    env: {},
    platform: 'darwin',
    homeDir: dir,
  });
  t.after(() => child.kill());
  const peer = createPeer(child);
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(created.length, 1);
  created[0].emitter.emit('exit', { code: 1, signal: null });
  const deadline = Date.now() + 3000;
  while (created.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(created.length, 2);
});

test('历史回放按游标翻页并回放工具过程，项目路径保留末尾空格', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': MODELS,
    'thread/list': { data: [] },
    'project/list': { data: [{ id: 'p1', name: '项目', roots: [{ path: '/tmp/project ' }] }] },
    'thread/resume': {},
    'thread/read': THREAD,
    'thread/turns/list': (params) => {
      if (!params.cursor) {
        return {
          data: [{ id: 'turn-a', items: [{ id: 'u-a', type: 'userMessage', content: [{ type: 'text', text: '先看' }] }] }],
          nextCursor: 'page-2',
        };
      }
      return {
        data: [{
          id: 'turn-b',
          items: [
            { id: 'exec-1', type: 'commandExecution', command: 'ls', cwd: '/tmp/project', status: 'completed', aggregatedOutput: 'a.txt' },
            { id: 'a-b', type: 'agentMessage', text: '看完了' },
          ],
        }],
        nextCursor: null,
      };
    },
  });
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } });
  await peer.wait((message) => message.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/resume', params: { sessionId: 'thread-1' } });
  const user = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'user_message');
  assert.equal(user.params.update.content[0].text, '先看');
  const tool = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'tool_call_update');
  assert.equal(tool.params.update.name, 'command');
  assert.equal(tool.params.update.rawOutput, 'a.txt');
  const agent = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'agent_message');
  assert.equal(agent.params.update.content[0].text, '看完了');
  await peer.wait((message) => message.id === 2);
  const pages = fake.calls.filter((call) => call.method === 'thread/turns/list');
  assert.equal(pages.length, 2);
  assert.equal(pages[0].params.itemsView, 'full');
  assert.equal(pages[1].params.cursor, 'page-2');

  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/list', params: {} });
  const listed = await peer.wait((message) => message.id === 3);
  assert.deepEqual(listed.result.projects[0].paths, ['/tmp/project ']);
});

test('阻塞提问映射成交互请求，提交结果转回 Codex answers', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer, { interactions: { request: true } });
  let settled;
  const answered = new Promise((resolve) => { settled = resolve; });
  fake.emitter.emit('request', {
    id: 41,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      isBlocking: true,
      questions: [
        {
          id: 'scope',
          header: '范围',
          question: '改哪些文件？',
          isOther: true,
          isSecret: false,
          options: [
            { label: '后端', description: '只改服务' },
            { label: '前端' },
          ],
        },
      ],
    },
    respond: (result) => settled(result),
  });
  const interaction = await peer.wait((message) => message.method === 'dsh/interaction/request');
  assert.equal(interaction.params.sessionId, 'thread-1');
  assert.equal(interaction.params.purpose, 'user-input');
  assert.deepEqual(interaction.params.questions, [
    {
      id: 'scope',
      question: '改哪些文件？',
      header: '范围',
      options: [
        { label: '后端', description: '只改服务' },
        { label: '前端' },
      ],
    },
  ]);
  peer.send({
    jsonrpc: '2.0',
    id: interaction.id,
    result: { outcome: 'submitted', values: { scope: ['后端', '只改服务层'] } },
  });
  assert.deepEqual(await answered, {
    answers: { scope: { answers: ['后端', '只改服务层'] } },
  });
});

test('不阻塞或缺交互能力时提问直接回空 answers，不发新方法', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer, { interactions: { request: true } });
  let settled;
  const answered = new Promise((resolve) => { settled = resolve; });
  fake.emitter.emit('request', {
    id: 42,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'thread-1',
      isBlocking: false,
      questions: [{ id: 'q1', question: '继续吗？' }],
    },
    respond: (result) => settled(result),
  });
  assert.deepEqual(await answered, { answers: {} });
  await expectNoMessage(peer, (message) => message.method === 'dsh/interaction/request');

  await initialize(peer, {}, 2);
  let degraded;
  const fallback = new Promise((resolve) => { degraded = resolve; });
  fake.emitter.emit('request', {
    id: 43,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'thread-1',
      isBlocking: true,
      questions: [{ id: 'q2', question: '继续吗？' }],
    },
    respond: (result) => degraded(result),
  });
  assert.deepEqual(await fallback, { answers: {} });
  await expectNoMessage(peer, (message) => message.method === 'dsh/interaction/request');
});

test('表单 elicitation 按字段类型映射问题并还原 content 类型', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer, { interactions: { request: true } });
  let settled;
  const decided = new Promise((resolve) => { settled = resolve; });
  fake.emitter.emit('request', {
    id: 51,
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thread-1',
      serverName: 'fs',
      mode: 'form',
      message: '保存配置',
      elicitationId: 'el-1',
      requestedSchema: {
        type: 'object',
        required: ['path', 'mode', 'channel', 'overwrite', 'retries', 'tags'],
        properties: {
          path: { type: 'string', title: '路径', description: '要写入的文件' },
          mode: { type: 'string', title: '模式', enum: ['append', 'replace'] },
          channel: {
            type: 'string',
            title: '渠道',
            oneOf: [{ const: 'stable', title: '稳定版' }, { const: 'beta', title: '测试版' }],
          },
          overwrite: { type: 'boolean', title: '覆盖' },
          retries: { type: 'integer', title: '重试次数' },
          tags: { type: 'array', title: '标签', items: { type: 'string', enum: ['a', 'b'] } },
          note: { type: 'string', title: '备注' },
        },
      },
    },
    respond: (result) => settled(result),
  });
  const interaction = await peer.wait((message) => message.method === 'dsh/interaction/request');
  assert.equal(interaction.params.purpose, 'form');
  assert.equal(interaction.params.meta.serverName, 'fs');
  const questions = Object.fromEntries(interaction.params.questions.map((item) => [item.id, item]));
  assert.equal(questions.path.question, '路径');
  assert.match(questions.path.detail, /要写入的文件/);
  assert.deepEqual(questions.mode.options.map((option) => option.label), ['append', 'replace']);
  assert.deepEqual(questions.channel.options.map((option) => option.label), ['稳定版', '测试版']);
  assert.deepEqual(questions.overwrite.options.map((option) => option.label), ['是', '否']);
  assert.equal(questions.retries.options, undefined);
  assert.equal(questions.tags.multiSelect, true);
  assert.match(questions.note.detail, /可选/);
  peer.send({
    jsonrpc: '2.0',
    id: interaction.id,
    result: {
      outcome: 'submitted',
      values: {
        path: '/tmp/project/out.txt',
        mode: ['replace'],
        channel: ['测试版'],
        overwrite: ['是'],
        retries: '3',
        tags: ['a', 'b'],
        note: '',
      },
    },
  });
  assert.deepEqual(await decided, {
    action: 'accept',
    content: {
      path: '/tmp/project/out.txt',
      mode: 'replace',
      channel: 'beta',
      overwrite: true,
      retries: 3,
      tags: ['a', 'b'],
    },
  });
});

test('链接 elicitation 不自动接受，只有选“已在电脑完成”才 accept', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer, { interactions: { request: true } });
  const decisions = [];
  fake.emitter.emit('request', {
    id: 61,
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thread-1',
      serverName: 'github',
      mode: 'url',
      message: '去浏览器登录',
      url: 'https://example.com/login',
      elicitationId: 'el-2',
    },
    respond: (result) => decisions.push({ id: 61, result }),
  });
  const interaction = await peer.wait((message) => message.method === 'dsh/interaction/request');
  assert.equal(interaction.params.purpose, 'url');
  assert.equal(interaction.params.meta.serverName, 'github');
  assert.equal(interaction.params.questions[0].detail, 'https://example.com/login');
  assert.deepEqual(interaction.params.questions[0].links, [
    { label: '打开链接', url: 'https://example.com/login' },
  ]);
  assert.deepEqual(interaction.params.questions[0].options, [
    { label: '已在电脑完成' },
    { label: '取消' },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(decisions.length, 0);
  peer.send({
    jsonrpc: '2.0',
    id: interaction.id,
    result: { outcome: 'submitted', values: { url: ['取消'] } },
  });
  await waitFor(() => decisions.length === 1);
  assert.deepEqual(decisions[0].result, { action: 'decline' });

  fake.emitter.emit('request', {
    id: 62,
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thread-1',
      mode: 'url',
      message: '去浏览器完成',
      url: 'https://example.com/done',
    },
    respond: (result) => decisions.push({ id: 62, result }),
  });
  const accepted = await peer.wait((message) => message.method === 'dsh/interaction/request');
  peer.send({
    jsonrpc: '2.0',
    id: accepted.id,
    result: { outcome: 'submitted', values: { url: ['已在电脑完成'] } },
  });
  await waitFor(() => decisions.length === 2);
  assert.deepEqual(decisions[1].result, { action: 'accept' });
});

test('嵌套对象与未知 elicitation 模式直接 decline', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer, { interactions: { request: true } });
  const results = [];
  fake.emitter.emit('request', {
    id: 66,
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thread-1',
      mode: 'openaiForm',
      requestedSchema: {
        type: 'object',
        properties: {
          file: { type: 'object', properties: { name: { type: 'string' } } },
        },
      },
    },
    respond: (result) => results.push(result),
  });
  await waitFor(() => results.length === 1);
  assert.deepEqual(results[0], { action: 'decline' });
  fake.emitter.emit('request', {
    id: 67,
    method: 'mcpServer/elicitation/request',
    params: { threadId: 'thread-1', mode: 'oauth', message: '未知模式' },
    respond: (result) => results.push(result),
  });
  await waitFor(() => results.length === 2);
  assert.deepEqual(results[1], { action: 'decline' });
  await expectNoMessage(peer, (message) => message.method === 'dsh/interaction/request');
});

test('文件修改审批用 item 通知缓存的文件路径，保留 grantRoot 与 reason', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer, { interactions: { request: true } });
  fake.emitter.emit('notification', {
    method: 'item/started',
    params: {
      threadId: 'thread-1',
      item: { id: 'file-1', type: 'fileChange', changes: [{ path: '/tmp/project/a.js' }] },
    },
  });
  fake.emitter.emit('notification', {
    method: 'item/updated',
    params: {
      threadId: 'thread-1',
      item: {
        id: 'file-1',
        type: 'fileChange',
        changes: [{ path: '/tmp/project/a.js' }, { path: '/tmp/project/b.js' }],
      },
    },
  });
  fake.emitter.emit('notification', {
    method: 'item/completed',
    params: {
      threadId: 'thread-1',
      item: {
        id: 'file-1',
        type: 'fileChange',
        changes: [
          { path: '/tmp/project/a.js' },
          { path: '/tmp/project/b.js' },
          { path: '/tmp/project/c.js' },
        ],
      },
    },
  });
  let settled;
  const decided = new Promise((resolve) => { settled = resolve; });
  fake.emitter.emit('request', {
    id: 71,
    method: 'item/fileChange/requestApproval',
    params: {
      threadId: 'thread-1',
      itemId: 'file-1',
      grantRoot: '/tmp/project',
      reason: '要改三个文件',
    },
    respond: (result) => settled(result),
  });
  const permission = await peer.wait((message) => message.method === 'session/request_permission');
  assert.equal(permission.params.toolCall.name, '文件修改');
  assert.match(permission.params.toolCall.title, /3 个文件/);
  assert.equal(permission.params.command, '/tmp/project/a.js\n/tmp/project/b.js\n/tmp/project/c.js');
  assert.equal(permission.params.grantRoot, '/tmp/project');
  assert.equal(permission.params.reason, '要改三个文件');
  peer.send({
    jsonrpc: '2.0',
    id: permission.id,
    result: { outcome: { outcome: 'selected', optionId: 'allow' } },
  });
  assert.deepEqual(await decided, { decision: 'accept' });
});

test('serverRequest/resolved 撤销未答的交互并只回一次', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer, { interactions: { request: true } });
  const results = [];
  fake.emitter.emit('request', {
    id: 81,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'thread-1',
      isBlocking: true,
      questions: [{ id: 'q', question: '选一个' }],
    },
    respond: (result) => results.push(result),
  });
  const interaction = await peer.wait((message) => message.method === 'dsh/interaction/request');
  fake.emitter.emit('notification', {
    method: 'serverRequest/resolved',
    params: { threadId: 'thread-1', requestId: 81 },
  });
  const cancel = await peer.wait((message) => message.method === '$/cancel_request');
  assert.equal(cancel.params.requestId, interaction.id);
  await waitFor(() => results.length === 1);
  assert.deepEqual(results[0], { answers: {} });
  peer.send({
    jsonrpc: '2.0',
    id: interaction.id,
    result: { outcome: 'submitted', values: { q: ['晚到'] } },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(results.length, 1);
});

test('权限提升在客户端支持交互时给三档，本会话允许回 session scope', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': MODELS,
    'turn/start': { turn: { id: 'turn-5', status: 'inProgress' } },
  });
  await initialize(peer, { interactions: { request: true } });
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
    sessionId: 'thread-1',
    prompt: [{ type: 'text', text: 'write' }],
  } });
  await peer.wait((message) => message.id === 2);

  let settled;
  const decision = new Promise((resolve) => { settled = resolve; });
  fake.emitter.emit('request', {
    id: 91,
    method: 'item/permissions/requestApproval',
    params: {
      threadId: 'thread-1',
      itemId: 'perm-91',
      permissions: { fileSystem: { write: ['/tmp/project'] } },
      reason: '需要写文件',
    },
    respond: (result) => settled(result),
  });
  const card = await peer.wait((message) => message.method === 'dsh/interaction/request');
  assert.equal(card.params.questions[0].options.length, 3);
  assert.ok(card.params.questions[0].options.some((option) => option.label === '本会话允许'));
  peer.send({
    jsonrpc: '2.0',
    id: card.id,
    result: { outcome: 'submitted', values: { permissions: '本会话允许' } },
  });
  assert.deepEqual(await decision, {
    permissions: { fileSystem: { write: ['/tmp/project'] } },
    scope: 'session',
  });
});

// 2026-12-18：重启桌面端只等主进程。以前按 appPath 匹配，会把 Sparkle 更新器、崩溃上报这些
// argv 里带 app 路径的辅助进程也算成「还活着」，永远等不到退出，旧实例连着旧服务、新窗口连不上。
test('macOS 重启桌面端按主进程路径判定，不把辅助进程当活主进程', () => {
  const { macMainPattern } = require('../src/vendor-adapters/codex-desktop.js');
  assert.equal(macMainPattern('/Applications/ChatGPT.app/'), '/Applications/ChatGPT.app/Contents/MacOS/');
  assert.equal(macMainPattern('/Applications/Codex.app'), '/Applications/Codex.app/Contents/MacOS/');
  assert.doesNotMatch(macMainPattern('/Applications/ChatGPT.app'), /Sparkle|Updater|crashpad/);
});

test('Windows 重启桌面端走应用执行别名，结束与检测仍按真实进程名', async () => {
  const { defaultLaunchDesktop } = require('../src/vendor-adapters/codex-desktop.js');
  const appPath = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.900.1.0_x64__abc\\app\\ChatGPT.exe';
  const launchPath = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe';
  const url = 'ws://127.0.0.1:4555';
  const spawnCalls = [];
  const execCalls = [];
  const spawn = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    return { pid: 99, unref() {} };
  };
  const execFile = (command, args, options, callback) => {
    execCalls.push({ command, args });
    const done = typeof options === 'function' ? options : callback;
    if (typeof done === 'function') process.nextTick(done, null, '', '');
  };
  await defaultLaunchDesktop(
    { appPath, launchPath, url, platform: 'win32', env: {}, mode: 'restart' },
    { spawn, execFile, desktopWaitMs: 1 },
  );
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, launchPath);
  assert.equal(spawnCalls[0].options.env.CODEX_APP_SERVER_WS_URL, url);
  assert.ok(execCalls.some((call) => call.command === 'taskkill' && call.args.includes('ChatGPT.exe')));
  assert.ok(!execCalls.some((call) => call.args.includes('chatgpt-desktop.exe')));
});

test('每次 session/resume 都重放厂商历史，已有本地历史文件也不再跳过', async (t) => {
  const { dir, fake, peer } = mount(t, {
    'model/list': MODELS,
    'thread/resume': {},
    'thread/read': THREAD,
    'thread/turns/list': {
      data: [{
        id: 'old-turn',
        items: [
          { id: 'u-old', type: 'userMessage', content: [{ type: 'text', text: '旧问题' }] },
          { id: 'a-old', type: 'agentMessage', text: '旧回答' },
        ],
      }],
    },
  });
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
  const historyName = `${createHash('sha256').update('thread-1').digest('hex')}.jsonl`;
  fs.writeFileSync(path.join(dir, 'history', historyName), '{"seq":1}\n');
  await initialize(peer);

  for (const id of [2, 3]) {
    peer.send({ jsonrpc: '2.0', id, method: 'session/resume', params: { sessionId: 'thread-1' } });
    const user = await peer.wait((message) => message.method === 'session/update'
      && message.params.update.sessionUpdate === 'user_message');
    assert.equal(user.params.update.messageId, 'u-old');
    const agent = await peer.wait((message) => message.method === 'session/update'
      && message.params.update.sessionUpdate === 'agent_message');
    assert.equal(agent.params.update.messageId, 'a-old');
    await peer.wait((message) => message.id === id);
  }
  assert.equal(fake.calls.filter((call) => call.method === 'thread/turns/list').length, 2);
});

test('历史拉取失败后，下一次 session/resume 仍会重试回放', async (t) => {
  let calls = 0;
  const { peer } = mount(t, {
    'model/list': MODELS,
    'thread/resume': {},
    'thread/read': THREAD,
    'thread/turns/list': () => {
      calls += 1;
      if (calls === 1) throw new Error('临时失败');
      return {
        data: [{ id: 'turn-2', items: [{ id: 'a-retry', type: 'agentMessage', text: '回来了' }] }],
      };
    },
  });
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/resume', params: { sessionId: 'thread-1' } });
  await peer.wait((message) => message.id === 2);
  assert.equal(calls, 1);
  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/resume', params: { sessionId: 'thread-1' } });
  const agent = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'agent_message');
  assert.equal(agent.params.update.content[0].text, '回来了');
  await peer.wait((message) => message.id === 3);
  assert.equal(calls, 2);
});

test('session/list 用首条消息预览补空标题', async (t) => {
  const { peer } = mount(t, {
    'model/list': MODELS,
    'thread/list': {
      data: [
        { id: 'thread-named', name: '改过名', preview: '忽略这段' },
        { id: 'thread-preview', preview: '  第一行\n第二行  ' },
      ],
    },
    'project/list': { data: [] },
  });
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
  const listed = await peer.wait((message) => message.id === 2);
  assert.equal(listed.result.sessions.find((row) => row.sessionId === 'thread-named').title, '改过名');
  assert.equal(listed.result.sessions.find((row) => row.sessionId === 'thread-preview').title, '第一行 第二行');
});

test('桌面端自己发起的轮次也向 App 推 running 与 idle', async (t) => {
  const { fake, peer } = mount(t, { 'model/list': MODELS });
  await initialize(peer);
  fake.emitter.emit('notification', {
    method: 'turn/started',
    params: { threadId: 'thread-1', turn: { id: 'turn-desktop' } },
  });
  const running = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'state_update'
    && message.params.update.state === 'running');
  assert.equal(running.params.sessionId, 'thread-1');
  fake.emitter.emit('notification', {
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'turn-desktop', status: 'completed' } },
  });
  const idle = await peer.wait((message) => message.method === 'session/update'
    && message.params.update.sessionUpdate === 'state_update'
    && message.params.update.state === 'idle');
  assert.equal(idle.params.update.stopReason, 'end_turn');
});

test('审批超时按拒绝回给 Codex，并撤销手机侧挂起项', async (t) => {
  const { fake, peer } = mount(t, {
    'model/list': MODELS,
    'turn/start': { turn: { id: 'turn-timeout', status: 'inProgress' } },
  }, { approvalTimeoutMs: 30 });
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
    sessionId: 'thread-1',
    prompt: [{ type: 'text', text: 'run' }],
  } });
  await peer.wait((message) => message.id === 2);

  const responses = [];
  fake.emitter.emit('request', {
    id: 99,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-1', itemId: 'exec-99', command: 'echo hi', cwd: '/tmp/project' },
    respond: (result) => responses.push(result),
  });
  const permission = await peer.wait((message) => message.method === 'session/request_permission');
  await waitFor(() => responses.length === 1);
  assert.deepEqual(responses[0], { decision: 'decline' });
  const cancel = await peer.wait((message) => message.method === '$/cancel_request');
  assert.equal(cancel.params.requestId, permission.id);
  peer.send({
    jsonrpc: '2.0',
    id: permission.id,
    result: { outcome: { outcome: 'selected', optionId: 'allow' } },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(responses.length, 1);
});

test('切换模型按目录校验，不存在的模型或推理强度直接报错', async (t) => {
  const { peer } = mount(t, {
    'model/list': {
      data: [{
        id: 'gpt-6-luna',
        name: 'Luna',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      }],
    },
    'thread/start': THREAD,
  });
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project' } });
  await peer.wait((message) => message.id === 2);
  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'codex', value: 'no-such-model',
  } });
  const badModel = await peer.wait((message) => message.id === 3);
  assert.match(badModel.error.message, /没有这个模型/);
  peer.send({ jsonrpc: '2.0', id: 4, method: 'session/set_config_option', params: {
    sessionId: 'thread-1', configId: 'effort', value: 'medium',
  } });
  const badEffort = await peer.wait((message) => message.id === 4);
  assert.match(badEffort.error.message, /不支持推理强度/);
});

test('session/list 的默认模型取模型目录的默认项，不拿第一条 thread 的模型', async (t) => {
  const { peer } = mount(t, {
    'model/list': {
      data: [
        { id: 'first', name: 'First', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
        { id: 'default', name: 'Default', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      ],
    },
    'thread/list': { data: [{ id: 'thread-1', model: 'first', reasoningEffort: 'low' }] },
    'project/list': { data: [] },
  });
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
  const listed = await peer.wait((message) => message.id === 2);
  assert.equal(listed.result.configOptions.find((item) => item.id === 'codex').currentValue, 'default');
  assert.equal(listed.result.configOptions.find((item) => item.id === 'effort').currentValue, 'high');
});

test('图片附件超过上限时清掉最旧的，避免目录无限增长', async (t) => {
  const { dir, peer } = mount(t, {
    'model/list': MODELS,
    'thread/start': THREAD,
    'turn/start': { turn: { id: 'turn-image', status: 'inProgress' } },
  });
  const attachments = path.join(dir, 'codex-attachments');
  fs.mkdirSync(attachments, { recursive: true });
  for (let index = 0; index < 205; index += 1) {
    const file = path.join(attachments, `old-${index}.png`);
    fs.writeFileSync(file, 'old');
    const time = new Date(Date.now() - (1000 - index) * 1000);
    fs.utimesSync(file, time, time);
  }
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
    sessionId: 'thread-1',
    prompt: [
      { type: 'text', text: 'look' },
      { type: 'image', mimeType: 'image/png', data: PNG_1X1 },
    ],
  } });
  await peer.wait((message) => message.id === 2);
  const files = fs.readdirSync(attachments);
  assert.ok(files.length <= 200, `附件数应被压到 200 以内，实际 ${files.length}`);
});

test('session/archive 翻成 Codex 的 thread/archive 与 thread/unarchive', async (t) => {
  const { fake, peer } = mount(t, {
    'thread/archive': () => ({}),
    'thread/unarchive': () => ({}),
  });
  await initialize(peer);

  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/archive', params: { sessionId: 'thread-1' } });
  const archived = await peer.wait((message) => message.id === 2);
  assert.deepEqual(archived.result, {});
  assert.deepEqual(fake.calls.at(-1), { method: 'thread/archive', params: { threadId: 'thread-1' } });

  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/unarchive', params: { sessionId: 'thread-1' } });
  const restored = await peer.wait((message) => message.id === 3);
  assert.deepEqual(restored.result, {});
  assert.deepEqual(fake.calls.at(-1), { method: 'thread/unarchive', params: { threadId: 'thread-1' } });
});

test('session/list 默认只列未归档线程，带 includeArchived 时把归档线程标出来', async (t) => {
  const { peer } = mount(t, {
    'thread/list': (params) => (params && params.archived === true
      ? { data: [{ id: 'thread-2', name: '归档对话', cwd: '/tmp/project' }] }
      : { data: [{ id: 'thread-1', name: '正常对话', cwd: '/tmp/project' }] }),
    'project/list': () => ({ data: [] }),
  });
  await initialize(peer);

  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
  const plain = await peer.wait((message) => message.id === 2);
  assert.deepEqual(plain.result.sessions.map((row) => row.sessionId), ['thread-1']);
  assert.equal(plain.result.sessions[0].archived, undefined);

  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/list', params: { includeArchived: true } });
  const all = await peer.wait((message) => message.id === 3);
  assert.deepEqual(all.result.sessions.map((row) => [row.sessionId, row.archived === true]), [
    ['thread-1', false],
    ['thread-2', true],
  ]);
});

test('thread/archived 之后缓存行不再冒充未归档会话', async (t) => {
  const { fake, peer } = mount(t, {
    'thread/start': () => ({ thread: { id: 'thread-cache', name: '缓存对话', cwd: '/tmp/project' } }),
    'thread/list': () => ({ data: [] }),
    'project/list': () => ({ data: [] }),
  });
  await initialize(peer);

  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} });
  await peer.wait((message) => message.id === 2);

  fake.emitter.emit('notification', { method: 'thread/archived', params: { threadId: 'thread-cache' } });
  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/list', params: {} });
  const listed = await peer.wait((message) => message.id === 3);
  assert.deepEqual(listed.result.sessions, []);
});
