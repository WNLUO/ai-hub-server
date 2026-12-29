'use strict';

// 桌面项目读失败保留本地展示，核验与归档写入以应答时仍相同的 Agent 为准。
// 内存镜像的历史也从指定事件之前取页，旧轮可以连续翻回起点。
// 桌面回查从完整的同一盘面向前翻页，缺档、坏档或错误父地址均不可作证。
// 2026-12-29：当前聊天取消只收尾被派发的原轮，未知结束原因原样保留。
// 2026-12-29：用户确认调整旧约定，ACP 断线与不完整清单须报读失败，只有完整成功可清空。
// 2026-12-12：验证 ACP 更新折成插件历史事件的那一段，不依赖真实 Agent 或插件包。
// 2026-12-13：补上图片引用、流式增量、工具卡、交付卡与跨重启序号的形状守卫。
// 2026-12-13：补 fork / search / selectModel / projections 的宿主语义与 apiProxy 出口守卫。
// 2026-12-23：守 bridge 版 workspace.list 在列清单前同步 ACP 项目根，且同步失败不拖垮列表。
// 2026-12-27：收尾词汇按插件契约归一；归档集合 = 本地登记 ∪ Codex 原生，归档动词先过原生。
// 2026-12-26：补外部会话历史懒加载、v1 整消息/state_update、queue/steer 并发、外部摘要
// 元数据与 seq 水位；fork 不支持时改为明确失败（不再本地伪造）；已有本地历史的 v2 会话
// 重启后 resume 一次并按 messageId 去重（v1 仍只在无本地历史时加载）。
// 2026-12-26：v2 同文回声认领、同文重复发言不误合并、ACP 退出补轮次收尾与排队放行。
// 2026-12-27：会话代理只把 agent-not-connected 翻成中文，其它异常照旧抛。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createSessionMirror, createApiProxy } = require('../src/dsh-generation.js');
const { createHistoryStore, encodeSessionFile } = require('../src/history-store.js');
const { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_TOTAL_BYTES } = require('../src/desktop-image-store.js');
const { createInteractionBroker } = require('../src/interaction-broker.js');

const envelope = (value) => ({ result: { ok: true, value } });

function fakeRegistry() {
  return {
    list: () => ({
      ok: true,
      items: [{ workspaceId: 'ws-1', path: '/tmp/project', title: '项目', sessionIds: ['s1'], createdAt: 0, updatedAt: 0 }],
      revision: 'rev-1',
      emptyConfirmed: false,
      generatedAt: 123,
    }),
    roots: () => ['/tmp/project'],
    byId: (id) => (id === 'ws-1' ? { ok: true, item: { workspaceId: 'ws-1', path: '/tmp/project' } } : null),
    archivedSessionIds: () => ['old-1'],
    pinnedSessionIds: () => [],
  };
}

function fakeAcp() {
  const acp = new EventEmitter();
  acp.sessions = [{ sessionId: 's1', cwd: '/tmp/project', title: '会话一' }];
  acp.listSessions = async () => ({ sessions: acp.sessions });
  acp.newSession = async () => ({ sessionId: 's2' });
  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好\n' } } });
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '世界' } } });
    return { stopReason: 'end_turn' };
  };
  acp.cancel = async () => {};
  acp.setTitle = async () => {};
  acp.models = () => ({ ok: true, groups: [{ provider: 'acp-provider', displayName: 'ACP Provider', models: [{ id: 'm-live', name: 'Live Model' }] }], current: null });
  acp.configOptions = (sessionId) => ({
    ok: true,
    sessionId,
    groups: [{ id: 'session-provider', name: 'Session Provider', models: [{ id: 'm-session', name: 'Session Model' }] }],
    current: { provider: 'session-provider', model: 'm-session' },
  });
  return acp;
}

function pngFixture() {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(3, 16);
  buffer.writeUInt32BE(4, 20);
  return buffer;
}

test('ACP 会话映射成插件的会话摘要行，并带上工作区与预览元数据', async () => {
  const mirror = createSessionMirror(fakeAcp(), null, null, null, fakeRegistry());
  const response = await mirror.list();
  assert.equal(response.result.ok, true);
  assert.deepEqual(response.result.value.items.map((row) => row.sessionId), ['s1']);
  assert.equal(response.result.value.items[0].title, '会话一');
  assert.equal(response.result.value.items[0].projections.values.title, '会话一');
  assert.equal(response.result.value.items[0].workspaceId, 'ws-1');
  assert.equal(response.result.value.items[0].lastMessage, '');
  assert.equal(response.result.value.revision, 'rev-1');
  assert.equal(response.result.value.emptyConfirmed, false);
  assert.equal('unchanged' in response.result.value, false);
  mirror.dispose();
});

test('会话列表带上 ACP 给的更新时间/预览/运行态；ACP 断线不能报告删空', async () => {
  const acp = fakeAcp();
  acp.sessions = [{
    sessionId: 's1', title: '外部会话', cwd: '/tmp/project',
    updatedAt: 1700000000000, lastActivityAt: 1700000001000, preview: '最后一句', running: true,
  }];
  const mirror = createSessionMirror(acp);
  const listed = await mirror.list();
  assert.equal(listed.result.ok, true);
  const row = listed.result.value.items[0];
  assert.equal(row.updatedAt, 1700000001000);
  assert.equal(row.lastMessage, '最后一句');
  assert.equal(row.running, true);
  acp.listSessions = async () => { throw new Error('ACP 断线'); };
  const failed = await mirror.list();
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.error.code, 'host-session-list-degraded');
  assert.equal(failed.result.value, undefined);
  acp.listSessions = async () => ({ sessions: [] });
  acp.connected = false;
  assert.equal((await mirror.list()).result.ok, false, '已断线时旧式助手即使回零条也不能认账');
  acp.connected = true;
  const empty = await mirror.list();
  assert.equal(empty.result.ok, true);
  assert.deepEqual(empty.result.value.items, []);
  assert.equal(empty.result.value.emptyConfirmed, true);
  assert.equal(empty.result.value.complete, true);
  mirror.dispose();
});

test('读完整个 ACP 清单才替换归档集合，第二页失败或形状坏时保留原集合', async (t) => {
  const acp = fakeAcp();
  acp.connected = true;
  acp.can = (method) => method === 'session/archive';
  const nativeArchived = new Set(['previous']);
  const mirror = createSessionMirror(acp, null, null, null, fakeRegistry(), null, nativeArchived);
  t.after(() => mirror.dispose());
  const first = { sessions: [{ sessionId: 'active' }], nextCursor: 'page-2' };
  let last;
  acp.listSessions = async ({ includeArchived, cursor }) => {
    assert.equal(includeArchived, true);
    if (!cursor) return first;
    assert.equal(cursor, 'page-2');
    if (last instanceof Error) throw last;
    return last;
  };
  for (last of [new Error('下一页掉线'), {}, { sessions: [null] },
    { sessions: [], hasMore: true }, { sessions: [], nextCursor: 'page-2' }]) {
    assert.equal((await mirror.list()).result.ok, false);
    assert.deepEqual([...nativeArchived], ['previous']);
  }
  last = { sessions: [{ sessionId: 'archived', archived: true }] };
  const complete = await mirror.list();
  assert.deepEqual(complete.result.value.items.map(item => item.sessionId), ['active', 'archived']);
  assert.deepEqual([...nativeArchived], ['archived']);
  acp.listSessions = async () => ({ sessions: [] });
  const empty = await mirror.list();
  assert.equal(empty.result.value.emptyConfirmed, true, '工作区仍在时，会话也可以真的删光');
  assert.deepEqual([...nativeArchived], []);
});

test('交互中间层的挂起卡会进会话摘要，供回前台与监控读取', async () => {
  const acp = fakeAcp();
  const broker = createInteractionBroker();
  const mirror = createSessionMirror(acp, null, null, null, fakeRegistry(), broker);
  broker.setPublisher((sessionId, frame) => mirror.publishExternal(sessionId, frame));
  const pending = broker.ask({
    sessionId: 's1',
    questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }] }],
  });
  const listed = await mirror.list();
  const row = listed.result.value.items[0];
  assert.equal(row.pendingInteraction, 'question');
  assert.equal(row.pendingCard.type, 'question/requested');
  assert.equal(row.pendingCard.rpcId, pending.rpcId);
  broker.answer({ rpcId: pending.rpcId, sessionId: 's1', answers: [{ id: 'q1', selected: ['甲'] }] });
  await pending;
  const after = await mirror.list();
  assert.equal('pendingInteraction' in after.result.value.items[0], false);
  assert.equal('pendingCard' in after.result.value.items[0], false);
  mirror.dispose();
});

test('发消息后历史含轮次边界，增量与整段助手消息分别落位', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);

  const sent = await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '在吗' }] });
  assert.equal(sent.result.ok, true);

  const history = await mirror.history({ sessionId: 's1', maxMessages: 50 });
  const events = history.result.value.events;
  assert.deepEqual(events.map((event) => event.type), [
    'turn/start',
    'user/message',
    'assistant/chunk',
    'assistant/chunk',
    'assistant/message',
    'turn/end',
  ]);
  assert.equal(events[1].data.content[0].text, '在吗');
  assert.deepEqual(events[2].data.chunk, { type: 'text-delta', index: 0, text: '你好\n' });
  assert.equal(events[2].data.turn, 1);
  assert.equal(events[2].data.step, 1);
  assert.equal(events[3].data.chunk.text, '世界');
  assert.equal(events[4].data.message.content[0].text, '你好\n世界');
  // 插件与 App 只认 completed / aborted / error / max-tokens；ACP 原词 end_turn 会让那一轮
  // 在手机侧永远停在运行中（2026-12-27 用户反馈）。
  assert.equal(events[5].data.reason.kind, 'completed');
  assert.ok(events.every((event, index) => index === 0 || event.seq > events[index - 1].seq));

  const page = (await mirror.history({ sessionId: 's1', maxMessages: 2, beforeSeq: events[3].seq })).result.value;
  assert.deepEqual(page.events, events.slice(1, 3));
  assert.equal(page.hasMore, true);
  const first = (await mirror.history({ sessionId: 's1', maxMessages: 2, beforeSeq: page.events[0].seq })).result.value;
  assert.deepEqual(first.events, events.slice(0, 1));
  assert.equal(first.hasMore, false);

  const listed = await mirror.list();
  assert.equal(listed.result.value.items[0].lastMessage, '你好\n世界');

  mirror.dispose();
});

test('v1 的整条 agent_message/user_message 与 state_update 也会进镜像', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);
  acp.emit('update', { sessionId: 's1', update: { sessionUpdate: 'state_update', state: 'running' } });
  acp.emit('update', {
    sessionId: 's1',
    update: { sessionUpdate: 'user_message', content: [{ type: 'text', text: '桌面问' }] },
  });
  acp.emit('update', {
    sessionId: 's1',
    update: { sessionUpdate: 'agent_message', content: [{ type: 'text', text: '桌面答' }] },
  });
  acp.emit('update', {
    sessionId: 's1',
    update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
  });
  const events = (await mirror.history({ sessionId: 's1' })).result.value.events;
  assert.deepEqual(events.map((event) => event.type), [
    'turn/start', 'user/message', 'assistant/message', 'turn/end',
  ]);
  assert.equal(events[1].data.content[0].text, '桌面问');
  assert.equal(events[2].data.message.content[0].text, '桌面答');
  mirror.dispose();
});

test('打开本地没有落盘的外部会话时，history 先让 ACP 回放一次', async () => {
  const acp = fakeAcp();
  let loads = 0;
  acp.loadSession = async ({ sessionId }) => {
    loads += 1;
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'user_message', content: [{ type: 'text', text: '外部问' }] },
    });
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'agent_message', content: [{ type: 'text', text: '外部答' }] },
    });
  };
  const mirror = createSessionMirror(acp);
  const first = await mirror.history({ sessionId: 's1' });
  assert.equal(loads, 1);
  const events = first.result.value.events;
  assert.deepEqual(events.map((event) => event.type), ['user/message', 'assistant/message']);
  assert.equal(events[1].data.message.content[0].text, '外部答');
  await mirror.history({ sessionId: 's1' });
  assert.equal(loads, 1);
  mirror.dispose();
});

test('v1 适配器 prompt 只回 messageId 时，等 state_update idle 再收尾并保持 running', async () => {
  const acp = fakeAcp();
  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'state_update', state: 'running' } });
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'agent_message', content: [{ type: 'text', text: '晚点回' }] },
    });
    return { messageId: 'm1' };
  };
  const mirror = createSessionMirror(acp);
  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '问' }] });

  let events = (await mirror.history({ sessionId: 's1' })).result.value.events;
  assert.equal(events.some((event) => event.type === 'turn/end'), false);
  assert.equal(events.at(-1).type, 'assistant/message');
  assert.equal((await mirror.list()).result.value.items[0].running, true);

  acp.emit('update', {
    sessionId: 's1',
    update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
  });
  events = (await mirror.history({ sessionId: 's1' })).result.value.events;
  assert.equal(events.at(-1).type, 'turn/end');
  assert.equal((await mirror.list()).result.value.items[0].running, false);
  mirror.dispose();
});

test('ACP 报告该会话正在跑时不触发 history 的 loadSession，忙完再打开才回放', async () => {
  const acp = fakeAcp();
  let busy = true;
  let loads = 0;
  acp.isBusy = () => busy;
  acp.loadSession = async ({ sessionId }) => {
    loads += 1;
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'agent_message', content: [{ type: 'text', text: '回放' }] },
    });
  };
  const mirror = createSessionMirror(acp);
  assert.deepEqual((await mirror.history({ sessionId: 's1' })).result.value.events, []);
  assert.equal(loads, 0);
  busy = false;
  assert.equal((await mirror.history({ sessionId: 's1' })).result.value.events.length, 1);
  assert.equal(loads, 1);
  mirror.dispose();
});

test('已有本地历史的 v1 会话不自动回放，避免没有 messageId 的整消息重复', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v1-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  store.append('s1', {
    seq: 1, time: 10, type: 'user/message',
    data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '旧问' }] },
  });
  const acp = fakeAcp();
  let loads = 0;
  acp.loadSession = async ({ sessionId }) => {
    loads += 1;
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'user_message', content: [{ type: 'text', text: '旧问' }] },
    });
  };
  const mirror = createSessionMirror(acp, store);
  const events = (await mirror.history({ sessionId: 's1' })).result.value.events;
  assert.equal(loads, 0);
  assert.equal(events.length, 1);
  mirror.dispose();
});

test('助手图片用 mediaType 与附件引用落进消息块，不往图片上拼文本', async () => {
  const acp = fakeAcp();
  const refs = [];
  const imageStore = {
    put(buffer, mediaType) {
      return { ok: true, id: 'sha256:pic', mediaType, bytes: buffer.length, width: 3, height: 4 };
    },
    dims() { return { width: 3, height: 4 }; },
    ref(id, sessionId) { refs.push([id, sessionId]); return true; },
  };
  const png = pngFixture();
  acp.prompt = async (sessionId) => {
    acp.emit('update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', mediaType: 'image/png', data: png.toString('base64') },
      },
    });
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '这是图' } },
    });
    return { stopReason: 'end_turn' };
  };
  const mirror = createSessionMirror(acp, null, null, imageStore);
  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '画一张' }] });

  const history = await mirror.history({ sessionId: 's1' });
  const assistant = history.result.value.events.find((event) => event.type === 'assistant/message');
  const [image, text] = assistant.data.message.content;
  assert.equal(image.type, 'image');
  assert.equal(image.mediaType, 'image/png');
  assert.equal(image.mimeType, undefined);
  assert.equal(image.text, undefined);
  assert.deepEqual(image.attachment, {
    attachmentId: 'sha256:pic', mediaType: 'image/png', bytes: png.length, width: 3, height: 4,
  });
  assert.deepEqual(text, { type: 'text', text: '这是图' });
  assert.deepEqual(refs, [['sha256:pic', 's1']]);
  mirror.dispose();
});

test('工具调用折成 tool-call 块与 tool/result，交付路径按轮去重', async () => {
  const acp = fakeAcp();
  acp.prompt = async (sessionId) => {
    acp.emit('update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCall: { id: 'call-1', name: 'present', arguments: { files: [{ path: '/tmp/report.md' }] } },
      },
    });
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [{ type: 'content', text: '已交付' }],
      rawOutput: { files: [{ path: '/tmp/report.md', description: '报告' }, { filePath: 'notes.txt' }] },
    };
    acp.emit('update', { sessionId, update });
    acp.emit('update', {
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', rawOutput: { result: { path: '/tmp/report.md' } } },
    });
    return { stopReason: 'end_turn' };
  };
  const mirror = createSessionMirror(acp, null, null, null, fakeRegistry());
  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '交付' }] });

  const history = await mirror.history({ sessionId: 's1' });
  const events = history.result.value.events;
  const assistant = events.find((event) => event.type === 'assistant/message');
  const toolBlock = assistant.data.message.content.find((block) => block.type === 'tool-call');
  assert.equal(toolBlock.id, 'call-1');
  assert.equal(toolBlock.name, 'present');

  const result = events.find((event) => event.type === 'tool/result');
  assert.equal(result.data.toolCallId, 'call-1');
  assert.equal(result.data.message.source.callId, 'call-1');
  assert.deepEqual(result.data.message.content, [{ type: 'text', text: '已交付' }]);

  const presented = events.filter((event) => event.type === 'deliverables/presented');
  assert.equal(presented.length, 1);
  assert.equal(presented[0].data.turn, 1);
  assert.deepEqual(presented[0].data.files.map((file) => file.path), ['/tmp/report.md', '/tmp/project/notes.txt']);
  mirror.dispose();
});

test('取消会为正在跑的一轮补 turn/end，异常收尾折成 error', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);
  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '问题' }] });
  mirror.noteExternalPromptStart('s1', '第二个问题');
  await mirror.cancel({ sessionId: 's1' });

  let history = await mirror.history({ sessionId: 's1' });
  let events = history.result.value.events;
  assert.equal(events.at(-1).type, 'turn/end');
  assert.equal(events.at(-1).data.turn, 2);
  assert.equal(events.at(-1).data.reason.kind, 'aborted');

  acp.prompt = async () => { throw new Error('agent 挂了'); };
  await assert.rejects(() => mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '再试' }] }), /agent 挂了/);
  history = await mirror.history({ sessionId: 's1' });
  events = history.result.value.events;
  assert.equal(events.at(-1).type, 'turn/end');
  assert.equal(events.at(-1).data.reason.kind, 'error');
  mirror.dispose();
});

for (const protocolVersion of [1, 2]) {
  test(`ACP v${protocolVersion} 当前聊天取消的迟到回执不结算新一轮或新草稿`, async (t) => {
    const acp = fakeAcp();
    acp.protocolVersion = protocolVersion;
    let acknowledge;
    let calls = 0;
    acp.cancel = () => { calls++; return new Promise((resolve) => { acknowledge = resolve; }); };
    const mirror = createSessionMirror(acp);
    t.after(() => mirror.dispose());
    const sessionId = 's1';
    const update = (value) => acp.emit('update', { sessionId, update: value });
    mirror.noteExternalPromptStart(sessionId, '第一轮');
    const unsupported = await mirror.cancelTurn({ sessionId, turn: 1, requestId: 'mobile:A' });
    assert.equal(unsupported.result.ok, false);
    assert.equal(calls, 0);
    const stopping = mirror.cancel({ sessionId });
    assert.equal(calls, 1);
    update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
    mirror.noteExternalPromptStart(sessionId, '第二轮');
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '第二轮草稿' } });
    const events = async () => (await mirror.history({ sessionId })).result.value.events;
    const before = await events();
    assert.ok(before.some((e) => e.type === 'assistant/chunk' && e.data.turn === 2));
    acknowledge();
    await stopping;
    assert.deepEqual(await events(), before);
    assert.equal((await mirror.list()).result.value.items[0].running, true);
  });
}

test('同会话忙时 queue 串行等待、steer 报 session-busy；requestId 写进用户消息并作幂等键', async () => {
  const acp = fakeAcp();
  let calls = 0;
  let releaseFirst = null;
  const keys = [];
  acp.prompt = (sessionId, blocks, options) => {
    calls += 1;
    keys.push(options && options.idempotencyKey);
    if (calls === 1) {
      return new Promise((resolve) => { releaseFirst = () => resolve({ stopReason: 'end_turn' }); });
    }
    return Promise.resolve({ stopReason: 'end_turn' });
  };
  const mirror = createSessionMirror(acp);
  const first = mirror.prompt({
    sessionId: 's1', requestId: 'mobile-prompt-1', content: [{ type: 'text', text: '一' }],
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(typeof releaseFirst, 'function');

  const steer = await mirror.prompt({
    sessionId: 's1', mode: 'steer', content: [{ type: 'text', text: '插话' }],
  });
  assert.equal(steer.result.ok, false);
  assert.equal(steer.result.error.code, 'session-busy');

  const second = mirror.prompt({
    sessionId: 's1', mode: 'queue', requestId: 'mobile-prompt-2', content: [{ type: 'text', text: '二' }],
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  releaseFirst();
  await first;
  await second;
  assert.equal(calls, 2);
  assert.deepEqual(keys, ['mobile-prompt-1', 'mobile-prompt-2']);

  const events = (await mirror.history({ sessionId: 's1', maxMessages: 100 })).result.value.events;
  const users = events.filter((event) => event.type === 'user/message');
  assert.deepEqual(users.map((event) => event.data.content[0].text), ['一', '二']);
  assert.equal(users[0].data.source.rpcId, 'mobile-prompt-1');
  assert.equal(users[1].data.source.rpcId, 'mobile-prompt-2');
  mirror.dispose();
});

test('投递页只证明原会话完整落盘的固定切面，缺档、坏档和裁剪窗口仍可读但不作证', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delivery-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  for (const seq of [3, 8, 15]) store.append('s1', { seq, type: 'turn/start', time: seq, data: { turn: seq } });
  const mirror = createSessionMirror(fakeAcp(), store);
  t.after(() => mirror.dispose());
  const read = async (args, owner = mirror) => (await owner.history({ sessionId: 's1', deliveryProbe: true, maxMessages: 2, ...args })).result.value;
  const head = await read({});
  assert.deepEqual(head.events.map(row => row.seq), [8, 15]);
  assert.equal(head.hasMore, true); assert.equal(head.cursor, 15);
  assert(head.deliveryPage.source);
  assert.deepEqual(head.deliveryPage, { kind: 'session-log-page-v1', source: head.deliveryPage.source,
    sessionId: 's1', parentSessionId: '', beforeSeq: null, availableAfter: 15 });
  const earlier = await read({ beforeSeq: 8, throughSeq: head.cursor });
  assert.deepEqual(earlier.events.map(row => row.seq), [3]);
  assert.equal(earlier.hasMore, false); assert.equal(earlier.cursor, head.cursor);
  assert.deepEqual(earlier.deliveryPage, { ...head.deliveryPage, beforeSeq: 8 });
  const child = await mirror.history({ sessionId: 's1', parentSessionId: 'other', deliveryProbe: true });
  assert.equal(child.result.error.code, 'delivery-unknown');
  assert.equal((await read({ sessionId: 'absent' })).deliveryPage, undefined);
  await mirror.create({ cwd: '/tmp/project' });
  assert.equal((await read({ sessionId: 's2' })).deliveryPage.availableAfter, -1);
  store.append('s2', { seq: 16, time: 16, type: 'turn/start', data: {} });
  store.replace('s2', 16, { seq: 16, time: 16, type: 'turn/start', data: { turn: 1 } });
  const reopened = createSessionMirror(fakeAcp(), createHistoryStore({ dir }));
  t.after(() => reopened.dispose());
  assert.equal((await read({ sessionId: 's2' }, reopened)).deliveryPage.availableAfter, -1);
  const limited = createSessionMirror(fakeAcp(), createHistoryStore({ dir, maxEvents: 2 }));
  t.after(() => limited.dispose());
  assert.equal((await read({}, limited)).deliveryPage, undefined);
  fs.appendFileSync(path.join(dir, encodeSessionFile('s1')), '{broken\n');
  const corrupt = await read({});
  assert.equal(corrupt.deliveryPage, undefined);
  assert.deepEqual(corrupt.events.map(row => row.seq), [8, 15]);
});

test('重启后从落盘事件续 seq 与轮号', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gen-seq-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  store.append('s9', { seq: 7, time: 100, type: 'turn/start', data: { turn: 3 } });
  store.append('s9', {
    seq: 9,
    time: 101,
    type: 'assistant/message',
    data: { turn: 3, message: { id: 'a-old', role: 'assistant', content: [{ type: 'text', text: '旧消息' }] } },
  });

  const acp = fakeAcp();
  acp.sessions = [{ sessionId: 's9', cwd: '/tmp/project', title: '旧会话' }];
  const mirror = createSessionMirror(acp, store);
  await mirror.prompt({ sessionId: 's9', content: [{ type: 'text', text: '新消息' }] });

  const history = await mirror.history({ sessionId: 's9', maxMessages: 50 });
  const events = history.result.value.events;
  assert.ok(events.at(-1).seq > 9);
  const start = events.find((event) => event.type === 'turn/start' && event.seq > 9);
  assert.equal(start.data.turn, 4);
  const listed = await mirror.list();
  assert.equal(listed.result.value.items[0].lastMessage, '你好\n世界');
  mirror.dispose();
});

test('不落盘的标题帧也推进持久 seq 水位，重启后新事件不撞号', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gen-watermark-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  const acp = fakeAcp();
  const first = createSessionMirror(acp, store);
  await first.create({ cwd: '/tmp/project' });
  await first.rename({ sessionId: 's2', title: '新标题' });
  assert.ok(store.maxSeq() > 0);
  first.dispose();

  const reopened = createSessionMirror(acp, store);
  await reopened.prompt({ sessionId: 's1', content: [{ type: 'text', text: '再来' }] });
  const events = (await reopened.history({ sessionId: 's1', maxMessages: 50 })).result.value.events;
  const start = events.find((event) => event.type === 'turn/start');
  assert.ok(start.seq > 1);
  reopened.dispose();
});

test('建会话可用 workspaceId 解析目录，停止、改名、标题投影都能走通', async () => {
  let captured;
  const acp = fakeAcp();
  acp.newSession = async (args) => { captured = args; return { sessionId: 's2' }; };
  const mirror = createSessionMirror(acp, null, null, null, fakeRegistry());

  const created = await mirror.create({ workspaceId: 'ws-1' });
  assert.equal(created.result.value.sessionId, 's2');
  assert.deepEqual(captured, { cwd: '/tmp/project' });
  await mirror.create({ cwd: '/tmp/other' });
  assert.deepEqual(captured, { cwd: '/tmp/other' });

  const stopped = await mirror.cancel({ sessionId: 's2' });
  assert.equal(stopped.result.ok, true);
  const renamed = await mirror.rename({ sessionId: 's2', title: '新标题' });
  assert.equal(renamed.result.value.title, '新标题');
  const projected = await mirror.projections({ sessionId: 's2' });
  assert.equal(projected.result.value.values.title, '新标题');

  mirror.dispose();
  acp.emit('update', { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '之后' } } });
  const history = await mirror.history({ sessionId: 's2' });
  assert.equal(history.result.value.events.length, 0);
});

test('工作区与宿主动词走 bridge，缺失的方法结构化失败而不是崩掉', async () => {
  const calls = [];
  const bridge = {
    list: () => { calls.push('list'); return envelope({ items: [] }); },
    create: (payload) => { calls.push(['create', payload]); return envelope({ created: true }); },
    listDirectory: (payload) => { calls.push(['listDirectory', payload]); return envelope({ entries: [], truncated: false }); },
    createDirectory: (payload) => { calls.push(['createDirectory', payload]); return envelope(payload.name); },
    rename: () => { throw new Error('临时故障'); },
  };
  const proxy = createApiProxy({}, () => ['/tmp/project'], null, null, bridge);

  assert.deepEqual(await proxy.workspace.list({}), envelope({ items: [] }));
  assert.equal((await proxy.workspace.create({ path: '/tmp/new' })).result.value.created, true);
  assert.equal((await proxy.host.listDirectory({ path: '/' })).result.value.truncated, false);
  assert.deepEqual((await proxy.host.createDirectory({ path: '/tmp', name: '新目录' })).result.value, { path: '新目录' });
  assert.deepEqual(calls.map((entry) => (Array.isArray(entry) ? entry[0] : entry)), ['list', 'create', 'listDirectory', 'createDirectory']);
  assert.equal((await proxy.workspace.rename({})).result.error.code, 'host-unavailable');
  assert.equal((await proxy.workspace.fork({})).result.error.code, 'host-unavailable');
  assert.equal((await proxy.host.unsupported({})).result.error.code, 'host-unavailable');
  assert.equal((await proxy.sessions.search({})).result.error.code, 'host-unavailable');
  assert.equal((await proxy.sessions.selectModel({})).result.error.code, 'host-unavailable');
});

test('bridge 缺席时 workspace.list 仍只读可用，其余动词结构化失败', async () => {
  const proxy = createApiProxy({}, () => ['/tmp/project']);
  assert.deepEqual((await proxy.workspace.list({})).result.value.items, [{ path: '/tmp/project' }]);
  assert.equal((await proxy.workspace.create({ path: '/tmp/new' })).result.error.code, 'host-unavailable');
  assert.equal((await proxy.host.listDirectory({ path: '/' })).result.error.code, 'host-unavailable');
  assert.equal((await proxy.sessions.read({})).result.error.code, 'host-unavailable');
});

test('bridge 版 workspace.list 先同步 ACP 项目根再读清单，同步失败仍回已有登记', async () => {
  const calls = [];
  const items = [{ path: '/tmp/existing' }];
  const registry = {
    list: () => ({ items: [...items] }),
    register: ({ path }) => { items.push({ path }); },
  };
  const bridge = {
    list: () => {
      calls.push(['bridge.list', items.map((item) => item.path)]);
      return envelope({ items: [...items] });
    },
  };
  const proxy = createApiProxy({}, () => [], null, null, bridge, null, async () => {
    calls.push('syncWorkspace');
    registry.register({ path: '/tmp/codex-project' });
  });

  const listed = await proxy.workspace.list({});
  assert.deepEqual(calls, [
    'syncWorkspace',
    ['bridge.list', ['/tmp/existing', '/tmp/codex-project']],
  ]);
  assert.deepEqual(listed, envelope({
    items: [{ path: '/tmp/existing' }, { path: '/tmp/codex-project' }],
  }));

  const broken = createApiProxy({}, () => [], null, null, bridge, null, async () => {
    calls.push('syncWorkspace:fail');
    throw new Error('ACP 断线');
  });
  assert.deepEqual(await broken.workspace.list({}), envelope({
    items: [{ path: '/tmp/existing' }, { path: '/tmp/codex-project' }],
    stale: true, emptyConfirmed: false,
  }));
  assert.deepEqual(calls.slice(-2), [
    'syncWorkspace:fail',
    ['bridge.list', ['/tmp/existing', '/tmp/codex-project']],
  ]);
});

test('两种工作区入口区分旧空登记、断线和已连接且只支持本机登记的 Agent', async () => {
  let source = 'desktop:a';
  let broken = true;
  const sync = async () => {
    if (broken) throw new Error('项目清单暂不可读');
    return { supported: false };
  };
  for (const bridge of [null, { list: async () => envelope({ items: [] }) }]) {
    source = 'desktop:a'; broken = true;
    const proxy = createApiProxy({}, () => [], null, null, bridge, null, sync, null, null, { source: () => source });
    const stale = (await proxy.workspace.list({})).result.value;
    assert.deepEqual(stale.items, []);
    assert.equal(stale.stale, true);
    assert.equal(stale.emptyConfirmed, false);
    const request = { rpcId: 'mobile', method: 'workspace.list', payload: {} };
    assert.equal((await proxy.workspace.list(request)).result.error.code, 'host-workspace-list-degraded');
    source = ''; broken = false;
    assert.equal((await proxy.workspace.list({})).result.value.stale, true);
    source = 'desktop:local';
    const local = (await proxy.workspace.list({})).result.value;
    assert.deepEqual(local.items, []);
    assert.equal(local.stale, undefined);
    assert.equal((await proxy.workspace.list(request)).result.value.complete, true);
  }
});

test('模型目录优先取 ACP 会话配置，本地 JSON 只作兜底', async () => {
  const mirror = createSessionMirror(fakeAcp());
  const models = (await mirror.models({ payload: { sessionId: 's1' } })).result.value;
  assert.equal(models.groups[0].id, 'session-provider');
  assert.equal(models.groups[0].models[0].id, 'm-session');
  assert.deepEqual(models.current, { provider: 'session-provider', model: 'm-session' });
  assert.equal(models.routable, true);
  mirror.dispose();
});

test('宿主静态可路由名单与 ACP 实时分组不同名时按分组补齐，有交集仍按名单过滤', async () => {
  const catalog = {
    sessionModels: () => ({
      ok: true,
      current: null,
      defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
      routable: true,
      routableProviders: ['deepseek'],
      groups: [{ provider: 'deepseek', displayName: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
      failures: [],
    }),
  };
  const mirror = createSessionMirror(fakeAcp(), null, catalog);
  const disjoint = (await mirror.models({ payload: { sessionId: 's1' } })).result.value;
  assert.equal(disjoint.groups[0].id, 'session-provider');
  assert.deepEqual(disjoint.routableProviders, ['session-provider']);

  catalog.sessionModels = () => ({
    ok: true,
    current: null,
    defaultModel: null,
    routable: true,
    routableProviders: ['deepseek', 'session-provider'],
    groups: [{ provider: 'session-provider', displayName: 'SP', models: [{ id: 'm-session', name: 'Session Model' }] }],
    failures: [],
  });
  const overlapping = (await mirror.models({ payload: { sessionId: 's1' } })).result.value;
  assert.deepEqual(overlapping.routableProviders, ['deepseek', 'session-provider']);
  mirror.dispose();
});

test('fork 优先走 ACP session/fork，并把新会话登记进镜像', async () => {
  const acp = fakeAcp();
  const calls = [];
  acp.can = (method) => method === 'session/fork';
  acp.forkSession = async (params) => { calls.push(params); return { sessionId: 's3' }; };
  const mirror = createSessionMirror(acp);

  const result = await mirror.fork({ request: { sessionId: 's1', atSeq: 3, increaseTitle: true } });
  assert.deepEqual(result, envelope({ sessionId: 's3' }));
  assert.deepEqual(calls, [{ sessionId: 's1', atSeq: 3, increaseTitle: true }]);
  assert.deepEqual((await mirror.history({ sessionId: 's3' })).result.value.events, []);
  mirror.dispose();
});

test('fork 在 ACP 不支持时明确报错，不新建会话也不伪造历史', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gen-fork-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  const acp = fakeAcp();
  let acpForkCalls = 0;
  let newSessionCalls = 0;
  acp.can = () => false;
  acp.forkSession = async () => { acpForkCalls += 1; return { sessionId: 'should-not-happen' }; };
  acp.newSession = async () => { newSessionCalls += 1; return { sessionId: 's4' }; };
  const mirror = createSessionMirror(acp, store);

  store.append('s1', { seq: 1, time: 10, type: 'turn/start', data: { turn: 1 } });

  const forked = await mirror.fork({ sessionId: 's1', atSeq: 2 });
  assert.equal(forked.result.ok, false);
  assert.equal(forked.result.error.code, 'host-unavailable');
  assert.equal(acpForkCalls, 0);
  assert.equal(newSessionCalls, 0);
  assert.deepEqual(store.list(), ['s1']);
  mirror.dispose();
});

test('search 扫全部会话正文，按命中数排名、截到 20 条并限制片段长度', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gen-search-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  const userEvent = (seq, text) => ({
    seq, time: seq, type: 'user/message',
    data: { id: `u-${seq}`, role: 'user', content: [{ type: 'text', text }] },
  });
  store.append('s1', userEvent(1, '你好 世界，你好'));
  store.append('s2', userEvent(2, '世界你好'));
  store.append('s3', userEvent(3, `${'甲'.repeat(300)}关键${'乙'.repeat(300)}`));
  for (let i = 0; i < 25; i += 1) store.append(`m-${i}`, userEvent(i + 1, '命中'));

  const mirror = createSessionMirror(fakeAcp(), store);
  const ranked = (await mirror.search({ request: { query: '你好' } })).result.value;
  assert.deepEqual(ranked.items.map((item) => item.sessionId), ['s1', 's2']);
  assert.equal(ranked.hasMore, false);

  const sanitized = (await mirror.search({ query: '\0你好\0' })).result.value;
  assert.deepEqual(sanitized.items.map((item) => item.sessionId), ['s1', 's2']);

  const clipped = (await mirror.search({ query: '关键' })).result.value.items[0];
  assert.equal(clipped.sessionId, 's3');
  assert.ok(Array.from(clipped.snippet).length <= 240);
  assert.ok(clipped.snippet.includes('关键'));

  const paged = (await mirror.search({ query: '命中' })).result.value;
  assert.equal(paged.items.length, 20);
  assert.equal(paged.hasMore, true);
  mirror.dispose();
});

test('selectModel 走 ACP setModel 并刷新视图；不支持时明确 host-unavailable', async () => {
  const acp = fakeAcp();
  const calls = [];
  acp.can = (method) => method === 'session/set_model';
  acp.setModel = async (params) => { calls.push(params); return {}; };
  const mirror = createSessionMirror(acp);

  const result = await mirror.selectModel({ request: { sessionId: 's1', provider: 'p', model: 'm', reasoningEffort: 'high' } });
  assert.deepEqual(result.result.value, { selected: { provider: 'p', model: 'm', reasoningEffort: 'high' } });
  assert.deepEqual(calls, [{ sessionId: 's1', provider: 'p', model: 'm', reasoningEffort: 'high' }]);
  const models = (await mirror.models({ sessionId: 's1' })).result.value;
  assert.deepEqual(models.current, { provider: 'p', model: 'm', reasoningEffort: 'high' });
  const selection = (await mirror.projections({ sessionId: 's1' })).result.value.values.modelSelection;
  assert.deepEqual(selection.next, { provider: 'p', model: 'm', reasoningEffort: 'high' });

  const older = fakeAcp();
  older.can = () => false;
  older.setModel = async () => { throw new Error('不该调用'); };
  const mirror2 = createSessionMirror(older);
  const denied = await mirror2.selectModel({ sessionId: 's1', provider: 'p', model: 'm' });
  assert.equal(denied.result.ok, false);
  assert.equal(denied.result.error.code, 'host-unavailable');
  mirror.dispose();
  mirror2.dispose();
});

test('模型目录把 ACP 速度布尔行翻成开关，写入只认当前会话已有的配置项', async () => {
  const acp = fakeAcp();
  const originalConfigOptions = acp.configOptions;
  acp.configOptions = (sessionId) => ({
    ...originalConfigOptions(sessionId),
    configOptions: [
      { id: 'fastMode', name: '快速模式', category: 'speed', type: 'boolean', currentValue: false },
    ],
  });
  const calls = [];
  acp.can = (method) => method === 'session/set_config_option';
  acp.setConfigOption = async (params) => { calls.push(params); return {}; };
  const mirror = createSessionMirror(acp);

  const models = (await mirror.models({ payload: { sessionId: 's1' } })).result.value;
  assert.deepEqual(models.options, [{
    id: 'fastMode',
    title: '快速模式',
    value: 'off',
    choices: [],
    kind: 'switch',
  }]);
  const wrote = await mirror.setModelOption({
    payload: { sessionId: 's1', provider: 'p', optionId: 'fastMode', value: 'on' },
  });
  assert.equal(wrote.result.ok, true);
  assert.deepEqual(calls, [{ sessionId: 's1', configId: 'fastMode', value: true }]);

  const unknown = await mirror.setModelOption({
    payload: { sessionId: 's1', optionId: 'nope', value: 'on' },
  });
  assert.equal(unknown.result.error.code, 'bad-request');
  const badValue = await mirror.setModelOption({
    payload: { sessionId: 's1', optionId: 'fastMode', value: 'yes' },
  });
  assert.equal(badValue.result.error.code, 'bad-request');
  mirror.dispose();
});

test('新对话的空会话目录也带默认模型的开关行；新建会话可把快速模式带给 ACP', async () => {
  const acp = fakeAcp();
  acp.catalogConfigOptions = () => [
    { id: 'fastMode', name: '快速模式', category: 'speed', type: 'boolean', currentValue: false },
  ];
  const creates = [];
  acp.newSession = async (params) => { creates.push(params); return { sessionId: 's2' }; };
  const mirror = createSessionMirror(acp);

  const models = (await mirror.models({ payload: { sessionId: '' } })).result.value;
  assert.deepEqual(models.options, [{
    id: 'fastMode',
    title: '快速模式',
    value: 'off',
    choices: [],
    kind: 'switch',
  }]);
  const created = await mirror.create({ payload: { cwd: '/tmp/project', fastMode: true } });
  assert.equal(created.result.ok, true);
  assert.deepEqual(creates, [{ cwd: '/tmp/project', fastMode: true }]);
  mirror.dispose();
});

test('projections 给出 title 之外的完整安全形状，四个动词都能经 apiProxy.sessions 调到', async () => {
  const acp = fakeAcp();
  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好\n' } } });
    acp.emit('update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '世界' } } });
    return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4 } };
  };
  const mirror = createSessionMirror(acp);
  await mirror.list();
  await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '问题' }] });

  const value = (await mirror.projections({ request: { sessionId: 's1' } })).result.value;
  const v = value.values;
  assert.equal(v.title, '会话一');
  assert.deepEqual(Object.keys(v.tokenUsage).sort(), ['cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'uncachedInputTokens']);
  assert.equal(v.tokenUsage.uncachedInputTokens, 10);
  assert.equal(v.tokenUsage.outputTokens, 4);
  assert.deepEqual(Object.keys(v.sessionStats).sort(), ['decodeMs', 'decodeTokens', 'llmMs', 'steps', 'toolMs', 'ttftMs', 'ttftSteps', 'turns']);
  assert.deepEqual(Object.keys(v.contextPressure).sort(), ['contextWindow', 'pressureTokens', 'projectedTokens']);
  assert.deepEqual(Object.keys(v.contextBreakdown).sort(), ['messageTokens', 'systemTokens', 'toolsTokens']);
  assert.equal(typeof v.plan.active, 'boolean');
  assert.equal(typeof v.planMode.active, 'boolean');
  assert.deepEqual(v.modelSelection.next, { provider: 'session-provider', model: 'm-session' });
  assert.equal(v.imageLimits.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES);
  assert.equal(v.imageLimits.maxMessageImageBytes, DEFAULT_MAX_TOTAL_BYTES);
  assert.ok(Array.isArray(v.imageLimits.mediaTypes));

  const empty = (await mirror.projections({ sessionId: 'unknown' })).result.value.values;
  for (const key of ['tokenUsage', 'sessionStats', 'contextPressure', 'contextBreakdown', 'plan', 'planMode', 'modelSelection', 'imageLimits']) {
    assert.ok(empty[key], `${key} 缺失`);
  }
  assert.equal(empty.title, '');

  const proxy = createApiProxy(mirror, () => []);
  for (const method of ['fork', 'search', 'selectModel', 'setModelOption', 'projections']) {
    assert.equal(typeof proxy.sessions[method], 'function');
  }
  assert.equal((await proxy.sessions.projections({ request: { sessionId: 's1' } })).result.ok, true);
  assert.equal((await proxy.sessions.search({ request: { query: '世界' } })).result.value.items.length, 1);
  mirror.dispose();
});

test('v2 整消息替换只落一条助手消息，idle 只收尾一次，替换内容持久化', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gen-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  const acp = fakeAcp();
  acp.protocolVersion = 2;
  const mirror = createSessionMirror(acp, store, null, null, fakeRegistry());
  await mirror.create({ cwd: '/tmp/project' });

  acp.emit('update', { sessionId: 's2', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '半句' } } });
  acp.emit('update', { sessionId: 's2', update: { sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: '完整回答' }] } });
  acp.emit('update', { sessionId: 's2', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } });

  const events = (await mirror.history({ sessionId: 's2' })).result.value.events;
  assert.equal(events.filter((item) => item.type === 'assistant/message').length, 1);
  assert.equal(events.filter((item) => item.type === 'turn/end').length, 1);
  assert.equal(events.find((item) => item.type === 'assistant/message').data.message.content[0].text, '完整回答');
  mirror.dispose();

  const reopened = createHistoryStore({ dir });
  assert.equal(reopened.read('s2').events.find((item) => item.type === 'assistant/message').data.message.content[0].text, '完整回答');
});

test('Agent 没连上时手机拿到的是能照着做的中文，其它异常照旧抛', async () => {
  const disconnected = new Error('ACP 客户端未连接或已关闭，无法发送请求');
  disconnected.code = 'agent-not-connected';
  const sessions = {
    create: async () => { throw disconnected; },
    list: async () => { throw new Error('boom'); },
  };
  const proxy = createApiProxy(sessions, () => []);

  const envelope = await proxy.sessions.create({ request: {} });
  assert.equal(envelope.result.ok, false);
  assert.equal(envelope.result.error.code, 'agent-not-connected');
  assert.match(envelope.result.error.message, /这台电脑上的 Agent 还没启动/);

  // 别的故障不能被折成同一条「没启动」，否则真问题会被这句话盖掉。
  await assert.rejects(() => proxy.sessions.list({}), /boom/);
});

test('apiProxy.respond 能把手机的提问答案交给交互中间层', async () => {
  const broker = createInteractionBroker();
  const proxy = createApiProxy({}, () => [], null, null, null, null, null, broker);
  const pending = broker.ask({
    sessionId: 's1',
    questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }] }],
  });
  const receipt = proxy.respond({
    type: 'client-response',
    rpcId: pending.rpcId,
    result: { ok: true, value: { sessionId: 's1', answer: { answers: [{ id: 'q1', selected: ['甲'] }] } } },
  });
  assert.deepEqual(receipt, { accepted: true });
  assert.equal((await pending).outcome, 'answered');
  assert.deepEqual(proxy.respond({
    type: 'client-response',
    rpcId: 'missing',
    result: { ok: true, value: { sessionId: 's1', answer: { answers: [] } } },
  }), { accepted: false, reason: 'not-pending' });
});

test('prompt 图片能力按 ACP 声明：明确 false 时早拒，且 projections 不再下发 imageLimits', async () => {
  const acp = fakeAcp();
  acp.promptCapabilities = () => ({ image: false, audio: false, embeddedContext: false });
  let promptCalls = 0;
  acp.prompt = async () => { promptCalls += 1; return { stopReason: 'end_turn' }; };
  const mirror = createSessionMirror(acp);
  try {
    const png = pngFixture();
    const result = await mirror.prompt({
      sessionId: 's1',
      content: [{ type: 'text', text: '看图' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }],
    });
    assert.equal(result.result.ok, false);
    assert.equal(result.result.error.code, 'image-unsupported');
    assert.equal(promptCalls, 0, '明确不支持图片的 Agent 不该收到已被静默丢图的 prompt');
    const projections = await mirror.projections({ sessionId: 's1' });
    assert.deepEqual(projections.result.value.values.promptCapabilities, { image: false });
    assert.equal('imageLimits' in projections.result.value.values, false, '明确不支持时不能播报可用');
  } finally {
    mirror.dispose();
  }
});

test('prompt 图片能力未声明时保持原行为（不把未知当不支持）', async () => {
  const acp = fakeAcp();
  const mirror = createSessionMirror(acp);
  try {
    const png = pngFixture();
    const result = await mirror.prompt({
      sessionId: 's1',
      content: [{ type: 'text', text: '看图' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }],
    });
    assert.equal(result.result.ok, true);
    const projections = await mirror.projections({ sessionId: 's1' });
    assert.deepEqual(projections.result.value.values.promptCapabilities, { image: null });
    assert.ok(projections.result.value.values.imageLimits, '未声明能力的旧适配仍按原行为放行');
  } finally {
    mirror.dispose();
  }
});

test('桌面不提供手机读写的宿主设置/凭据：明确说去电脑上配置，不伪装成版本问题', async () => {
  const proxy = createApiProxy({});
  const settings = await proxy.settings.describe({});
  assert.equal(settings.result.ok, false);
  assert.equal(settings.result.error.code, 'host-unavailable');
  assert.match(settings.result.error.message, /电脑上的 AI-HUB Server/);
  assert.match(settings.result.error.message, /配置设置/);
  const credentials = await proxy.credentials.describe({});
  assert.equal(credentials.result.error.code, 'host-unavailable');
  assert.match(credentials.result.error.message, /配置渠道和密钥/);
  assert.doesNotMatch(credentials.result.error.message, /版本太旧/);
});

test('v2 回放与转录回声认领 App 用户消息，不重复（Codex / Cursor 形态）', async (t) => {
  for (const scenario of [
    { name: 'codex', vendorId: 'codex-item-1', live: false },
    { name: 'cursor', vendorId: 'cursor-deadbeef-1', live: true, extra: { role: 'user' } },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-echo-${scenario.name}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = createHistoryStore({ dir });
    const acp = fakeAcp();
    acp.protocolVersion = 2;
    acp.prompt = async (sessionId) => {
      if (scenario.live) {
        acp.emit('update', {
          sessionId,
          update: {
            sessionUpdate: 'user_message',
            messageId: scenario.vendorId,
            ...scenario.extra,
            content: [{ type: 'text', text: '同一句' }],
          },
        });
      }
      acp.emit('update', { sessionId, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } });
      return { stopReason: 'end_turn' };
    };
    const mirror = createSessionMirror(acp, store);
    await mirror.prompt({
      sessionId: 's1',
      content: [{ type: 'text', text: '同一句' }],
      requestId: 'mobile:client-1',
    });
    let users = (await mirror.history({ sessionId: 's1' })).result.value.events
      .filter((event) => event.type === 'user/message');
    assert.equal(users.length, 1, `${scenario.name} 发送后只有一条`);
    mirror.dispose();

    for (let round = 0; round < 2; round += 1) {
      const next = fakeAcp();
      next.protocolVersion = 2;
      next.loadSession = async ({ sessionId }) => {
        next.emit('update', {
          sessionId,
          update: {
            sessionUpdate: 'user_message',
            messageId: scenario.vendorId,
            ...scenario.extra,
            content: [{ type: 'text', text: '同一句' }],
          },
        });
        next.emit('update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message',
            messageId: 'assistant-1',
            content: [{ type: 'text', text: '收到' }],
          },
        });
      };
      const reopened = createSessionMirror(next, store);
      users = (await reopened.history({ sessionId: 's1' })).result.value.events
        .filter((event) => event.type === 'user/message');
      assert.equal(users.length, 1, `${scenario.name} 第 ${round + 1} 次回放不重复`);
      assert.equal(users[0].data.source.rpcId, 'mobile:client-1');
      assert.equal(users[0].data.vendorMessageId, scenario.vendorId);
      reopened.dispose();
    }
  }
});

test('v2 同文用户消息按条一对一认领，真正重复的发言不误合并', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-echo-repeat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createHistoryStore({ dir });
  const acp = fakeAcp();
  acp.protocolVersion = 2;
  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } });
    return { stopReason: 'end_turn' };
  };
  const mirror = createSessionMirror(acp, store);
  for (let index = 0; index < 2; index += 1) {
    await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '重复' }] });
  }
  assert.equal((await mirror.history({ sessionId: 's1' })).result.value.events
    .filter((event) => event.type === 'user/message').length, 2);
  mirror.dispose();

  const next = fakeAcp();
  next.protocolVersion = 2;
  next.loadSession = async ({ sessionId }) => {
    for (const id of ['vendor-1', 'vendor-2']) {
      next.emit('update', {
        sessionId,
        update: { sessionUpdate: 'user_message', messageId: id, content: [{ type: 'text', text: '重复' }] },
      });
    }
  };
  const reopened = createSessionMirror(next, store);
  const users = (await reopened.history({ sessionId: 's1' })).result.value.events
    .filter((event) => event.type === 'user/message');
  assert.equal(users.length, 2);
  assert.deepEqual(users.map((event) => event.data.vendorMessageId).sort(), ['vendor-1', 'vendor-2']);
  reopened.dispose();
});

test('ACP 退出时给仍在跑的轮次补 error 收尾，并放行排队的发送', async () => {
  const acp = fakeAcp();
  acp.protocolVersion = 2;
  const mirror = createSessionMirror(acp);
  acp.emit('update', { sessionId: 's1', update: { sessionUpdate: 'state_update', state: 'running' } });
  assert.equal((await mirror.list()).result.value.items[0].running, true);

  acp.emit('exit', { code: 1, signal: null });
  const afterExit = (await mirror.history({ sessionId: 's1' })).result.value.events;
  assert.equal(afterExit.at(-1).type, 'turn/end');
  assert.equal(afterExit.at(-1).data.reason.kind, 'error');
  assert.equal((await mirror.list()).result.value.items[0].running, false);

  acp.prompt = async (sessionId) => {
    acp.emit('update', { sessionId, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } });
    return { stopReason: 'end_turn' };
  };
  const outcome = await Promise.race([
    mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '退出后' }] }),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 200)),
  ]);
  assert.notEqual(outcome, 'timeout', '退出后排队发送不能继续等一个已经死掉的轮次');
  assert.equal(outcome.result.ok, true);
  mirror.dispose();
});

test('轮次收尾保留明确结局或未核实的原因，回复完不再停在运行中', async () => {
  const cases = [
    ['end_turn', 'completed'],
    ['cancelled', 'aborted'],
    ['max_tokens', 'max-tokens'],
    ['failed', 'error'],
    ['unconfirmed', 'unconfirmed'],
  ];
  for (const [raw, expected] of cases) {
    const acp = fakeAcp();
    acp.protocolVersion = 2;
    acp.prompt = async (sessionId) => {
      acp.emit('update', {
        sessionId,
        update: { sessionUpdate: 'state_update', state: 'idle', stopReason: raw },
      });
      return { stopReason: raw };
    };
    const mirror = createSessionMirror(acp);
    await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '你好' }] });
    const events = (await mirror.history({ sessionId: 's1' })).result.value.events;
    assert.equal(events.at(-1).type, 'turn/end');
    assert.equal(events.at(-1).data.reason.kind, expected, `stopReason=${raw}`);
    assert.equal((await mirror.list()).result.value.items[0].running, false, `stopReason=${raw} 之后不能还在跑`);
    mirror.dispose();
  }
});

test('Codex 归档线程回到清单并进归档集合，原生已归档的行按未运行上报', async () => {
  const acp = fakeAcp();
  acp.connected = true;
  acp.can = (method) => method === 'session/archive';
  acp.listSessions = async (params) => ({
    sessions: [
      { sessionId: 's1', title: '正常对话', cwd: '/tmp/project' },
      ...(params && params.includeArchived
        ? [{ sessionId: 's2', title: '归档对话', cwd: '/tmp/project', archived: true, running: true }]
        : []),
    ],
  });
  const nativeArchived = new Set();
  const mirror = createSessionMirror(acp, null, null, null, fakeRegistry(), null, nativeArchived);
  const listed = await mirror.list();
  const rows = listed.result.value.items;
  assert.deepEqual(rows.map((row) => row.sessionId), ['s1', 's2']);
  assert.equal(rows[1].archived, true);
  assert.equal(rows[1].running, false, '归档线程不可能还在跑');
  assert.deepEqual([...nativeArchived], ['s2']);
  assert.deepEqual([...listed.result.value.archivedSessionIds].sort(), ['old-1', 's2']);
  mirror.dispose();
});

test('手机归档先落 Codex 原生 thread/archive，原生失败就不写本地登记', async () => {
  const native = [];
  const bridgeCalls = [];
  const bridge = {
    archiveSession: (payload) => {
      bridgeCalls.push(['archive', payload.sessionId]);
      return envelope({ archivedSessionIds: ['s1'] });
    },
    unarchiveSession: (payload) => {
      bridgeCalls.push(['unarchive', payload.sessionId]);
      return envelope({ archivedSessionIds: [] });
    },
    list: () => envelope({ items: [], archivedSessionIds: [] }),
  };
  const sessionArchive = {
    supported: () => true,
    set: (sessionId, archived) => {
      if (sessionId === 'boom' && archived) throw new Error('Codex 服务未连接');
      native.push([sessionId, archived]);
    },
  };
  const nativeArchived = new Set();
  const proxy = createApiProxy({}, () => [], null, { archivedSessionIds: () => [] }, bridge, null, null, null, nativeArchived, sessionArchive);

  const archived = await proxy.workspace.archiveSession({ sessionId: 's1' });
  assert.equal(archived.result.ok, true);
  assert.deepEqual(native, [['s1', true]]);
  assert.deepEqual(bridgeCalls, [['archive', 's1']]);
  assert.deepEqual(archived.result.value.archivedSessionIds, ['s1']);
  assert.deepEqual([...nativeArchived], ['s1']);

  const failed = await proxy.workspace.archiveSession({ sessionId: 'boom' });
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.error.code, 'workspace-archive-failed');
  assert.deepEqual(bridgeCalls, [['archive', 's1']], '原生归档失败时不能落本地登记');

  const unarchived = await proxy.workspace.unarchiveSession({ sessionId: 's1' });
  assert.equal(unarchived.result.ok, true);
  assert.deepEqual(native, [['s1', true], ['s1', false]]);
  assert.deepEqual([...nativeArchived], []);
});

test('Agent 没声明原生归档时，归档照旧只写本地登记', async () => {
  const native = [];
  const bridge = {
    archiveSession: () => envelope({ archivedSessionIds: ['s1'] }),
  };
  const sessionArchive = {
    supported: () => false,
    set: (...args) => { native.push(args); },
  };
  const proxy = createApiProxy({}, () => [], null, null, bridge, null, null, null, new Set(), sessionArchive);
  const archived = await proxy.workspace.archiveSession({ sessionId: 's1' });
  assert.equal(archived.result.ok, true);
  assert.deepEqual(native, []);
});

test('切换 Agent 后，前一 Agent 的异步归档不进入新 Agent 的本机登记或原生集合', async () => {
  let source = 'desktop:a', finish;
  const native = new Set();
  const calls = [];
  const bridge = { archiveSession: ({ sessionId }) => { calls.push(sessionId); return envelope({ sessionId }); } };
  const write = { source: () => source, supported: () => true, set: () => new Promise(resolve => { finish = resolve; }) };
  const proxy = createApiProxy({}, () => [], null, null, bridge, null, null, null, native, write);
  const pending = proxy.workspace.archiveSession({ sessionId: 'shared' });
  source = 'desktop:b'; finish();
  assert.equal((await pending).result.ok, false);
  assert.deepEqual(calls, []);
  assert.deepEqual([...native], []);
});

test('workspace.list 的归档集合 = 本地登记 ∪ Codex 原生那份', async () => {
  const bridge = {
    list: () => envelope({ items: [], archivedSessionIds: ['old-1'] }),
    archiveSession: () => envelope({ archivedSessionIds: ['old-1', 'new-1'] }),
  };
  const nativeArchived = new Set(['native-1']);
  const proxy = createApiProxy({}, () => [], null, null, bridge, null, null, null, nativeArchived);
  const listed = await proxy.workspace.list({});
  assert.deepEqual([...listed.result.value.archivedSessionIds].sort(), ['native-1', 'old-1']);
  // 归档动词的返回体也带同一份并集：App 拿到回执就重排侧栏，不能再回头多拉一次清单。
  const archived = await proxy.workspace.archiveSession({ sessionId: 'new-1' });
  assert.equal(archived.result.ok, true);
  assert.deepEqual([...archived.result.value.archivedSessionIds].sort(), ['native-1', 'new-1', 'old-1']);
});
