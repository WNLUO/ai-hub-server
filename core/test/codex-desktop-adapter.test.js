'use strict';

// 在同一条 WebSocket 上延迟 turn/start 回执，用真实 RPC 编号与原轮日志核对。
// 共享 WebSocket 真实关闭后的原轮从当前服务只读恢复；原进程的真实退出另作对照。
// 首次派单和旧版普通发送都从自己的回执开始认领轮次，覆盖早到、迟到与跨轮的真实结束日志。
// 2026-12-29：用真实投递回执区分 Codex 的原轮和同会话新轮，重复旧轮结束不得关新轮。
// 2026-12-29：通过移动会话镜像和独立项目同步，核对断线、缺页与真实删空后的工作区落盘内容。
// 2026-12-29：移动清单须读完所有页和归档册，新建缓存只能补到首次被宿主列出。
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
const { AcpClient } = require('../src/acp-client.js');
const { createProjectSync } = require('../src/desktop-project-sync.js');
const { createWorkspaceRegistry } = require('../src/desktop-workspace-registry.js');
const { createSessionMirror } = require('../src/dsh-generation.js');
const { createCodexDesktopAdapter, createCodexDesktopBackend } = require('../src/vendor-adapters/codex-desktop.js');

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

test('Codex 项目列举失败或缺页时，会话照常显示，工作区和待补删不变', async (t) => {
  let readProjects;
  const { child, dir, fake } = mount(t, {
    'project/list': params => readProjects(params),
    'thread/list': ({ archived }) => ({ data: archived ? [] : [{ id: 'thread' }] }),
  });
  const kept = path.join(dir, 'kept');
  const pending = path.join(dir, 'pending');
  fs.mkdirSync(kept);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  registry.register({ path: kept, title: '已有登记' });
  registry.deferProjectDelete(pending);
  const before = fs.readFileSync(configPath, 'utf8');
  const client = new AcpClient();
  await client.connect({ command: 'codex-desktop', preferredVersion: 2, createProcess: () => child });
  const mirror = createSessionMirror(client, null, null, null, registry);
  const sync = createProjectSync({ acp: client, registry });
  t.after(() => { mirror.dispose(); client.close(); });

  const row = { id: 'old', name: '上次的目录', roots: [{ path: pending }] };
  readProjects = () => ({ data: [row] });
  const lastGood = await client.listProjects();
  // 缓存里恰好有一份与当前登记不同的完整旧清单，也不能拿它替代这次失败的项目读。
  for (const [label, read] of [
    ['首发掉线', () => { throw new Error('不可读'); }],
    ['缺少清单数组', () => ({})],
    ['失败占位含空数组', () => ({ data: [], error: { message: '离线' } })],
    ['缓存副本', () => ({ data: [], derived: true })],
    ['显式部分结果', () => ({ data: [row], partial: true })],
    ['缺末页', () => ({ data: [row], hasMore: true })],
    ['续页标志无效', () => ({ data: [], hasMore: 'true' })],
    ['游标重复', () => ({ data: [], nextCursor: 'p2' })],
    ['游标类型错', () => ({ data: [row], nextCursor: 2 })],
    ['翻页中断', ({ cursor }) => { if (cursor) throw new Error('掉线'); return { data: [row], nextCursor: 'p2' }; }],
    ['身份重复', () => ({ data: [row, row] })],
    ['单个项目根损坏', () => ({ data: [{ ...row, roots: [...row.roots, {}] }] })],
  ]) {
    readProjects = read;
    const seen = (await mirror.list()).result;
    assert.equal(seen.ok, true, label);
    assert.deepEqual(seen.value.items.map(item => item.sessionId), ['thread'], label);
    await assert.rejects(sync.sync(), /project\/list|项目清单/, label);
    assert.deepEqual(client.projects(), lastGood, label);
    assert.deepEqual(registry.roots(), [kept], label);
    assert.deepEqual(registry.pendingProjectDeletes(), [pending], label);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before, label);
  }
  assert.equal(fake.calls.some(call => call.method === 'project/delete'), false, '不能按半份清单向 Codex 补删');

  readProjects = () => ({ data: [] });
  assert.equal((await mirror.list()).result.ok, true);
  const reopened = createWorkspaceRegistry({ configPath });
  assert.deepEqual(reopened.roots(), [], '可读的空项目清单仍能收回登记');
  assert.deepEqual(reopened.pendingProjectDeletes(), []);
});

test('项目清单经过带续页的空页和第二十页，直到明确的末页', async (t) => {
  const { peer, fake } = mount(t, {
    'project/list': ({ cursor }) => {
      const n = Number(cursor || 0);
      return { data: n === 4 ? [] : [{ id: String(n), roots: [{ path: path.resolve('project-' + n) }] }],
        nextCursor: n < 21 ? String(n + 1) : null };
    },
  });
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'project/list', params: {} });
  const reply = await peer.wait(message => message.id === 2);
  assert.equal(reply.result.projects.length, 21);
  assert.equal(reply.result.projects.at(-1).id, '21');
  assert.equal(fake.calls.filter(call => call.method === 'project/list').length, 22);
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

test('派单只中断该次 turn/start 确认的厂商轮号，回执和旧终态迟到都不会关闭新轮', async (t) => {
  let startEntered, secondEntered, confirmStart, confirmSecond, confirmInterrupt;
  const entered = new Promise((resolve) => { startEntered = resolve; });
  const nextEntered = new Promise((resolve) => { secondEntered = resolve; });
  const firstStart = new Promise((resolve) => { confirmStart = resolve; });
  const secondStart = new Promise((resolve) => { confirmSecond = resolve; });
  const interrupt = new Promise((resolve) => { confirmInterrupt = resolve; });
  let starts = 0;
  const { child, fake, peer } = mount(t, {
    'model/list': MODELS,
    'turn/start': () => {
      if (++starts === 1) { startEntered(); return firstStart; }
      secondEntered();
      return secondStart;
    },
    'turn/interrupt': () => interrupt,
  });
  await initialize(peer);
  const sessionId = 'thread-1';
  const send = (id, key) => peer.send({ jsonrpc: '2.0', id, method: 'session/prompt',
    params: { sessionId, idempotencyKey: key, prompt: [{ type: 'text', text: '相同任务' }] } });
  const lifecycle = (method, turn) => fake.emitter.emit('notification', { method, params: { threadId: sessionId, turn } });
  const idle = () => peer.wait((m) => m.method === 'session/update' && m.params.update.state === 'idle');
  send(31, 'mobile:A');
  await entered;
  lifecycle('turn/started', { id: 'vendor-A' });
  // 全局通知没有投递身份，必须等到属于本发的 turn/start 回执。
  assert.equal(await child.cancelPromptIfCurrent(sessionId, 'mobile:A'), false);
  confirmStart({ turn: { id: 'vendor-A' } });
  await peer.wait((m) => m.id === 31);
  const stopping = child.cancelPromptIfCurrent(sessionId, 'mobile:A');
  assert.deepEqual(fake.calls.filter((c) => c.method === 'turn/interrupt').map((c) => c.params), [{ threadId: sessionId, turnId: 'vendor-A' }]);
  lifecycle('turn/completed', { id: 'vendor-A', status: 'completed' });
  await idle();
  send(32, 'mobile:B');
  await nextEntered;
  lifecycle('turn/started', { id: 'vendor-A' });
  lifecycle('turn/completed', { id: 'vendor-A', status: 'interrupted' });
  confirmSecond({ turn: { id: 'vendor-B' } });
  await peer.wait((m) => m.id === 32);
  lifecycle('turn/completed', { id: 'vendor-A', status: 'interrupted' });
  lifecycle('turn/started', { id: 'vendor-B' });
  lifecycle('turn/completed', { status: 'interrupted' });
  confirmInterrupt({});
  assert.equal(await stopping, true);
  assert.equal(await child.cancelPromptIfCurrent(sessionId, 'mobile:A'), false);
  lifecycle('turn/completed', { id: 'vendor-A', status: 'interrupted' });
  assert.equal(await child.cancelPromptIfCurrent(sessionId, 'mobile:B'), true);
  lifecycle('turn/completed', { id: 'vendor-B', status: 'completed' });
  assert.equal((await idle()).params.update.stopReason, 'end_turn');
  assert.deepEqual(fake.calls.filter((c) => c.method === 'turn/interrupt').map((c) => c.params.turnId), ['vendor-A', 'vendor-B']);
});

test('首次普通派单只收本发确认的轮，旧客户端仍可用无编号回执', async t => {
  const acks = [];
  const { child, fake } = mount(t, {
    'model/list': MODELS, 'thread/start': THREAD,
    'turn/start': () => new Promise(resolve => { acks.push(resolve); }),
  });
  const client = new AcpClient();
  await client.connect({ command: 'codex-desktop', preferredVersion: 2, createProcess: () => child });
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); });
  const { sessionId } = (await mirror.create({ cwd: '/tmp/demo' })).result.value;
  const lifecycle = (method, turn) => fake.emitter.emit('notification', { method, params: { threadId: sessionId, turn } });
  const answer = (turnId, value) => fake.emitter.emit('notification', {
    method: 'item/completed', params: { threadId: sessionId, turnId, item: { type: 'agentMessage', id: value, text: value } },
  });
  const ends = async () => (await mirror.history({ sessionId })).result.value.events.filter(event => event.type === 'turn/end');
  const send = requestId => mirror.prompt({ sessionId, requestId, content: [{ type: 'text', text: '派单' }] });

  const first = send('mobile:original');
  await waitFor(() => acks.length === 1);
  lifecycle('turn/started', { id: 'older' });
  answer('older', '外轮早到正文');
  lifecycle('turn/completed', { id: 'older', status: 'interrupted' });
  answer('original', '原轮提前到达的正文');
  assert.equal(client.isBusy(sessionId), true);
  assert.deepEqual(await ends(), []);
  assert.ok(!(await mirror.history({ sessionId })).result.value.events.some(event => event.type === 'assistant/message'));
  acks[0]({ turn: { id: 'original' } });
  await new Promise(resolve => setImmediate(resolve));
  lifecycle('turn/completed', { id: 'older', status: 'failed' });
  lifecycle('turn/completed', { status: 'interrupted' });
  fake.emitter.emit('notification', { method: 'item/agentMessage/delta',
    params: { threadId: sessionId, turnId: 'older', itemId: 'late-old', delta: '外轮迟到增量' } });
  answer('older', '外轮迟到正文');
  assert.deepEqual(await ends(), [], '外轮与无轮号的通知都不能给这一发结账');
  lifecycle('turn/started', { id: 'new-desktop-turn' });
  answer('new-desktop-turn', '后来桌面轮的正文');
  lifecycle('turn/completed', { id: 'original', status: 'failed', error: { message: '原轮真实错误' } });
  await assert.rejects(first, /ACP 轮次失败/);
  lifecycle('turn/completed', { id: 'new-desktop-turn', status: 'completed' });
  const history = await ends();
  assert.deepEqual(history.map(event => [event.data.turn, event.data.reason.kind]), [[1, 'error'], [2, 'completed']]);
  assert.equal(history[0].data.reason.error.message, '原轮真实错误');
  answer('older', '更迟的外轮正文');
  const events = (await mirror.history({ sessionId })).result.value.events;
  const answers = events.filter(event => event.type === 'assistant/message');
  assert.deepEqual(answers.map(event => event.data.message.content[0].text), ['原轮提前到达的正文', '后来桌面轮的正文']);
  assert.ok(answers[0].seq < history[0].seq && answers[1].seq > history[0].seq && answers[1].seq < history[1].seq);
  assert.ok(!JSON.stringify(events).includes('外轮迟到增量'));

  const early = send('mobile:early');
  await waitFor(() => acks.length === 2);
  lifecycle('turn/completed', { id: 'early', status: 'completed' });
  lifecycle('turn/completed', { id: 'elsewhere', status: 'interrupted' });
  assert.equal((await ends()).length, 2);
  acks[1]({ turn: { id: 'early' } });
  assert.equal((await early).result.ok, true);
  // 没有投递号、旧回包也不带厂商轮号时，保留原来的普通会话入口。
  const legacy = send(undefined);
  await waitFor(() => acks.length === 3);
  lifecycle('turn/completed', {});
  acks[2]({});
  assert.equal((await legacy).result.ok, true);
  assert.deepEqual((await ends()).map(event => event.data.reason.kind), ['error', 'completed', 'completed', 'completed']);
  const stopping = send(undefined);
  await waitFor(() => acks.length === 4);
  lifecycle('turn/started', { id: 'foreign' });
  await client.cancel(sessionId);
  assert.equal(fake.calls.filter(call => call.method === 'turn/interrupt').length, 0, '普通聊天点停止也要等本发回执');
  acks[3]({ turn: { id: 'stop-this' } });
  await waitFor(() => fake.calls.some(call => call.method === 'turn/interrupt'));
  assert.deepEqual(fake.calls.filter(call => call.method === 'turn/interrupt').map(call => call.params.turnId), ['stop-this']);
  lifecycle('turn/completed', { id: 'stop-this' });
  await stopping;
  assert.equal((await ends()).at(-1).data.reason.kind, 'unconfirmed', '仅确认厂商轮已结束，不推断停止或完成');
  assert.equal(fake.calls.filter(call => call.method === 'turn/start').length, 4);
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

test('共享观察连接断开后从当前服务核实原轮，没有证据、旧连接晚到都不结账', async t => {
  const dir = tempDir(t);
  const kinds = ['completed', 'failed', 'interrupted', 'legacy', 'lost-receipt'];
  const sessions = [], sockets = [], calls = [], reads = new Map();
  let terminal = false;
  fs.writeFileSync(path.join(dir, 'codex-app-server.json'), JSON.stringify({ port: 4545, owner: 'fixture' }));
  function answer(method, params, socket) {
    calls.push({ method, params, socket });
    if (method === 'model/list') return MODELS;
    if (method === 'thread/start') {
      const id = kinds[sessions.length];
      sessions.push(id);
      return { thread: { id, cwd: '/tmp/demo' } };
    }
    if (method === 'turn/start') return params.threadId === 'legacy' ? {} : { turn: { id: 'vendor-' + params.threadId } };
    if (method !== 'thread/read' || params.includeTurns !== true) return {};
    const id = params.threadId, turnId = 'vendor-' + id;
    const n = (reads.get(id) || 0) + 1;
    reads.set(id, n);
    const unrelated = { id: 'other', status: 'completed', items: [{ id: 'other-answer', type: 'agentMessage', text: '另一轮的答案' }] };
    if (n === 1) throw new Error('暂时不可读');
    if (n === 2) return { thread: { id: '另一会话', turns: [{ id: turnId, status: 'failed', items: [] }] } };
    if (n === 3) return { thread: { id, turns: [unrelated] } };
    if (n === 4) return { thread: { id, turns: [{ id: turnId, status: 'completed' }] } };
    if (n === 5) return { thread: { id, turns: [{ id: turnId, status: 'completed', items: [{ id: 'lost-text', type: 'agentMessage' }] }] } };
    const turn = { id: turnId, status: terminal ? id : 'inProgress',
      items: [{ id: turnId + '-answer', type: 'agentMessage', text: '断线期间的原轮正文-' + id }],
      ...(id === 'failed' && terminal ? { error: { message: '厂商原轮报错' } } : {}) };
    return { thread: { id, turns: [turn, unrelated] } };
  }
  class SharedSocket extends EventEmitter {
    constructor() {
      super();
      sockets.push(this);
      setImmediate(() => this.emit('open'));
    }
    send(raw) {
      const request = JSON.parse(raw);
      if (request.id === undefined) return;
      let reply;
      try { reply = { id: request.id, result: answer(request.method, request.params, this) }; }
      catch (error) { reply = { id: request.id, error: { code: -32603, message: error.message } }; }
      if (request.method === 'turn/start' && request.params.threadId === 'lost-receipt') return;
      setImmediate(() => this.emit('message', JSON.stringify(reply)));
    }
    close() { this.emit('close'); }
    notice(method, threadId, turn) { this.emit('message', JSON.stringify({ method, params: { threadId, turn } })); }
  }
  const { child } = mount(t, {}, { dataDir: dir, turnRecoveryIntervalMs: 15,
    backendFactory: () => createCodexDesktopBackend({
      cliPath: '/fake/codex', dataDir: dir, keepServerOnClose: true, WebSocketImpl: SharedSocket,
      isPortFree: async () => false, portOwner: async () => ({ pid: 42 }), ownerMatches: async () => true,
      spawn: () => { throw new Error('观察原共享服务不应另起进程'); },
    }) });
  const client = new AcpClient();
  await client.connect({ command: 'codex-desktop', preferredVersion: 2, createProcess: () => child });
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); });
  const results = new Map();
  const history = async sessionId => (await mirror.history({ sessionId })).result.value.events;
  for (const kind of kinds) {
    const { sessionId } = (await mirror.create({ cwd: '/tmp/demo' })).result.value;
    assert.equal(sessionId, kind);
    const sending = mirror.prompt({ sessionId, ...(['legacy', 'interrupted'].includes(kind) ? {} : { requestId: 'mobile:' + kind }),
      content: [{ type: 'text', text: '同文' }] }).then(value => ({ value }), error => ({ error }));
    results.set(kind, sending);
  }
  await waitFor(() => calls.filter(call => call.method === 'turn/start').length === kinds.length);
  await new Promise(resolve => setImmediate(resolve));
  sockets[0].close();
  await waitFor(() => reads.get('completed') >= 1, 3000);
  assert.equal(await child.cancelPromptIfCurrent('completed', 'mobile:completed'), false, '新连接未证实原轮在跑，不能中断它');
  await waitFor(() => kinds.slice(0, 3).every(id => reads.get(id) >= 6), 3000);
  sockets[0].notice('turn/completed', 'completed', { id: 'vendor-completed', status: 'failed' });
  sockets[1].notice('turn/completed', 'completed', { id: 'other', status: 'completed' });
  sockets[1].notice('turn/completed', 'legacy', { status: 'completed' });
  for (const id of kinds) {
    assert.equal(client.isBusy(id), true);
    assert.ok(!(await history(id)).some(event => event.type === 'turn/end'));
  }
  terminal = true;
  await waitFor(() => kinds.slice(0, 3).every(id => !client.isBusy(id)), 3000);
  const observed = await Promise.all(kinds.slice(0, 3).map(id => results.get(id)));
  assert.ok(observed[0].value.result.ok && observed[1].error && observed[2].value.result.ok);
  for (const [id, reason] of [['completed', 'completed'], ['failed', 'error'], ['interrupted', 'aborted']]) {
    sockets[0].notice('turn/started', id, { id: 'stale' });
    sockets[0].notice('turn/completed', id, { id: 'stale', status: 'interrupted' });
    const events = await history(id);
    const ends = events.filter(event => event.type === 'turn/end');
    assert.deepEqual(ends.map(event => [event.data.turn, event.data.reason.kind]), [[1, reason]]);
    if (id === 'failed') assert.equal(ends[0].data.reason.error.message, '厂商原轮报错');
    assert.deepEqual(events.filter(event => event.type === 'assistant/message').map(event => event.data.message.content[0].text),
      ['断线期间的原轮正文-' + id]);
  }
  assert.equal(reads.has('legacy'), false, '没有原厂商轮号，不查询或猜测别的轮');
  assert.equal(client.isBusy('legacy'), true);
  assert.equal(reads.has('lost-receipt'), false, '厂商插入回执随断线丢失也不能按同文认领');
  assert.equal(client.isBusy('lost-receipt'), true);
  assert.equal(calls.filter(call => call.method === 'turn/start').length, kinds.length);
  assert.ok(calls.filter(call => call.socket !== sockets[0]).every(call => ['initialize', 'thread/read'].includes(call.method)));
});

test('共享连接在线时，turn/start 写后超时保留同一 RPC，迟到回执只认原轮', async t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'codex-app-server.json'), JSON.stringify({ port: 4545, owner: 'fixture' }));
  const writes = [];
  let socket;
  class SharedSocket extends EventEmitter {
    constructor() {
      super();
      socket = this;
      setImmediate(() => this.emit('open'));
    }
    reply(id, body) { this.emit('message', JSON.stringify({ id, ...body })); }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      if (id === undefined) return;
      if (method === 'turn/start') {
        if (params.input[0].text === '未写') throw new Error('写入前连接已关闭');
        writes.push({ id, params });
        return;
      }
      let result = {};
      if (method === 'thread/start' || method === 'thread/resume') result = THREAD;
      if (method === 'thread/list') result = { data: params.archived ? [] : [THREAD.thread] };
      if (method === 'model/list') result = MODELS;
      this.reply(id, { result });
    }
    close() { this.emit('close'); }
  }
  const { child } = mount(t, {}, { dataDir: dir, backendFactory: () => createCodexDesktopBackend({
    cliPath: '/fake/codex', dataDir: dir, keepServerOnClose: true, WebSocketImpl: SharedSocket, requestTimeoutMs: 30,
    isPortFree: async () => false, portOwner: async () => ({ pid: 42 }), ownerMatches: async () => true,
    spawn: () => { throw new Error('应复用共享连接'); },
  }) });
  const client = new AcpClient();
  await client.connect({ command: 'codex-desktop', createProcess: () => child });
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); });
  const { sessionId } = (await mirror.create({ cwd: '/tmp/demo' })).result.value;
  const updates = [];
  mirror.subscribe((id, event) => { if (id === sessionId && event.type === 'session/summary') updates.push(event.summary); });
  const send = label => mirror.prompt({ sessionId, requestId: 'mobile:' + label, content: [{ type: 'text', text: label }] })
    .then(value => ({ value }), error => ({ error }));
  const end = id => socket.emit('message', JSON.stringify({ method: 'turn/completed',
    params: { threadId: sessionId, turn: { id, status: 'completed' } } }));
  const ends = async () => (await mirror.history({ sessionId })).result.value.events.filter(event => event.type === 'turn/end');

  const original = send('原单');
  await waitFor(() => updates.some(row => row.unconfirmedPromptTurn === 1));
  assert.equal((await mirror.list()).result.value.items.find(row => row.sessionId === sessionId).unconfirmedPromptTurn, 1);
  assert.equal(writes.length, 1);
  assert.equal(await client.cancelPromptIfCurrent(sessionId, 'mobile:原单'), false);
  socket.reply('别的RPC', { result: { turn: { id: 'other' } } });
  end('other');
  end('original');
  assert.equal(client.isBusy(sessionId), true);
  assert.deepEqual(await ends(), []);
  socket.reply(writes[0].id, { result: { turn: { id: 'original' } } });
  await waitFor(() => !client.isBusy(sessionId));
  assert.equal((await original).value.result.ok, true);
  assert.ok(updates.some(row => row.unconfirmedPromptTurn === null));
  assert.deepEqual((await ends()).map(event => [event.data.turn, event.data.reason.kind]), [[1, 'completed']]);

  const rejected = send('明确拒绝');
  await waitFor(() => updates.some(row => row.unconfirmedPromptTurn === 2));
  socket.reply(writes[1].id, { error: { code: -32000, message: '厂商拒绝本发' } });
  assert.match((await rejected).error.message, /错误码 -32603/);
  assert.equal((await ends())[1].data.reason.error.message, '厂商拒绝本发');
  assert.match((await send('未写')).error.message, /错误码 -32603/);
  assert.deepEqual(writes.map(write => write.params.input[0].text), ['原单', '明确拒绝']);
  assert.deepEqual((await ends()).map(event => [event.data.turn, event.data.reason.kind]),
    [[1, 'completed'], [2, 'error'], [3, 'error']]);
});

test('共享服务的实际进程退出仍把该进程正在执行的原轮记为失败', async t => {
  const { child, fake } = mount(t, { 'model/list': MODELS, 'thread/start': THREAD, 'turn/start': { turn: { id: 'real' } } });
  const client = new AcpClient();
  await client.connect({ command: 'codex-desktop', createProcess: () => child });
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); });
  const { sessionId } = (await mirror.create({ cwd: '/tmp/demo' })).result.value;
  const sending = mirror.prompt({ sessionId, requestId: 'mobile:real', content: [{ type: 'text', text: '任务' }] });
  await waitFor(() => fake.calls.some(call => call.method === 'turn/start'));
  fake.emitter.emit('exit', { code: 17, signal: null });
  await assert.rejects(sending, /ACP 轮次失败/);
  const ends = (await mirror.history({ sessionId })).result.value.events.filter(event => event.type === 'turn/end');
  assert.deepEqual(ends.map(event => [event.data.turn, event.data.reason.kind]), [[1, 'error']]);
  assert.equal(fake.calls.filter(call => call.method === 'turn/start').length, 1);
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

test('Windows 重启桌面端走应用执行别名，记真实 ChatGPT.exe 进程号而不是别名 PID', async () => {
  const { defaultLaunchDesktop } = require('../src/vendor-adapters/codex-desktop.js');
  const appPath = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.900.1.0_x64__abc\\app\\ChatGPT.exe';
  const launchPath = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe';
  const url = 'ws://127.0.0.1:4555';
  const spawnCalls = [];
  const execCalls = [];
  let launched = false;
  const spawn = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    launched = true;
    return { pid: 99, unref() {} };
  };
  const execFile = (command, args, options, callback) => {
    execCalls.push({ command, args });
    const done = typeof options === 'function' ? options : callback;
    const stdout = command === 'tasklist' && args.includes('/FO') && launched
      ? '"ChatGPT.exe","7777","Console","1","10,000 K"\n' : '';
    if (typeof done === 'function') process.nextTick(done, null, stdout, '');
  };
  const result = await defaultLaunchDesktop(
    { appPath, launchPath, url, platform: 'win32', env: {}, mode: 'restart' },
    { spawn, execFile, desktopWaitMs: 1 },
  );
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, launchPath);
  assert.equal(spawnCalls[0].options.env.CODEX_APP_SERVER_WS_URL, url);
  assert.ok(execCalls.some((call) => call.command === 'taskkill' && call.args.includes('ChatGPT.exe')));
  assert.ok(!execCalls.some((call) => call.args.includes('chatgpt-desktop.exe')));
  assert.deepEqual(result, { pids: [7777] }, '不能用别名进程号 99，要记真实ChatGPT.exe 的 PID');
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

test('移动清单读完整个游标及归档册，任何一册缺失都不能冒充完整成功', async (t) => {
  let archived = {};
  const { peer } = mount(t, {
    'thread/list': params => {
      if (params.archived) return archived;
      const n = Number(params.cursor || 0);
      return { data: [{ id: `live-${n}` }], nextCursor: n < 10 ? String(n + 1) : null };
    },
    'project/list': { data: [] },
  });
  await initialize(peer);
  let rpcId = 1;
  const list = async () => {
    const id = ++rpcId;
    peer.send({ jsonrpc: '2.0', id, method: 'session/list', params: { includeArchived: true } });
    return peer.wait(message => message.id === id);
  };
  for (archived of [{}, { data: [{}] }, { data: [], hasMore: true }, { data: [], nextCursor: 'repeat' }, { data: [{ id: 'live-0' }] }]) {
    const response = await list();
    assert.ok(response.error);
    assert.equal(response.result, undefined);
  }
  archived = { data: [] };
  const complete = await list();
  assert.equal(complete.result.sessions.length, 11);
  assert.equal(complete.result.sessions.at(-1).sessionId, 'live-10');
});

test('新建线程暂未列出时用缓存补行，宿主列过后真正删空不能由缓存复活', async (t) => {
  let rows = [];
  const { peer } = mount(t, {
    'thread/start': { thread: { id: 'created', cwd: '/tmp/project' } },
    'thread/list': params => ({ data: params.archived ? [] : rows }),
    'project/list': { data: [] },
  });
  await initialize(peer);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} });
  assert.equal((await peer.wait(message => message.id === 2)).result.sessionId, 'created');
  const list = async id => {
    peer.send({ jsonrpc: '2.0', id, method: 'session/list', params: { includeArchived: true } });
    return (await peer.wait(message => message.id === id)).result.sessions.map(row => row.sessionId);
  };
  assert.deepEqual(await list(3), ['created']);
  rows = [{ id: 'created' }];
  assert.deepEqual(await list(4), ['created']);
  rows = [];
  assert.deepEqual(await list(5), []);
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
