'use strict';

// 2026-12-24：Cursor / Grok Build 桌面端适配器。它把厂商共用的本机 agent-host 守护进程
// 当成共享会话后端（对位 Codex 桌面端的共享 app-server），对外伪装成 ACP stdio Agent。
// 会话发现、投递、轮次生命周期与审批走守护进程的 ConnectRPC；消息正文从守护进程落盘的
// JSONL 会话记录读取与增量跟进（见 cursor-transcript.js），不伪造流式内容。
// 该路径依赖厂商未公开的本地守护进程与套接字位置，升级后需重测。
// 2026-12-26：改为 ACP v2（整条消息 + messageId + state_update），连已有共享守护进程而
// 不再另起私有 leader；会话订阅按 sessionId 隔离，补 prompt 超时、断流重连与 JSONL 尾行。

const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectCursorDesktop } = require('./cursor-desktop-install.js');
const { createAgentHostRpc } = require('./agent-host-rpc.js');
const { createTranscriptReader } = require('./cursor-transcript.js');

const NAME = 'cursor-desktop-vendor-adapter';
const VERSION = '0.2.0';
const PROMPT_TIMEOUT_MS = 30 * 60 * 1000;
const TAIL_INTERVAL_MS = 300;
const APPROVAL_OPTIONS = Object.freeze([
  { optionId: 'allow', kind: 'allow_once', name: '允许' },
  { optionId: 'reject', kind: 'reject_once', name: '拒绝' },
]);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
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
  detector = detectCursorDesktop,
  rpcFactory = createAgentHostRpc,
  transcriptDirs = null,
  logger = null,
  promptTimeoutMs = PROMPT_TIMEOUT_MS,
  tailIntervalMs = TAIL_INTERVAL_MS,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;

  const clientInstanceId = `dsh-${randomUUID()}`;
  let rpc = null;
  let backendReady = null;
  let closed = false;
  let globalWatch = null;
  let acpSeq = 0;
  const pendingAcp = new Map();
  const interactions = new Map();
  const activePrompts = new Map();
  const tailTimers = new Map();
  const lateTimers = new Set();
  const sessionWatches = new Map();
  const transcript = createTranscriptReader({ fs: fsys, homeDir, pathModule, transcriptDirs });

  function write(message) {
    if (closed) return;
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

  function warn(message) {
    if (logger && typeof logger.warn === 'function') logger.warn(message);
  }

  function stopTail(sessionId) {
    const timer = tailTimers.get(sessionId);
    if (timer) {
      clearInterval(timer);
      tailTimers.delete(sessionId);
    }
  }

  function startTail(sessionId) {
    if (tailTimers.has(sessionId)) return;
    const timer = setInterval(() => { flushTranscript(sessionId); }, tailIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    tailTimers.set(sessionId, timer);
  }

  function scheduleLateFlush(sessionId) {
    for (const delay of [250, 1200]) {
      const timer = setTimeout(() => {
        lateTimers.delete(timer);
        if (!closed) flushTranscript(sessionId);
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      lateTimers.add(timer);
    }
  }

  function emitTranscript(sessionId, parsed, meta) {
    emitUpdate(sessionId, {
      sessionUpdate: parsed.role === 'user' ? 'user_message' : 'agent_message',
      messageId: meta.messageId,
      role: parsed.role,
      content: [{ type: 'text', text: parsed.text }],
    });
  }

  function flushTranscript(sessionId) {
    transcript.flush(sessionId, (parsed, meta) => emitTranscript(sessionId, parsed, meta), {
      onReset: () => { /* 文件重写：消息 id 由内容推导，重放会按 messageId 去重 */ },
    });
  }

  function replayTranscript(sessionId) {
    transcript.replay(sessionId, (parsed, meta) => emitTranscript(sessionId, parsed, meta));
  }

  function stopSessionWatches(sessionId) {
    const watches = sessionWatches.get(sessionId);
    if (!watches) return;
    sessionWatches.delete(sessionId);
    for (const handle of watches) {
      try { handle.close(); } catch { /* 已经关闭 */ }
    }
  }

  function stopAllWatches() {
    for (const sessionId of [...sessionWatches.keys()]) stopSessionWatches(sessionId);
    if (globalWatch) {
      try { globalWatch.close(); } catch { /* 已经关闭 */ }
      globalWatch = null;
    }
  }

  function ensureGlobalWatch() {
    if (globalWatch || !rpc || closed) return;
    globalWatch = rpc.watch('WatchSessions', { workspacePathsFilter: [] }, (event) => {
      const rows = [];
      if (event?.updated?.session) rows.push(event.updated.session);
      if (Array.isArray(event?.snapshot?.sessions)) rows.push(...event.snapshot.sessions);
      for (const row of rows) {
        const sessionId = text(row?.sessionId);
        if (!sessionId) continue;
        const prompt = activePrompts.get(sessionId);
        if (prompt && !prompt.turnId) {
          const running = text(row.runningTurnId);
          if (running) prompt.turnId = running;
        }
      }
    }, {
      onError: (error) => warn(`Cursor 全局订阅断流，稍后重连: ${error.message}`),
      onReconnect: () => {
        for (const sessionId of activePrompts.keys()) flushTranscript(sessionId);
      },
    });
  }

  function subscribe(sessionId) {
    ensureGlobalWatch();
    if (sessionWatches.has(sessionId) || !rpc) return;
    const handles = [];
    const options = {
      onError: (error) => warn(`Cursor 会话 ${sessionId} 订阅断流，稍后重连: ${error.message}`),
      onReconnect: () => { flushTranscript(sessionId); },
    };
    try {
      handles.push(rpc.watch('WatchSessionTurnLifecycle', { sessionId }, (event) => {
        const life = event?.lifecycle;
        if (!life || !life.finished) return;
        const prompt = activePrompts.get(sessionId);
        if (!prompt) return;
        const finishedId = text(life.turnId);
        if (!prompt.turnId) {
          // 订阅早于 SendMessage 回包时，先记下完成事实，等拿到本轮的 turnId 再决定。
          prompt.pendingFinished = finishedId;
          return;
        }
        if (finishedId && finishedId !== prompt.turnId) return;
        finishPrompt(sessionId, { stopReason: 'end_turn' });
      }, options));
      handles.push(rpc.watch('WatchSessionInteractions', { sessionId }, (event) => {
        const item = mapInteraction(event);
        if (item) void handleInteraction(item);
      }, options));
      sessionWatches.set(sessionId, handles);
    } catch (error) {
      for (const handle of handles) {
        try { handle.close(); } catch { /* 已经关闭 */ }
      }
      warn(`Cursor 会话订阅失败: ${error.message}`);
    }
  }

  function ensureBackend() {
    if (closed) return Promise.reject(new Error('适配器已关闭'));
    if (backendReady) return backendReady;
    backendReady = (async () => {
      const detectEnv = { ...process.env, ...(env || {}) };
      const commandHint = /grok/i.test(command) ? 'grok' : (/cursor/i.test(command) ? 'cursor' : '');
      if (commandHint && !detectEnv.CURSOR_DESKTOP_PRODUCT) detectEnv.CURSOR_DESKTOP_PRODUCT = commandHint;
      const detected = detector({
        platform,
        env: detectEnv,
        fs: fsys,
        pathModule,
        homeDir,
      });
      const socketPath = detected.socketPath;
      if (!socketPath) {
        const reason = platform === 'win32'
          ? 'Cursor / Grok Build 桌面端接入目前只支持 macOS 和 Linux，Windows 尚未支持'
          : '没有找到正在运行的 Cursor / Grok Build 共享服务，请先打开对应的桌面端';
        throw new Error(reason);
      }
      const instance = rpcFactory({ socketPath });
      try {
        await instance.call('ListSessions', { all_workspaces: true });
        await instance.call('RegisterAgentHostClient', { clientInstanceId });
      } catch (error) {
        try { instance.close(); } catch { /* 已经关闭 */ }
        throw error;
      }
      rpc = instance;
      return instance;
    })();
    backendReady.catch(() => { backendReady = null; });
    return backendReady;
  }

  function finishPrompt(sessionId, { stopReason = 'end_turn', error } = {}) {
    const prompt = activePrompts.get(sessionId);
    if (!prompt) return;
    activePrompts.delete(sessionId);
    if (prompt.timer) clearTimeout(prompt.timer);
    stopTail(sessionId);
    flushTranscript(sessionId);
    emitUpdate(sessionId, {
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason,
      ...(error ? { error } : {}),
    });
    scheduleLateFlush(sessionId);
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
      warn(`Cursor 审批回包失败: ${error.message}`);
    }
  }

  async function handlePrompt(sessionId, params, respond) {
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const nonText = blocks.find((block) => block && block.type !== 'text');
    if (nonText) {
      respond(undefined, { code: -32602, message: 'Cursor / Grok Build 桌面端接入目前只支持纯文本，图片和附件暂不支持' });
      return;
    }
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
    const messageId = `dsh-${randomUUID()}`;
    const prompt = {
      turnId: '',
      messageId,
      pendingFinished: null,
      cancelled: false,
      acknowledged: false,
      timer: null,
    };
    activePrompts.set(sessionId, prompt);
    prompt.timer = setTimeout(() => {
      if (activePrompts.get(sessionId) !== prompt) return;
      finishPrompt(sessionId, {
        stopReason: 'error',
        error: { code: -32000, message: '等待 Cursor / Grok 轮次结束超时' },
      });
    }, promptTimeoutMs);
    if (typeof prompt.timer.unref === 'function') prompt.timer.unref();
    let current;
    try { current = await ensureBackend(); } catch (error) {
      if (activePrompts.get(sessionId) === prompt) activePrompts.delete(sessionId);
      if (prompt.timer) clearTimeout(prompt.timer);
      respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 共享服务未就绪' });
      return;
    }
    if (activePrompts.get(sessionId) !== prompt) {
      // 等共享服务期间已经被取消或超时；完成帧已发，补 ack 让这一轮正常收口。
      respond({ messageId });
      return;
    }
    subscribe(sessionId);
    try {
      const sent = await current.call('SendMessage', { sessionId, text: promptText });
      prompt.turnId = text(sent?.turnId);
      respond({ messageId });
      prompt.acknowledged = true;
      if (prompt.cancelled && prompt.turnId) {
        void rpc?.call('InterruptTurn', { sessionId, turnId: prompt.turnId }).catch(() => {});
      }
      if (activePrompts.get(sessionId) !== prompt) {
        // 极快的轮次可能在 SendMessage 回包前就完成了：完成帧已收，不能再发 running。
        return;
      }
      emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'running' });
      startTail(sessionId);
      if (prompt.pendingFinished !== null) {
        const finishedId = prompt.pendingFinished;
        prompt.pendingFinished = null;
        if (!prompt.turnId || !finishedId || prompt.turnId === finishedId) {
          finishPrompt(sessionId, { stopReason: 'end_turn' });
        }
      }
    } catch (error) {
      if (activePrompts.get(sessionId) === prompt) activePrompts.delete(sessionId);
      if (prompt.timer) clearTimeout(prompt.timer);
      stopTail(sessionId);
      if (!prompt.acknowledged) {
        respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 投递消息失败' });
      }
    }
  }

  function cancelPrompt(sessionId) {
    const prompt = activePrompts.get(sessionId);
    if (!prompt) return;
    activePrompts.delete(sessionId);
    if (prompt.timer) clearTimeout(prompt.timer);
    stopTail(sessionId);
    const turnId = prompt.turnId;
    if (turnId) {
      void rpc?.call('InterruptTurn', { sessionId, turnId }).catch(() => {});
    }
    if (!turnId) prompt.cancelled = true;
    flushTranscript(sessionId);
    emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' });
    scheduleLateFlush(sessionId);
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
      if (Number(params.protocolVersion) !== 2) {
        respond(undefined, { code: -32000, message: 'Cursor / Grok Build 桌面端适配器只支持 ACP v2' });
        return;
      }
      respond({
        protocolVersion: 2,
        info: { name: NAME, version: VERSION },
        capabilities: {
          session: {
            list: true,
            load: true,
            resume: true,
            prompt: true,
            cancel: true,
            close: true,
            set_title: true,
          },
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
      });
      void ensureBackend().catch(() => {});
      return;
    }

    if (method === 'session/new') {
      (async () => {
        const current = await ensureBackend();
        const targetCwd = pathModule.resolve(text(params.cwd) || process.cwd());
        const sessionId = `dsh-${randomUUID()}`;
        await current.call('CreateSession', {
          session_id: sessionId,
          session_options: { workspace_paths: [targetCwd] },
        });
        respond({ sessionId, cwd: targetCwd, configOptions: [] });
      })().catch((error) => {
        respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 新建会话失败' });
      });
      return;
    }

    if (method === 'session/list') {
      ensureBackend().then((current) => current.call('ListSessions', { all_workspaces: true }))
        .then((result) => respond({
          sessions: (Array.isArray(result.sessions) ? result.sessions : []).map(mapSession).filter(Boolean),
        }))
        .catch((error) => respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 会话列表失败' }));
      return;
    }

    if (method === 'session/load' || method === 'session/resume') {
      const sessionId = text(params.sessionId);
      if (!sessionId) { respond(undefined, { code: -32602, message: 'sessionId 不能为空' }); return; }
      ensureBackend()
        .then(() => {
          subscribe(sessionId);
          replayTranscript(sessionId);
          respond({ sessionId });
        })
        .catch((error) => respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 会话加载失败' }));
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
      if (sessionId) cancelPrompt(sessionId);
      if (message.id !== undefined) respond({});
      return;
    }

    if (method === 'session/set_title') {
      const sessionId = text(params.sessionId);
      const title = text(params.title);
      if (!sessionId || !title) { respond(undefined, { code: -32602, message: 'sessionId 与 title 不能为空' }); return; }
      ensureBackend()
        .then((current) => current.call('SetSessionTitle', { session_id: sessionId, title }))
        .then(() => respond({ title }))
        .catch((error) => respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 改名失败' }));
      return;
    }

    if (method === 'session/close') {
      const sessionId = text(params.sessionId);
      if (!sessionId) { respond(undefined, { code: -32602, message: 'sessionId 不能为空' }); return; }
      stopSessionWatches(sessionId);
      ensureBackend()
        .then((current) => current.call('CloseSession', { session_id: sessionId }))
        .then(() => respond({}))
        .catch((error) => respond(undefined, { code: -32603, message: text(error.message) || 'Cursor 关闭会话失败' }));
      return;
    }

    if (message.id !== undefined) respond(undefined, { code: -32601, message: `适配器不支持的方法: ${method}` });
  }

  let inputBuffer = '';
  child.stdin = new Writable({
    write(piece, encoding, callback) {
      inputBuffer += String(piece == null ? '' : piece);
      for (;;) {
        const newline = inputBuffer.indexOf('\n');
        if (newline < 0) break;
        const line = inputBuffer.slice(0, newline).trim();
        inputBuffer = inputBuffer.slice(newline + 1);
        if (!line) continue;
        try { handleMessage(JSON.parse(line)); } catch { /* 半行或坏行等调用方超时 */ }
      }
      callback();
    },
  });

  child.kill = (signal = 'SIGTERM') => {
    if (child.killed) return false;
    child.killed = true;
    closed = true;
    stopAllWatches();
    for (const timer of tailTimers.values()) clearInterval(timer);
    tailTimers.clear();
    for (const timer of lateTimers) clearTimeout(timer);
    lateTimers.clear();
    for (const entry of pendingAcp.values()) entry.reject(new Error('适配器已关闭'));
    pendingAcp.clear();
    for (const prompt of activePrompts.values()) {
      if (prompt.timer) clearTimeout(prompt.timer);
    }
    activePrompts.clear();
    if (rpc) { try { rpc.close(); } catch { /* 已经关闭 */ } rpc = null; }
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
