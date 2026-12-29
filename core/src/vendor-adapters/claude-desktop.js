'use strict';

// 2026-12-29：登记根目录消失时严格清单报不可读，可读的空目录才确认空。
// 2026-12-29：移动清单严格读取本机会话登记；候选助手发现继续使用尽力读取。
// 2026-12-24：Claude 桌面端 / Claude Code 本机共享会话适配器。
// Claude 的 Code 标签页与命令行会话共用 ~/.claude/sessions/<pid>.json 发现的
// 本机收件箱套接字；我们作为同机 peer 按原生跨会话消息协议投递文本，并从会话
// 落盘的 JSONL 记录读取历史与跟进回复。
// 2026-12-26：对外只讲 ACP v2（会话列表 / 恢复 / prompt / state_update / 整条消息）。
// 旧版 v1 的能力声明形状对不上 AcpClient 的门控，整条消息也不会被 v1 归约消费；
// 现在 v2 是唯一通道。收件箱投递按 JSON 里的 peerToken 鉴权，并等对方回执。
// 通道只收纯文本：图片等非文本块明确报错，不静默丢。轮次以 transcript 的
// turn_duration 收尾，未带该标记的旧记录退回安静窗口；会话加载后常驻跟进。
// 2026-12-26：每轮开始重置 turn_duration 标记，避免上一轮影响下一轮的静默收尾。

const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NAME = 'claude-desktop-vendor-adapter';
const VERSION = '0.2.0';
const DEFAULT_POLL_MS = 500;
const DEFAULT_QUIET_MS = 3000;
const DEFAULT_TURN_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_RECEIPT_TIMEOUT_MS = 1500;
const DEFAULT_CONNECT_TIMEOUT_MS = 8000;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 从 .key 文件里取 peerToken。新版写的是 JSON（peerToken/procStart/pidDomain），旧版是裸文本。 */
function tokenFromKey(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (!value.startsWith('{')) return value;
  try {
    const row = JSON.parse(value);
    if (isObject(row)) {
      for (const key of ['peerToken', 'token']) {
        if (typeof row[key] === 'string' && row[key].trim()) return row[key].trim();
      }
    }
  } catch {
    // 坏 JSON 不能当令牌发出去。
  }
  return '';
}

function readPeerToken(session, {
  fs: fsys = fs,
  cryptoModule = require('node:crypto'),
  sessionsDir = path.join(os.homedir(), '.claude', 'sessions'),
} = {}) {
  const socketPath = text(session?.messagingSocketPath);
  if (!socketPath) return '';
  const candidates = [path.resolve(socketPath)];
  try { candidates.push(path.resolve(fsys.realpathSync(socketPath))); } catch { /* 用原路径 */ }
  for (const candidate of candidates) {
    const hash = cryptoModule.createHash('sha256').update(candidate).digest('hex');
    const file = path.join(sessionsDir, `${session.pid}.${hash}.key`);
    try {
      const token = tokenFromKey(fsys.readFileSync(file, 'utf8'));
      if (token) return token;
    } catch { /* 换另一个路径形式 */ }
  }
  return '';
}

function discoverClaudeSessions({
  fs: fsys = fs,
  pathModule = path,
  homeDir = os.homedir(),
  strict = false,
  pidAlive = (pid) => {
    try { process.kill(Number(pid), 0); return true; } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  },
} = {}) {
  const sessionsDir = pathModule.join(homeDir, '.claude', 'sessions');
  let names = [];
  try { names = fsys.readdirSync(sessionsDir); } catch (error) {
    if (strict) throw error;
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let row;
    try { row = JSON.parse(fsys.readFileSync(pathModule.join(sessionsDir, name), 'utf8')); } catch (error) {
      if (strict && /^\d+\.json$/.test(name)) throw error;
      continue;
    }
    const socketPath = text(row?.messagingSocketPath);
    const sessionId = text(row?.sessionId);
    const pid = Number(row?.pid);
    if (!sessionId || !Number.isInteger(pid) || pid <= 0) {
      if (strict && /^\d+\.json$/.test(name)) throw new Error('Claude 会话登记缺少身份');
      continue;
    }
    if (!socketPath) continue;
    let alive = false;
    try { alive = pidAlive(pid) === true; } catch (error) { if (strict) throw error; }
    if (!alive) continue;
    out.push({
      pid,
      sessionId,
      title: text(row.name) || text(row.title),
      cwd: text(row.cwd),
      status: text(row.status) || 'idle',
      messagingSocketPath: socketPath,
    });
  }
  return out;
}

function peerMessage(sessionId, content, { fromName = 'dsh-desktop', fromMode = 'prompting', fromSocket = 'uds:/tmp/cc-socks/dsh-bridge.sock' } = {}) {
  const tag = `<cross-session-message from="${fromSocket}" from-session="dsh-desktop" from-name="${fromName}" from-mode="${fromMode}">\n${content}\n</cross-session-message>`;
  return {
    msg_id: `dsh-${randomUUID()}`,
    ts: new Date().toISOString(),
    type: 'user',
    message: { role: 'user', content: tag },
    priority: 'next',
    from: fromSocket,
  };
}

/** Claude 自己的消息不带这个标签；带它的是本适配器投进去的，App 那边已有本地回显。 */
function isCrossSessionMessage(value) {
  return /<cross-session-message\b/.test(String(value || ''));
}

/**
 * 往收件箱套接字投递一条消息。
 *
 * 新版 Claude 会在同一连接上回 `{type:'control', action:'peer_message_status',
 * orig_msg_id, status}`；收到 delivered/held 才算成功。鉴权失败或会话退出会直接关连接，
 * 这时必须报错，不能再按旧逻辑当成功。旧版本不回执但连接一直开着，等待一个回执窗口后
 * 按「已交给会话、未确认」返回，后续由 transcript 跟进兜底。
 */
function sendPeerMessage(session, content, {
  fs: fsys = fs,
  cryptoModule = require('node:crypto'),
  netConnect = net.connect,
  fromName,
  fromMode,
  sessionsDir = path.join(os.homedir(), '.claude', 'sessions'),
  receiptTimeoutMs = DEFAULT_RECEIPT_TIMEOUT_MS,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    const token = readPeerToken(session, { fs: fsys, cryptoModule, sessionsDir });
    const frame = peerMessage(session.sessionId, content, { fromName, fromMode });
    let client;
    try {
      client = netConnect(session.messagingSocketPath);
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let connected = false;
    let buffer = '';
    let connectTimer = null;
    let receiptTimer = null;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(receiptTimer);
      try { if (typeof client.end === 'function') client.end(); } catch { /* 已断开 */ }
      callback(value);
    };
    const accepted = (extra) => settle(resolve, { msgId: frame.msg_id, ...extra });
    const failed = (error) => settle(reject, error instanceof Error ? error : new Error(String(error)));

    connectTimer = setTimeout(() => failed(new Error('连接 Claude 会话超时')), connectTimeoutMs);
    if (typeof client.setEncoding === 'function') client.setEncoding('utf8');
    client.on('data', (chunk) => {
      buffer += String(chunk == null ? '' : chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (!isObject(message) || message.type !== 'control' || message.action !== 'peer_message_status') continue;
        if (message.orig_msg_id !== frame.msg_id) continue;
        const status = text(message.status);
        if (status === 'delivered' || status === 'held') {
          accepted({ acknowledged: true, status });
          return;
        }
        if (status) failed(new Error(`Claude 会话拒收了这条消息（${status}）`));
      }
    });
    client.on('error', (error) => failed(error));
    client.on('close', () => {
      if (!settled) failed(new Error('Claude 会话连接已关闭，消息未确认送达'));
    });
    client.on('connect', () => {
      connected = true;
      clearTimeout(connectTimer);
      try {
        if (token) client.write(`${JSON.stringify({ type: 'auth', token })}\n`);
        client.write(`${JSON.stringify(frame)}\n`);
      } catch (error) {
        failed(error);
        return;
      }
      if (settled) return;
      receiptTimer = setTimeout(() => {
        if (connected) accepted({ acknowledged: false });
      }, receiptTimeoutMs);
    });
  });
}

/**
 * 解析一行 Claude transcript。除了 user/assistant 正文，也认新版每轮结束的
 * system/turn_duration（只在本地记录里出现，不是给模型的提示词）。
 */
function parseClaudeTranscriptLine(lineOrRow) {
  let row = lineOrRow;
  if (typeof lineOrRow === 'string') {
    try { row = JSON.parse(lineOrRow); } catch { return null; }
  }
  if (!isObject(row)) return null;
  if (row.type === 'system') return row.subtype === 'turn_duration' ? { turnEnd: true } : null;
  if (row.type !== 'user' && row.type !== 'assistant') return null;
  if (row.isMeta === true || row.isVisibleInTranscriptOnly === true) return null;
  const message = isObject(row.message) ? row.message : {};
  const content = message.content;
  const parts = (Array.isArray(content) ? content : (typeof content === 'string' ? [{ type: 'text', text: content }] : []))
    .filter((item) => isObject(item) && item.type === 'text' && typeof item.text === 'string' && item.text)
    .map((item) => item.text);
  if (!parts.length) return null;
  return {
    role: row.type,
    text: parts.join('\n'),
    messageId: text(message.id) || text(row.uuid),
    uuid: text(row.uuid),
    stopReason: text(message.stop_reason),
  };
}

function transcriptPath(session, { fs: fsys = fs, pathModule = path, homeDir = os.homedir() } = {}) {
  if (!session?.sessionId || !session?.cwd) return '';
  const encoded = String(session.cwd).replace(/[^a-zA-Z0-9]/g, '-');
  return pathModule.join(homeDir, '.claude', 'projects', encoded, `${session.sessionId}.jsonl`);
}

function readBytes(fsys, file, start, length) {
  const fd = fsys.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const count = fsys.readSync(fd, buffer, offset, length - offset, start + offset);
      if (!count) break;
      offset += count;
    }
    return buffer.subarray(0, offset);
  } finally {
    try { fsys.closeSync(fd); } catch { /* 已关闭 */ }
  }
}

function createClaudeDesktopAdapter({
  homeDir = os.homedir(),
  fs: fsys = fs,
  pathModule = path,
  cryptoModule = require('node:crypto'),
  netConnect = net.connect,
  discover = discoverClaudeSessions,
  send = sendPeerMessage,
  pollMs = DEFAULT_POLL_MS,
  quietMs = DEFAULT_QUIET_MS,
  turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  receiptTimeoutMs = DEFAULT_RECEIPT_TIMEOUT_MS,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;

  let closed = false;
  let acpSeq = 0;
  const pendingAcp = new Map();
  const watchers = new Map();

  function write(message) {
    child.stdout.write(`${JSON.stringify(message)}\n`);
  }

  function reply(id, result, error) {
    write({ jsonrpc: '2.0', id, ...(error ? { error } : { result: result == null ? null : result }) });
  }

  function emitUpdate(sessionId, update) {
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  function sendAcpRequest(method, params) {
    const id = `r${++acpSeq}`;
    const promise = new Promise((resolve, reject) => pendingAcp.set(id, { resolve, reject }));
    write({ jsonrpc: '2.0', id, method, params });
    return { id, promise };
  }

  function discovered(strict = false) {
    try {
      const rows = discover({ fs: fsys, pathModule, homeDir, strict });
      if (strict && (!Array.isArray(rows) || rows.some(row => !text(row?.sessionId)))) throw new Error('会话身份缺失');
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  }

  function sessionById(sessionId) {
    return discovered().find((session) => session && session.sessionId === sessionId) || null;
  }

  function stopWatcher(sessionId) {
    const watcher = watchers.get(sessionId);
    if (!watcher) return;
    if (watcher.timer) clearInterval(watcher.timer);
    watchers.delete(sessionId);
  }

  function finishTurn(watcher, reason, errorText) {
    for (const id of watcher.dirty) {
      const prev = watcher.assistant.get(id);
      if (!prev || !prev.text) continue;
      emitUpdate(watcher.sessionId, {
        sessionUpdate: 'agent_message',
        messageId: id,
        content: [{ type: 'text', text: prev.text }],
      });
    }
    watcher.dirty.clear();
    if (watcher.active) {
      watcher.active = null;
      emitUpdate(watcher.sessionId, {
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason: reason,
        ...(errorText ? { error: { message: errorText } } : {}),
      });
    }
    watcher.sawAssistant = false;
  }

  function handleRow(watcher, row, replay, silent) {
    if (row.turnEnd) {
      watcher.hasTurnDuration = true;
      if (!replay && !silent) finishTurn(watcher, 'end_turn');
      return;
    }
    if (row.role === 'user') {
      if (isCrossSessionMessage(row.text)) return;
      if (!silent) {
        emitUpdate(watcher.sessionId, {
          sessionUpdate: 'user_message',
          messageId: row.messageId || row.uuid || `user-${randomUUID()}`,
          content: [{ type: 'text', text: row.text }],
        });
      }
      return;
    }
    if (row.role !== 'assistant') return;
    const id = row.messageId || row.uuid || `assistant-${randomUUID()}`;
    const previous = watcher.assistant.get(id) || { text: '', emitted: 0 };
    const nextText = previous.text && !previous.text.endsWith('\n') ? `${previous.text}\n${row.text}` : `${previous.text}${row.text}`;
    if (replay) {
      watcher.assistant.set(id, { text: nextText, emitted: nextText.length });
      if (!silent) {
        emitUpdate(watcher.sessionId, {
          sessionUpdate: 'agent_message',
          messageId: id,
          content: [{ type: 'text', text: nextText }],
        });
      }
      return;
    }
    if (silent) {
      watcher.assistant.set(id, { text: nextText, emitted: nextText.length });
      return;
    }
    const delta = nextText.slice(previous.emitted);
    watcher.assistant.set(id, { text: nextText, emitted: nextText.length });
    if (delta) {
      watcher.sawAssistant = true;
      watcher.dirty.add(id);
      emitUpdate(watcher.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId: id,
        content: [{ type: 'text', text: delta }],
      });
    }
  }

  function readTranscript(watcher, { replay = false, silent = false } = {}) {
    const file = transcriptPath(watcher.session, { fs: fsys, pathModule, homeDir });
    if (!file) return false;
    let stat;
    try { stat = fsys.statSync(file); } catch { return false; }
    const size = Number(stat.size);
    if (!Number.isFinite(size)) return false;
    if (size < watcher.offset) {
      watcher.offset = 0;
      watcher.pending = Buffer.alloc(0);
      watcher.assistant.clear();
      watcher.dirty.clear();
      watcher.hasTurnDuration = false;
    }
    if (size === watcher.offset) return false;
    let chunk;
    try { chunk = readBytes(fsys, file, watcher.offset, size - watcher.offset); } catch { return false; }
    watcher.offset = size;
    const combined = Buffer.concat([watcher.pending, chunk]);
    let start = 0;
    let changed = false;
    for (;;) {
      const at = combined.indexOf(0x0a, start);
      if (at < 0) break;
      const line = combined.subarray(start, at).toString('utf8').trim();
      start = at + 1;
      if (!line) continue;
      let row;
      try { row = parseClaudeTranscriptLine(JSON.parse(line)); } catch { continue; }
      if (!row) continue;
      handleRow(watcher, row, replay, silent);
      changed = true;
    }
    watcher.pending = Buffer.from(combined.subarray(start));
    if (changed && !replay && !silent) watcher.lastGrowthAt = Date.now();
    return changed;
  }

  function ensureWatcher(session, { replay = false } = {}) {
    const sessionId = session.sessionId;
    let watcher = watchers.get(sessionId);
    if (watcher) {
      watcher.session = session;
      return watcher;
    }
    watcher = {
      sessionId,
      session,
      offset: 0,
      pending: Buffer.alloc(0),
      assistant: new Map(),
      dirty: new Set(),
      active: null,
      timer: null,
      hasTurnDuration: false,
      sawAssistant: false,
      lastGrowthAt: Date.now(),
    };
    watchers.set(sessionId, watcher);
    if (replay) {
      readTranscript(watcher, { replay: true });
    } else {
      // 没有走 resume 就直接 prompt：只把当前文件读完，不把旧历史当成本轮的增量。
      readTranscript(watcher, { replay: true, silent: true });
    }
    watcher.timer = setInterval(() => {
      try { pollWatcher(watcher); } catch { /* 单次读盘失败不拖垮适配器 */ }
    }, pollMs);
    if (typeof watcher.timer.unref === 'function') watcher.timer.unref();
    return watcher;
  }

  function pollWatcher(watcher) {
    readTranscript(watcher, { replay: false });
    if (!watcher.active) return;
    const now = Date.now();
    if (!watcher.hasTurnDuration && watcher.sawAssistant && now - watcher.lastGrowthAt > quietMs) {
      finishTurn(watcher, 'end_turn');
      return;
    }
    if (now - watcher.lastGrowthAt > turnTimeoutMs) {
      finishTurn(watcher, 'error', '等待 Claude 桌面端回复超时');
    }
  }

  function startTurn(watcher) {
    watcher.active = { startedAt: Date.now() };
    watcher.hasTurnDuration = false;
    watcher.sawAssistant = false;
    watcher.lastGrowthAt = Date.now();
    watcher.dirty.clear();
  }

  function cancelTurn(sessionId) {
    const watcher = watchers.get(sessionId);
    if (!watcher || !watcher.active) return;
    watcher.active = null;
    emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' });
    watcher.sawAssistant = false;
  }

  function handleMessage(message) {
    if (!isObject(message)) return;
    if (message.id !== undefined && message.method === undefined) {
      const entry = pendingAcp.get(String(message.id));
      if (entry) {
        pendingAcp.delete(String(message.id));
        if (message.error) entry.reject(new Error(message.error.message || 'ACP 请求失败'));
        else entry.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== 'string') return;
    const params = isObject(message.params) ? message.params : {};
    const respond = (result, error) => message.id !== undefined ? reply(message.id, result, error) : undefined;
    const method = message.method;

    if (method === 'session/cancel') {
      cancelTurn(text(params.sessionId));
      return;
    }
    if (method === 'initialize') {
      if (Number(params.protocolVersion) !== 2) {
        respond(undefined, { code: -32000, message: 'Claude 桌面端适配器只支持 ACP v2' });
        return;
      }
      respond({
        protocolVersion: 2,
        info: { name: NAME, version: VERSION },
        capabilities: {
          session: { list: true, resume: true, prompt: true, close: true, new: false, cancel: false },
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
      });
      return;
    }
    if (method === 'session/list') {
      try {
        respond({ sessions: discovered(true).map(session => ({
          sessionId: session.sessionId, title: session.title || '', cwd: session.cwd || '',
        })) });
      } catch {
        respond(undefined, { code: -32603, message: '暂时无法读取完整的 Claude 会话清单' });
      }
      return;
    }
    if (method === 'session/new') {
      respond(undefined, { code: -32000, message: 'Claude 桌面端不能新建会话，请先在 Claude 中打开一个会话' });
      return;
    }
    if (method === 'session/resume' || method === 'session/load') {
      const sessionId = text(params.sessionId);
      if (!sessionId) { respond(undefined, { code: -32602, message: 'sessionId 不能为空' }); return; }
      const session = sessionById(sessionId);
      if (!session) { respond(undefined, { code: -32001, message: `找不到可连接的 Claude 会话: ${sessionId}` }); return; }
      ensureWatcher(session, { replay: true });
      respond({ sessionId });
      return;
    }
    if (method === 'session/prompt') {
      const sessionId = text(params.sessionId);
      const session = sessionById(sessionId);
      if (!session) { respond(undefined, { code: -32001, message: `找不到可连接的 Claude 会话: ${sessionId}` }); return; }
      const blocks = typeof params.prompt === 'string' ? [{ type: 'text', text: params.prompt }]
        : (Array.isArray(params.prompt) ? params.prompt : []);
      const pieces = [];
      for (const block of blocks) {
        if (!isObject(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string') pieces.push(block.text);
        else if (block.type) {
          respond(undefined, { code: -32602, message: 'Claude 桌面端通道只支持纯文本，图片/附件不支持' });
          return;
        }
      }
      const content = pieces.join('\n');
      if (!content.trim()) { respond(undefined, { code: -32602, message: 'prompt 不能为空' }); return; }
      const watcher = ensureWatcher(session, { replay: false });
      if (watcher.active) { respond(undefined, { code: -32002, message: '该会话已有进行中的轮次' }); return; }
      startTurn(watcher);
      send(session, content, {
        fs: fsys,
        cryptoModule,
        netConnect,
        sessionsDir: pathModule.join(homeDir, '.claude', 'sessions'),
        receiptTimeoutMs,
      }).then((result) => {
        if (closed) return;
        respond({ messageId: result?.msgId || '' });
        if (watcher.active) emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'running' });
      }).catch((error) => {
        watcher.active = null;
        if (!closed) respond(undefined, { code: -32603, message: error?.message || String(error) });
      });
      return;
    }
    if (method === 'session/close') {
      const sessionId = text(params.sessionId);
      const watcher = watchers.get(sessionId);
      if (watcher) watcher.active = null;
      stopWatcher(sessionId);
      respond({ ok: true });
      return;
    }
    if (message.id !== undefined) respond(undefined, { code: -32601, message: `适配器不支持的方法: ${method}` });
  }

  let inputBuffer = '';
  child.stdin = new Writable({
    write(piece, encoding, callback) {
      inputBuffer += String(piece == null ? '' : piece);
      let index = inputBuffer.indexOf('\n');
      while (index >= 0) {
        const line = inputBuffer.slice(0, index).trim();
        inputBuffer = inputBuffer.slice(index + 1);
        index = inputBuffer.indexOf('\n');
        if (line) {
          try { handleMessage(JSON.parse(line)); } catch { /* 半行或坏行等调用方超时 */ }
        }
      }
      callback();
    },
  });

  child.kill = (signal = 'SIGTERM') => {
    if (child.killed) return false;
    child.killed = true;
    closed = true;
    for (const watcher of watchers.values()) {
      if (watcher.timer) clearInterval(watcher.timer);
      watcher.active = null;
    }
    watchers.clear();
    for (const entry of pendingAcp.values()) entry.reject(new Error('适配器已关闭'));
    pendingAcp.clear();
    child.emit('exit', null, signal);
    return true;
  };
  child.close = child.kill;

  return child;
}

module.exports = {
  createClaudeDesktopAdapter,
  discoverClaudeSessions,
  readPeerToken,
  sendPeerMessage,
  peerMessage,
  parseClaudeTranscriptLine,
  transcriptPath,
  isCrossSessionMessage,
};
