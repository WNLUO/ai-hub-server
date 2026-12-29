'use strict';

// 断开的客户端重订时独立取得同会话 jobs，不借用历史、其他会话或已退出的进程。
// 2026-12-13：ACP v2 透传类型的收口守卫。没有 App 帧的类型明确丢弃；压缩事件只在
// 真的带 compactionId 时折帧；形状风险（草稿与整消息替换、fork seq）在此固定现状。
// 2026-12-26：fork 不支持时改为明确失败；补 usage_update / background_update 的消费守卫。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createSessionMirror, createApiProxy } = require('../src/dsh-generation.js');
const { createHistoryStore } = require('../src/history-store.js');

function v2Acp() {
  const acp = new EventEmitter();
  acp.protocolVersion = 2;
  acp.sessions = [{ sessionId: 's1', cwd: '/tmp/project', title: '会话一' }];
  acp.listSessions = async () => ({ sessions: acp.sessions });
  acp.newSession = async () => ({ sessionId: 's2' });
  return acp;
}

const emit = (acp, sessionId, update) => acp.emit('update', { sessionId, update });
const listTypes = async (mirror, sessionId) => (await mirror.history({ sessionId, maxMessages: 5000 })).result.value.events.map((e) => e.type);

test('v2 里没有 App 帧的透传类型一律丢弃，不落盘也不造未知帧', async () => {
  const acp = v2Acp();
  const mirror = createSessionMirror(acp);
  await mirror.create({ cwd: '/tmp/project' });
  const live = [];
  mirror.subscribe((__sid, entry) => live.push(entry.type));

  const dropped = [
    'plan_update', 'plan_removed', 'subagent_update', 'notice',
    'config_option_update', 'session_message', 'session_message_chunk', 'replay_complete',
    'terminal_update', 'terminal_output_chunk',
  ];
  for (const sessionUpdate of dropped) {
    emit(acp, 's2', { sessionUpdate, messageId: 'm9', content: [{ type: 'text', text: '不该出现' }], entries: [{ content: 'x' }] });
  }

  assert.deepEqual(await listTypes(mirror, 's2'), []);
  assert.deepEqual(live, []);
  mirror.dispose();
});

test('compaction 事件只在带 compactionId 时折成 App 认的帧，缺 id 不编空壳', async () => {
  const acp = v2Acp();
  const mirror = createSessionMirror(acp);
  await mirror.create({ cwd: '/tmp/project' });
  const live = [];
  mirror.subscribe((__sid, entry) => live.push(entry));

  emit(acp, 's2', { sessionUpdate: 'compaction_update', state: 'running' });
  emit(acp, 's2', { sessionUpdate: 'compaction_summary_chunk', content: { type: 'text', text: '摘要' } });
  emit(acp, 's2', { sessionUpdate: 'compaction_update', compactionId: 'c-1', state: 'running' });
  emit(acp, 's2', { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c-1', content: { type: 'text', text: '压缩摘要' } });
  emit(acp, 's2', { sessionUpdate: 'compaction_update', compactionId: 'c-1', state: 'completed' });
  emit(acp, 's2', { sessionUpdate: 'compaction_update', compactionId: 'c-2', state: 'failed', error: { message: '失败原因' } });

  const events = (await mirror.history({ sessionId: 's2', maxMessages: 5000 })).result.value.events;
  const folded = events.filter((e) => String(e.type).startsWith('compaction/'));
  assert.deepEqual(folded.map((e) => e.type), [
    'compaction/start', 'compaction/summary', 'compaction/end', 'compaction/end',
  ]);
  assert.deepEqual(folded.map((e) => e.data.compactionId), ['c-1', 'c-1', 'c-1', 'c-2']);
  assert.equal(folded[1].data.summary, '压缩摘要');
  assert.equal(folded[2].data.error, undefined);
  assert.equal(folded[3].data.error, '失败原因');
  // 只上实时流的帧不进历史，避免历史投影把一行画两遍。
  assert.ok(live.some((e) => e.type === 'compaction/start' && e.data.compactionId === 'c-1'));
  assert.ok(live.some((e) => e.type === 'compaction/summary' && e.data.summary === '压缩摘要'));
  mirror.dispose();
});

test('v2 逐字增量仍然实时成 assistant/chunk，整消息落定只出一条', async () => {
  const acp = v2Acp();
  const mirror = createSessionMirror(acp);
  await mirror.create({ cwd: '/tmp/project' });
  const live = [];
  mirror.subscribe((__sid, entry) => live.push(entry));

  emit(acp, 's2', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '半句' } });
  emit(acp, 's2', { sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: '完整回答' }] });
  emit(acp, 's2', { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });

  const types = live.map((entry) => entry.type);
  assert.equal(types.filter((type) => type === 'assistant/chunk').length, 1);
  assert.equal(types.filter((type) => type === 'assistant/message').length, 1);
  assert.deepEqual(live.find((e) => e.type === 'assistant/chunk').data.chunk, { type: 'text-delta', index: 0, text: '半句' });
  assert.equal(live.find((e) => e.type === 'assistant/message').data.message.content[0].text, '完整回答');
  assert.equal(types.filter((type) => type === 'turn/end').length, 1);
  mirror.dispose();
});

test('整消息替换碰上草稿时补新序号的落定帧，App 不会把草稿与消息画两遍', async () => {
  const acp = v2Acp();
  const mirror = createSessionMirror(acp);
  await mirror.create({ cwd: '/tmp/project' });
  const live = [];
  mirror.subscribe((__sid, entry) => live.push(entry));

  emit(acp, 's2', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '第一次草稿' } });
  emit(acp, 's2', { sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: '第一版' }] });
  // 同一 id 又开一次草稿（v2 允许重试复用 messageId），替换必须给手机一条新的落定帧。
  emit(acp, 's2', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '第二次草稿' } });
  emit(acp, 's2', { sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: '最终版' }] });

  const messages = live.filter((entry) => entry.type === 'assistant/message');
  assert.equal(messages.length, 2);
  assert.ok(messages[1].seq > messages[0].seq);
  assert.equal(messages[0].data.message.content[0].text, '第一版');
  assert.equal(messages[1].data.message.content[0].text, '最终版');
  mirror.dispose();
});

test('v2 fork 在 ACP 不支持时明确报错，不把落盘事件复制进新会话', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-live-fork-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  const acp = v2Acp();
  acp.can = () => false;
  acp.newSession = async () => ({ sessionId: 's4' });
  const mirror = createSessionMirror(acp, store);

  store.append('s1', { seq: 1, time: 10, type: 'turn/start', data: { turn: 1 } });
  store.append('s1', {
    seq: 2, time: 11, type: 'user/message',
    data: { id: 'u-1', role: 'user', content: [{ type: 'text', text: '旧问题' }] },
  });
  store.append('s1', {
    seq: 3, time: 12, type: 'assistant/message',
    data: { turn: 1, message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: '旧回答' }] } },
  });
  store.append('s1', { seq: 4, time: 13, type: 'turn/end', data: { turn: 1, reason: { kind: 'end_turn' } } });

  const forked = await mirror.fork({ sessionId: 's1', atSeq: 3 });
  assert.equal(forked.result.ok, false);
  assert.equal(forked.result.error.code, 'host-unavailable');
  assert.deepEqual(store.list(), ['s1']);
  assert.deepEqual((await mirror.history({ sessionId: 's4', maxMessages: 5000 })).result.value.events, []);
  mirror.dispose();
});

test('v2 同一 messageId 的整消息再更新会推覆盖帧，但历史仍只留一条', async () => {
  const acp = v2Acp();
  const mirror = createSessionMirror(acp);
  await mirror.create({ cwd: '/tmp/project' });
  const seen = [];
  mirror.subscribe((__sid, entry) => {
    if (entry.type !== 'assistant/message') return;
    seen.push({
      text: entry.data.message.content[0].text,
      sequenced: Object.prototype.hasOwnProperty.call(entry, 'seq'),
    });
  });

  emit(acp, 's2', { sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: '第一版' }] });
  emit(acp, 's2', { sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: '第二版' }] });

  assert.deepEqual(seen, [
    { text: '第一版', sequenced: true },
    { text: '第二版', sequenced: false },
  ]);
  const stored = (await mirror.history({ sessionId: 's2', maxMessages: 5000 })).result.value.events
    .filter((entry) => entry.type === 'assistant/message');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].data.message.content[0].text, '第二版');
  mirror.dispose();
});

test('usage_update 更新投影用量；background_update 折成 App 认的 session/jobs 整帧', async () => {
  const acp = v2Acp();
  const mirror = createSessionMirror(acp);
  await mirror.create({ cwd: '/tmp/project' });
  const live = [];
  mirror.subscribe((__sid, entry) => live.push(entry));

  emit(acp, 's2', {
    sessionUpdate: 'usage_update',
    used: { inputTokens: 11, outputTokens: 3 },
    size: { contextWindow: 1000 },
  });
  const projected = (await mirror.projections({ sessionId: 's2' })).result.value.values;
  assert.equal(projected.tokenUsage.uncachedInputTokens, 11);
  assert.equal(projected.tokenUsage.outputTokens, 3);
  assert.equal(projected.contextPressure.contextWindow, 1000);

  emit(acp, 's2', {
    sessionUpdate: 'state_update',
    state: 'running',
    background: [{ type: 'tool_call', toolCallId: 'c1' }],
  });
  const jobs = live.find((entry) => entry.type === 'session/jobs');
  assert.ok(jobs);
  assert.equal(jobs.jobs.length, 1);
  assert.equal(jobs.jobs[0].id, 'tool_call:c1');
  assert.equal(jobs.jobs[0].status, 'running');

  emit(acp, 's2', { sessionUpdate: 'state_update', state: 'idle', background: [] });
  const cleared = live.filter((entry) => entry.type === 'session/jobs').at(-1);
  assert.deepEqual(cleared.jobs, []);
  mirror.dispose();
});

test('重订的会话收到自己当前的任务整帧，未知与已清空分别处理', async (t) => {
  const acp = v2Acp(), mirror = createSessionMirror(acp);
  t.after(() => mirror.dispose());
  const proxy = createApiProxy(mirror, () => [], null, null, null, mirror);
  const jobs = (id, labels) => emit(acp, id, { sessionUpdate: 'state_update', state: 'idle',
    background: labels.map(label => ({ type: 'tool_call', toolCallId: label, label })) });
  async function firstFrame(sessionId, parentSessionId) {
    const ac = new AbortController();
    const iter = proxy.events.mux({ payload: { sessionId, parentSessionId } }, ac.signal)[Symbol.asyncIterator]();
    try {
      const first = iter.next();
      await new Promise(resolve => setImmediate(resolve));
      mirror.publishExternal(sessionId, { type: 'test/live-marker' });
      return (await first).value.payload;
    } finally { ac.abort(); await iter.return(); }
  }
  jobs('A', ['old']);
  jobs('B', ['other-session-task']);
  jobs('A', ['current']);
  const first = await firstFrame('A');
  assert.equal(first.type, 'session/jobs');
  assert.equal(first.sessionId, 'A');
  assert.deepEqual(first.jobs.map(job => job.label), ['current']);
  assert.deepEqual((await firstFrame('A')).jobs, first.jobs, '同一任务重订保持原开始时间和身份');
  assert.equal((await firstFrame('unknown')).event.type, 'test/live-marker');
  assert.equal((await firstFrame('A', 'other-parent')).event.type, 'test/live-marker');
  jobs('A', []);
  assert.deepEqual(await firstFrame('A'), { type: 'session/jobs', sessionId: 'A', jobs: [] });
  assert.equal((await firstFrame('B')).jobs[0].label, 'other-session-task');
  acp.emit('exit');
  assert.equal((await firstFrame('B')).event.type, 'test/live-marker');
});

test('已有本地历史的 v2 会话：首次 history 会 resume 一次、旧消息只留一份，并补回离线新消息', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v2-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  store.append('s1', {
    seq: 1, time: 10, type: 'user/message',
    data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '旧问' }] },
  });
  store.append('s1', {
    seq: 2, time: 11, type: 'assistant/message',
    data: { turn: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '旧答' }] } },
  });
  const acp = v2Acp();
  let loads = 0;
  acp.loadSession = async ({ sessionId }) => {
    loads += 1;
    emit(acp, sessionId, { sessionUpdate: 'user_message', messageId: 'u1', content: [{ type: 'text', text: '旧问' }] });
    emit(acp, sessionId, { sessionUpdate: 'agent_message', messageId: 'a1', content: [{ type: 'text', text: '旧答' }] });
    emit(acp, sessionId, { sessionUpdate: 'agent_message', messageId: 'a2', content: [{ type: 'text', text: '离线新答' }] });
  };
  const mirror = createSessionMirror(acp, store);

  const events = (await mirror.history({ sessionId: 's1', maxMessages: 100 })).result.value.events;
  assert.equal(loads, 1);
  assert.deepEqual(events.map((entry) => entry.data?.message?.id || entry.data?.id), ['u1', 'a1', 'a2']);
  assert.equal(events.find((entry) => entry.data?.message?.id === 'a2').data.message.content[0].text, '离线新答');
  assert.equal(events.filter((entry) => entry.type === 'assistant/message').length, 2);

  await mirror.history({ sessionId: 's1', maxMessages: 100 });
  assert.equal(loads, 1);
  const stored = store.read('s1', { maxMessages: 1000 }).events;
  assert.equal(stored.filter((entry) => entry.type === 'assistant/message').length, 2);
  mirror.dispose();
});

test('v2 resume 回放的历史工具结果同状态同内容时不重复落盘', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v2-tool-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  store.append('s1', {
    seq: 1,
    time: 10,
    type: 'tool/result',
    data: {
      toolCallId: 't1',
      status: 'completed',
      message: { source: { callId: 't1' }, content: [{ type: 'text', text: '输出' }], isError: false },
    },
  });
  const acp = v2Acp();
  acp.loadSession = async ({ sessionId }) => {
    emit(acp, sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: [{ type: 'content', text: '输出' }],
    });
  };
  const mirror = createSessionMirror(acp, store);
  const events = (await mirror.history({ sessionId: 's1', maxMessages: 100 })).result.value.events;
  assert.equal(events.filter((entry) => entry.type === 'tool/result').length, 1);
  assert.equal(store.read('s1', { maxMessages: 1000 }).events.length, 1);
  mirror.dispose();
});
