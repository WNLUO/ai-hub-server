'use strict';

// 2026-12-12：桌面端会话历史的本机落盘。一条事件一行 JSONL，文件名只由 sessionId
// 的哈希决定，绝不让 sessionId 参与路径拼接；事件原样保存，不改 data 的层级。
// 会话总数有上限，超出后保留最新的 maxEvents 条；坏行在读取时跳过。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const INDEX_FILE = 'index.json';

/**
 * sessionId 到文件名的唯一映射：只取 sha256，固定长度、只含十六进制字符，
 * 因此不可能带出目录，也不受 sessionId 长度影响。
 */
function encodeSessionFile(sessionId) {
  const digest = crypto.createHash('sha256').update(String(sessionId)).digest('hex');
  return `${digest}.jsonl`;
}

function isEvent(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && typeof value.seq === 'number' && Number.isFinite(value.seq);
}

function createHistoryStore({ dir, maxEvents = 5000 } = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir 必须是目录路径');
  fs.mkdirSync(dir, { recursive: true });

  const limit = Number.isFinite(maxEvents) && maxEvents > 0 ? Math.floor(maxEvents) : 5000;
  const indexFile = path.join(dir, INDEX_FILE);

  function readIndex() {
    try {
      const value = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }

  function atomicWrite(file, text) {
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  }

  function saveIndex(sessionId, key) {
    const id = String(sessionId);
    const index = readIndex();
    if (index[key] === id) return;
    index[key] = id;
    atomicWrite(indexFile, JSON.stringify(index));
  }

  function fileOf(sessionId) {
    return path.join(dir, encodeSessionFile(sessionId));
  }

  function parseFile(file) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const events = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const value = JSON.parse(trimmed);
        if (isEvent(value)) events.push(value);
      } catch {
        // 坏行跳过，不影响后面的事件
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    return events;
  }

  function append(sessionId, event) {
    const key = encodeSessionFile(sessionId);
    const file = path.join(dir, key);
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
    saveIndex(sessionId, key);

    const events = parseFile(file);
    if (events.length > limit) {
      const kept = events.slice(-limit).map((item) => JSON.stringify(item)).join('\n');
      atomicWrite(file, `${kept}\n`);
    }
    return event;
  }

  function read(sessionId, { maxMessages = 50, beforeSeq } = {}) {
    const events = parseFile(fileOf(sessionId));
    const size = Number.isFinite(maxMessages) && maxMessages > 0 ? Math.floor(maxMessages) : 50;
    let candidates = events;
    if (beforeSeq !== undefined && beforeSeq !== null && Number.isFinite(Number(beforeSeq))) {
      const cut = Number(beforeSeq);
      candidates = events.filter((item) => item.seq < cut);
    }
    const window = candidates.slice(-size);
    return {
      ok: true,
      sessionId,
      events: window,
      hasMore: candidates.length > window.length,
    };
  }

  /** v2 整消息替换：原地改写同一 seq，避免多落一条事件把助手气泡变成两条。 */
  function replace(sessionId, seq, event) {
    const events = parseFile(fileOf(sessionId));
    let found = false;
    const next = events.map((item) => {
      if (item.seq !== seq) return item;
      found = true;
      return { ...event, seq, time: event && event.time ? event.time : item.time };
    });
    if (!found) return false;
    atomicWrite(fileOf(sessionId), `${next.map((item) => JSON.stringify(item)).join('\n')}\n`);
    return true;
  }

  function clear(sessionId) {
    const key = encodeSessionFile(sessionId);
    const file = path.join(dir, key);
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const index = readIndex();
    if (Object.prototype.hasOwnProperty.call(index, key)) {
      delete index[key];
      atomicWrite(indexFile, JSON.stringify(index));
    }
  }

  function list() {
    const index = readIndex();
    return Object.values(index).filter((value) => typeof value === 'string');
  }

  function close() {
    // 全程同步写盘，没有持有文件描述符或定时器
  }

  return { append, read, replace, clear, list, close };
}

module.exports = { createHistoryStore, encodeSessionFile };
