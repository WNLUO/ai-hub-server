'use strict';

// 2026-12-13：ACP v2 更新归约的本地假体测试。只喂假更新序列，不起服务、不碰设备。
// 2026-12-13：状态按 sessionId 隔离；空整消息 upsert 不再产出空消息项。
// 2026-12-26：idle 收尾要清 lastMessageId，下一轮的无 id 增量不能续到上一轮。

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeV2Update, resetV2EventState, disposeV2EventState } = require('../src/acp-v2-events.js');

test('整消息 upsert：同 id 两次带 content 的更新按 replace 替换', () => {
  resetV2EventState();
  const first = normalizeV2Update({
    sessionUpdate: 'agent_message',
    messageId: 'm1',
    content: [{ type: 'text', text: 'A' }],
  });
  assert.equal(first.length, 1);
  assert.equal(first[0].sessionUpdate, 'agent_message');
  assert.equal(first[0].messageId, 'm1');
  assert.equal(first[0].replace, true);
  assert.deepEqual(first[0].content, [{ type: 'text', text: 'A' }]);

  const second = normalizeV2Update({
    sessionUpdate: 'agent_message',
    messageId: 'm1',
    content: [{ type: 'text', text: 'C' }],
  });
  assert.equal(second[0].replace, true);
  assert.deepEqual(second[0].content, [{ type: 'text', text: 'C' }]);
});

test('整消息三态：省略 content 保留并叠加 chunk，null/[] 清空，字段 null 清除', () => {
  resetV2EventState();
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'A' }], title: 't' });

  const chunk = normalizeV2Update({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'm1',
    content: { type: 'text', text: 'B' },
  });
  assert.deepEqual(chunk[0], {
    sessionUpdate: 'agent_message_chunk',
    messageId: 'm1',
    content: { type: 'text', text: 'B' },
  });

  const kept = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', _meta: { k: 1 } });
  assert.deepEqual(kept[0].content, [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }]);
  assert.deepEqual(kept[0]._meta, { k: 1 });
  assert.equal(kept[0].title, 't');

  const clearedContent = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: null });
  assert.deepEqual(clearedContent[0].content, []);

  const clearedField = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', title: null });
  // 需求变更：没带 content 且没有可合并文本时不再产出空消息项；用带 content 的探针确认字段清除仍生效。
  assert.deepEqual(clearedField, []);
  const fieldProbe = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'P' }] })[0];
  assert.equal('title' in fieldProbe, false);
});

test('消息块补齐 messageId，且不同消息类型同 id 互不串台', () => {
  resetV2EventState();
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm9', content: [] });
  const backfilled = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } });
  assert.equal(backfilled[0].messageId, 'm9');

  normalizeV2Update({ sessionUpdate: 'agent_thought', messageId: 'same', content: [{ type: 'text', text: 'thought' }] });
  const agent = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'same' });
  // 需求变更：空整消息 upsert 输出 []，不会带出别的消息类型的内容；探针确认该消息未被 thought 污染。
  assert.deepEqual(agent, []);
  const agentProbe = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'same', content: [{ type: 'text', text: 'p' }] })[0];
  assert.deepEqual(agentProbe.content, [{ type: 'text', text: 'p' }]);
});

test('tool_call_update 首次即创建，补丁三态合并，不再发 v1 tool_call', () => {
  resetV2EventState();
  const first = normalizeV2Update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'c1',
    name: 'read_file',
    status: 'pending',
    content: [{ type: 'content', content: { type: 'text', text: 'start' } }],
  });
  assert.equal(first.length, 1);
  assert.equal(first[0].sessionUpdate, 'tool_call_update');
  assert.equal(first[0].toolCallId, 'c1');
  assert.equal(first[0].name, 'read_file');
  assert.equal(first[0].status, 'pending');
  assert.equal(first[0].content[0].text, 'start');

  const patched = normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
  assert.equal(patched[0].status, 'completed');
  assert.equal(patched[0].name, 'read_file');
  assert.equal(patched[0].content[0].text, 'start');

  const cleared = normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: null, rawOutput: 'x' });
  assert.equal('name' in cleared[0], false);
  assert.equal(cleared[0].rawOutput, 'x');
  assert.equal(cleared[0].status, 'completed');
  assert.ok([...first, ...patched, ...cleared].every((item) => item.sessionUpdate !== 'tool_call'));
});

test('tool_call_content_chunk 追加到对应 tool call 的 content 并折成 tool_call_update', () => {
  resetV2EventState();
  normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'in_progress' });
  const chunk = normalizeV2Update({
    sessionUpdate: 'tool_call_content_chunk',
    toolCallId: 'c2',
    content: { type: 'content', content: { type: 'text', text: 'more' } },
  });
  assert.equal(chunk[0].sessionUpdate, 'tool_call_update');
  assert.equal(chunk[0].status, 'in_progress');
  assert.equal(chunk[0].content.length, 1);
  assert.equal(chunk[0].content[0].text, 'more');
});

test('state_update 折成 turn_state，idle 的 stopReason/error/background 可驱动收尾', () => {
  resetV2EventState();
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'state_update', state: 'running' })[0], {
    sessionUpdate: 'turn_state',
    state: 'running',
  });
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'state_update', state: 'requires_action' })[0], {
    sessionUpdate: 'turn_state',
    state: 'requires_action',
  });
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'state_update', state: 'unknown' })[0], {
    sessionUpdate: 'turn_state',
    state: 'unknown',
  });

  const idle = normalizeV2Update({
    sessionUpdate: 'state_update',
    state: 'idle',
    stopReason: 'cancelled',
    background: [],
  })[0];
  assert.equal(idle.sessionUpdate, 'turn_state');
  assert.equal(idle.state, 'idle');
  assert.equal(idle.stopReason, 'cancelled');
  assert.deepEqual(idle.background, []);

  const failed = normalizeV2Update({
    sessionUpdate: 'state_update',
    state: 'idle',
    stopReason: 'error',
    error: { message: 'bad' },
  })[0];
  assert.equal(failed.stopReason, 'error');
  assert.deepEqual(failed.error, { message: 'bad' });

  const tagged = normalizeV2Update({
    sessionUpdate: 'state_update',
    state: 'idle',
    stopReason: { stopReason: 'error', error: { code: 1 } },
  })[0];
  assert.equal(tagged.stopReason, 'error');
  assert.deepEqual(tagged.error, { code: 1 });
});

test('usage_update 三态补丁合并后输出 usage_update', () => {
  resetV2EventState();
  const first = normalizeV2Update({
    sessionUpdate: 'usage_update',
    used: { inputTokens: 10 },
    size: { contextWindow: 100 },
  })[0];
  assert.deepEqual(first, {
    sessionUpdate: 'usage_update',
    used: { inputTokens: 10 },
    size: { contextWindow: 100 },
  });

  const replaced = normalizeV2Update({ sessionUpdate: 'usage_update', used: { inputTokens: 25 } })[0];
  assert.deepEqual(replaced.used, { inputTokens: 25 });
  assert.deepEqual(replaced.size, { contextWindow: 100 });

  const cleared = normalizeV2Update({
    sessionUpdate: 'usage_update',
    size: null,
    cost: { amount: 1 },
  })[0];
  assert.equal('size' in cleared, false);
  assert.deepEqual(cleared.cost, { amount: 1 });
  assert.deepEqual(cleared.used, { inputTokens: 25 });
});

test('plan、subagent、config_option 与其它免能力变体原样透传', () => {
  resetV2EventState();
  const plan = { sessionUpdate: 'plan_update', planId: 'p1', type: 'plan', items: [] };
  assert.deepEqual(normalizeV2Update(plan), [plan]);

  const subagent = { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'running' } };
  assert.deepEqual(normalizeV2Update(subagent), [subagent]);

  const config = { sessionUpdate: 'config_option_update', configId: 'mode', groupId: 'g1', type: 'select' };
  const configOut = normalizeV2Update(config)[0];
  assert.equal(configOut.configId, 'mode');
  assert.equal(configOut.groupId, 'g1');

  for (const type of [
    'plan_removed',
    'session_message',
    'session_message_chunk',
    'notice',
    'compaction_update',
    'compaction_summary_chunk',
    'replay_complete',
  ]) {
    const update = { sessionUpdate: type, payload: 1 };
    assert.deepEqual(normalizeV2Update(update), [update], `${type} 应原样透传`);
  }
});

test('terminal_update / terminal_output_chunk 输出为同名 v1 风格更新', () => {
  resetV2EventState();
  const update = { sessionUpdate: 'terminal_update', terminalId: 't1', command: 'ls' };
  const out = normalizeV2Update(update)[0];
  assert.equal(out.sessionUpdate, 'terminal_update');
  assert.equal(out.terminalId, 't1');
  assert.equal(out.command, 'ls');

  const chunk = { sessionUpdate: 'terminal_output_chunk', terminalId: 't1', output: 'aGk=' };
  const chunkOut = normalizeV2Update(chunk)[0];
  assert.equal(chunkOut.sessionUpdate, 'terminal_output_chunk');
  assert.equal(chunkOut.output, 'aGk=');
});

test('未知 sessionUpdate 原样透传并带 unknownV2，非法输入返回空数组', () => {
  resetV2EventState();
  const update = { sessionUpdate: '_future_thing', hello: 1 };
  const out = normalizeV2Update(update)[0];
  assert.equal(out.sessionUpdate, '_future_thing');
  assert.equal(out.hello, 1);
  assert.equal(out.unknownV2, true);
  assert.deepEqual(normalizeV2Update(null), []);
  assert.deepEqual(normalizeV2Update(undefined), []);
});

test('resetV2EventState 清空消息、工具与用量的累积状态', () => {
  resetV2EventState();
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'A' }] });
  normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'pending' });
  normalizeV2Update({ sessionUpdate: 'usage_update', used: { inputTokens: 5 } });

  resetV2EventState();

  const message = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1' });
  // 需求变更：reset 后的空整消息 upsert 输出 []；探针确认旧内容确实被清空。
  assert.deepEqual(message, []);
  const probed = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'P' }] })[0];
  assert.deepEqual(probed.content, [{ type: 'text', text: 'P' }]);
  const tool = normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1' })[0];
  assert.equal('status' in tool, false);
  const usage = normalizeV2Update({ sessionUpdate: 'usage_update' })[0];
  assert.deepEqual(usage, { sessionUpdate: 'usage_update' });
});

test('会话 A/B 交错时状态按 sessionId 隔离，chunk 不带 messageId 也不串台', () => {
  resetV2EventState();
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'A1', content: [{ type: 'text', text: 'A' }] }, 'A');
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'B1', content: [{ type: 'text', text: 'B' }] }, 'B');

  const bChunk = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B2' } }, 'B');
  const aChunk = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A2' } }, 'A');
  assert.equal(bChunk[0].messageId, 'B1');
  assert.equal(aChunk[0].messageId, 'A1');

  const aState = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'A1' }, 'A')[0];
  const bState = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'B1' }, 'B')[0];
  assert.deepEqual(aState.content, [{ type: 'text', text: 'A' }, { type: 'text', text: 'A2' }]);
  assert.deepEqual(bState.content, [{ type: 'text', text: 'B' }, { type: 'text', text: 'B2' }]);
});

test('resetV2EventState(sessionId) 只清指定会话，disposeV2EventState 只移除指定会话', () => {
  resetV2EventState();
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'A' }] }, 'A');
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'B' }] }, 'B');
  normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'pending' }, 'A');
  normalizeV2Update({ sessionUpdate: 'usage_update', used: { inputTokens: 5 } }, 'A');
  normalizeV2Update({ sessionUpdate: 'usage_update', used: { inputTokens: 9 } }, 'B');

  resetV2EventState('A');

  const bMessage = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1' }, 'B')[0];
  assert.deepEqual(bMessage.content, [{ type: 'text', text: 'B' }]);
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'usage_update' }, 'B')[0].used, { inputTokens: 9 });

  const aProbe = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'P' }] }, 'A')[0];
  assert.deepEqual(aProbe.content, [{ type: 'text', text: 'P' }]);
  const aTool = normalizeV2Update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1' }, 'A')[0];
  assert.equal('status' in aTool, false);
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'usage_update' }, 'A')[0], { sessionUpdate: 'usage_update' });

  disposeV2EventState('B');
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'm1' }, 'B'), []);
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'usage_update' }, 'B')[0], { sessionUpdate: 'usage_update' });
});

test('无 content 且无可合并文本的整消息 upsert 不产出消息项', () => {
  resetV2EventState();
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'empty-a', title: 't' }), []);
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'user_message', messageId: 'empty-u' }), []);
  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'agent_thought', messageId: 'empty-t' }), []);

  const chunk = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } });
  assert.equal(chunk[0].messageId, 'empty-a');
  const after = normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'empty-a' })[0];
  assert.deepEqual(after.content, [{ type: 'text', text: 'x' }]);
  assert.equal(after.title, 't');

  assert.deepEqual(normalizeV2Update({ sessionUpdate: 'agent_message' }, 'generated'), []);
  const generatedChunk = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'y' } }, 'generated');
  assert.match(generatedChunk[0].messageId, /^_v2-agent_message-/);
});

test('idle 收尾清 lastMessageId，下一轮不带 id 的增量不再续到上一轮', () => {
  resetV2EventState();
  normalizeV2Update({ sessionUpdate: 'agent_message', messageId: 'turn1', content: [{ type: 'text', text: 'A' }] }, 's1');
  const running = normalizeV2Update({ sessionUpdate: 'state_update', state: 'running' }, 's1');
  assert.equal(running[0].sessionUpdate, 'turn_state');
  const before = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B' } }, 's1');
  assert.equal(before[0].messageId, 'turn1');

  normalizeV2Update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' }, 's1');
  const after = normalizeV2Update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'C' } }, 's1');
  assert.notEqual(after[0].messageId, 'turn1');
  assert.match(after[0].messageId, /^_v2-agent_message-/);
});
