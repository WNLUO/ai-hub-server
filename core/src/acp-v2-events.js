'use strict';

// 2026-12-13：ACP v2 的 session/update 变体归约成桌面适配层已认识的 v1 风格更新。
// 只做按 id 的 upsert 合并与形状翻译；协议协商和 dsh-generation 本身不在这里改。
// 2026-12-13：累积状态按 sessionId 隔离，避免多会话并发时 chunk 补 id 与整消息替换串台。
// 同日补：state_update 的 background 列表另出一条 background_update，让 App 在 idle 轮次被
// 内部收尾后仍能看到仍在跑的终端、工具调用与子 Agent；子 Agent 的 subagent_update 与子会话
// 事件继续按各自 sessionId 原样归一，不编造子 Agent 不存在的能力。
// 2026-12-26：idle 收尾清 lastMessageId，下一轮不带 id 的增量不再挂到上一轮的消息 id。

const WHOLE_MESSAGE_TYPES = new Set(['user_message', 'agent_message', 'agent_thought']);
const CHUNK_TO_WHOLE = {
  user_message_chunk: 'user_message',
  agent_message_chunk: 'agent_message',
  agent_thought_chunk: 'agent_thought',
};
const TERMINAL_TYPES = new Set(['terminal_update', 'terminal_output_chunk']);
const PASS_THROUGH_TYPES = new Set([
  'plan_update',
  'plan_removed',
  'subagent_update',
  'session_message',
  'session_message_chunk',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'replay_complete',
  'config_option_update',
]);

const DEFAULT_SESSION_ID = 'default';

function createSessionState() {
  return {
    messages: new Map(),
    lastMessageId: new Map(),
    toolCalls: new Map(),
    usage: {},
    generatedId: 0,
  };
}

const sessions = new Map();

function stateFor(sessionId) {
  const key = sessionId == null ? DEFAULT_SESSION_ID : String(sessionId);
  let state = sessions.get(key);
  if (!state) {
    state = createSessionState();
    sessions.set(key, state);
  }
  return state;
}

function clearSessionState(state) {
  state.messages.clear();
  state.lastMessageId.clear();
  state.toolCalls.clear();
  state.usage = {};
  state.generatedId = 0;
}

// 消息 id 按类型隔离：v2 允许 user/agent/thought 共用同一个 messageId。
const messageKey = (type, messageId) => `${type}\u0000${String(messageId)}`;

/** 三态补丁：省略不动、null 清除、具体值替换；_meta 按顶层键打补丁。 */
function patchState(state, update, skip) {
  const next = { ...(state || {}) };
  for (const key of Object.keys(update)) {
    if (skip && skip.has(key)) continue;
    const value = update[key];
    if (key === '_meta') {
      if (value === null) {
        delete next._meta;
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const merged = next._meta && typeof next._meta === 'object' && !Array.isArray(next._meta)
          ? { ...next._meta }
          : {};
        for (const [metaKey, metaValue] of Object.entries(value)) {
          if (metaValue === null) delete merged[metaKey];
          else merged[metaKey] = metaValue;
        }
        if (Object.keys(merged).length) next._meta = merged;
        else delete next._meta;
      }
      continue;
    }
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

function normalizeWholeMessage(update, state) {
  const type = update.sessionUpdate;
  const messageId = update.messageId ?? `_v2-${type}-${++state.generatedId}`;
  const key = messageKey(type, messageId);
  const hasContent = Object.prototype.hasOwnProperty.call(update, 'content');
  const next = patchState(state.messages.get(key), update, new Set(['sessionUpdate', 'messageId', 'content']));

  if (hasContent) {
    if (update.content === null || (Array.isArray(update.content) && !update.content.length)) {
      next.content = [];
    } else if (Array.isArray(update.content)) {
      next.content = [...update.content];
    } else {
      next.content = [update.content];
    }
  }
  if (!Array.isArray(next.content)) next.content = [];

  next.messageId = messageId;
  state.messages.set(key, next);
  state.lastMessageId.set(type, messageId);

  // 没带 content，也没有此前 chunk 留下的文本时，不产出空消息项；状态照常记录，
  // 好让后面不带 messageId 的 chunk 仍能补到这个 id。
  if (!hasContent && !next.content.length) return [];
  return [{ sessionUpdate: type, ...next, replace: true, content: [...next.content] }];
}

function normalizeMessageChunk(update, state) {
  const type = update.sessionUpdate;
  const whole = CHUNK_TO_WHOLE[type];
  const messageId = update.messageId ?? state.lastMessageId.get(whole) ?? `_v2-${whole}-${++state.generatedId}`;
  state.lastMessageId.set(whole, messageId);

  const key = messageKey(whole, messageId);
  const stored = state.messages.get(key) || { messageId, content: [] };
  if (!Array.isArray(stored.content)) stored.content = [];
  if (update.content != null) {
    stored.content.push(...(Array.isArray(update.content) ? update.content : [update.content]));
  }
  state.messages.set(key, stored);
  return [{ ...update, messageId }];
}

/** v1 的 tool/result 只认 content 项上的 text；v2 把文本嵌在 content.content 里。 */
function v1ContentItem(item) {
  if (!item || typeof item !== 'object') return item;
  if (item.type === 'content' && typeof item.text !== 'string' && item.content && typeof item.content === 'object') {
    const text = item.content.text ?? item.content.data;
    if (typeof text === 'string') return { ...item, text };
  }
  return item;
}

function toolCallOutput(state) {
  const out = { sessionUpdate: 'tool_call_update', ...state };
  if (Array.isArray(state.content)) out.content = state.content.map(v1ContentItem);
  return out;
}

function normalizeToolCallUpdate(update, state) {
  const toolCallId = String(update.toolCallId ?? update.toolCall?.id ?? `_v2-tool-${++state.generatedId}`);
  const next = patchState(state.toolCalls.get(toolCallId), update, new Set(['sessionUpdate', 'toolCallId']));
  next.toolCallId = toolCallId;
  state.toolCalls.set(toolCallId, next);
  return [toolCallOutput(next)];
}

function normalizeToolContentChunk(update, state) {
  const toolCallId = String(update.toolCallId ?? '');
  const stored = state.toolCalls.get(toolCallId) || { toolCallId };
  const content = Array.isArray(stored.content) ? [...stored.content] : [];
  if (update.content != null) {
    content.push(...(Array.isArray(update.content) ? update.content : [update.content]));
  }
  stored.content = content;
  state.toolCalls.set(toolCallId, stored);
  return [toolCallOutput(stored)];
}

function normalizeStateUpdate(update, state) {
  const out = { sessionUpdate: 'turn_state', state: update.state ?? 'unknown' };
  const raw = update.stopReason;
  if (raw && typeof raw === 'object') {
    const { stopReason, ...rest } = raw;
    if (stopReason != null) out.stopReason = stopReason;
    for (const [key, value] of Object.entries(rest)) {
      if (key !== 'sessionUpdate' && key !== 'state') out[key] = value;
    }
  } else if (raw != null) {
    out.stopReason = raw;
  }
  if (update.error != null) out.error = update.error;
  if (update.background != null) out.background = update.background;
  // 一轮结束就丢掉“上一轮最后一条消息”的指针：下一轮不带 messageId 的增量必须新起一条，
  // 不能再续到上一轮的 id 上（整条消息的 replace 会因此覆盖旧回复）。
  if (update.state === 'idle' && state) state.lastMessageId.clear();
  // idle 的 turn_state 会被上层消费掉不转发；后台工作另出一条同形状的更新给 App。
  // 空数组也要发，让 App 能清掉上一轮的后台列表；非数组按协议不认，不产出事件。
  if (Array.isArray(update.background)) {
    return [out, { sessionUpdate: 'background_update', background: [...update.background] }];
  }
  return [out];
}

function normalizeUsageUpdate(update, state) {
  state.usage = patchState(state.usage, update, new Set(['sessionUpdate']));
  return [{ sessionUpdate: 'usage_update', ...state.usage }];
}

function normalizeV2Update(update, sessionId) {
  if (!update || typeof update !== 'object') return [];
  const state = stateFor(sessionId);
  const type = update.sessionUpdate;

  if (WHOLE_MESSAGE_TYPES.has(type)) return normalizeWholeMessage(update, state);
  if (CHUNK_TO_WHOLE[type]) return normalizeMessageChunk(update, state);
  if (type === 'tool_call_update') return normalizeToolCallUpdate(update, state);
  if (type === 'tool_call_content_chunk') return normalizeToolContentChunk(update, state);
  if (type === 'state_update') return normalizeStateUpdate(update, state);
  if (type === 'usage_update') return normalizeUsageUpdate(update, state);
  if (TERMINAL_TYPES.has(type)) return [{ ...update, sessionUpdate: type }];
  if (PASS_THROUGH_TYPES.has(type)) return [{ ...update }];
  return [{ ...update, unknownV2: true }];
}

function resetV2EventState(sessionId) {
  if (sessionId == null) {
    for (const state of sessions.values()) clearSessionState(state);
    return;
  }
  const state = sessions.get(String(sessionId));
  if (state) clearSessionState(state);
}

function disposeV2EventState(sessionId) {
  if (sessionId == null) {
    sessions.clear();
    return;
  }
  sessions.delete(String(sessionId));
}

module.exports = { normalizeV2Update, resetV2EventState, disposeV2EventState };
