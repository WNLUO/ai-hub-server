'use strict';

// 2026-12-13：ACP v2 透传类型的收口守卫。没有 App 帧的类型明确丢弃；压缩事件只在
// 真的带 compactionId 时折帧；形状风险（草稿与整消息替换、fork seq）在此固定现状。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createSessionMirror } = require('../src/dsh-generation.js');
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

test('fork 把落盘事件复制进新会话时按 note 重排 seq，不复用源会话序号', async (t) => {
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
  assert.equal(forked.result.value.sessionId, 's4');
  const copied = (await mirror.history({ sessionId: 's4', maxMessages: 5000 })).result.value.events;
  assert.deepEqual(copied.map((e) => e.type), ['turn/start', 'user/message', 'assistant/message']);
  // 固定现状：复制事件经 note 重排，新会话内 seq 连续且全部大于源会话的最大序号。
  assert.ok(copied.every((e, index) => index === 0 || e.seq === copied[index - 1].seq + 1));
  assert.ok(copied[0].seq > 4);
  mirror.dispose();
});
