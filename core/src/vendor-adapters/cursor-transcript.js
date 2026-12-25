'use strict';

// 2026-12-24：Cursor / Grok Build 共享守护进程落盘的会话记录读取。
// 守护进程把每轮换成人可读 JSONL（role + message.content），这里负责定位文件、
// 解析正文行和按字节偏移增量取新行，供 ACP 适配器回放历史与跟进当前轮次。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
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
  return { role, text: parts.join('\n') };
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
  const offsets = new Map();

  function flush(sessionId, onLine) {
    const file = transcriptFile(sessionId, options);
    if (!file) return;
    let stat;
    try { stat = fsys.statSync(file); } catch { return; }
    const from = offsets.get(sessionId) || 0;
    if (stat.size <= from) return;
    let fd;
    try { fd = fsys.openSync(file, 'r'); } catch { return; }
    try {
      const buffer = Buffer.alloc(stat.size - from);
      fsys.readSync(fd, buffer, 0, buffer.length, from);
      offsets.set(sessionId, stat.size);
      for (const line of buffer.toString('utf8').split('\n')) {
        const parsed = parseTranscriptLine(line);
        if (parsed) onLine(parsed);
      }
    } finally {
      try { fsys.closeSync(fd); } catch { /* 已经关闭 */ }
    }
  }

  function replay(sessionId, onLine) {
    offsets.delete(sessionId);
    flush(sessionId, onLine);
  }

  return { flush, replay };
}

module.exports = { parseTranscriptLine, transcriptFile, createTranscriptReader };
