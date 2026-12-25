'use strict';

// 2026-12-24：Cursor / Grok Build 桌面端适配器。它把厂商共用的本机 agent-host 守护进程
// 当成共享会话后端（对位 Codex 桌面端的共享 app-server），对外伪装成 ACP v1 stdio Agent。
// 会话发现、投递、轮次生命周期与审批走守护进程的 ConnectRPC；消息正文从守护进程落盘的
// JSONL 会话记录读取与增量跟进（见 cursor-transcript.js），不伪造流式内容。
// 该路径依赖厂商未公开的本地守护进程与套接字位置，升级后需重测。

const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: defaultSpawn, execFile: defaultExecFile } = require('node:child_process');
const { detectCursorDesktop } = require('./cursor-desktop-install.js');
const { createAgentHostRpc } = require('./agent-host-rpc.js');
const { createTranscriptReader } = require('./cursor-transcript.js');

const NAME = 'cursor-desktop-vendor-adapter';
const VERSION = '0.1.0';
const APPROVAL_OPTIONS = Object.freeze([
  { optionId: 'allow', kind: 'allow_once', name: '允许' },
  { optionId: 'reject', kind: 'reject_once', name: '拒绝' },
]);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapSession(row) {
  const id = text(row?.sessionId);
  if (!id) return null;
  const paths = Array.isArray(row?.workspace?.workspacePaths) ? row.workspace.workspacePaths : [];
  return {
    sessionId: id,
    title: text(row.title),
    cwd: text(paths[0]),
  };
}

function mapInteraction(event) {
  const payload = event?.interaction || event?.added?.interaction || event?.pending || null;
  if (!payload) return null;
  const id = text(payload.interactionId);
  const sessionId = text(payload.sessionId);
  if (!id || !sessionId) return null;
  const approval = payload.execApproval || payload.approval || null;
  const command = text(approval?.command || approval?.shell?.command || payload.command);
  return {
    interactionId: id,
    sessionId,
    title: command || text(payload.title) || 'Cursor 权限请求',
    command,
    reason: text(payload.reason),
  };
}

function createCursorDesktopAdapter({
  command = '',
  args = [],
  cwd = '',
  env = null,
  platform = process.platform,
  homeDir = os.homedir(),
  fs: fsys = fs,
  pathModule = path,
  spawn = defaultSpawn,
  execFile = defaultExecFile,
  detector = detectCursorDesktop,
  rpcFactory = createAgentHostRpc,
  transcriptDirs = null,
  logger = null,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;

  const clientInstanceId = `dsh-${randomUUID()}`;
  let rpc = null;
  let backendReady = null;
  let closed = false;
  let proc = null;
  let watches = [];
  let acpSeq = 0;
  const pendingAcp = new Map();
  const interactions = new Map();
  const activePrompts = new Map();
  const tailTimers = new Map();
  const transcript = createTranscriptReader({ fs: fsys, homeDir, pathModule, transcriptDirs });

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
    const promise = new Promise((resolve, reject) => {
      pendingAcp.set(id, { resolve, reject });
    });
    write({ jsonrpc: '2.0', id, method, params });
    return { id, promise };
  }

  function closeWatches() {
    for (const handle of watches) {
      try { handle.close(); } catch { /* 已经关闭 */ }
    }
    watches = [];
  }

  function stopTail(sessionId) {
    const timer = tailTimers.get(sessionId);
    if (timer) {
      clearInterval(timer);
      tailTimers.delete(sessionId);
    }
  }

  function flushTranscript(sessionId) {
    transcript.flush(sessionId, (parsed) => emitUpdate(sessionId, {
      sessionUpdate: parsed.role === 'user' ? 'user_message' : 'agent_message',
      content: [{ type: 'text', text: parsed.text }],
    }));
    return Promise.resolve();
  }

  function ensureBackend() {
    if (closed) return Promise.reject(new Error('适配器已关闭'));
    if (backendReady) return backendReady;
    backendReady = (async () => {
      const detected = detector({ platform, env: { ...process.env, ...(env || {}) }, fs: fsys, pathModule, homeDir });
      let socketPath = detected.socketPath;
      if (!socketPath && detected.cliPath && platform !== 'win32') {
        const leaderPath = detected.leaderPath;
        const daemonPath = `${leaderPath}.daemon`;
        const childEnv = { ...process.env, ...(env || {}) };
        delete childEnv.CURSOR_DESKTOP_DAEMON_SOCKET;
        proc = spawn(detected.cliPath, [
          'agent', 'leader', '--no-exit-on-disconnect', '--no-auto-update',
          '--leader-socket', leaderPath,
        ], { env: childEnv, stdio: 'ignore', windowsHide: true });
        if (proc && typeof proc.on === 'function') {
          proc.on('error', (error) => {
            if (logger && typeof logger.warn === 'function') logger.warn(`Cursor 共享服务启动失败: ${error.message}`);
          });
          proc.on('exit', () => { if (closed) return; proc = null; backendReady = null; rpc = null; });
        }
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline && !(fsys.existsSync(daemonPath) && fsys.existsSync(detected.desktopSocketPath))) {
          await sleep(150);
        }
        try {
          if (fsys.existsSync(daemonPath) && !fsys.existsSync(detected.desktopSocketPath)) {
            fsys.symlinkSync(daemonPath, detected.desktopSocketPath);
          }
        } catch { /* 已有链接或建不了链接时直接用 daemonPath */ }
        socketPath = fsys.existsSync(detected.desktopSocketPath) ? detected.desktopSocketPath : daemonPath;
      }
      if (!socketPath) {
        const reason = detected.reason === 'unsupported-platform'
          ? 'Cursor / Grok Build 目前只支持 macOS 和 Windows'
          : '没有找到 Cursor / Grok Build 的本机共享服务';
        throw new Error(reason);
      }
      const instance = rpcFactory({ socketPath });
      await instance.call('ListSessions', { all_workspaces: true });
      await instance.call('RegisterAgentHostClient', { clientInstanceId });
      rpc = instance;
      return instance;
    })();
    backendReady.catch(() => { backendReady = null; });
    return backendReady;
  }

  async function handleInteraction(item) {
    if (!item || interactions.has(item.interactionId)) return;
    const pending = sendAcpRequest('session/request_permission', {
      sessionId: item.sessionId,
      toolCall: { toolCallId: item.interactionId, title: item.title, name: '权限请求', kind: 'execute' },
      options: APPROVAL_OPTIONS,
      ...(item.command ? { command: item.command } : {}),
      ...(item.reason ? { reason: item.reason } : {}),
    });
    interactions.set(item.interactionId, pending.id);
    let result;
    try { result = await pending.promise; } catch { result = null; }
    if (!interactions.delete(item.interactionId)) return;
    const outcome = result?.outcome || result || {};
    const optionId = text(outcome.optionId);
    const approved = outcome.outcome !== 'cancelled' && /^allow|approve|accept/i.test(optionId);
    try {
      await rpc?.call('RespondToInteraction', {
        sessionId: item.sessionId,
        interactionId: item.interactionId,
        answer: { case: 'execApproval', value: { approved } },
      });
    } catch (error) {
      if (logger && typeof logger.warn === 'function') logger.warn(`Cursor 审批回包失败: ${error.message}`);
    }
  }

  function subscribe(sessionId) {
    closeWatches();
    try {
      watches.push(rpc.watch('WatchSessions', { workspacePathsFilter: [] }, (event) => {
        const row = event?.updated?.session || event?.snapshot?.sessions?.[0];
        if (row && text(row.sessionId) === sessionId && text(row.runningTurnId)) {
          const prompt = activePrompts.get(sessionId);
          if (prompt) prompt.turnId = text(row.runningTurnId);
        }
      }));
      watches.push(rpc.watch('WatchSessionTurnLifecycle', { sessionId }, (event) => {
        const life = event?.lifecycle;
        if (!life || !life.finished) return;
        const prompt = activePrompts.get(sessionId);
        if (!prompt || (prompt.turnId && text(life.turnId) !== prompt.turnId)) return;
        activePrompts.delete(sessionId);
        stopTail(sessionId);
        flushTranscript(sessionId);
        emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
        prompt.reply({ messageId: prompt.turnId || '' });
      }));
      watches.push(rpc.watch('WatchSessionInteractions', { sessionId }, (event) => {
        const item = mapInteraction(event);
        if (item) void handleInteraction(item);
      }));
    } catch (error) {
      if (logger && typeof logger.warn === 'function') logger.warn(`Cursor 会话订阅失败: ${error.message}`);
    }
  }

  async function handlePrompt(sessionId, params, respond) {
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const promptText = blocks
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    if (!promptText) {
      respond(undefined, { code: -32602, message: 'prompt 不能为空' });
      return;
    }
    if (activePrompts.has(sessionId)) {
      respond(undefined, { code: -32002, message: '该会话已有正在进行的轮次' });
      return;
    }
    try {
      const current = await ensureBackend();
      const sent = await current.call('SendMessage', { sessionId, text: promptText });
      const turnId = text(sent.turnId);
      activePrompts.set(sessionId, { turnId, reply: respond });
      emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'running' });
      subscribe(sessionId);
      const timer = setInterval(() => { void flushTranscript(sessionId); }, 300);
      if (typeof timer.unref === 'function') timer.unref();
      tailTimers.set(sessionId, timer);
    } catch (error) {
      respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 投递消息失败' });
    }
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
    const respond = (result, error) => message.id !== undefined
      ? reply(message.id, result, error)
      : undefined;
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
      void ensureBackend().catch(() => {});
      return;
    }
    if (method === 'session/list') {
      ensureBackend().then((current) => current.call('ListSessions', { all_workspaces: true }))
        .then((result) => respond({
          sessions: (Array.isArray(result.sessions) ? result.sessions : []).map(mapSession).filter(Boolean),
        }))
        .catch((error) => respond(undefined, { code: -32603, message: error.message }));
      return;
    }
    if (method === 'session/load') {
      const sessionId = text(params.sessionId);
      if (!sessionId) { respond(undefined, { code: -32602, message: 'sessionId 不能为空' }); return; }
      ensureBackend().then(() => {
        subscribe(sessionId);
        transcript.replay(sessionId, (parsed) => emitUpdate(sessionId, {
          sessionUpdate: parsed.role === 'user' ? 'user_message' : 'agent_message',
          content: [{ type: 'text', text: parsed.text }],
        }));
      })
        .then(() => respond({ sessionId }))
        .catch((error) => respond(undefined, { code: -32603, message: error.message }));
      return;
    }
    if (method === 'session/prompt') {
      const sessionId = text(params.sessionId);
      if (!sessionId) { respond(undefined, { code: -32602, message: 'sessionId 不能为空' }); return; }
      void handlePrompt(sessionId, params, respond);
      return;
    }
    if (method === 'session/cancel') {
      const sessionId = text(params.sessionId);
      const prompt = activePrompts.get(sessionId);
      if (prompt) {
        activePrompts.delete(sessionId);
        stopTail(sessionId);
        void rpc?.call('InterruptTurn', { sessionId, turnId: prompt.turnId }).catch(() => {});
        emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' });
        prompt.reply({ messageId: prompt.turnId || '', stopReason: 'cancelled' });
      }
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
    closeWatches();
    for (const timer of tailTimers.values()) clearInterval(timer);
    tailTimers.clear();
    for (const entry of pendingAcp.values()) entry.reject(new Error('适配器已关闭'));
    pendingAcp.clear();
    for (const prompt of activePrompts.values()) prompt.reply({ stopReason: 'cancelled' });
    activePrompts.clear();
    if (rpc) { rpc.close(); rpc = null; }
    if (proc && typeof proc.kill === 'function') {
      try { proc.kill('SIGTERM'); } catch { /* 已退出 */ }
      proc = null;
    }
    child.emit('exit', null, signal);
    return true;
  };
  child.close = child.kill;

  return child;
}

module.exports = {
  createCursorDesktopAdapter,
  mapSession,
  mapInteraction,
};
