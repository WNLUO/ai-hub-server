'use strict';

// 2026-12-24：Cursor / Grok Build 共享守护进程落盘的会话记录读取。
// 守护进程把每轮换成人可读 JSONL（role + message.content），这里负责定位文件、
// 解析正文行和按字节偏移增量取新行，供 ACP 适配器回放历史与跟进当前轮次。
// 2026-12-26：补完整行缓冲（半行 / UTF-8 跨块不丢）、文件缩短或换代重置、按内容推导
// 稳定消息 id（重放可去重），并去掉 Grok 真实记录里包着用户正文的 <user_query> 外壳。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Grok 把用户输入包成 <user_query>…</user_query>；展示时剥掉外壳，解析失败就原样保留。 */
function cleanUserText(value) {
  const match = /^\s*<user_query>\s*([\s\S]*?)\s*<\/user_query>\s*$/.exec(value);
  return match ? match[1].trim() : value;
}

function parseTranscriptLine(line) {
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  if (!row || typeof row !== 'object') return null;
  const role = text(row.role);
  const content = row.message && Array.isArray(row.message.content) ? row.message.content : [];
  const parts = content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string' && item.text)
    .map((item) => item.text);
  if (!parts.length || (role !== 'user' && role !== 'assistant')) return null;
  const joined = parts.join('\n');
  return { role, text: role === 'user' ? cleanUserText(joined) : joined };
}

function transcriptFile(sessionId, {
  fs: fsys = fs,
  homeDir = os.homedir(),
  pathModule = path,
  transcriptDirs = null,
} = {}) {
  if (!sessionId) return '';
  const dirs = Array.isArray(transcriptDirs) ? transcriptDirs : [
    pathModule.join(homeDir, '.grok', 'agent-host', 'projects'),
    pathModule.join(homeDir, '.cursor-agents', 'projects'),
    pathModule.join(homeDir, '.cursor', 'agent-host', 'projects'),
  ];
  const candidates = [];
  for (const dir of dirs) {
    candidates.push(pathModule.join(dir, sessionId, `${sessionId}.jsonl`));
    try {
      for (const workspace of fsys.readdirSync(dir)) {
        candidates.push(pathModule.join(dir, workspace, 'agent-transcripts', sessionId, `${sessionId}.jsonl`));
      }
    } catch { /* 目录还没有会话记录 */ }
  }
  return candidates.find((file) => {
    try { return fsys.existsSync(file); } catch { return false; }
  }) || '';
}

function createTranscriptReader(options = {}) {
  const { fs: fsys = fs } = options;
  const states = new Map();

  function stateOf(sessionId) {
    let state = states.get(sessionId);
    if (!state) {
      state = { readPos: 0, pending: Buffer.alloc(0), occurrences: new Map(), ino: null };
      states.set(sessionId, state);
    }
    return state;
  }

  /** 同一会话里同内容的消息按出现次序编号：重放和现场增量拿到的是同一批 id。 */
  function messageIdOf(state, role, value) {
    const key = `${role}\u0000${value}`;
    const ordinal = (state.occurrences.get(key) || 0) + 1;
    state.occurrences.set(key, ordinal);
    const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 20);
    return `cursor-${digest}-${ordinal}`;
  }

  function resetState(state) {
    state.readPos = 0;
    state.pending = Buffer.alloc(0);
    state.occurrences.clear();
    state.ino = null;
  }

  function consumeLines(state, onLine) {
    let start = 0;
    for (;;) {
      const newline = state.pending.indexOf(0x0a, start);
      if (newline < 0) break;
      let end = newline;
      if (end > start && state.pending[end - 1] === 0x0d) end -= 1;
      const line = state.pending.subarray(start, end).toString('utf8');
      start = newline + 1;
      const parsed = parseTranscriptLine(line);
      if (!parsed) continue;
      onLine(parsed, { messageId: messageIdOf(state, parsed.role, parsed.text) });
    }
    if (start > 0) state.pending = state.pending.subarray(start);
  }

  function flush(sessionId, onLine, hooks = {}) {
    const file = transcriptFile(sessionId, options);
    if (!file) return false;
    let stat;
    try { stat = fsys.statSync(file); } catch { return false; }
    const state = stateOf(sessionId);
    const ino = Number.isFinite(stat.ino) && stat.ino > 0 ? stat.ino : null;
    // 文件变短或被原子替换：从头重读，消息 id 仍由内容推导，重放不会变成两条。
    if (stat.size < state.readPos || (ino && state.ino && ino !== state.ino)) {
      const wasStarted = state.readPos > 0 || state.pending.length > 0;
      resetState(state);
      if (wasStarted && typeof hooks.onReset === 'function') hooks.onReset();
    }
    if (ino) state.ino = ino;
    if (stat.size <= state.readPos) return false;

    let fd;
    try { fd = fsys.openSync(file, 'r'); } catch { return false; }
    try {
      let pos = state.readPos;
      const chunkSize = 1024 * 1024;
      while (pos < stat.size) {
        const size = Math.min(chunkSize, stat.size - pos);
        const buffer = Buffer.alloc(size);
        const read = fsys.readSync(fd, buffer, 0, size, pos);
        if (read <= 0) break;
        pos += read;
        const chunk = buffer.subarray(0, read);
        state.pending = state.pending.length ? Buffer.concat([state.pending, chunk]) : chunk;
        consumeLines(state, onLine);
      }
      state.readPos = pos;
    } finally {
      try { fsys.closeSync(fd); } catch { /* 已经关闭 */ }
    }
    return true;
  }

  function replay(sessionId, onLine) {
    states.delete(sessionId);
    return flush(sessionId, onLine);
  }

  function forget(sessionId) {
    states.delete(sessionId);
  }

  return { flush, replay, forget };
}

module.exports = { parseTranscriptLine, transcriptFile, createTranscriptReader };
