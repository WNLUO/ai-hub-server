'use strict';

// 2026-12-29：项目存储根暂失不能证明磁盘会话为空，首次落盘前的本机新建行只能作部分清单。
// 2026-12-29：派单停止核对投递号后只结束该次 Claude Code 子进程。
// 2026-12-29：清单枚举所有会话身份，仅近期行补读元数据；枚举失败时不报告删除。
// 2026-12-13：非 ACP 厂商 CLI 适配器。Claude Code 的 headless stream-json 是逐行 JSON 事件，
// 这里归一成 AcpClient/JsonRpcPeer 已在消费的 session/update 与 JSON-RPC 回包；对外伪装成
// stdio 子进程，调用方只需替换 spawn 工厂，不必改协议客户端。厂商 stderr 原文可能带凭据，
// 一律不转发、不写日志；工具默认全关，手机提示词只作为 argv 数组里的一项传给 CLI。
// 2026-12-26：模型跨轮保留、磁盘会话补标题/cwd 与回放、载入校验、空闲超时、图片明确报错、
// 权限模式/版本门槛/流式标记与 Windows .cmd 启动修正。
// 2026-12-26：.cmd/.bat 包装改用 windows-shell.js，和通用 ACP、Codex CLI 共用一份。

const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseClaudeTranscriptLine } = require('./claude-desktop.js');
const { wrapShellCommand } = require('../windows-shell.js');

const NAME = 'claude-code-vendor-adapter';
const VERSION = '0.1.0';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 2.1.318 的 --permission-mode choices；旧值 default 会被 CLI 拒绝。
const PERMISSION_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']);
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const META_READ_BYTES = 256 * 1024;
const TITLE_MAX = 120;
// README 承诺的最低 Claude Code 版本；低于它时直接用 error 收尾，别让每轮在参数上失败。
const MIN_CLAUDE_CODE_VERSION = [2, 1, 224];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function stringList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} 必须是字符串数组`);
  }
  return [...value];
}

/** 和 claude-session-history 的标题口径一致：只取第一条用户正文，工具结果不进标题。 */
function titleOf(content) {
  const blocks = Array.isArray(content) ? content : (typeof content === 'string' ? [{ type: 'text', text: content }] : []);
  return blocks.filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TITLE_MAX);
}

function versionAtLeast(value, minimum) {
  const parts = String(value || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  if (parts.length < minimum.length || parts.some((part) => !Number.isFinite(part))) return true;
  for (let index = 0; index < minimum.length; index += 1) {
    if (parts[index] !== minimum[index]) return parts[index] > minimum[index];
  }
  return true;
}

/** prompt 只接受文本块；图片等非文本块必须报错，不能静默丢掉。 */
function promptTextOrError(prompt) {
  if (typeof prompt === 'string') return { text: prompt };
  if (!Array.isArray(prompt)) return { error: 'prompt 必须是文本块数组或字符串' };
  const pieces = [];
  for (const block of prompt) {
    if (!isObject(block)) continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string') pieces.push(block.text);
      continue;
    }
    if (block.type) return { error: 'Claude Code 适配器暂不支持图片/附件，请只发送文本' };
  }
  return { text: pieces.join('\n') };
}

function spawnSpec(command, args, platform, env) {
  const wrapped = wrapShellCommand(command, args, { platform, env });
  if (!wrapped) return { command, args, options: {} };
  return {
    command: wrapped.command,
    args: wrapped.args,
    options: { windowsVerbatimArguments: true },
  };
}

/** 只返回命令、参数和工作目录；env 的值绝不进入日志或诊断附件。 */
function describeVendorLaunch(launch) {
  const source = isObject(launch) ? launch : {};
  return {
    command: text(source.command),
    args: Array.isArray(source.args) ? source.args.map((arg) => String(arg)) : [],
    ...(text(source.cwd) ? { cwd: text(source.cwd) } : {}),
  };
}

function createClaudeCodeAdapter({
  command = 'claude',
  args = [],
  cwd = '',
  env = null,
  spawn = require('node:child_process').spawn,
  tools = [],
  permissionMode = 'dontAsk',
  strictMcp = true,
  extraArgs = [],
  homeDir = os.homedir(),
  fs: fsys = fs,
  platform = process.platform,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
} = {}) {
  if (!text(command)) throw new Error('command 不能为空');
  if (typeof spawn !== 'function') throw new Error('spawn 必须是函数');
  if (!PERMISSION_MODES.has(permissionMode)) throw new Error(`不支持的权限模式: ${permissionMode}`);
  const baseArgs = stringList(args, 'args');
  const toolList = stringList(tools, 'tools');
  const additionalArgs = stringList(extraArgs, 'extraArgs');
  const workdir = text(cwd);
  const vendorEnv = isObject(env) ? { ...env } : null;
  const sessions = new Map();
  const turns = new Map();
  const metaCache = new Map();
  const replayed = new Set();
  let projectsRootSeen = false;
  // 模型目录：宿主只声明它是「可选的模型项」，具体能选哪些由渠道决定。这里只摆当前
  // 配置的那个模型（我���通过 ANTHROPIC_MODEL 指定，Claude CLI 也认 --model）。
  const configuredModel = text(process.env.ANTHROPIC_MODEL) || 'default';
  function metaOf(file, size, mtime) {
    const cached = metaCache.get(file);
    if (cached && cached.size === size && cached.mtime === mtime) return cached;
    const meta = { size, mtime, title: '', cwd: '' };
    try {
      const fd = fsys.openSync(file, 'r');
      try {
        const length = Math.min(size, META_READ_BYTES);
        const buffer = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
          const count = fsys.readSync(fd, buffer, offset, length - offset, offset);
          if (!count) break;
          offset += count;
        }
        for (const line of buffer.subarray(0, offset).toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (!isObject(row)) continue;
          if (!meta.cwd && typeof row.cwd === 'string' && row.cwd) meta.cwd = row.cwd;
          if (!meta.title && row.type === 'user') {
            const content = isObject(row.message) ? row.message.content : undefined;
            const title = titleOf(content === undefined ? row.content : content);
            if (title) meta.title = title;
          }
          if (meta.cwd && meta.title) break;
        }
      } finally {
        try { fsys.closeSync(fd); } catch { /* 已关闭 */ }
      }
    } catch {
      // 读不到元数据仍列出会话，只是没有标题和 cwd。
    }
    metaCache.set(file, meta);
    return meta;
  }

  /** 盘上的 Claude 会话：适配器本身无状态，重启后内存表是空的，列表得从 ~/.claude 里读。 */
  function diskSessions() {
    const base = path.join(homeDir, '.claude', 'projects');
    let dirs;
    try { dirs = fsys.readdirSync(base); } catch (error) {
      // 首次发消息前 CLI 可能尚未创建 projects。只把本机刚建的行交给调用方作部分清单。
      if (error.code === 'ENOENT' && !projectsRootSeen && [...sessions.values()].some(session => session.awaitingList)) return null;
      throw error;
    }
    projectsRootSeen = true;
    const rows = [];
    for (const dirName of dirs) {
      const dir = path.join(base, dirName);
      const dirStat = fsys.statSync(dir);
      if (dirStat.isDirectory && !dirStat.isDirectory()) continue;
      for (const name of fsys.readdirSync(dir)) {
        if (typeof name !== 'string' || !name.endsWith('.jsonl')) continue;
        const sessionId = name.slice(0, -'.jsonl'.length);
        if (!UUID_PATTERN.test(sessionId)) continue;
        const file = path.join(dir, name);
        const stat = fsys.statSync(file);
        rows.push({ sessionId, file, mtime: stat.mtimeMs, size: Number(stat.size) || 0 });
      }
    }
    rows.sort((a, b) => b.mtime - a.mtime);
    return rows.map((row, index) => {
      // 沿用每次最多读 100 个日志头的预算。旧行仍报身份，曾经读过的标题/目录取已有缓存。
      const meta = index < 100 ? metaOf(row.file, row.size, row.mtime) : metaCache.get(row.file);
      return { sessionId: row.sessionId, title: meta?.title || '', cwd: meta?.cwd || '' };
    });
  }

  function sessionFileOnDisk(sessionId) {
    if (!UUID_PATTERN.test(sessionId)) return null;
    try {
      const base = path.join(homeDir, '.claude', 'projects');
      for (const dirName of fsys.readdirSync(base)) {
        const full = path.join(base, dirName);
        try {
          const dirStat = fsys.statSync(full);
          if (dirStat.isDirectory && !dirStat.isDirectory()) continue;
          if (fsys.readdirSync(full).includes(`${sessionId}.jsonl`)) return path.join(full, `${sessionId}.jsonl`);
        } catch { /* 单个目录读不到不影响其它目录 */ }
      }
    } catch { /* 没有 projects 目录 */ }
    return null;
  }

  function sessionExistsOnDisk(sessionId) {
    return Boolean(sessionFileOnDisk(sessionId));
  }

  /** ACP load/resume 时把磁盘上的旧会话回放给镜像；同一会话只回放一次。 */
  function replayTranscript(sessionId) {
    if (replayed.has(sessionId)) return;
    const file = sessionFileOnDisk(sessionId);
    if (!file) return;
    let raw;
    try { raw = fsys.readFileSync(file, 'utf8'); } catch { return; }
    replayed.add(sessionId);
    const assistant = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const row = parseClaudeTranscriptLine(line);
      if (!row || row.turnEnd) continue;
      if (row.role === 'user') {
        notify(sessionId, {
          sessionUpdate: 'user_message',
          messageId: row.messageId || row.uuid || `user-${randomUUID()}`,
          content: [{ type: 'text', text: row.text }],
        });
      } else if (row.role === 'assistant') {
        const id = row.messageId || row.uuid || `assistant-${randomUUID()}`;
        const previous = assistant.get(id) || '';
        const next = previous && !previous.endsWith('\n') ? `${previous}\n${row.text}` : `${previous}${row.text}`;
        assistant.set(id, next);
        notify(sessionId, {
          sessionUpdate: 'agent_message',
          messageId: id,
          content: [{ type: 'text', text: next }],
        });
      }
    }
  }

  function listSessions() {
    const seen = new Set();
    const out = [];
    const disk = diskSessions();
    for (const row of disk || []) {
      if (seen.has(row.sessionId)) continue;
      seen.add(row.sessionId);
      out.push({ sessionId: row.sessionId, title: row.title, cwd: row.cwd });
    }
    for (const [sessionId, session] of sessions) {
      if (seen.has(sessionId)) session.awaitingList = false;
      else if (session.awaitingList) out.push({ sessionId, title: '', cwd: workdir });
    }
    return disk ? { sessions: out } : { sessions: out, partial: true };
  }

  function configOptionsFor(model) {
    const current = text(model) || configuredModel;
    return [{
      id: 'model',
      name: '模型',
      category: 'model',
      type: 'select',
      currentValue: current,
      options: [{ id: current, name: current }],
    }];
  }

  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;

  function write(message) {
    child.stdout.write(`${JSON.stringify(message)}\n`);
  }

  function reply(id, result, error) {
    write({ jsonrpc: '2.0', id, ...(error ? { error } : { result: result ?? null }) });
  }

  function notify(sessionId, update) {
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  function emitState(sessionId, state, stopReason) {
    notify(sessionId, { sessionUpdate: 'state_update', state, ...(stopReason ? { stopReason } : {}) });
  }

  function chunk(turn, value, messageId) {
    if (typeof value !== 'string' || !value) return;
    turn.emittedText = true;
    if (messageId) turn.streamedMessages.add(messageId);
    notify(turn.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: value },
      ...(messageId ? { messageId } : {}),
    });
  }

  function onVendorEvent(event, turn) {
    if (turn.settled || !isObject(event)) return;
    if (event.type === 'system' && event.subtype === 'init') {
      const version = text(event.claude_code_version || event.version);
      if (version && !versionAtLeast(version, MIN_CLAUDE_CODE_VERSION)) finish(turn, 'error');
      return;
    }

    if (event.type === 'stream_event') {
      const streamed = isObject(event.event) ? event.event : {};
      if (streamed.type === 'message_start') {
        turn.currentMessageId = text(streamed.message?.id) || turn.currentMessageId;
      }
      const delta = streamed.delta;
      if (delta && delta.type === 'text_delta') {
        if (!turn.currentMessageId) turn.currentMessageId = `assistant-${++turn.messageSeq}`;
        chunk(turn, delta.text, turn.currentMessageId);
      }
      return;
    }

    if (event.type === 'assistant' || event.type === 'user') {
      const content = event.message && event.message.content;
      if (!Array.isArray(content)) return;
      if (event.type === 'assistant') {
        const messageId = text(event.message?.id) || turn.currentMessageId || `assistant-${++turn.messageSeq}`;
        const textBlocks = content.filter((block) => isObject(block) && block.type === 'text'
          && typeof block.text === 'string' && block.text);
        if (textBlocks.length && !turn.streamedMessages.has(messageId)) {
          chunk(turn, textBlocks.map((block) => block.text).join('\n'), messageId);
        }
        turn.currentMessageId = '';
      }
      for (const block of content) {
        if (!isObject(block)) continue;
        if (event.type === 'assistant') {
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
            notify(turn.sessionId, {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: block.thinking },
            });
          }
          if (block.type === 'tool_use' && text(block.id)) {
            notify(turn.sessionId, {
              sessionUpdate: 'tool_call',
              toolCall: {
                id: text(block.id),
                name: text(block.name),
                arguments: isObject(block.input) ? block.input : {},
              },
            });
          }
          continue;
        }
        if (block.type === 'tool_result' && text(block.tool_use_id)) {
          notify(turn.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: text(block.tool_use_id),
            status: block.is_error ? 'failed' : 'completed',
          });
        }
      }
      return;
    }

    if (event.type === 'result') {
      const failed = event.is_error || event.subtype !== 'success';
      if (!failed) {
        if (!turn.emittedText) chunk(turn, typeof event.result === 'string' ? event.result : '');
        sessions.set(turn.sessionId, { ...(sessions.get(turn.sessionId) || {}), created: false });
      }
      turn.stopReason = failed ? 'error' : 'end_turn';
      finish(turn);
    }
  }

  function finish(turn, forcedReason) {
    if (turn.settled) return;
    turn.settled = true;
    turns.delete(turn.sessionId);
    if (turn.idleTimer) clearTimeout(turn.idleTimer);
    const reason = forcedReason || turn.stopReason || 'end_turn';
    emitState(turn.sessionId, 'idle', reason);
    turn.reply({ stopReason: reason });
    if (turn.vendor && typeof turn.vendor.kill === 'function') {
      try { turn.vendor.kill(); } catch { /* 子进程可能已经退出 */ }
    }
  }

  function buildArgs(prompt, sessionId, created, model) {
    const out = [
      ...baseArgs,
      '-p', prompt,
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools', toolList.length ? toolList.join(',') : '',
      '--permission-mode', permissionMode,
    ];
    if (strictMcp) out.push('--strict-mcp-config');
    const selected = text(model);
    if (selected && selected !== 'default') out.push('--model', selected);
    if (created && UUID_PATTERN.test(sessionId)) out.push('--session-id', sessionId);
    else out.push('--resume', sessionId);
    return [...out, ...additionalArgs];
  }

  function startTurn(turn, prompt) {
    const created = sessions.get(turn.sessionId)?.created !== false;
    let vendor;
    const spec = spawnSpec(command, buildArgs(prompt, turn.sessionId, created, sessions.get(turn.sessionId)?.model), platform, vendorEnv || process.env);
    try {
      vendor = spawn(spec.command, spec.args, {
        ...(workdir ? { cwd: workdir } : {}),
        ...(vendorEnv ? { env: { ...process.env, ...vendorEnv } } : {}),
        ...spec.options,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish(turn, 'error');
      return;
    }
    if (!isObject(vendor) || typeof vendor.on !== 'function'
      || !isObject(vendor.stdout) || typeof vendor.stdout.on !== 'function') {
      finish(turn, 'error');
      return;
    }
    turn.vendor = vendor;
    const touch = () => {
      if (turn.settled) return;
      if (turn.idleTimer) clearTimeout(turn.idleTimer);
      if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
        turn.idleTimer = setTimeout(() => finish(turn, 'error'), idleTimeoutMs);
        if (typeof turn.idleTimer.unref === 'function') turn.idleTimer.unref();
      }
    };
    touch();

    let buffer = '';
    if (typeof vendor.stdout.setEncoding === 'function') vendor.stdout.setEncoding('utf8');
    vendor.stdout.on('data', (piece) => {
      touch();
      buffer += String(piece == null ? '' : piece);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) {
          try { onVendorEvent(JSON.parse(line), turn); } catch { /* 非 JSON 行不属于事件流 */ }
        }
        index = buffer.indexOf('\n');
      }
    });
    // 厂商 stderr 可能含 token/OAuth 文本：不读、不转发、不进诊断附件。
    vendor.on('error', () => finish(turn, 'error'));
    vendor.on('close', (code, signal) => {
      if (turn.stopRequested && signal === 'SIGTERM') finish(turn, 'cancelled');
      else finish(turn, code === 0 ? undefined : 'error');
    });
  }

  function handlePrompt(message, respond) {
    const sessionId = text(message.params?.sessionId);
    if (!sessionId) {
      respond(null, { code: -32602, message: 'sessionId 不能为空' });
      return;
    }
    const parsed = promptTextOrError(message.params?.prompt);
    if (parsed.error) {
      respond(null, { code: -32602, message: parsed.error });
      return;
    }
    if (!parsed.text.trim()) {
      respond(null, { code: -32602, message: 'prompt 不能为空' });
      return;
    }
    if (turns.has(sessionId)) {
      respond(null, { code: -32002, message: '该会话已有正在进行的轮次' });
      return;
    }
    if (!sessions.has(sessionId) && !sessionExistsOnDisk(sessionId)) {
      respond(null, { code: -32001, message: `找不到 Claude Code 会话: ${sessionId}` });
      return;
    }
    if (!sessions.has(sessionId)) sessions.set(sessionId, { created: false, model: configuredModel });
    const turn = {
      sessionId,
      requestId: message.params.idempotencyKey,
      reply: respond,
      settled: false,
      emittedText: false,
      streamedMessages: new Set(),
      currentMessageId: '',
      messageSeq: 0,
      stopReason: null,
      stopRequested: false,
      vendor: null,
      idleTimer: null,
    };
    turns.set(sessionId, turn);
    emitState(sessionId, 'running');
    startTurn(turn, parsed.text);
  }

  function handleMessage(message) {
    if (!isObject(message) || typeof message.method !== 'string') return;
    const respond = (result, error) => reply(message.id, result, error);
    if (message.id === undefined || message.id === null) {
      if (message.method === 'session/cancel') {
        const turn = turns.get(text(message.params?.sessionId));
        if (turn) finish(turn, 'cancelled');
      }
      return;
    }
    const sessionCapabilities = {
      list: true, load: true, prompt: true, cancel: true, close: true, set_config_option: true,
    };
    const promptCapabilities = { image: false, audio: false, embeddedContext: false };
    switch (message.method) {
      case 'initialize': {
        const isV2 = Number(message.params?.protocolVersion) === 2;
        if (isV2) {
          respond({
            protocolVersion: 2,
            info: { name: NAME, version: VERSION },
            capabilities: { session: sessionCapabilities, prompt: promptCapabilities },
            authMethods: [],
          });
        } else {
          respond({
            protocolVersion: 1,
            agentInfo: { name: NAME, version: VERSION },
            agentCapabilities: { session: sessionCapabilities, promptCapabilities },
            clientCapabilities: {},
          });
        }
        return;
      }
      case 'session/new': {
        const sessionId = randomUUID();
        sessions.set(sessionId, { created: true, awaitingList: true, model: configuredModel });
        respond({ sessionId, configOptions: configOptionsFor(configuredModel) });
        return;
      }
      case 'session/set_config_option': {
        const sessionId = text(message.params?.sessionId);
        const configId = text(message.params?.configId ?? message.params?.id);
        const value = text(message.params?.value);
        if (!sessionId || !configId || !value) {
          respond(null, { code: -32602, message: 'sessionId、configId 与 value 不能为空' });
          return;
        }
        if (configId !== 'model') {
          respond(null, { code: -32602, message: `不支持的配置项: ${configId}` });
          return;
        }
        const row = sessions.get(sessionId) || { created: false };
        row.model = value;
        sessions.set(sessionId, row);
        respond({ configOptions: configOptionsFor(value) });
        return;
      }
      case 'session/list': {
        try { respond(listSessions()); } catch {
          respond(null, { code: -32603, message: '暂时无法读取完整的 Claude Code 会话清单' });
        }
        return;
      }
      case 'session/load':
      case 'session/resume': {
        const sessionId = text(message.params?.sessionId);
        if (!sessionId) {
          respond(null, { code: -32602, message: 'sessionId 不能为空' });
          return;
        }
        if (!sessions.has(sessionId) && !sessionExistsOnDisk(sessionId)) {
          respond(null, { code: -32001, message: `找不到 Claude Code 会话: ${sessionId}` });
          return;
        }
        replayTranscript(sessionId);
        const previous = sessions.get(sessionId) || {};
        sessions.set(sessionId, { ...previous, created: false, model: previous.model || configuredModel });
        respond({ sessionId, configOptions: configOptionsFor(sessions.get(sessionId).model) });
        return;
      }
      case 'session/prompt':
        handlePrompt(message, respond);
        return;
      case 'session/close': {
        const sessionId = text(message.params?.sessionId);
        const turn = turns.get(sessionId);
        if (turn) finish(turn, 'cancelled');
        sessions.delete(sessionId);
        respond({ ok: true });
        return;
      }
      default:
        respond(null, { code: -32601, message: `适配器不支持的方法: ${message.method}` });
    }
  }

  let inputBuffer = '';
  child.stdin = new Writable({
    write(piece, encoding, callback) {
      inputBuffer += String(piece == null ? '' : piece);
      let index = inputBuffer.indexOf('\n');
      while (index >= 0) {
        const line = inputBuffer.slice(0, index).trim();
        inputBuffer = inputBuffer.slice(index + 1);
        if (line) {
          try { handleMessage(JSON.parse(line)); } catch { /* 半行或坏行不回应，等调用方超时 */ }
        }
        index = inputBuffer.indexOf('\n');
      }
      callback();
    },
  });

  child.kill = (signal = 'SIGTERM') => {
    if (child.killed) return false;
    child.killed = true;
    for (const turn of [...turns.values()]) finish(turn, 'cancelled');
    child.emit('exit', null, signal);
    return true;
  };
  child.close = child.kill;
  child.cancelPromptIfCurrent = (sessionId, requestId) => {
    const turn = turns.get(sessionId);
    if (!requestId || turn?.requestId !== requestId || typeof turn.vendor?.kill !== 'function') return false;
    if (turn.stopRequested) return true;
    // kill 成功仅表示发出了信号。由这个进程自己的 close/result 确认结果。
    turn.stopRequested = true;
    try {
      if (turn.vendor.kill() === true) return true;
    } catch (error) {
      turn.stopRequested = false;
      throw error;
    }
    turn.stopRequested = false;
    return false;
  };

  return child;
}

module.exports = { createClaudeCodeAdapter, describeVendorLaunch };
