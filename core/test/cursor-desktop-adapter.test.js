'use strict';

// 两个厂商共用真实 SendMessage 请求层，覆盖写后迟到、明确拒绝、写前错误及单流中断。
// 首次派单尚未停止也会遇到别轮通知；观察期限后仍要按原投递接回厂商结局。
// 2026-12-29：用真实会话镜像、ACP 与 Cursor 适配器验证普通聊天和派单的停止回执。
// 2026-12-29：真实列表解码不能把缺失/截断的 HTTP 正文、损坏的会话行变成成功空清单。
// 2026-12-26：方向改回 ACP v2，测试必须穿过真实 AcpClient 与 dsh-generation 的会话镜像；
// 单独把适配器当 JSON-RPC 对端测（旧测试）会再次绕过协议层真正会断的地方。
// 另补：守护进程套接字的真实候选、半行/重放/缩短的 JSONL、跨会话订阅与 prompt 超时。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AcpClient } = require('../src/acp-client.js');
const { createSessionMirror, createApiProxy } = require('../src/dsh-generation.js');
const { createCursorDesktopAdapter, mapSession, mapInteraction } = require('../src/vendor-adapters/cursor-desktop.js');
const { parseTranscriptLine, transcriptFile, createTranscriptReader } = require('../src/vendor-adapters/cursor-transcript.js');
const { encodeFrame, createFrameDecoder, createAgentHostRpc } = require('../src/vendor-adapters/agent-host-rpc.js');
const { socketCandidates } = require('../src/vendor-adapters/cursor-desktop-install.js');

function createFakeRpc({ sessions = [] } = {}) {
  const calls = [];
  const streams = [];
  const emitter = new EventEmitter();
  const rows = sessions.slice();
  let turnSeq = 0;
  const rpc = {
    calls,
    streams,
    emitter,
    turns: [],
    call: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === 'ListSessions') return { sessions: rows };
      if (method === 'RegisterAgentHostClient') return {};
      if (method === 'CreateSession') {
        const sessionId = params.session_id;
        rows.push({ sessionId, title: '', workspace: { workspacePaths: params.session_options.workspace_paths } });
        return {};
      }
      if (method === 'SendMessage') {
        const turnId = `t${++turnSeq}`;
        rpc.turns.push({ sessionId: params.sessionId, text: params.text, turnId });
        return { turnId };
      }
      if (method === 'SetSessionTitle') {
        const row = rows.find((item) => item.sessionId === params.session_id);
        if (row) row.title = params.title;
        return {};
      }
      if (method === 'CloseSession') return {};
      if (method === 'RespondToInteraction') return {};
      if (method === 'InterruptTurn') return {};
      return {};
    },
    watch: (method, params, onEvent) => {
      const entry = { method, params, onEvent, closed: false };
      streams.push(entry);
      emitter.on(method, onEvent);
      return {
        close: () => {
          entry.closed = true;
          emitter.off(method, onEvent);
        },
      };
    },
    close: () => {},
  };
  return rpc;
}

function fixtureTranscript(sessionId, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-adapter-'));
  const sessionDir = path.join(dir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.map((row) => JSON.stringify(row)).join('\n') + (lines.length ? '\n' : ''), 'utf8');
  return { dir, file };
}

async function waitFor(fn, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function textsOf(events) {
  const out = [];
  for (const entry of events) {
    const data = entry?.data || {};
    const content = data.message?.content || data.content || [];
    const text = Array.isArray(content)
      ? content.filter((item) => item && item.type === 'text').map((item) => item.text).join('')
      : '';
    if (text) out.push(text);
  }
  return out;
}

async function connectAdapter({ rpc, transcriptDirs = [], promptTimeoutMs = 5000, product = 'grok' }) {
  const command = '/usr/bin/' + product;
  const detected = {
    found: true,
    product,
    socketPath: '/tmp/cursor-adapter-test.sock',
    cliPath: command,
    appPath: '',
    socketCandidates: ['/tmp/cursor-adapter-test.sock'],
  };
  const adapter = createCursorDesktopAdapter({
    command,
    detector: () => detected,
    rpcFactory: () => rpc,
    transcriptDirs,
    promptTimeoutMs,
    tailIntervalMs: 20,
  });
  const client = new AcpClient();
  await client.connect({ command, args: [], createProcess: () => adapter });
  return { adapter, client };
}

test('connect RPC 的帧编解码、end-stream 与单帧解析', () => {
  const encoded = encodeFrame({ ready: {} });
  assert.equal(encoded.readUInt32BE(1), Buffer.byteLength('{"ready":{}}'));
  assert.equal(encoded[0], 0);
  const events = [];
  const ends = [];
  const decode = createFrameDecoder((event) => events.push(event), { onEnd: (end) => ends.push(end) });
  decode(encoded.slice(0, 3));
  assert.equal(events.length, 0);
  decode(encoded.slice(3));
  assert.deepEqual(events, [{ ready: {} }]);

  const endBody = Buffer.from(JSON.stringify({ error: { code: 'unavailable', message: '断开' } }));
  const endFrame = Buffer.alloc(5 + endBody.length);
  endFrame[0] = 2;
  endFrame.writeUInt32BE(endBody.length, 1);
  endBody.copy(endFrame, 5);
  decode(endFrame);
  assert.deepEqual(ends, [{ error: { code: 'unavailable', message: '断开' } }]);
});

test('会话行、交互行与记录行映射，用户正文剥掉 user_query 外壳', () => {
  assert.deepEqual(mapSession({ sessionId: 's1', title: '标题', workspace: { workspacePaths: ['/a'] } }), {
    sessionId: 's1', title: '标题', cwd: '/a',
  });
  assert.equal(mapSession({}), null);
  assert.deepEqual(mapInteraction({ interaction: { interactionId: 'i1', sessionId: 's1', execApproval: { command: 'ls' } } }), {
    interactionId: 'i1', sessionId: 's1', title: 'ls', command: 'ls', reason: '',
  });
  assert.deepEqual(parseTranscriptLine('{"role":"assistant","message":{"content":[{"type":"text","text":"收到"}]}}'), {
    role: 'assistant', text: '收到',
  });
  assert.deepEqual(parseTranscriptLine('{"role":"user","message":{"content":[{"type":"text","text":"<user_query>\\n继续\\n</user_query>"}]}}'), {
    role: 'user', text: '继续',
  });
  assert.equal(parseTranscriptLine('not json'), null);
});

test('ListSessions 从 ConnectRPC 到移动镜像区分坏回包与 protobuf 的合法空对象', async (t) => {
  let raw = '{"sessions":[{"sessionId":"kept"}]}';
  const session = new EventEmitter();
  session.request = () => {
    const req = new EventEmitter();
    req.end = () => {
      req.emit('response', { ':status': 200 });
      req.emit('data', Buffer.from(raw));
      req.emit('end');
    };
    return req;
  };
  const transport = createAgentHostRpc({ connect: () => session });
  const rpc = createFakeRpc();
  const call = rpc.call;
  rpc.call = (method, params) => method === 'ListSessions' ? transport.call(method, params) : call(method, params);
  const { client } = await connectAdapter({ rpc });
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); transport.close(); });
  assert.deepEqual((await mirror.list()).result.value.items.map(row => row.sessionId), ['kept']);
  for (raw of ['', '{', '[]', '{"sessions":null}', '{"sessions":[{}]}', '{"sessions":[],"nextPageToken":"more"}']) {
    assert.equal((await mirror.list()).result.ok, false, raw);
  }
  raw = '{}';
  assert.equal((await mirror.list()).result.value.emptyConfirmed, true);
});

test('定向中断只接受完整的 ConnectRPC 成功回包，空消息按协议是 JSON 对象', async (t) => {
  const session = new EventEmitter();
  let raw = '{}', status = 200;
  session.request = () => {
    const request = new EventEmitter();
    request.end = () => {
      request.emit('response', { ':status': status });
      request.emit('data', Buffer.from(raw));
      request.emit('end');
    };
    return request;
  };
  const transport = createAgentHostRpc({ connect: () => session });
  t.after(() => transport.close());
  const interrupt = () => transport.call('InterruptTurn', { sessionId: 'session', turnId: 'original' });
  for (raw of ['', '{', 'null', 'true', '[]', '{"ok":false}', '{"accepted":false}']) await assert.rejects(interrupt());
  raw = '{}'; status = 204;
  await assert.rejects(interrupt());
  status = 200;
  assert.deepEqual(await interrupt(), {});
});

test('daemon 流断开会自动重新订阅', async () => {
  const rpcRequests = [];
  const connect = () => {
    const session = new EventEmitter();
    session.destroyed = false;
    session.closed = false;
    session.request = () => {
      const request = new EventEmitter();
      request.end = () => {};
      request.close = () => { request.closed = true; };
      rpcRequests.push(request);
      return request;
    };
    session.close = () => { session.closed = true; session.emit('close'); };
    session.destroy = () => { session.destroyed = true; };
    return session;
  };
  const rpc = createAgentHostRpc({
    socketPath: '/tmp/cursor-adapter-test.sock',
    connect,
    reconnectDelayMs: 5,
    maxReconnectDelayMs: 10,
  });
  const handle = rpc.watch('WatchTest', {}, () => {});
  try {
    assert.equal(rpcRequests.length, 1);
    rpcRequests[0].emit('error', new Error('断流'));
    await waitFor(() => rpcRequests.length === 2, 500);
  } finally {
    handle.close();
    rpc.close();
  }
});

test('ACP v2 端到端：真实 AcpClient + 会话镜像看得到厂商历史并续聊', async () => {
  const transcript = fixtureTranscript('s1', [
    { role: 'user', message: { content: [{ type: 'text', text: '<user_query>\n你好\n</user_query>' }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: '收到' }] } },
  ]);
  const rpc = createFakeRpc({ sessions: [{ sessionId: 's1', title: '会话一', workspace: { workspacePaths: ['/repo'] } }] });
  const { adapter, client } = await connectAdapter({ rpc, transcriptDirs: [transcript.dir] });
  let mirror = null;
  try {
    assert.equal(client.protocolVersion, 2);
    assert.equal(client.can('session/list'), true);
    assert.equal(client.can('session/resume'), true);
    assert.equal(client.can('session/load'), true);
    assert.deepEqual(client.promptCapabilities(), { image: false, audio: false, embeddedContext: false });

    mirror = createSessionMirror(client);
    const listed = await mirror.list();
    assert.equal(listed.result.ok, true);
    assert.ok(listed.result.value.items.some((row) => row.sessionId === 's1' && row.title === '会话一'));

    // history() 会触发真实 loadSession（v2 → session/resume），适配器从 JSONL 整条回放。
    const history = await mirror.history({ sessionId: 's1' });
    assert.equal(history.result.ok, true);
    const initial = textsOf(history.result.value.events);
    assert.ok(initial.includes('你好'));
    assert.ok(initial.includes('收到'));
    assert.ok(!initial.some((value) => value.includes('<user_query>')));

    const sending = mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '继续' }] });
    await waitFor(() => rpc.turns.length === 1);
    assert.equal(rpc.turns[0].text, '继续');
    fs.appendFileSync(transcript.file, `${JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '新回复' }] } })}\n`);
    rpc.emitter.emit('WatchSessionTurnLifecycle', {
      lifecycle: { turnId: rpc.turns[0].turnId, finished: {} },
    });
    const result = await sending;
    assert.equal(result.result.ok, true);
    const after = await mirror.history({ sessionId: 's1' });
    const finalTexts = textsOf(after.result.value.events);
    assert.ok(finalTexts.includes('继续'));
    assert.ok(finalTexts.includes('新回复'));
  } finally {
    if (mirror) mirror.dispose();
    client.close();
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test('派单取消在 Cursor 派发点比对原投递；新轮已写时旧取消回执不能替它收尾', async (t) => {
  const rpc = createFakeRpc();
  const call = rpc.call;
  const interrupted = [];
  let acknowledge, confirmFirstSend, confirmSecondSend;
  const firstReceipt = new Promise((resolve) => { confirmFirstSend = resolve; });
  const secondReceipt = new Promise((resolve) => { confirmSecondSend = resolve; });
  const receipt = new Promise((resolve) => { acknowledge = resolve; });
  rpc.call = async (method, params) => {
    if (method === 'SendMessage') {
      const sendReceipt = rpc.turns.length ? secondReceipt : firstReceipt;
      const sent = await call(method, params);
      await sendReceipt;
      return sent;
    }
    if (method !== 'InterruptTurn') return call(method, params);
    interrupted.push(params);
    return receipt;
  };
  const { client } = await connectAdapter({ rpc });
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); });
  let runningUpdates = 0;
  client.on('update', ({ update }) => { if (update.sessionUpdate === 'state_update' && update.state === 'running') runningUpdates++; });
  const sessions = createApiProxy(mirror).sessions;
  assert.ok(Object.hasOwn(sessions, 'cancelTurn'));
  const { sessionId } = (await mirror.create({ cwd: '/tmp/demo' })).result.value;
  const prompt = (requestId) => mirror.prompt({ sessionId, requestId, content: [{ type: 'text', text: '同一段正文' }] });
  const cancel = (turn, requestId) => sessions.cancelTurn({ rpcId: 'mobile', method: 'session.cancelTurn', payload: { sessionId, turn, requestId } });
  const finish = (turnId, finished = {}) => rpc.emitter.emit('WatchSessionTurnLifecycle', { lifecycle: { turnId, finished } });

  const first = prompt('mobile:A');
  await waitFor(() => rpc.turns.length === 1);
  rpc.emitter.emit('WatchSessions', { updated: { session: { sessionId, runningTurnId: 'other-desktop-turn' } } });
  finish('other-desktop-turn', { reason: 'failed' });
  assert.equal(client.isBusy(sessionId), true, '本次发送尚无回执，外轮的结束不能解除本轮占用');
  assert.ok(!(await mirror.history({ sessionId })).result.value.events.some(event => event.type === 'turn/end'));
  assert.equal((await cancel(1, 'mobile:A')).result.ok, false, '全局监控不能替代该次 SendMessage 回执');
  assert.deepEqual(interrupted, []);
  confirmFirstSend();
  await waitFor(() => runningUpdates === 1);
  assert.equal((await cancel(1, 'mobile:B')).result.ok, false);
  const stopping = cancel(1, 'mobile:A');
  assert.deepEqual(interrupted, [{ sessionId, turnId: 't1' }]);
  finish('t1');
  await first;
  const second = prompt('mobile:B');
  await waitFor(() => rpc.turns.length === 2);
  rpc.emitter.emit('WatchSessions', { updated: { session: { sessionId, runningTurnId: 't1' } } });
  finish('t1');
  assert.equal(client.isBusy(sessionId), true, '第二发已写，旧监控和旧终态仍不能收第二轮');
  confirmSecondSend();
  await waitFor(() => runningUpdates === 2);
  finish('');
  assert.equal(client.isBusy(sessionId), true, '迟到的无轮号结束不能替新轮收口');
  // 手机对原轮的读仍是 running，但请求到达时电脑已经换了轮。轮号和投递号分别变异。
  assert.equal((await cancel(1, 'mobile:A')).result.ok, false);
  assert.equal((await cancel(1, 'mobile:B')).result.ok, false);
  assert.equal((await cancel(2, 'mobile:A')).result.ok, false);
  acknowledge({});
  assert.equal((await stopping).result.value.accepted, true);
  assert.deepEqual(interrupted, [{ sessionId, turnId: 't1' }]);
  const ends = async () => (await mirror.history({ sessionId })).result.value.events.filter((event) => event.type === 'turn/end');
  assert.deepEqual((await ends()).map((event) => event.data.turn), [1]);
  assert.equal(client.isBusy(sessionId), true);
  finish('t2');
  await second;
  assert.deepEqual((await ends()).map((event) => [event.data.turn, event.data.reason.kind]), [[1, 'unconfirmed'], [2, 'completed']]);
  for (const [number, reason, expected] of [[3, 'interrupted', 'aborted'], [4, 'completed', 'completed'], [5, 'max_tokens', 'max-tokens']]) {
    const requestId = `mobile:${number}`;
    const sending = prompt(requestId);
    await waitFor(() => runningUpdates === number);
    assert.equal((await cancel(number, requestId)).result.value.accepted, true);
    assert.equal((await ends()).length, number - 1, '收到中断回执还不能结算原轮');
    finish(`t${number}`, { reason });
    await sending;
    assert.equal((await ends()).at(-1).data.reason.kind, expected);
  }
});

test('普通聊天停止等待原轮编号和生命周期；中断回包丢失不撤掉正在执行的轮次', async (t) => {
  const rpc = createFakeRpc();
  const originalCall = rpc.call;
  let acknowledgeSend;
  const hold = new Promise(resolve => { acknowledgeSend = resolve; });
  const interrupts = [];
  rpc.call = async (method, params) => {
    if (method === 'InterruptTurn') {
      interrupts.push(params);
      throw new Error('reply lost');
    }
    const result = await originalCall(method, params);
    if (method === 'SendMessage') await hold;
    return result;
  };
  const { client } = await connectAdapter({ rpc });
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); });
  const { sessionId } = (await mirror.create({ cwd: '/tmp/demo' })).result.value;
  const sending = mirror.prompt({ sessionId, content: [{ type: 'text', text: '原轮' }] });
  await waitFor(() => rpc.turns.length === 1);
  rpc.emitter.emit('WatchSessions', { updated: { session: { sessionId, runningTurnId: 'other' } } });
  await mirror.cancel({ sessionId });
  assert.deepEqual(interrupts, []);
  acknowledgeSend();
  await waitFor(() => interrupts.length === 1);
  assert.deepEqual(interrupts, [{ sessionId, turnId: rpc.turns[0].turnId }]);
  const ends = async () => (await mirror.history({ sessionId })).result.value.events.filter(event => event.type === 'turn/end');
  assert.deepEqual(await ends(), []);
  rpc.emitter.emit('WatchSessionTurnLifecycle', { lifecycle: { turnId: rpc.turns[0].turnId, finished: {} } });
  await sending;
  assert.deepEqual((await ends()).map(event => event.data.reason.kind), ['unconfirmed']);
});

test('ACP v2 session/new 走 CreateSession，并出现在会话列表里', async () => {
  const rpc = createFakeRpc();
  const { client } = await connectAdapter({ rpc });
  const mirror = createSessionMirror(client);
  try {
    const created = await mirror.create({ cwd: '/tmp/demo' });
    assert.equal(created.result.ok, true);
    const sessionId = created.result.value.sessionId;
    const createCall = rpc.calls.find((call) => call.method === 'CreateSession');
    assert.ok(createCall);
    assert.equal(createCall.params.session_id, sessionId);
    assert.deepEqual(createCall.params.session_options.workspace_paths, ['/tmp/demo']);
    const listed = await mirror.list();
    assert.ok(listed.result.value.items.some((row) => row.sessionId === sessionId));
  } finally {
    mirror.dispose();
    client.close();
  }
});

test('打开另一条会话不会关掉前一条的订阅，发消息不挂死', async () => {
  const one = fixtureTranscript('s1', [{ role: 'assistant', message: { content: [{ type: 'text', text: '一' }] } }]);
  const two = fixtureTranscript('s2', [{ role: 'assistant', message: { content: [{ type: 'text', text: '二' }] } }]);
  const rpc = createFakeRpc({ sessions: [
    { sessionId: 's1', title: '一', workspace: { workspacePaths: ['/a'] } },
    { sessionId: 's2', title: '二', workspace: { workspacePaths: ['/b'] } },
  ] });
  const { client } = await connectAdapter({ rpc, transcriptDirs: [one.dir, two.dir] });
  const mirror = createSessionMirror(client);
  try {
    await mirror.history({ sessionId: 's1' });
    await mirror.history({ sessionId: 's2' });
    const watchOf = (sessionId) => rpc.streams.filter((stream) => stream.method === 'WatchSessionTurnLifecycle' && stream.params.sessionId === sessionId);
    assert.ok(watchOf('s1').length > 0);
    assert.ok(watchOf('s1').every((stream) => stream.closed === false));
    assert.ok(watchOf('s2').length > 0);

    const sending = mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '并发检查' }] });
    await waitFor(() => rpc.turns.length === 1);
    assert.ok(watchOf('s2').every((stream) => stream.closed === false));
    rpc.emitter.emit('WatchSessionTurnLifecycle', {
      lifecycle: { turnId: rpc.turns[0].turnId, finished: {} },
    });
    assert.equal((await sending).result.ok, true);
  } finally {
    mirror.dispose();
    client.close();
    fs.rmSync(one.dir, { recursive: true, force: true });
    fs.rmSync(two.dir, { recursive: true, force: true });
  }
});

test('观察超时只结束请求等待，原投递仍能接回迟到的真实失败', async () => {
  const rpc = createFakeRpc();
  const { client } = await connectAdapter({ rpc, promptTimeoutMs: 80 });
  const mirror = createSessionMirror(client);
  try {
    const created = await mirror.create({ cwd: '/tmp/timeout' });
    const sessionId = created.result.value.sessionId;
    let observerError;
    const waiting = mirror.prompt({ sessionId, requestId: 'mobile:long', content: [{ type: 'text', text: '长任务' }] })
      .catch(error => { observerError = error; });
    await waitFor(() => observerError);
    await waiting;
    assert.equal(observerError.code, 'prompt-observation-timeout');
    const ends = async () => (await mirror.history({ sessionId })).result.value.events.filter(event => event.type === 'turn/end');
    assert.deepEqual(await ends(), []);
    assert.equal(client.isBusy(sessionId), true);
    const finish = (turnId, finished) => rpc.emitter.emit('WatchSessionTurnLifecycle', { lifecycle: { turnId, finished } });
    finish('other', { reason: 'completed' });
    assert.equal(client.isBusy(sessionId), true);
    finish(rpc.turns[0].turnId, { reason: 'failed', error: { message: '真实的厂商错误' } });
    await waitFor(() => !client.isBusy(sessionId));
    assert.deepEqual((await ends()).map(event => [event.data.turn, event.data.reason.kind, event.data.reason.error.message]),
      [[1, 'error', '真实的厂商错误']]);
    assert.equal(rpc.turns.length, 1);
  } finally {
    mirror.dispose();
    client.close();
  }
});

for (const product of ['cursor', 'grok']) {
  test(product + ' 已写 SendMessage 超时保留原 HTTP/2 流，迟到回执只归原轮', async t => {
    const connection = new EventEmitter();
    const writes = [];
    let cancellations = 0;
    connection.request = headers => {
      assert.match(headers[':path'], /\/SendMessage$/);
      const stream = new EventEmitter();
      stream.end = raw => {
        const body = JSON.parse(raw);
        if (body.text === '未写') throw new Error('请求未写出');
        writes.push({ stream, body });
      };
      stream.close = () => { cancellations += 1; };
      return stream;
    };
    const transport = createAgentHostRpc({ connect: () => connection, timeoutMs: 30 });
    const rpc = createFakeRpc();
    const call = rpc.call;
    rpc.call = (method, ...args) => method === 'SendMessage' ? transport.call(method, ...args) : call(method, ...args);
    const { client } = await connectAdapter({ rpc, product });
    const mirror = createSessionMirror(client);
    t.after(() => { mirror.dispose(); client.close(); transport.close(); });
    const { sessionId } = (await mirror.create({ cwd: '/tmp/receipt' })).result.value;
    const updates = [];
    mirror.subscribe((id, event) => { if (id === sessionId && event.type === 'session/summary') updates.push(event.summary); });
    const send = label => mirror.prompt({ sessionId, requestId: 'mobile:' + label, content: [{ type: 'text', text: label }] })
      .then(value => ({ value }), error => ({ error }));
    const reply = (stream, status, body) => {
      stream.emit('response', { ':status': status });
      stream.emit('data', Buffer.from(JSON.stringify(body)));
      stream.emit('end');
      stream.emit('close');
    };
    const finish = turnId => rpc.emitter.emit('WatchSessionTurnLifecycle', { lifecycle: { turnId, finished: {} } });
    const ends = async () => (await mirror.history({ sessionId })).result.value.events.filter(event => event.type === 'turn/end');

    const original = send('原单');
    await waitFor(() => updates.some(row => row.unconfirmedPromptTurn === 1));
    assert.equal(writes.length, 1);
    assert.equal(cancellations, 0);
    assert.equal((await mirror.list()).result.value.items.find(row => row.sessionId === sessionId).unconfirmedPromptTurn, 1);
    assert.equal(await client.cancelPromptIfCurrent(sessionId, 'mobile:原单'), false);
    finish('other');
    finish('original');
    assert.equal(client.isBusy(sessionId), true);
    assert.deepEqual(await ends(), []);
    reply(writes[0].stream, 200, { turnId: 'original' });
    await waitFor(() => !client.isBusy(sessionId));
    assert.equal((await original).value.result.ok, true);
    assert.ok(updates.some(row => row.unconfirmedPromptTurn === null));
    assert.deepEqual((await ends()).map(event => [event.data.turn, event.data.reason.kind]), [[1, 'completed']]);

    const rejection = send('明确拒绝');
    await waitFor(() => updates.some(row => row.unconfirmedPromptTurn === 2));
    reply(writes[1].stream, 400, { code: 'invalid_argument', message: '厂商拒绝本发' });
    assert.match((await rejection).error.message, /错误码 -32603/);
    assert.equal((await ends())[1].data.reason.error.message, '厂商拒绝本发');
    assert.match((await send('未写')).error.message, /错误码 -32603/);
    const endedTurns = [[1, 'completed'], [2, 'error'], [3, 'error']];
    assert.deepEqual((await ends()).map(event => [event.data.turn, event.data.reason.kind]), endedTurns);

    void send('单流断开');
    await waitFor(() => writes.length === 3);
    writes[2].stream.emit('error', new Error('原请求流断开，订阅仍在线'));
    await waitFor(() => updates.some(row => row.unconfirmedPromptTurn === 4));
    finish('other');
    assert.equal(client.isBusy(sessionId), true);
    assert.deepEqual((await ends()).map(event => [event.data.turn, event.data.reason.kind]), endedTurns);
    assert.deepEqual(writes.map(row => row.body.text), ['原单', '明确拒绝', '单流断开']);
    assert.equal(cancellations, 0);
    client.close();
    assert.deepEqual((await ends()).map(event => [event.data.turn, event.data.reason.kind]),
      [...endedTurns, [4, 'unconfirmed']]);
  });
}

test('原轮提前结束等自己的发送回执；无投递号的旧客户端仍能识别会话级结束', async t => {
  for (const legacy of [false, true]) {
    const rpc = createFakeRpc();
    const call = rpc.call;
    let acknowledge;
    const receipt = new Promise(resolve => { acknowledge = resolve; });
    rpc.call = async (method, params) => {
      const value = await call(method, params);
      if (method !== 'SendMessage') return value;
      await receipt;
      return legacy ? {} : value;
    };
    const { client } = await connectAdapter({ rpc });
    const mirror = createSessionMirror(client);
    t.after(() => { mirror.dispose(); client.close(); });
    const { sessionId } = (await mirror.create({ cwd: '/tmp/demo' })).result.value;
    const sending = mirror.prompt({ sessionId, ...(legacy ? {} : { requestId: 'mobile:early' }), content: [{ type: 'text', text: '短任务' }] });
    await waitFor(() => rpc.turns.length === 1);
    if (!legacy) rpc.emitter.emit('WatchSessionTurnLifecycle', { lifecycle: { turnId: 'elsewhere', finished: { reason: 'failed' } } });
    rpc.emitter.emit('WatchSessionTurnLifecycle', { lifecycle: { ...(legacy ? {} : { turnId: rpc.turns[0].turnId }), finished: {} } });
    assert.equal(client.isBusy(sessionId), true);
    acknowledge();
    assert.equal((await sending).result.ok, true);
    const history = (await mirror.history({ sessionId })).result.value.events;
    assert.deepEqual(history.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['completed']);
    assert.equal(rpc.turns.length, 1);
  }
});

test('图片块明确报不支持而不是被静默丢掉', async () => {
  const transcript = fixtureTranscript('s1', []);
  const rpc = createFakeRpc({ sessions: [{ sessionId: 's1', title: '', workspace: { workspacePaths: ['/repo'] } }] });
  const { client } = await connectAdapter({ rpc, transcriptDirs: [transcript.dir] });
  const mirror = createSessionMirror(client);
  try {
    const result = await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '看图' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }] });
    assert.equal(result.result.ok, false);
    assert.equal(result.result.error.code, 'image-unsupported');
    assert.equal(rpc.turns.length, 0);
  } finally {
    mirror.dispose();
    client.close();
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test('JSONL 半行、UTF-8 续读、缩短重读与稳定消息 id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-transcript-'));
  const file = path.join(dir, 's1', 's1.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const reader = createTranscriptReader({ transcriptDirs: [dir] });
    const seen = [];
    const full = `${JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '你好' }] } })}\n`;
    fs.writeFileSync(file, full.slice(0, 12), 'utf8');
    reader.flush('s1', (parsed, meta) => seen.push({ ...parsed, id: meta.messageId }));
    assert.equal(seen.length, 0);
    fs.appendFileSync(file, full.slice(12), 'utf8');
    reader.flush('s1', (parsed, meta) => seen.push({ ...parsed, id: meta.messageId }));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].text, '你好');
    const firstId = seen[0].id;

    fs.appendFileSync(file, `${JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '第二句' }] } })}\n`);
    reader.flush('s1', (parsed, meta) => seen.push({ ...parsed, id: meta.messageId }));
    assert.equal(seen.length, 2);

    const replayed = [];
    reader.replay('s1', (parsed, meta) => replayed.push({ ...parsed, id: meta.messageId }));
    assert.equal(replayed.length, 2);
    assert.equal(replayed[0].id, firstId);
    assert.equal(replayed[0].text, '你好');

    const shorter = `${JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '重写' }] } })}\n`;
    fs.writeFileSync(file, shorter, 'utf8');
    const reset = [];
    reader.flush('s1', (parsed, meta) => reset.push({ ...parsed, id: meta.messageId }));
    assert.deepEqual(reset.map((item) => item.text), ['重写']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('记录文件按会话 id 定位，Grok 与 Cursor 的候选路径都覆盖', () => {
  const { dir, file } = fixtureTranscript('s9', []);
  try {
    assert.equal(transcriptFile('s9', { transcriptDirs: [dir] }), file);
    assert.equal(transcriptFile('missing', { transcriptDirs: [dir] }), '');

    const fakeFs = {
      readdirSync: (root) => (String(root).endsWith('agent-host') ? ['daemon-4321.sock', 'daemon-logs'] : []),
      statSync: () => ({ mtimeMs: 1 }),
    };
    const grok = socketCandidates({
      platform: 'darwin', homeDir: '/Users/u', pathModule: path, env: {}, fs: fakeFs, product: 'grok',
    });
    assert.ok(grok.includes('/Users/u/.grok/agent-host/daemon.sock'));
    assert.ok(grok.includes('/Users/u/.grok/agent-host/daemon-4321.sock'));
    assert.equal(grok[0], '/Users/u/.grok/agent-host/daemon.sock');
    const cursor = socketCandidates({
      platform: 'darwin', homeDir: '/Users/u', pathModule: path, env: {}, fs: fakeFs, product: 'cursor',
    });
    assert.ok(cursor.includes('/Users/u/.cursor-agents/daemon.sock'));
    assert.ok(cursor.includes('/Users/u/.cursor/agent-host/daemon.sock'));
    assert.equal(cursor[0], '/Users/u/.cursor-agents/daemon.sock');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
