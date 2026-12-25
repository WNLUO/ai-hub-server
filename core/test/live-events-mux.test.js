'use strict';

// 2026-12-13：桌面端 events.mux/host 的实时帧链路守卫。帧形状照插件 stream.js / events.js
// 的消费口径写死：外包 {payload:{type:'session/event',sessionId,event}}，按 event.seq 去重续传，
// 逐字增量无 seq 也能上屏；审批帧必须带 rpcId/sessionId/questions。

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSessionMirror, createApiProxy } = require('../src/dsh-generation.js');

function fakeAcp() {
  const acp = new EventEmitter();
  acp.sessions = [{ sessionId: 's1', cwd: '/tmp/project', title: '会话一' }];
  acp.listSessions = async () => ({ sessions: acp.sessions });
  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好\n' } } });
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '世界' } } });
    return { stopReason: 'end_turn' };
  };
  return acp;
}

function registry() {
  return {
    list: () => ({ ok: true, items: [{ workspaceId: 'ws-1', path: '/tmp/project' }], revision: 'rev-1' }),
    roots: () => ['/tmp/project'],
  };
}

/** 帧迟迟不来时立刻失败，不让实现回退成「静默断流」时把守卫挂住。 */
function timed(stepPromise, ms = 500) {
  return Promise.race([
    stepPromise,
    new Promise((__, reject) => {
      const timer = setTimeout(() => reject(new Error('mux 帧超时')), ms);
      timer.unref?.();
    }),
  ]);
}

/** 从首帧 promise 开始顺序读 count 帧；测试里事件都是同步发出的，不会卡在等待上。 */
async function readFrames(firstPromise, iterator, count) {
  const frames = [];
  let step = await timed(firstPromise);
  for (let i = 0; i < count; i += 1) {
    if (step.done) break;
    frames.push(step.value);
    if (i + 1 < count) step = await timed(iterator.next());
  }
  return frames;
}

function noFrame(iterator) {
  return Promise.race([
    iterator.next(),
    new Promise((resolve) => { const timer = setTimeout(() => resolve({ done: true, timeout: true }), 20); timer.unref?.(); }),
  ]);
}

test('单会话 events.mux 把镜像事件实时折成 App 认识的会话帧，seq 严格递增', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);
  const proxy = createApiProxy(mirror, () => [], null, null, null, mirror);
  const ac = new AbortController();
  const iterator = proxy.events.mux({ rpcId: 'mobile-stream', payload: { sessionId: 's1' } }, ac.signal)[Symbol.asyncIterator]();
  const first = iterator.next();

  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '在吗' }] });
  const frames = await readFrames(first, iterator, 6);
  ac.abort();

  assert.deepEqual(frames.map((frame) => frame.payload.type), Array(6).fill('session/event'));
  assert.ok(frames.every((frame) => frame.payload.sessionId === 's1'));
  assert.deepEqual(frames.map((frame) => frame.payload.event.type), [
    'turn/start', 'user/message', 'assistant/chunk', 'assistant/chunk', 'assistant/message', 'turn/end',
  ]);
  assert.deepEqual(frames[2].payload.event.data.chunk, { type: 'text-delta', index: 0, text: '你好\n' });
  assert.equal(frames[3].payload.event.data.chunk.text, '世界');
  assert.equal(frames[4].payload.event.data.message.content[0].text, '你好\n世界');
  // 无 seq 的合成帧才能走合并；这里每一帧都是真事件，必须带 seq 供续传去重。
  const seqs = frames.map((frame) => frame.payload.event.seq);
  assert.ok(seqs.every((seq) => Number.isSafeInteger(seq) && seq > 0));
  assert.ok(seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]));
  mirror.dispose();
});

test('逐字增量在 prompt 还没结束时就推出去，不等落盘后回放', async () => {
  const acp = fakeAcp();
  let release = null;
  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一个字' } } });
    await new Promise((resolve) => { release = resolve; });
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二个字' } } });
    return { stopReason: 'end_turn' };
  };
  const mirror = createSessionMirror(acp);
  const proxy = createApiProxy(mirror, () => [], null, null, null, mirror);
  const ac = new AbortController();
  const iterator = proxy.events.mux({ rpcId: 'mobile-stream', payload: { sessionId: 's1' } }, ac.signal)[Symbol.asyncIterator]();
  const first = iterator.next();

  const prompt = mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '写一段' }] });
  await new Promise((resolve) => { const timer = setTimeout(resolve, 5); timer.unref?.(); });
  const frames = await readFrames(first, iterator, 3);
  let finished = false;
  prompt.then(() => { finished = true; });

  assert.deepEqual(frames.map((frame) => frame.payload.event.type), ['turn/start', 'user/message', 'assistant/chunk']);
  assert.equal(frames[2].payload.event.data.chunk.text, '第一个字');
  assert.equal(finished, false);

  release();
  await prompt;
  ac.abort();
  mirror.dispose();
});

test('ACP permission 折成带 rpcId 与 questions 的审批帧，轮尾补结算帧', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);
  const proxy = createApiProxy(mirror, () => [], null, null, null, mirror);
  const ac = new AbortController();
  const iterator = proxy.events.mux({ rpcId: 'mobile-stream', payload: { sessionId: 's1' } }, ac.signal)[Symbol.asyncIterator]();
  const first = iterator.next();

  acp.emit('permission', {
    id: 'perm-7',
    sessionId: 's1',
    title: 'Bash 命令',
    toolCall: { name: 'bash' },
    options: [{ optionId: 'allow', name: '允许' }, { optionId: 'deny', kind: 'reject', name: '拒绝' }],
    respond() {},
  });
  const requested = (await readFrames(first, iterator, 1))[0].payload.event;
  assert.equal(requested.type, 'approval/requested');
  assert.equal(requested.rpcId, 'perm-7');
  assert.equal(requested.sessionId, 's1');
  assert.equal(requested.approvalId, 'perm-7');
  assert.equal(requested.toolName, 'bash');
  assert.deepEqual(requested.data.questions, [
    { id: 'allow', question: '允许' },
    { id: 'deny', question: '拒绝' },
  ]);
  // 宿主的内部响应函数不上线路。
  assert.equal('respond' in requested, false);

  const next = iterator.next();
  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '继续' }] });
  const tail = await readFrames(next, iterator, 7);
  assert.deepEqual(tail.map((frame) => frame.payload.event.type), [
    'turn/start', 'user/message', 'assistant/chunk', 'assistant/chunk',
    'assistant/message', 'approval/resolved', 'turn/end',
  ]);
  const resolved = tail[5].payload.event;
  assert.equal(resolved.approvalId, 'perm-7');
  assert.equal(resolved.data.outcome, 'unavailable');
  ac.abort();
  mirror.dispose();
});

test('手机点拒绝时结算帧报 rejected，不把 deny 当成批准', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);
  const proxy = createApiProxy(mirror, () => [], null, null, null, mirror);
  const ac = new AbortController();
  const iterator = proxy.events.mux({ rpcId: 'mobile-stream', payload: { sessionId: 's1' } }, ac.signal)[Symbol.asyncIterator]();
  const first = iterator.next();
  let answered = null;
  const request = {
    id: 'perm-deny',
    sessionId: 's1',
    options: [{ optionId: 'allow', name: '允许' }, { optionId: 'deny', name: '拒绝' }],
    respond(optionId) { answered = optionId; },
  };
  acp.emit('permission', request);
  const requested = await readFrames(first, iterator, 1);
  assert.equal(requested[0].payload.event.type, 'approval/requested');

  const pending = iterator.next();
  request.respond('deny');
  const resolved = await readFrames(pending, iterator, 1);
  assert.equal(resolved[0].payload.event.type, 'approval/resolved');
  assert.equal(resolved[0].payload.event.data.outcome, 'rejected');
  assert.equal(answered, 'deny');
  ac.abort();
  mirror.dispose();
});

test('tool/call 不进实时帧，工具卡只由内联 tool-call 块与 tool/result 画一次', async () => {
  const acp = fakeAcp();
  acp.prompt = async (sessionId) => {
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'tool_call', toolCall: { id: 'call-1', name: 'read', arguments: { path: '/tmp/a' } } },
    });
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', text: 'ok' }] },
    });
    return { stopReason: 'end_turn' };
  };
  const mirror = createSessionMirror(acp);
  const proxy = createApiProxy(mirror, () => [], null, null, null, mirror);
  const ac = new AbortController();
  const iterator = proxy.events.mux({ rpcId: 'mobile-stream', payload: { sessionId: 's1' } }, ac.signal)[Symbol.asyncIterator]();
  const first = iterator.next();

  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '读文件' }] });
  const frames = await readFrames(first, iterator, 5);
  ac.abort();

  const inner = frames.map((frame) => frame.payload.event.type);
  assert.deepEqual(inner, ['turn/start', 'user/message', 'tool/result', 'assistant/message', 'turn/end']);
  assert.equal(inner.includes('tool/call'), false);
  const block = frames[3].payload.event.data.message.content.find((item) => item.type === 'tool-call');
  assert.equal(block.id, 'call-1');
  assert.equal(block.name, 'read');
  // 兼容老插件的 tool/call 仍留在内存历史里，但不参与实时流。
  assert.ok((await mirror.history({ sessionId: 's1' })).result.value.events.some((event) => event.type === 'tool/call'));
  mirror.dispose();
});

test('设备级 mux 只推清单与审批信号，host 给工作区基线；取消后解订阅', async () => {
  const acp = fakeAcp();
  const reg = registry();
  const mirror = createSessionMirror(acp, null, null, null, reg);
  const proxy = createApiProxy(mirror, reg.roots, null, reg, null, mirror);
  const ac = new AbortController();
  const mux = proxy.events.mux({ rpcId: 'mobile-device-stream', payload: {} }, ac.signal)[Symbol.asyncIterator]();
  const host = proxy.events.host({ rpcId: 'mobile-host-stream', payload: {} }, ac.signal)[Symbol.asyncIterator]();
  const first = mux.next();
  const hostFirst = await host.next();

  assert.equal(hostFirst.value.payload.type, 'host/workspace');
  assert.deepEqual(hostFirst.value.payload.items, reg.list().items);

  const frames = await readFrames(first, mux, 1);
  assert.equal(frames[0].payload.type, 'session/summary');
  assert.equal(frames[0].payload.items[0].sessionId, 's1');

  const pending = mux.next();
  await new Promise((resolve) => { const timer = setTimeout(resolve, 5); timer.unref?.(); });
  acp.emit('permission', {
    id: 'perm-9', sessionId: 's1', options: [{ optionId: 'allow', name: '允许' }], respond() {},
  });
  const approval = await readFrames(pending, mux, 1);
  assert.equal(approval[0].payload.type, 'approval/requested');
  assert.equal(approval[0].payload.rpcId, 'perm-9');

  ac.abort();
  const after = await noFrame(mux);
  assert.equal(after.done, true);
  acp.emit('update', { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '取消后' } } });
  const still = await noFrame(mux);
  assert.equal(still.done, true);
  mirror.dispose();
});

test('中途进会话先补本轮 turn/start 快照，不重放已经落盘的正文', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);
  // 一轮正在跑：turn/start 与一条增量已经落盘。
  mirror.noteExternalPromptStart('s1', '在吗');
  acp.emit('update', { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '半句' } } });
  const proxy = createApiProxy(mirror, () => [], null, null, null, mirror);
  const ac = new AbortController();
  const iterator = proxy.events.mux({ rpcId: 'mobile-stream', payload: { sessionId: 's1' } }, ac.signal)[Symbol.asyncIterator]();
  const first = iterator.next();
  const opening = (await readFrames(first, iterator, 1))[0].payload;
  ac.abort();

  assert.equal(opening.type, 'session/event');
  assert.equal(opening.event.type, 'turn/start');
  assert.equal(opening.event.data.turn, 1);
  assert.equal('chunk' in opening.event.data, false);
  mirror.dispose();
});
