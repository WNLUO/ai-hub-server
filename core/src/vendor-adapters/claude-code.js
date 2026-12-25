'use strict';

// 2026-12-13：非 ACP 厂商 CLI 适配器。Claude Code 的 headless stream-json 是逐行 JSON 事件，
// 这里归一成 AcpClient/JsonRpcPeer 已在消费的 session/update 与 JSON-RPC 回包；对外伪装成
// stdio 子进程，调用方只需替换 spawn 工厂，不必改协议客户端。厂商 stderr 原文可能带凭据，
// 一律不转发、不写日志；工具默认全关，手机提示词只作为 argv 数组里的一项传给 CLI。

const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NAME = 'claude-code-vendor-adapter';
const VERSION = '0.1.0';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERMISSION_MODES = new Set(['default', 'dontAsk', 'acceptEdits', 'plan', 'auto']);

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

function promptText(prompt) {
  if (typeof prompt === 'string') return prompt;
  if (!Array.isArray(prompt)) return '';
  return prompt.filter(isObject)
    .filter((block) => block.type === 'text' || text(block.text))
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('\n');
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
  // 模型目录：宿主只声明它是「可选的模型项」，具体能选哪些由渠道决定。这里只摆当前
  // 配置的那个模型（我���通过 ANTHROPIC_MODEL 指定，Claude CLI 也认 --model）。
  const configuredModel = text(process.env.ANTHROPIC_MODEL) || 'default';
  /** 盘上的 Claude 会话：适配器本身无状态，重启后内存表是空的，列表得从 ~/.claude 里读。 */
  function diskSessions(limit = 100) {
    try {
      const base = path.join(os.homedir(), '.claude', 'projects');
      const rows = [];
      for (const dir of fs.readdirSync(base, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const full = path.join(base, dir.name);
        let files = [];
        try { files = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
        for (const file of files) {
          if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
          const sessionId = file.name.slice(0, -'.jsonl'.length);
          if (!UUID_PATTERN.test(sessionId)) continue;
          let mtime = 0;
          try { mtime = fs.statSync(path.join(full, file.name)).mtimeMs; } catch { continue; }
          rows.push({ sessionId, title: '', mtime });
        }
      }
      rows.sort((a, b) => b.mtime - a.mtime);
      return rows.slice(0, limit);
    } catch {
      return [];
    }
  }

  function listSessions() {
    const seen = new Set();
    const out = [];
    for (const row of diskSessions()) {
      if (seen.has(row.sessionId)) continue;
      seen.add(row.sessionId);
      out.push({ sessionId: row.sessionId, title: row.title });
    }
    for (const sessionId of sessions.keys()) {
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      out.push({ sessionId, title: '' });
    }
    return out;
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

  function chunk(turn, value) {
    if (typeof value !== 'string' || !value) return;
    turn.emittedText = true;
    notify(turn.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
  }

  function onVendorEvent(event, turn) {
    if (!isObject(event)) return;
    if (event.type === 'system' && event.subtype === 'init') return;

    if (event.type === 'stream_event') {
      const delta = event.event && event.event.delta;
      if (delta && delta.type === 'text_delta') {
        turn.streamed = true;
        chunk(turn, delta.text);
      }
      return;
    }

    if (event.type === 'assistant' || event.type === 'user') {
      const content = event.message && event.message.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (!isObject(block)) continue;
        if (event.type === 'assistant') {
          if (block.type === 'text' && !turn.streamed) chunk(turn, block.text);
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
        sessions.set(turn.sessionId, { created: false });
      }
      turn.stopReason = failed ? 'error' : 'end_turn';
      finish(turn);
    }
  }

  function finish(turn, forcedReason) {
    if (turn.settled) return;
    turn.settled = true;
    turns.delete(turn.sessionId);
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
    try {
      vendor = spawn(command, buildArgs(prompt, turn.sessionId, created, sessions.get(turn.sessionId)?.model), {
        ...(workdir ? { cwd: workdir } : {}),
        ...(vendorEnv ? { env: { ...process.env, ...vendorEnv } } : {}),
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

    let buffer = '';
    if (typeof vendor.stdout.setEncoding === 'function') vendor.stdout.setEncoding('utf8');
    vendor.stdout.on('data', (piece) => {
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
    vendor.on('close', (code) => finish(turn, code === 0 ? undefined : 'error'));
  }

  function handlePrompt(message, respond) {
    const sessionId = text(message.params?.sessionId);
    if (!sessionId) {
      respond(null, { code: -32602, message: 'sessionId 不能为空' });
      return;
    }
    if (!promptText(message.params?.prompt)) {
      respond(null, { code: -32602, message: 'prompt 不能为空' });
      return;
    }
    if (turns.has(sessionId)) {
      respond(null, { code: -32002, message: '该会话已有正在进行的轮次' });
      return;
    }
    if (!UUID_PATTERN.test(sessionId)) sessions.set(sessionId, { created: false });
    const turn = {
      sessionId,
      reply: respond,
      settled: false,
      emittedText: false,
      streamed: false,
      stopReason: null,
      vendor: null,
    };
    turns.set(sessionId, turn);
    emitState(sessionId, 'running');
    startTurn(turn, promptText(message.params?.prompt));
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
    const capabilities = {
      session: { list: true, load: true, prompt: true, cancel: true, close: true, set_config_option: true },
    };
    switch (message.method) {
      case 'initialize': {
        const isV2 = Number(message.params?.protocolVersion) === 2;
        if (isV2) {
          respond({ protocolVersion: 2, info: { name: NAME, version: VERSION }, capabilities, authMethods: [] });
        } else {
          respond({
            protocolVersion: 1,
            agentInfo: { name: NAME, version: VERSION },
            agentCapabilities: capabilities,
            clientCapabilities: {},
          });
        }
        return;
      }
      case 'session/new': {
        const sessionId = randomUUID();
        sessions.set(sessionId, { created: true, model: configuredModel });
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
        respond({ sessions: listSessions() });
        return;
      }
      case 'session/load':
      case 'session/resume': {
        const sessionId = text(message.params?.sessionId);
        if (!sessionId) {
          respond(null, { code: -32602, message: 'sessionId 不能为空' });
          return;
        }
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

  return child;
}

module.exports = { createClaudeCodeAdapter, describeVendorLaunch };
