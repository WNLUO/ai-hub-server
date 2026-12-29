'use strict';

// 投递回查单独标明完整日志、缺文件和受限日志，普通历史仍可展示可读行。
// 2026-12-12：桌面端会话历史的本机落盘。一条事件一行 JSONL，文件名只由 sessionId
// 的哈希决定，绝不让 sessionId 参与路径拼接；事件原样保存，不改 data 的层级。
// 2026-12-26：默认不再裁剪历史（maxEvents 只留给测试/受限场景）；append 不再每条
// 整文件回读；新增跨重启的 seq 水位（不落盘的实时帧也占号，重启后不能撞号）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const INDEX_FILE = 'index.json';
const SEQ_FILE = 'seq.json';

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

function createHistoryStore({ dir, maxEvents = null } = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir 必须是目录路径');
  fs.mkdirSync(dir, { recursive: true });

  const limit = Number.isFinite(maxEvents) && maxEvents > 0 ? Math.floor(maxEvents) : null;
  const indexFile = path.join(dir, INDEX_FILE);
  const seqFile = path.join(dir, SEQ_FILE);
  const counts = new Map();
  let seqHigh = null;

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

  /** 不落盘帧（标题、审批、压缩等）也要占一个全局序号，重启后从这里接着往下数。 */
  function maxSeq() {
    if (seqHigh !== null) return seqHigh;
    try {
      const raw = JSON.parse(fs.readFileSync(seqFile, 'utf8'));
      const value = Number(raw && raw.seq);
      seqHigh = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    } catch {
      seqHigh = 0;
    }
    return seqHigh;
  }

  function bumpSeq(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return;
    if (number <= maxSeq()) return;
    seqHigh = Math.floor(number);
    atomicWrite(seqFile, JSON.stringify({ seq: seqHigh }));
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

  // 只在 ACP 确认新建时落源头标记。旧读者忽略这行，旧版本裁剪日志时会连同它一起移除。
  const originLine = sessionId => JSON.stringify({ type: 'delivery-origin-v1', sessionId });
  function markDeliveryOrigin(sessionId) {
    if (limit) return;
    try { fs.writeFileSync(fileOf(sessionId), originLine(sessionId) + '\n', { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }

  function parseFile(file, evidence) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (evidence) evidence.missing = true;
        return [];
      }
      throw error;
    }
    const events = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const value = JSON.parse(trimmed);
        if (evidence && value?.type === 'delivery-origin-v1' && value.sessionId === evidence.sessionId
          && !events.length && !evidence.origin && evidence.complete) evidence.origin = true;
        else if (isEvent(value)) {
          if (evidence && (!Number.isSafeInteger(value.seq) || value.seq < 0 || typeof value.type !== 'string'
            || (events.length && value.seq <= events.at(-1).seq))) evidence.complete = false;
          events.push(value);
        }
        else if (evidence) evidence.complete = false;
      } catch {
        if (evidence) evidence.complete = false;
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    return events;
  }

  function append(sessionId, event) {
    const key = encodeSessionFile(sessionId);
    const file = path.join(dir, key);
    let count = counts.get(key);
    if (count === undefined) {
      try { count = fs.existsSync(file) ? parseFile(file).length : 0; } catch { count = 0; }
    }
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
    saveIndex(sessionId, key);
    count += 1;
    if (limit && count > limit) {
      const kept = parseFile(file).slice(-limit);
      count = kept.length;
      atomicWrite(file, `${kept.map((item) => JSON.stringify(item)).join('\n')}\n`);
    }
    counts.set(key, count);
    return event;
  }

  function read(sessionId, { maxMessages = 50, beforeSeq, deliveryProbe } = {}) {
    const evidence = deliveryProbe ? { sessionId, complete: limit === null, missing: false, origin: false } : null;
    const events = parseFile(fileOf(sessionId), evidence);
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
      ...(evidence ? { deliveryLog: evidence.complete && !evidence.missing ? 'complete' : 'incomplete',
        deliveryOrigin: evidence.origin } : {}),
    };
  }

  /** v2 整消息替换：原地改写同一 seq，避免多落一条事件把助手气泡变成两条。 */
  function replace(sessionId, seq, event) {
    const evidence = { sessionId, complete: limit === null, origin: false };
    const events = parseFile(fileOf(sessionId), evidence);
    let found = false;
    const next = events.map((item) => {
      if (item.seq !== seq) return item;
      found = true;
      return { ...event, seq, time: event && event.time ? event.time : item.time };
    });
    if (!found) return false;
    const lines = next.map(item => JSON.stringify(item));
    if (evidence.origin && evidence.complete) lines.unshift(originLine(sessionId));
    if (!limit && !evidence.complete) lines.unshift(JSON.stringify({ type: 'delivery-gap-v1' }));
    atomicWrite(fileOf(sessionId), lines.join('\n') + '\n');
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
    counts.delete(key);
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

  return { append, read, replace, clear, list, close, maxSeq, bumpSeq, markDeliveryOrigin };
}

module.exports = { createHistoryStore, encodeSessionFile };
