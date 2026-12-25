'use strict';

// ACP v2 Preview 面补充守卫：后台任务的可见事件、子 Agent 的隔离、逐项取消与待审批撤销。
// 全部走本地假体，不起设备、不连网络；v1 形状与门控另有一组断言守住。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { AcpClient } = require('../src/acp-client.js');
const { normalizeV2Update, resetV2EventState } = require('../src/acp-v2-events.js');

const MOCK = path.resolve(__dirname, '..', 'src', 'mock-agent.js');

// 走一次真 connect 只为把客户端的监听器挂到 peer 上，随后把收发换成假体，不跑第二份 Agent。
async function stub(t, version = 2, caps = { session: {} }) {
  const client = new AcpClient();
  await client.connect({ command: process.execPath, args: [MOCK], preferredVersion: version });
  const peer = client.peer;
  const calls = [];
  peer.send = async (method, params) => { calls.push({ method, params }); return {}; };
  peer.notify = async (method, params) => { calls.push({ method, params, notification: true }); return undefined; };
  client.protocolVersion = version;
  client.capabilities = caps;
  t.after(() => client.close());
  return { client, calls, peer };
}

const update = (peer, sessionId, value) => peer.emit('session/update', { sessionId, update: value });

test('state_update 的 background 另出可见事件，idle 的 turn_state 仍是第一条', () => {
  resetV2EventState();
  const background = [
    { type: 'tool_call', toolCallId: 'c1' },
    { type: 'terminal', terminalId: 't1' },
    { type: 'subagent', sessionId: 'child' },
  ];
  const items = normalizeV2Update({
    sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', background,
  }, 's1');
  assert.equal(items[0].sessionUpdate, 'turn_state');
  assert.equal(items[0].state, 'idle');
  assert.deepEqual(items[1], { sessionUpdate: 'background_update', background });
  assert.deepEqual(items[0].background, background, '旧调用方仍能从 turn_state 读到同一份列表');

  const empty = normalizeV2Update({ sessionUpdate: 'state_update', state: 'idle', background: [] });
  assert.deepEqual(empty[1], { sessionUpdate: 'background_update', background: [] }, '空列表也发出去供 App 清空');
  assert.equal(normalizeV2Update({ sessionUpdate: 'state_update', state: 'running' }).length, 1, '没有 background 不编造');
  assert.equal(normalizeV2Update({ sessionUpdate: 'state_update', state: 'idle', background: 'bad' }).length, 1, '非数组不算后台工作');
});

test('子 Agent 公告与子会话事件按各自 sessionId 原样归一，隔离且不标 unknown', () => {
  resetV2EventState();
  const announce = normalizeV2Update({ sessionUpdate: 'subagent_update', sessionId: 'child1', title: '调研' }, 'parent');
  assert.deepEqual(announce, [{ sessionUpdate: 'subagent_update', sessionId: 'child1', title: '调研' }]);
  assert.equal(announce[0].unknownV2, undefined);

  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: '子' }] }, 'child1');
  const childChunk = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续' } }, 'child1');
  assert.equal(childChunk[0].messageId, 'm1');
  const parentChunk = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '父' } }, 'parent');
  assert.notEqual(parentChunk[0].messageId, 'm1', '父会话不该补到子会话的消息 id');
});

test('工具与终端的 capabilities.cancel 归一后仍可见，App 才知道能逐项取消', () => {
  resetV2EventState();
  const tool = normalizeV2Update({
    sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress', capabilities: { cancel: {} },
  })[0];
  assert.deepEqual(tool.capabilities, { cancel: {} });
  const terminal = normalizeV2Update({
    sessionUpdate: 'terminal_update', terminalId: 't1', command: 'npm run dev', capabilities: { cancel: {} },
  })[0];
  assert.deepEqual(terminal.capabilities, { cancel: {} });
  const cleared = normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', capabilities: null })[0];
  assert.equal('capabilities' in cleared, false, '三态补丁的 null 仍清除声明');
});

test('v2 逐项取消：只发声明过 cancel 的条目，撤销声明后拒绝', async (t) => {
  const { client, calls, peer } = await stub(t);
  assert.equal(client.can('tool_call/cancel'), true);
  assert.equal(client.can('terminal/cancel'), true);

  update(peer, 's1', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress', capabilities: { cancel: {} } });
  update(peer, 's1', { sessionUpdate: 'terminal_update', terminalId: 't1', capabilities: { cancel: {} } });
  await client.cancelToolCall('s1', 'c1');
  await client.cancelTerminal({ sessionId: 's1', terminalId: 't1' });
  assert.deepEqual(calls, [
    { method: 'tool_call/cancel', params: { sessionId: 's1', toolCallId: 'c1' } },
    { method: 'terminal/cancel', params: { sessionId: 's1', terminalId: 't1' } },
  ]);

  update(peer, 's1', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', capabilities: null });
  update(peer, 's1', { sessionUpdate: 'terminal_update', terminalId: 't1', capabilities: null });
  const toolError = await client.cancelToolCall('s1', 'c1').then(() => null, (error) => error);
  const terminalError = await client.cancelTerminal('s1', 't1').then(() => null, (error) => error);
  assert.match(toolError.message, /未声明 capabilities\.cancel/);
  assert.match(terminalError.message, /未声明 capabilities\.cancel/);
  assert.equal(calls.length, 2, '没声明就不发 RPC');
});

test('v2 未声明的条目与 v1 连接都不触发逐项取消', async (t) => {
  const { client, calls, peer } = await stub(t);
  update(peer, 's1', { sessionUpdate: 'tool_call_update', toolCallId: 'c9', status: 'in_progress' });
  const unknown = await client.cancelToolCall('s1', 'c9').then(() => null, (error) => error);
  assert.match(unknown.message, /未声明 capabilities\.cancel/);
  assert.equal(calls.length, 0);

  const v1 = await stub(t, 1);
  assert.equal(v1.client.can('tool_call/cancel'), false);
  assert.equal(v1.client.can('terminal/cancel'), false);
  update(v1.peer, 's1', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', capabilities: { cancel: {} } });
  const blocked = await v1.client.cancelToolCall('s1', 'c1').then(() => null, (error) => error);
  assert.match(blocked.message, /只在 v2 可用/);
  assert.equal(v1.calls.length, 0);
});

test('Agent 的 $/cancel_request 只撤对应待审批请求；未知 id 忽略且只回应一次', async (t) => {
  const { client, peer } = await stub(t);
  const responses = [];
  const cancelled = [];
  const requests = [];
  client.on('permission-cancelled', (value) => cancelled.push(value));
  client.on('permission', (request) => requests.push(request));
  const answer = (result, error) => responses.push({ result, error });
  for (const [id, title] of [[7, '批准吗'], [8, '另一项']]) {
    peer.emit('request', {
      id,
      method: 'session/request_permission',
      params: { sessionId: 's1', title, options: [{ optionId: 'allow', kind: 'allow_once' }] },
      respond: answer,
    });
  }
  assert.equal(requests.length, 2);

  peer.emit('$/cancel_request', { requestId: 7 });
  assert.deepEqual(responses, [{ result: { outcome: { outcome: 'cancelled' } }, error: undefined }]);
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].id, 7);
  assert.equal(cancelled[0].request.title, '批准吗');

  peer.emit('$/cancel_request', { requestId: 7 });
  peer.emit('$/cancel_request', { requestId: 999 });
  assert.equal(responses.length, 1, '重复与未知 id 都不再回应');

  requests[1].respond('allow');
  assert.deepEqual(responses[1].result, { outcome: { outcome: 'selected', optionId: 'allow' } });
  peer.emit('$/cancel_request', { requestId: 8 });
  assert.equal(responses.length, 2, '已应答的请求也不再被撤销');
});

test('v1 审批回应形状与忽略 $/cancel_request 的行为不变', async (t) => {
  const { client, peer } = await stub(t, 1);
  const responses = [];
  let seen = 0;
  client.on('permission', (request) => { seen += 1; request.respond('allow'); });
  peer.emit('request', {
    id: 3,
    method: 'session/request_permission',
    params: { sessionId: 's1', options: [{ optionId: 'allow', kind: 'allow_once' }] },
    respond: (result, error) => responses.push({ result, error }),
  });
  assert.equal(seen, 1);
  assert.deepEqual(responses[0].result, { optionId: 'allow' });
  peer.emit('$/cancel_request', { requestId: 3 });
  assert.equal(responses.length, 1, 'v1 不处理 v2 的撤销通知');
});
