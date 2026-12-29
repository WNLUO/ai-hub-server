'use strict';

// 适配器的观察期限只结束调用者的等待，实际占用与 idle 仍跟厂商生命周期。
// 2026-12-29：派单定向停止只交给握有原投递执行句柄的适配器，通用 ACP 只支持按会话取消。
// 2026-12-13：connect 接受可选 createProcess，用于把非 ACP 厂商 CLI 的适配器（假子进程）
// 接到同一条 JsonRpcPeer 链路上；不传时仍走原来的 spawn，协议客户端一行不改。
// 2026-12-13：ACP 薄客户端接入统一 AgentRuntime。initialize 回包结构化保存，
// 可选方法按 agentCapabilities 在本地门控；协议版本默认先 1、可注入 preferredVersion；
// 模型目录只从 session/new 与 session/load 带回的 configOptions/modes 合成，不编造 id。
// 同日补：宿主侧把切模型翻译成 session/set_config_option，Agent 回的完整 configOptions 落本地缓存。
// 同日再补：v2 生命周期适配——握手按协商版本读 capabilities/info，prompt 等 idle state_update，
// v2 会话走 session/resume、鉴权走 auth/login|logout，v1 行为与本地门控保持原样。
// 同日补 Preview 面：v2 的逐项取消只走 tool_call/cancel、terminal/cancel，且必须该条目自己
// 声明 capabilities.cancel；Agent 的 $/cancel_request 只撤掉对应的待审批请求。v1 一律不碰。
// 2026-12-23：补齐客户端 fs 面——initializeParams 声明 fs.readTextFile / fs.writeTextFile /
// fs.workspace.listRoots，#onRequest 分发这三个方法；根目录由构造选项 rootsProvider 注入。
// 2026-12-26：同会话 v2 并发 prompt 忙时拒绝并暴露 isBusy；退出/关闭统一拒绝在途轮次、撤销待审批；
// v1 能力位兼容 loadSession 与 sessionCapabilities；setModel 回退列表带回来的目录。
// 2026-12-26：connect 接受 windowsVerbatimArguments，供 Windows .cmd 包装后的命令透传。
// 2026-12-27：补 session/archive 与 session/unarchive（Codex 桌面端原生归档），按适配器声明的
// capabilities.session.archive 走同一套能力闸；未声明时抛错，由上层退回只写本地登记。
// 2026-12-27：未连接时的错误补上 code=agent-not-connected，界面与手机据此区分「Agent 没启动」和别的故障。
// 2026-12-27：补 project/list|create|update|delete|move，Codex 桌面端的工作区就是它自己的项目清单。
// 2026-12-29：项目清单翻到末页并校验身份后才替换缓存，断线或坏页保留上次结果。

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { JsonRpcPeer } = require('./jsonrpc.js');
const { disposeV2EventState } = require('./acp-v2-events.js');
const { projectsFromSessionPage, readProjectPages } = require('./desktop-project-list.js');

const CLIENT_INFO = { name: 'dsh-desktop', version: '0.1.0' };

// 握手与会话基础面属于所有版本都有的方法，不需要 Agent 单独声明。
const CORE_METHODS = new Set(['initialize', 'session/new', 'session/prompt', 'session/cancel']);

// v2 里只要声明了 capabilities.session，这七个方法就是基线，不需要各自的能力标记。
const V2_SESSION_BASELINE = new Set([
  'session/new', 'session/list', 'session/resume', 'session/close',
  'session/prompt', 'session/cancel', 'session/update',
]);

// 逐项取消是 v2 协议方法，但没有独立的 capabilities 位；开通与否看条目自身的 cancel 声明。
const V2_ITEM_CANCEL_METHODS = new Set(['tool_call/cancel', 'terminal/cancel']);
// 厂商无关的“向客户端要输入”请求；继续走 ACP 的 server→client 请求通道。
const INTERACTION_METHOD = 'dsh/interaction/request';
const FS_LIST_ROOTS = 'fs/workspace/listRoots';
const FS_READ_TEXT_FILE = 'fs/read_text_file';
const FS_WRITE_TEXT_FILE = 'fs/write_text_file';
const FS_METHODS = new Set([FS_LIST_ROOTS, FS_READ_TEXT_FILE, FS_WRITE_TEXT_FILE]);

const METHOD_ALIASES = {
  listSessions: 'session/list',
  sessions: 'session/list',
  newSession: 'session/new',
  loadSession: 'session/load',
  prompt: 'session/prompt',
  cancel: 'session/cancel',
  cancelToolCall: 'tool_call/cancel',
  cancelTerminal: 'terminal/cancel',
  setTitle: 'session/set_title',
  forkSession: 'session/fork',
  closeSession: 'session/close',
  setModel: 'session/set_model',
  setConfigOption: 'session/set_config_option',
  authStatus: 'auth/status',
  authLogin: 'auth/login',
  authLogout: 'auth/logout',
  login: 'auth/login',
  logout: 'auth/logout',
  resumeSession: 'session/resume',
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clientFsCapabilities() {
  return {
    readTextFile: true,
    writeTextFile: true,
    workspace: { listRoots: true },
  };
}

function rootPath(entry) {
  if (typeof entry === 'string') {
    const raw = entry.trim();
    return raw && path.isAbsolute(raw) ? path.resolve(raw) : null;
  }
  if (!isObject(entry)) return null;
  if (typeof entry.path === 'string') {
    const raw = entry.path.trim();
    return raw && path.isAbsolute(raw) ? path.resolve(raw) : null;
  }
  if (typeof entry.uri === 'string' && entry.uri.startsWith('file://')) {
    try { return path.resolve(fileURLToPath(entry.uri)); } catch { return null; }
  }
  return null;
}

function normalizeRoots(raw) {
  const entries = Array.isArray(raw) ? raw : (Array.isArray(raw?.roots) ? raw.roots : []);
  const roots = [];
  const seen = new Set();
  for (const entry of entries) {
    const resolved = rootPath(entry);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    const name = isObject(entry) ? text(entry.name) : '';
    roots.push({ path: resolved, ...(name ? { name } : {}) });
  }
  return roots;
}

function resolvedInRoots(rawPath, roots) {
  if (typeof rawPath !== 'string' || !path.isAbsolute(rawPath)) return null;
  const resolved = path.resolve(rawPath);
  const inside = roots.some((root) => resolved === root
    || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  return inside ? resolved : null;
}

function keyVariants(key) {
  const name = String(key);
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .split(/[-_/]/).map((part) => part.toLowerCase()).filter(Boolean);
  const camel = parts.map((part, index) => index === 0 ? part : part[0].toUpperCase() + part.slice(1)).join('');
  return [...new Set([
    name,
    parts.join('_'),
    parts.join('-'),
    parts.join('/'),
    parts.join('.'),
    camel,
  ])];
}

function methodPaths(method) {
  if (method.includes('/') || method.includes('.')) {
    const parts = method.split(/[/.]/);
    return [parts, [parts.join('.')]];
  }
  return [[method], ['auth', method]];
}

function isDeclared(caps, path) {
  let nodes = [caps];
  for (const segment of path) {
    const next = [];
    for (const node of nodes) {
      if (node === true) {
        next.push(true);
        continue;
      }
      if (!isObject(node)) continue;
      for (const key of keyVariants(segment)) {
        const value = node[key];
        if (value === true || isObject(value)) next.push(value);
      }
    }
    if (next.length === 0) return false;
    nodes = next;
  }
  return nodes.length > 0;
}

/** v1 的旧能力位：loadSession 是顶层布尔，sessionCapabilities 是 v2 风格的另一种声明写法。 */
function isDeclaredV1Capability(caps, method) {
  if (method === 'session/load') return isDeclared(caps, ['loadSession']);
  if (method === 'session/list') return isDeclared(caps, ['sessionCapabilities', 'list']);
  if (method === 'session/resume') return isDeclared(caps, ['sessionCapabilities', 'resume']);
  return false;
}

// v2 的支持标记是对象：出现过且非 null 即视为支持，null/未出现视为不支持。
function isDeclaredV2(caps, path) {
  let nodes = [caps];
  for (const segment of path) {
    const next = [];
    for (const node of nodes) {
      if (!isObject(node)) continue;
      for (const key of keyVariants(segment)) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        const value = node[key];
        if (value !== null && value !== undefined) next.push(value);
      }
    }
    if (next.length === 0) return false;
    nodes = next;
  }
  return nodes.length > 0;
}

// v2 的 methodId/type/env 描述保持原样；terminal 方法的 env 统一成 {name,value} 数组。
function normalizeAuthMethods(value, protocolVersion) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    if (!isObject(entry)) return entry;
    const method = { ...entry };
    if (protocolVersion === 2) {
      if (method.methodId === undefined && method.id !== undefined) {
        method.methodId = method.id;
        delete method.id;
      }
      if (Array.isArray(method.env)) {
        method.env = method.env.map((item) => isObject(item) ? { name: text(item.name), value: item.value } : item);
      } else if (isObject(method.env)) {
        method.env = Object.entries(method.env).map(([name, item]) => ({ name, value: item }));
      }
    }
    return method;
  });
}

function normalizeCapabilities(value) {
  return isObject(value) ? { ...value } : {};
}

function normalizeVersion(value, fallback) {
  const parsed = Number(value);
  return parsed === 1 || parsed === 2 ? parsed : fallback;
}

function versionOrder(preferredVersion) {
  return Number(preferredVersion) === 2 ? [2, 1] : [1, 2];
}

const MODEL_HINT = /model|模型/i;
const CONFIG_OPTION_METHOD = 'session/set_config_option';
const EFFORT_CATEGORIES = new Set(['thought_level', 'model_config']);

// Agent 对可写配置的声明写法不一：方法名、驼峰名，或宽泛的 configOptions。
function hasConfigOptionCapability(caps) {
  return [
    ['session', 'set_config_option'],
    ['session', 'setConfigOption'],
    ['session', 'config_options'],
    ['session', 'configOptions'],
    ['set_config_option'],
    ['setConfigOption'],
    ['config_options'],
    ['configOptions'],
  ].some((path) => isDeclared(caps, path));
}

function optionCandidates(entry) {
  return Array.isArray(entry?.options) || Array.isArray(entry?.values) ? optionEntries(entry) : [entry];
}

function findConfigOption(configOptions, wanted, categoryMatch) {
  for (const entry of optionEntries(configOptions)) {
    const markers = [entry?.category, entry?.type, entry?.id].map(text);
    if (!markers.some(categoryMatch)) continue;
    const configId = text(entry?.configId ?? entry?.id);
    if (!configId) continue;
    for (const candidate of optionCandidates(entry)) {
      const values = [candidate?.id, candidate?.value, candidate?.name, candidate?.modelId, candidate?.model]
        .map(text).filter(Boolean);
      if (!values.includes(wanted)) continue;
      return {
        configId,
        value: text(candidate?.value ?? candidate?.id ?? candidate?.modelId ?? candidate?.model) || wanted,
        provider: text(candidate?.provider),
      };
    }
  }
  return null;
}

function findModelConfig(configOptions, wanted) {
  return findConfigOption(configOptions, wanted, (marker) => marker === 'model');
}

function findEffortConfig(configOptions, wanted) {
  if (!wanted) return null;
  return findConfigOption(configOptions, wanted, (marker) => EFFORT_CATEGORIES.has(marker));
}

function optionEntries(configOptions) {
  if (Array.isArray(configOptions)) return configOptions;
  if (isObject(configOptions)) {
    if (Array.isArray(configOptions.options)) return configOptions.options;
    if (Array.isArray(configOptions.values)) return configOptions.values;
    return Object.entries(configOptions).map(([id, value]) =>
      isObject(value) ? { id, ...value } : { id, name: String(value) });
  }
  return [];
}

function modelEntries(entry) {
  if (!isObject(entry)) return [];
  const label = `${text(entry.id)} ${text(entry.name)} ${text(entry.type)}`;
  if (Array.isArray(entry.options) || Array.isArray(entry.values)) {
    return MODEL_HINT.test(label) || entry.type === 'model' ? optionEntries(entry) : [];
  }
  if (MODEL_HINT.test(label) || isObject(entry.model) || text(entry.provider)) return [entry];
  return [];
}

function groupsFrom(configOptions) {
  const groups = new Map();
  for (const entry of optionEntries(configOptions)) {
    const candidates = modelEntries(entry);
    if (candidates.length === 0) continue;
    const groupId = text(entry?.id) || text(entry?.name) || 'models';
    const group = groups.get(groupId) || {
      id: groupId,
      name: text(entry?.name) || groupId,
      models: [],
    };
    for (const candidate of candidates) {
      const id = text(candidate?.id ?? candidate?.value ?? candidate?.modelId ?? candidate?.model);
      if (!id || group.models.some((model) => model.id === id)) continue;
      const model = { id, name: text(candidate?.name ?? candidate?.displayName) || id };
      const provider = text(candidate?.provider);
      if (provider) model.provider = provider;
      if (isObject(candidate?.reasoning)) {
        const efforts = Array.isArray(candidate.reasoning.efforts)
          ? candidate.reasoning.efforts
            .filter((effort) => isObject(effort) && text(effort.id))
            .map((effort) => ({
              id: text(effort.id),
              name: text(effort.name) || text(effort.id),
              ...(text(effort.description) ? { description: text(effort.description) } : {}),
            }))
          : [];
        const defaultEffort = text(candidate.reasoning.defaultEffort);
        if (efforts.length || defaultEffort) {
          model.reasoning = {
            ...(efforts.length ? { efforts } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
          };
        }
      }
      group.models.push(model);
    }
    groups.set(groupId, group);
  }
  return [...groups.values()];
}

function currentFrom(configOptions) {
  if (isObject(configOptions)) {
    const direct = text(configOptions.currentValue);
    if (direct) return direct;
  }
  for (const entry of optionEntries(configOptions)) {
    if (!MODEL_HINT.test(`${text(entry?.id)} ${text(entry?.name)} ${text(entry?.type)}`)) continue;
    const value = text(entry?.currentValue ?? entry?.value);
    if (value) return value;
  }
  return null;
}

/** ACP 薄客户端：只认识协议，不知道任何具体 Agent。 */
class AcpClient extends EventEmitter {
  #exitEmitted = false;
  #rootsProvider = null;
  #sessionConfigs = new Map();
  #turns = new Map();
  #cancellable = new Map();
  #pendingPermissions = new Map();
  #pendingInteractions = new Map();
  #catalogConfig = null;
  #catalogProjects = [];

  constructor({ rootsProvider = null } = {}) {
    super();
    this.#rootsProvider = rootsProvider;
    this.peer = null;
    this.child = null;
    this.protocolVersion = null;
    this.agentInfo = null;
    this.capabilities = null;
    this.capabilitySnapshot = null;
    this.authMethods = [];
  }

  get connected() {
    return this.peer !== null;
  }

  async connect({
    command,
    args = [],
    cwd,
    env,
    timeoutMs = 15000,
    preferredVersion,
    createProcess,
    windowsVerbatimArguments = false,
  } = {}) {
    if (this.peer) throw new Error('已经连着 Agent，不能重复连接');
    const processOptions = {
      cwd: cwd || undefined,
      env: env ? { ...process.env, ...env } : undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };
    // 厂商适配器用它返回的假子进程替换 spawn；默认路径与调用签名保持原样。
    const child = typeof createProcess === 'function'
      ? createProcess({ command, args, ...processOptions })
      : spawn(command, args, processOptions);
    const peer = new JsonRpcPeer(child, { onLog: (value) => this.emit('log', value) });
    this.child = child;
    this.peer = peer;
    this.#exitEmitted = false;
    this.#sessionConfigs.clear();
    this.#turns.clear();
    this.#cancellable.clear();
    this.#pendingPermissions.clear();
    this.#pendingInteractions.clear();
    this.capabilitySnapshot = null;
    this.authMethods = [];
    let spawnFailed = false;
    child.on('error', () => {
      spawnFailed = true;
      this.emit('log', 'ACP 进程启动失败，无法建立连接\n');
    });
    peer.on('request', (request) => this.#onRequest(request));
    peer.on('session/update', (params) => this.#onSessionUpdate(params));
    peer.on('$/cancel_request', (params) => this.#onCancelRequest(params));
    peer.on('exit', (info) => this.#onPeerExit(peer, info));

    const versions = versionOrder(preferredVersion);
    try {
      for (const version of versions) {
        if (spawnFailed) break;
        try {
          const result = await peer.send('initialize', this.#initializeParams(version), { timeoutMs });
          this.protocolVersion = normalizeVersion(result?.protocolVersion, version);
          const isV2 = this.protocolVersion === 2;
          const info = isV2 ? result?.info : result?.agentInfo;
          this.agentInfo = isObject(info) ? { ...info } : (info ?? null);
          this.capabilities = normalizeCapabilities(isV2 ? result?.capabilities : result?.agentCapabilities);
          this.authMethods = normalizeAuthMethods(result?.authMethods, this.protocolVersion);
          const authMethods = this.authMethods.map((entry) => isObject(entry) ? { ...entry } : entry);
          this.capabilitySnapshot = isV2 ? {
            protocolVersion: 2,
            agentInfo: this.agentInfo ? { ...this.agentInfo } : null,
            agentCapabilities: null,
            clientCapabilities: null,
            capabilities: { ...this.capabilities },
            info: isObject(result?.info) ? { ...result.info } : (result?.info ?? null),
            authMethods,
          } : {
            protocolVersion: this.protocolVersion,
            agentInfo: this.agentInfo ? { ...this.agentInfo } : null,
            agentCapabilities: { ...this.capabilities },
            clientCapabilities: isObject(result?.clientCapabilities) ? { ...result.clientCapabilities } : null,
            capabilities: null,
            info: null,
            authMethods,
          };
          return result;
        } catch {
          // 当前版本谈不拢就试下一个；原始错误文本可能带授权信息，不外传。
        }
      }
      throw new Error(`ACP 初始化失败：协议版本 ${versions.join('、')} 均未协商成功`);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #initializeParams(protocolVersion) {
    const fsCaps = clientFsCapabilities();
    if (protocolVersion === 2) {
      // v2 只协商版本；交互能力用“对象出现即支持”的口径声明，旧 Agent 会忽略。
      return {
        protocolVersion: 2,
        info: { ...CLIENT_INFO },
        capabilities: { interactions: { request: true }, fs: fsCaps },
      };
    }
    return {
      protocolVersion,
      clientInfo: { ...CLIENT_INFO },
      clientCapabilities: { interactions: { request: true }, fs: fsCaps },
    };
  }

  #emitExit(info) {
    if (this.#exitEmitted) return;
    this.#exitEmitted = true;
    this.emit('exit', info && typeof info === 'object' ? info : { code: null, signal: null });
  }

  #onPeerExit(peer, info) {
    if (this.peer !== peer) return;
    this.#shutdown({
      info: info && typeof info === 'object' ? info : { code: null, signal: null },
      message: 'ACP 进程已退出，轮次取消',
      code: 'agent-exited',
      killChild: false,
    });
  }

  /** 连接断开/关闭的统一收尾：拒绝在途轮次、撤销待答请求、清空连接状态。 */
  #shutdown({ info, message, code, killChild }) {
    const hadPeer = this.peer !== null;
    for (const waiter of [...this.#turns.values()]) {
      const error = new Error(message);
      if (code) error.code = code;
      waiter.reject(error);
    }
    this.#turns.clear();
    for (const [id, pending] of [...this.#pendingPermissions]) {
      try { this.emit('permission-cancelled', { id: pending.request?.id ?? id, request: pending.request }); } catch { /* 单个监听器不影响收尾 */ }
      try { pending.cancel(); } catch { /* 连接已经断了 */ }
    }
    this.#pendingPermissions.clear();
    for (const [id, pending] of [...this.#pendingInteractions]) {
      try { this.emit('interaction-cancelled', { id: pending.request?.id ?? id, request: pending.request }); } catch { /* 单个监听器不影响收尾 */ }
      try { pending.cancel(); } catch { /* 连接已经断了 */ }
    }
    this.#pendingInteractions.clear();
    if (killChild && this.child && !this.child.killed) {
      try { this.child.kill(); } catch { /* 进程已经退出 */ }
    }
    this.peer = null;
    this.child = null;
    this.protocolVersion = null;
    this.agentInfo = null;
    this.capabilities = null;
    this.capabilitySnapshot = null;
    this.authMethods = [];
    this.#sessionConfigs.clear();
    this.#catalogConfig = null;
    this.#catalogProjects = [];
    this.#cancellable.clear();
    if (hadPeer) this.#emitExit(info || { code: null, signal: null });
  }

  // v2 下 session/update 原样转发出去，另外拆出状态给上层；idle 才结束一轮 prompt。
  #onSessionUpdate(params) {
    this.emit('update', params);
    if (this.protocolVersion !== 2) return;
    const update = isObject(params) ? params.update : null;
    if (!isObject(update)) return;
    this.#trackCancellable(params, update);
    if (update.sessionUpdate !== 'state_update') return;
    const state = text(update.state);
    if (!state) return;
    this.emit('state', { state, stopReason: update.stopReason ?? null, sessionId: params.sessionId });
    if (state === 'idle') this.#finishTurn(params.sessionId, update);
  }

  /** v2：只有条目自己声明了 capabilities.cancel，才有资格被逐项取消；清除后同步撤掉。 */
  #trackCancellable(params, update) {
    let kind;
    let id;
    if (update.sessionUpdate === 'tool_call_update') {
      kind = 'tool';
      id = text(update.toolCallId ?? update.toolCall?.id);
    } else if (update.sessionUpdate === 'terminal_update') {
      kind = 'terminal';
      id = text(update.terminalId);
    }
    if (!kind || !id) return;
    const key = `${text(params.sessionId)}\u0000${kind}\u0000${id}`;
    if (!Object.prototype.hasOwnProperty.call(update, 'capabilities')) return;
    const cancel = isObject(update.capabilities) ? update.capabilities.cancel : null;
    if (isObject(cancel) || cancel === true) this.#cancellable.set(key, true);
    else this.#cancellable.delete(key);
  }

  #beginTurn(sessionId) {
    const id = text(sessionId);
    if (this.#turns.has(id)) {
      const error = new Error('该会话已有进行中的轮次，请等待结束或先停止');
      error.code = 'session-busy';
      throw error;
    }
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    promise.catch(() => {});
    const waiter = { sessionId: id, resolve, reject, promise, messageId: null };
    this.#turns.set(id, waiter);
    return waiter;
  }

  #discardTurn(sessionId, waiter) {
    const id = text(sessionId);
    if (this.#turns.get(id) === waiter) this.#turns.delete(id);
  }

  #finishTurn(sessionId, update) {
    const id = text(sessionId);
    const waiter = this.#turns.get(id);
    if (!waiter) return;
    this.#turns.delete(id);
    const stopReason = update?.stopReason ?? null;
    if (stopReason === 'error') {
      const code = typeof update?.error?.code === 'number' ? `（错误码 ${update.error.code}）` : '';
      waiter.reject(new Error(`ACP 轮次失败${code}`));
      return;
    }
    waiter.resolve({
      stopReason,
      sessionId: id,
      ...(waiter.messageId !== null ? { messageId: waiter.messageId } : {}),
    });
  }

  #onRequest({ id, method, params, respond }) {
    if (method === INTERACTION_METHOD) {
      this.#onInteractionRequest({ id, params, respond });
      return;
    }
    if (FS_METHODS.has(method)) {
      void this.#onFsRequest({ method, params, respond });
      return;
    }
    if (method !== 'session/request_permission') {
      respond(undefined, { code: -32601, message: `不支持的 Agent 请求: ${method}` });
      return;
    }
    const options = Array.isArray(params?.options) ? params.options : [];
    const isV2 = this.protocolVersion === 2;
    const send = (payload) => {
      // v1 的 { optionId } 形状一字不动；v2 走协议要求的 outcome 信封。
      if (isV2) {
        respond(payload);
        return;
      }
      if (payload && typeof payload.optionId === 'string' && payload.optionId) {
        respond({ optionId: payload.optionId });
        return;
      }
      // v1 没有 outcome 信封；没有可选的拒绝项时只能回错误，绝不能回一个 allow。
      respond(undefined, { code: -32000, message: '审批未获同意，已按拒绝处理' });
    };
    let answered = false;
    const finish = (payload) => {
      if (answered) return;
      answered = true;
      this.#pendingPermissions.delete(String(id));
      send(payload);
    };
    const reply = (optionId) => finish(isV2
      ? { outcome: { outcome: 'selected', optionId } }
      : { optionId });
    const cancel = () => finish({ outcome: { outcome: 'cancelled' } });
    // 两个版本都记：退出/关闭时要能把手机上的审批卡一并收掉；v1 的 `$/cancel_request` 仍不处理。
    this.#pendingPermissions.set(String(id), { cancel, request: { id, ...params } });
    if (this.listenerCount('permission') === 0) {
      const deny = options.find((o) => String(o.kind || '').startsWith('reject'));
      this.emit('log', '没有审批处理器，工具调用按拒绝处理\n');
      if (deny && deny.optionId !== undefined) reply(deny.optionId);
      else cancel();
      return;
    }
    this.emit('permission', { id, ...params, respond: reply, cancel });
  }

  async #workspaceRoots() {
    const provider = this.#rootsProvider;
    let raw;
    try {
      raw = typeof provider === 'function' ? await provider() : provider;
    } catch {
      raw = [];
    }
    return normalizeRoots(raw);
  }

  /** ACP 客户端 fs 能力：只服务已登记工作区根，其它路径与未知方法都不放行。 */
  async #onFsRequest({ method, params, respond }) {
    const fail = (code, message) => {
      try { respond(undefined, { code, message }); } catch { /* 连接已经断了 */ }
    };
    try {
      const roots = await this.#workspaceRoots();
      if (method === FS_LIST_ROOTS) {
        respond({
          roots: roots.map((root) => ({
            uri: pathToFileURL(root.path).href,
            ...(root.name ? { name: root.name } : {}),
          })),
        });
        return;
      }
      const filePath = resolvedInRoots(params?.path, roots.map((root) => root.path));
      if (!filePath) {
        fail(-32602, '路径不在已登记工作区根内');
        return;
      }
      if (method === FS_READ_TEXT_FILE) {
        const line = params?.line;
        const limit = params?.limit;
        if ((line !== undefined && (!Number.isInteger(line) || line < 1))
          || (limit !== undefined && (!Number.isInteger(limit) || limit < 0))) {
          fail(-32602, 'line/limit 参数无效');
          return;
        }
        let content;
        try {
          content = await fs.readFile(filePath, 'utf8');
        } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'EISDIR') fail(-32002, '文件不存在');
          else fail(-32603, 'ACP 读取文件失败');
          return;
        }
        if (line !== undefined || limit !== undefined) {
          const lines = content.split('\n');
          const start = line === undefined ? 0 : line - 1;
          const end = limit === undefined ? undefined : start + limit;
          content = lines.slice(start, end).join('\n');
        }
        respond({ content });
        return;
      }
      if (typeof params?.content !== 'string') {
        fail(-32602, 'content 参数无效');
        return;
      }
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, params.content, 'utf8');
      respond({});
    } catch {
      fail(-32603, 'ACP 文件系统请求失败');
    }
  }

  /**
   * Agent 发来的通用交互请求。回包由调用方决定，这里只保证“只回一次”、可取消、
   * 并且没有处理器时明确拒绝，避免厂商那一轮永远挂着。
   */
  #onInteractionRequest({ id, params, respond }) {
    const requestId = String(id);
    let answered = false;
    const finish = (payload) => {
      if (answered) return;
      answered = true;
      this.#pendingInteractions.delete(requestId);
      respond(payload);
    };
    const reply = (values) => finish({ outcome: 'submitted', values: isObject(values) ? values : {} });
    const cancel = () => finish({ outcome: 'cancelled' });
    this.#pendingInteractions.set(requestId, { cancel, request: { id, ...params } });
    if (this.listenerCount('interaction') === 0) {
      this.emit('log', '没有交互处理器，这次输入按拒绝处理\n');
      finish({ outcome: 'declined', reason: 'no-handler' });
      return;
    }
    this.emit('interaction', { id, ...params, respond: reply, cancel });
  }

  /** Agent 用 $/cancel_request 撤掉它自己发出的待答请求；只认 v2，且只回第一次。 */
  #onCancelRequest(params) {
    if (this.protocolVersion !== 2) return;
    if (!isObject(params) || params.requestId == null) return;
    const requestId = String(params.requestId);
    const permission = this.#pendingPermissions.get(requestId);
    if (permission) {
      this.emit('permission-cancelled', { id: params.requestId, request: permission.request });
      permission.cancel();
      return;
    }
    const interaction = this.#pendingInteractions.get(requestId);
    if (!interaction) return;
    this.emit('interaction-cancelled', { id: params.requestId, request: interaction.request });
    interaction.cancel();
  }

  can(method) {
    let name = Object.prototype.hasOwnProperty.call(METHOD_ALIASES, method)
      ? METHOD_ALIASES[method]
      : method;
    if (typeof name !== 'string' || name === '') return false;
    if (CORE_METHODS.has(name)) return true;
    const caps = this.capabilities;
    if (!isObject(caps)) return false;
    if (this.protocolVersion === 2) {
      if (name === 'authenticate') name = 'auth/login';
      if (name === 'auth/login' || name === 'auth/logout') return this.authMethods.length > 0;
      if ((V2_SESSION_BASELINE.has(name) || name === 'session/load') && isObject(caps.session)) return true;
      if (V2_ITEM_CANCEL_METHODS.has(name)) return true;
      if (name === CONFIG_OPTION_METHOD && hasConfigOptionCapability(caps)) return true;
      return methodPaths(name).some((path) => isDeclaredV2(caps, path));
    }
    if (name === CONFIG_OPTION_METHOD && hasConfigOptionCapability(caps)) return true;
    if (isDeclaredV1Capability(caps, name)) return true;
    return methodPaths(name).some((path) => isDeclared(caps, path));
  }

  /**
   * 只读：初始化握手里 Agent 自己报的 prompt 内容能力。
   * v1 在 agentCapabilities.promptCapabilities，v2 在 capabilities.prompt。
   * 没报的格子是 null（未知，不能当成不支持）；只有明确的 false 才是否定。
   */
  promptCapabilities() {
    const caps = isObject(this.capabilities) ? this.capabilities : {};
    const raw = this.protocolVersion === 2
      ? (isObject(caps.prompt) ? caps.prompt : null)
      : (isObject(caps.promptCapabilities) ? caps.promptCapabilities : null);
    const flag = (name) => (raw && typeof raw[name] === 'boolean' ? raw[name] : null);
    return {
      image: flag('image'),
      audio: flag('audio'),
      embeddedContext: flag('embeddedContext'),
    };
  }

  #assertCan(method) {
    if (this.can(method)) return;
    throw new Error(`ACP Agent 未声明可选能力 ${method}，已阻止调用`);
  }

  async #request(method, params = {}, options) {
    if (!this.peer) throw this.#notConnected('请求');
    this.#assertCan(method);
    try {
      return await this.peer.send(method, params, options);
    } catch (error) {
      const code = typeof error?.code === 'number' ? `（错误码 ${error.code}）` : '';
      throw new Error(`ACP 请求 ${method} 失败${code}`);
    }
  }

  async #notify(method, params = {}) {
    if (!this.peer) throw this.#notConnected('通知');
    this.#assertCan(method);
    try {
      return await this.peer.notify(method, params);
    } catch (error) {
      const code = typeof error?.code === 'number' ? `（错误码 ${error.code}）` : '';
      throw new Error(`ACP 通知 ${method} 失败${code}`);
    }
  }

  /** 未连接是「这台电脑上的 Agent 还没启动」，不是协议故障；给调用方一个能认的 code。 */
  #notConnected(kind) {
    const error = new Error(`ACP 客户端未连接或已关闭，无法发送${kind}`);
    error.code = 'agent-not-connected';
    return error;
  }

  #rememberSession(sessionId, result) {
    const id = text(sessionId);
    if (!id || !isObject(result)) return;
    const stored = this.#sessionConfigs.get(id) || { configOptions: [], modes: null };
    if (result.configOptions !== undefined) stored.configOptions = result.configOptions;
    if (result.modes !== undefined) stored.modes = result.modes;
    this.#sessionConfigs.set(id, stored);
  }

  #configOptionParams(sessionId, configId, value) {
    const params = { sessionId, configId, value };
    if (this.protocolVersion === 2) {
      params.type = typeof value === 'boolean' ? 'boolean' : 'id';
    }
    return params;
  }

  listSessions(params = {}) {
    return this.#request('session/list', params).then((result) => {
      if (isObject(result) && result.configOptions !== undefined) {
        this.#catalogConfig = {
          configOptions: result.configOptions,
          modes: result.modes ?? null,
        };
      }
      const projects = this.can('project/list') ? projectsFromSessionPage(result, Boolean(params?.cursor)) : result?.projects;
      if (Array.isArray(projects)) {
        this.#catalogProjects = projects
          .filter((project) => isObject(project))
          .map((project) => ({
            ...project,
            paths: Array.isArray(project.paths) ? [...project.paths] : [],
          }));
      }
      return result;
    });
  }

  projects() {
    return this.#catalogProjects.map((project) => ({
      ...project,
      paths: [...(project.paths || [])],
    }));
  }

  /**
   * 向适配器要一份最新的项目清单。不支持项目清单的 Agent 返回 null ——
   * 「不支持」与「一个项目都没有」必须能分开，后者意味着要把本地登记清空。
   */
  async listProjects() {
    if (!this.can('project/list')) return null;
    this.#catalogProjects = await readProjectPages(
      cursor => this.#request('project/list', cursor ? { cursor } : {}),
      page => Array.isArray(page) ? page : page?.projects,
    );
    return this.projects();
  }

  /** 新建 Codex 项目（即工作区）。能力闸由 #request 统一把守。 */
  createProject(payload = {}) {
    return this.#request('project/create', isObject(payload) ? payload : {});
  }

  updateProject(payload = {}) {
    return this.#request('project/update', isObject(payload) ? payload : {});
  }

  deleteProject(projectId) {
    const id = text(projectId);
    if (!id) return Promise.reject(new Error('删除项目需要 projectId'));
    return this.#request('project/delete', { projectId: id });
  }

  moveProject(payload = {}) {
    return this.#request('project/move', isObject(payload) ? payload : {});
  }

  sessions(params = {}) {
    return this.listSessions(params);
  }

  newSession(options = {}) {
    const { cwd, mcpServers = [], ...rest } = options || {};
    return this.#request('session/new', { cwd, mcpServers, ...rest }).then((result) => {
      this.#rememberSession(result?.sessionId, result);
      return result;
    });
  }

  loadSession(options = {}) {
    if (this.protocolVersion === 2) return this.resumeSession(options);
    const { sessionId, cwd, mcpServers = [], ...rest } = options || {};
    return this.#request('session/load', { sessionId, cwd, mcpServers, ...rest }).then((result) => {
      this.#rememberSession(result?.sessionId || sessionId, result);
      return result;
    });
  }

  resumeSession(options = {}) {
    const { sessionId, replayFrom, cwd, mcpServers = [], ...rest } = isObject(options) ? options : {};
    const params = { sessionId };
    if (cwd !== undefined) params.cwd = cwd;
    if (replayFrom !== undefined) params.replayFrom = replayFrom;
    params.mcpServers = mcpServers;
    Object.assign(params, rest);
    return this.#request('session/resume', params).then((result) => {
      this.#rememberSession(result?.sessionId || sessionId, result);
      return result;
    });
  }

  prompt(sessionIdOrOptions, textOrBlocks, options = {}) {
    let sessionId = sessionIdOrOptions;
    let promptInput = textOrBlocks;
    let opts = isObject(options) ? options : {};
    if (isObject(sessionIdOrOptions) && textOrBlocks === undefined) {
      opts = sessionIdOrOptions;
      sessionId = opts.sessionId;
      promptInput = opts.prompt ?? opts.text ?? opts.blocks;
    }
    const prompt = Array.isArray(promptInput) ? promptInput : [{ type: 'text', text: promptInput }];
    const params = { sessionId, prompt };
    if (opts.idempotencyKey !== undefined) params.idempotencyKey = opts.idempotencyKey;
    const id = text(sessionId);
    if (this.protocolVersion !== 2) {
      return this.#request('session/prompt', params, { timeoutMs: 0 });
    }
    // v2：先挂好等待者再发请求，回包只是插入确认，真正的结果等 idle state_update。
    let waiter;
    try {
      waiter = this.#beginTurn(id);
    } catch (error) {
      return Promise.reject(error);
    }
    const ack = this.#request('session/prompt', params, { timeoutMs: 0 });
    const observationMs = this.child?.promptObservationTimeoutMs;
    return (async () => {
      try {
        const result = await ack;
        waiter.messageId = result?.messageId ?? null;
      } catch (error) {
        this.#discardTurn(id, waiter);
        throw error;
      }
      if (!(Number.isFinite(observationMs) && observationMs > 0)) return waiter.promise;
      // 已收到本发的插入回执。等不到结束帧也保留 busy 和订阅，迟到的 idle 才能释放这轮。
      const timer = setTimeout(() => {
        waiter.reject(Object.assign(new Error('等待原轮结束超时，仍在核对'), { code: 'prompt-observation-timeout' }));
      }, observationMs);
      timer.unref?.();
      try { return await waiter.promise; } finally { clearTimeout(timer); }
    })();
  }

  /** 供镜像层查询该会话是否已有 v2 轮次在等 idle；v1 适配器自行拦截并发。 */
  isBusy(sessionId) {
    return this.#turns.has(text(sessionId));
  }

  cancel(sessionId) {
    return this.#notify('session/cancel', { sessionId });
  }

  /** 同步进入当前适配器；普通 stdio Agent 没有按投递停止的能力。 */
  cancelPromptIfCurrent(sessionId, requestId) {
    if (!this.connected || !requestId || typeof this.child?.cancelPromptIfCurrent !== 'function') return false;
    return this.child.cancelPromptIfCurrent(sessionId, requestId);
  }

  #assertV2(feature) {
    if (this.protocolVersion === 2) return;
    throw new Error(`ACP ${feature} 只在 v2 可用，当前是 v${this.protocolVersion ?? '未协商'}，已阻止调用`);
  }

  /** v2 逐项取消工具调用：条目没声明 capabilities.cancel 就明确拒绝，不发 RPC。 */
  async cancelToolCall(paramsOrSessionId, toolCallId) {
    const spec = typeof paramsOrSessionId === 'string'
      ? { sessionId: paramsOrSessionId, toolCallId }
      : (isObject(paramsOrSessionId) ? { ...paramsOrSessionId } : {});
    const sessionId = text(spec.sessionId);
    const id = text(spec.toolCallId);
    this.#assertV2('逐项取消工具调用');
    if (!sessionId || !id) throw new Error('sessionId 与 toolCallId 不能为空，无法取消工具调用');
    if (!this.#cancellable.get(`${sessionId}\u0000tool\u0000${id}`)) {
      throw new Error(`工具调用 ${id} 未声明 capabilities.cancel，已阻止逐项取消`);
    }
    return this.#request('tool_call/cancel', { sessionId, toolCallId: id });
  }

  /** v2 逐项取消终端：只对声明过 capabilities.cancel 的 terminal 发请求。 */
  async cancelTerminal(paramsOrSessionId, terminalId) {
    const spec = typeof paramsOrSessionId === 'string'
      ? { sessionId: paramsOrSessionId, terminalId }
      : (isObject(paramsOrSessionId) ? { ...paramsOrSessionId } : {});
    const sessionId = text(spec.sessionId);
    const id = text(spec.terminalId);
    this.#assertV2('逐项取消终端');
    if (!sessionId || !id) throw new Error('sessionId 与 terminalId 不能为空，无法取消终端');
    if (!this.#cancellable.get(`${sessionId}\u0000terminal\u0000${id}`)) {
      throw new Error(`终端 ${id} 未声明 capabilities.cancel，已阻止逐项取消`);
    }
    return this.#request('terminal/cancel', { sessionId, terminalId: id });
  }

  setTitle(sessionId, title) {
    return this.#request('session/set_title', { sessionId, title });
  }

  authStatus(params = {}) {
    return this.#request('auth/status', params);
  }

  authenticate(params = {}) {
    const method = this.protocolVersion === 2 ? 'auth/login' : 'authenticate';
    return this.#request(method, params);
  }

  authLogin(params = {}) {
    const payload = typeof params === 'string' ? { methodId: params } : params;
    return this.#request('auth/login', payload);
  }

  authLogout(params = {}) {
    return this.#request('auth/logout', params);
  }

  login(params = {}) {
    return this.authLogin(params);
  }

  logout(params = {}) {
    return this.authLogout(params);
  }

  forkSession(params = {}) {
    const payload = typeof params === 'string' ? { sessionId: params } : params;
    return this.#request('session/fork', payload);
  }

  async setConfigOption(options = {}) {
    const { sessionId, configId, value } = isObject(options) ? options : {};
    const id = text(sessionId);
    const config = text(configId);
    if (!id || !config || value === undefined || value === null) {
      throw new Error('sessionId、configId 与 value 不能为空，无法设置配置项');
    }
    if (!hasConfigOptionCapability(this.capabilities)) {
      throw new Error('这个 Agent 不支持设置配置项，已阻止调用');
    }
    const result = await this.#request(CONFIG_OPTION_METHOD, this.#configOptionParams(id, config, value));
    const returned = Array.isArray(result) ? result
      : (isObject(result) && result.configOptions !== undefined ? result.configOptions : null);
    if (returned !== null) this.#rememberSession(id, { configOptions: returned });
    return { ok: true, value };
  }

  async setModel(paramsOrSessionId, modelArg) {
    const spec = typeof paramsOrSessionId === 'string'
      ? { sessionId: paramsOrSessionId, model: modelArg }
      : (isObject(paramsOrSessionId) ? { ...paramsOrSessionId } : {});
    const sessionId = text(spec.sessionId);
    const wanted = text(spec.model ?? spec.modelId);
    if (!sessionId || !wanted) throw new Error('sessionId 与 model 不能为空，无法切换模型');

    const stored = this.#sessionConfigs.get(sessionId) || { configOptions: [], modes: null };
    const catalogOptions = this.#catalogConfig ? this.#catalogConfig.configOptions : [];
    let modelConfig = findModelConfig(stored.configOptions, wanted);
    let configOptions = stored.configOptions;
    if (!modelConfig) {
      modelConfig = findModelConfig(catalogOptions, wanted);
      if (modelConfig) configOptions = catalogOptions;
    }
    if (!modelConfig) {
      // 本地目录没有这个模型时才走老的 session/set_model，而且要 Agent 明确声明过。
      if (!this.can('setModel')) throw new Error('这个 Agent 不支持切换模型');
      const payload = { sessionId, model: wanted };
      const provider = text(spec.provider);
      const reasoningEffort = text(spec.reasoningEffort);
      if (provider) payload.provider = provider;
      if (reasoningEffort) payload.reasoningEffort = reasoningEffort;
      await this.#request('session/set_model', payload);
      return {
        ok: true,
        selected: { provider: provider || '', model: wanted, ...(reasoningEffort ? { reasoningEffort } : {}) },
      };
    }

    const effort = text(spec.reasoningEffort);
    const effortConfig = findEffortConfig(configOptions, effort)
      || findEffortConfig(stored.configOptions, effort)
      || findEffortConfig(catalogOptions, effort);
    await this.setConfigOption({ sessionId, configId: modelConfig.configId, value: modelConfig.value });
    if (effortConfig) {
      await this.setConfigOption({ sessionId, configId: effortConfig.configId, value: effortConfig.value });
    }
    const selected = {
      provider: text(spec.provider) || modelConfig.provider || modelConfig.configId,
      model: modelConfig.value,
      ...(effortConfig ? { reasoningEffort: effort } : {}),
    };
    return { ok: true, selected };
  }

  async closeSession(sessionId) {
    const id = text(sessionId);
    const result = this.protocolVersion === 2
      ? await this.#request('session/close', { sessionId })
      : await this.#notify('session/close', { sessionId });
    if (id) {
      for (const key of this.#cancellable.keys()) {
        if (key.startsWith(`${id}\u0000`)) this.#cancellable.delete(key);
      }
      this.#sessionConfigs.delete(id);
      disposeV2EventState(id);
    }
    return result;
  }

  /**
   * 原生归档（只有声明了 `capabilities.session.archive` 的适配器才有，目前是 Codex 桌面端）。
   *
   * 未声明的 Agent 会在 `#request` 的能力闸上抛错，调用方据此退回只写本地登记；
   * 声明了却失败的错误原样上抛，让手机看到真实的失败原因，而不是「已归档」的假象。
   */
  archiveSession(sessionId) {
    const id = text(sessionId);
    if (!id) return Promise.reject(new Error('归档需要 sessionId'));
    return this.#request('session/archive', { sessionId: id });
  }

  /** 取消原生归档；与 archiveSession 同一套能力闸。 */
  unarchiveSession(sessionId) {
    const id = text(sessionId);
    if (!id) return Promise.reject(new Error('取消归档需要 sessionId'));
    return this.#request('session/unarchive', { sessionId: id });
  }

  /** 只从 session/new 与 session/load 已经拿到的选项合成目录，不编造任何 id。 */
  models() {
    const groups = new Map();
    let current = null;
    const sources = [
      ...this.#sessionConfigs.values(),
      ...(this.#catalogConfig ? [this.#catalogConfig] : []),
    ];
    for (const stored of sources) {
      for (const group of groupsFrom(stored.configOptions)) {
        const found = groups.get(group.id);
        if (!found) {
          groups.set(group.id, group);
          continue;
        }
        for (const model of group.models) {
          if (!found.models.some((item) => item.id === model.id)) found.models.push(model);
        }
      }
      if (current === null) current = currentFrom(stored.configOptions);
    }
    return { ok: true, groups: [...groups.values()], current };
  }

  configOptions(sessionId) {
    const id = text(sessionId);
    const stored = this.#sessionConfigs.get(id) || { configOptions: [], modes: null };
    return {
      ok: true,
      sessionId: id,
      configOptions: stored.configOptions,
      modes: stored.modes,
      groups: groupsFrom(stored.configOptions),
      current: currentFrom(stored.configOptions),
    };
  }

  /** 会话列表回带的默认配置项（`session/list` 的 configOptions），新对话页读快速档开关用。 */
  catalogConfigOptions() {
    return Array.isArray(this.#catalogConfig?.configOptions) ? this.#catalogConfig.configOptions : [];
  }

  close() {
    const peer = this.peer;
    if (peer && typeof peer.close === 'function') {
      try { peer.close('ACP 客户端已关闭，轮次取消'); } catch { /* 连接已经断了 */ }
    }
    this.#shutdown({
      info: { code: null, signal: null, reason: 'client-closed' },
      message: 'ACP 客户端已关闭，轮次取消',
      code: 'client-closed',
      killChild: true,
    });
  }
}

module.exports = { AcpClient };
