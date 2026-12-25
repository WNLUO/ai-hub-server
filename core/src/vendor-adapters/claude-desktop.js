'use strict';

// 2026-12-24：Claude 桌面端 / Claude Code 本机共享会话适配器。
// Claude 的 Code 标签页与命令行会话共用 ~/.claude/sessions/<pid>.json 发现的
// 本机收件箱套接字；我们作为同机 peer 按原生跨会话消息协议投递文本，并从会话
// 落盘的 JSONL 记录读取历史与跟进回复，对外伪装成 ACP v1 stdio Agent。
// 这只投递纯文本，不冒充对方审批，接收会话自己的权限规则仍然生效。

const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NAME = 'claude-desktop-vendor-adapter';
const VERSION = '0.1.0';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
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
    try { return fsys.readFileSync(file, 'utf8').trim(); } catch { /* 换另一个路径形式 */ }
  }
  return '';
}

function discoverClaudeSessions({
  fs: fsys = fs,
  pathModule = path,
  homeDir = os.homedir(),
  pidAlive = (pid) => {
    try { process.kill(Number(pid), 0); return true; } catch { return false; }
  },
} = {}) {
  const sessionsDir = pathModule.join(homeDir, '.claude', 'sessions');
  let names = [];
  try { names = fsys.readdirSync(sessionsDir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let row;
    try { row = JSON.parse(fsys.readFileSync(pathModule.join(sessionsDir, name), 'utf8')); } catch { continue; }
    const socketPath = text(row.messagingSocketPath);
    if (!socketPath || !Number.isInteger(Number(row.pid)) || !pidAlive(row.pid)) continue;
    out.push({
      pid: Number(row.pid),
      sessionId: text(row.sessionId),
      title: text(row.name),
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

function sendPeerMessage(session, content, {
  fs: fsys = fs,
  cryptoModule = require('node:crypto'),
  netConnect = net.connect,
  fromName,
  fromMode,
  sessionsDir = path.join(os.homedir(), '.claude', 'sessions'),
} = {}) {
  return new Promise((resolve, reject) => {
    const token = readPeerToken(session, { fs: fsys, cryptoModule, sessionsDir });
    const frame = peerMessage(session.sessionId, content, { fromName, fromMode });
    const client = netConnect(session.messagingSocketPath);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; try { client.destroy(); } catch { /* 已断开 */ } reject(new Error('投递 Claude 会话超时')); }
    }, 8000);
    client.on('connect', () => {
      if (token) client.write(`${JSON.stringify({ type: 'auth', token })}\n`);
      client.write(`${JSON.stringify(frame)}\n`);
      setTimeout(() => {
        if (!settled) { settled = true; clearTimeout(timer); try { client.end(); } catch { /* 已断开 */ } resolve({ msgId: frame.msg_id }); }
      }, 200);
    });
    client.on('error', (error) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    });
    client.on('close', () => {
      if (!settled) { settled = true; clearTimeout(timer); resolve({ msgId: frame.msg_id }); }
    });
  });
}

function parseClaudeTranscriptLine(line) {
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  if (!row || typeof row !== 'object' || row.type !== 'user' && row.type !== 'assistant') return null;
  const message = row.message;
  const content = message && Array.isArray(message.content) ? message.content
    : (typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : []);
  const parts = content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string' && item.text)
    .map((item) => item.text);
  if (!parts.length) return null;
  return { role: row.type, text: parts.join('\n') };
}

function transcriptPath(session, { fs: fsys = fs, pathModule = path, homeDir = os.homedir() } = {}) {
  if (!session?.sessionId || !session?.cwd) return '';
  const encoded = String(session.cwd).replace(/[^a-zA-Z0-9]/g, '-');
  return pathModule.join(homeDir, '.claude', 'projects', encoded, `${session.sessionId}.jsonl`);
}

function createClaudeDesktopAdapter({
  homeDir = os.homedir(),
  fs: fsys = fs,
  pathModule = path,
  cryptoModule = require('node:crypto'),
  netConnect = net.connect,
  discover = discoverClaudeSessions,
  send = sendPeerMessage,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;

  let closed = false;
  let acpSeq = 0;
  const pendingAcp = new Map();
  const offsets = new Map();
  const active = new Map();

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

  function flushTranscript(session, sessionId) {
    const file = transcriptPath(session, { fs: fsys, pathModule, homeDir });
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
        const parsed = parseClaudeTranscriptLine(line);
        if (!parsed) continue;
        if (parsed.role === 'assistant' && parsed.text.includes('Not logged in')) continue;
        emitUpdate(sessionId, {
          sessionUpdate: parsed.role === 'user' ? 'user_message' : 'agent_message',
          content: [{ type: 'text', text: parsed.text }],
        });
      }
    } finally {
      try { fsys.closeSync(fd); } catch { /* 已关闭 */ }
    }
  }

  function sessionById(sessionId) {
    return discover({ fs: fsys, pathModule, homeDir }).find((s) => s.sessionId === sessionId) || null;
  }

  function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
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
    const params = message.params || {};
    const respond = (result, error) => message.id !== undefined ? reply(message.id, result, error) : undefined;
    const method = message.method;

    if (method === 'initialize') {
      respond({
        protocolVersion: 1,
        agentInfo: { name: NAME, version: VERSION },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [],
      });
      return;
    }
    if (method === 'session/list') {
      const rows = discover({ fs: fsys, pathModule, homeDir });
      respond({
        sessions: rows.filter((s) => s.sessionId).map((s) => ({
          sessionId: s.sessionId, title: s.title || '', cwd: s.cwd,
        })),
      });
      return;
    }
    if (method === 'session/load') {
      const sessionId = text(params.sessionId);
      const session = sessionById(sessionId);
      if (!session) { respond(undefined, { code: -32001, message: `找不到可连接的 Claude 会话: ${sessionId}` }); return; }
      offsets.delete(sessionId);
      flushTranscript(session, sessionId);
      respond({ sessionId });
      return;
    }
    if (method === 'session/prompt') {
      const sessionId = text(params.sessionId);
      const session = sessionById(sessionId);
      if (!session) { respond(undefined, { code: -32001, message: `找不到可连接的 Claude 会话: ${sessionId}` }); return; }
      const content = (Array.isArray(params.prompt) ? params.prompt : [])
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      if (!content) { respond(undefined, { code: -32602, message: 'prompt 不能为空' }); return; }
      if (active.has(sessionId)) { respond(undefined, { code: -32002, message: '该会话已有进行中的轮次' }); return; }
      send(session, content, {
        fs: fsys,
        cryptoModule,
        netConnect,
        sessionsDir: pathModule.join(homeDir, '.claude', 'sessions'),
      })
        .then((result) => {
          respond({ messageId: result?.msgId || '' });
          emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'running' });
          const started = Date.now();
          const timer = setInterval(() => {
            if (closed || Date.now() - started > 120000) {
              clearInterval(timer);
              active.delete(sessionId);
              emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
              return;
            }
            const before = offsets.get(sessionId) || 0;
            const file = transcriptPath(session, { fs: fsys, pathModule, homeDir });
            let stat = null;
            try { stat = fsys.statSync(file); } catch { /* 记录还没落盘 */ }
            flushTranscript(session, sessionId);
            if (stat && stat.size > before) {
              clearInterval(timer);
              active.delete(sessionId);
              emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
            }
          }, 500);
          if (typeof timer.unref === 'function') timer.unref();
          active.set(sessionId, { timer, session });
        })
        .catch((error) => respond(undefined, { code: -32603, message: error.message }));
      return;
    }
    if (message.id !== undefined) respond(undefined, { code: -32601, message: `适配器不支持的方法: ${method}` });
  }

  child.stdin = new Writable({
    write(piece, encoding, callback) {
      const line = String(piece == null ? '' : piece).trim();
      if (line) {
        try { handleMessage(JSON.parse(line)); } catch { /* 半行或坏行等调用方超时 */ }
      }
      callback();
    },
  });

  child.kill = (signal = 'SIGTERM') => {
    if (child.killed) return false;
    child.killed = true;
    closed = true;
    for (const entry of active.values()) {
      clearInterval(entry.timer);
    }
    active.clear();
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
};
