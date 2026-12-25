'use strict';

// 2026-12-23：用途——桌面端工作区登记：路径哈希 id、原子落盘与原地更新，顺带持久工作区顺序与会话归属。
// 2026-12-16：路径按原样保存，末尾空格属于目录名，不当普通文本裁掉。
// 2026-12-12：桌面端工作区登记。登记只由本机配置口调用，手机请求只能经
// apiProxy.workspace.list 读清单；这里不建登记目录、不往登记目录写文件，
// 只把状态原子落到 configPath。归档/置顶集合参与 revision，但不混进 items。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATE_VERSION = 1;

function failure(code, message) {
  return { ok: false, error: { code, message } };
}

function digest(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function workspaceIdOf(target) {
  return `ws-${digest(target).slice(0, 12)}`;
}

function uniqueStrings(value) {
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item === 'string' && item && !out.includes(item)) out.push(item);
  }
  return out;
}

function copyItem(item) {
  return {
    workspaceId: item.workspaceId,
    path: item.path,
    title: item.title,
    sessionIds: [...item.sessionIds],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function revisionOf(items, archivedSessionIds, pinnedSessionIds) {
  return digest(JSON.stringify({ items, archivedSessionIds, pinnedSessionIds })).slice(0, 16);
}

function emptyState() {
  return {
    version: STATE_VERSION,
    workspaces: [],
    workspaceOrder: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
}

/**
 * 读已落盘的登记状态。配置损坏时报错而不是当空表处理：空表会通过 emptyConfirmed
 * 变成权威清单，把用户已登记的工作区从手机上抹掉。
 */
function loadState(configPath) {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`工作区配置不是合法 JSON: ${configPath}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`工作区配置形状异常: ${configPath}`);
  }

  const workspaces = [];
  const usedSessions = new Set();
  for (const row of Array.isArray(data.workspaces) ? data.workspaces : []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const raw = typeof row.path === 'string' ? row.path : '';
    if (!raw || !path.isAbsolute(raw)) continue;
    const target = path.resolve(raw);
    const id = typeof row.workspaceId === 'string' && row.workspaceId
      ? row.workspaceId
      : workspaceIdOf(target);
    if (workspaces.some((item) => item.workspaceId === id || item.path === target)) continue;
    const sessionIds = uniqueStrings(row.sessionIds).filter((sessionId) => {
      if (usedSessions.has(sessionId)) return false;
      usedSessions.add(sessionId);
      return true;
    });
    workspaces.push({
      workspaceId: id,
      path: target,
      title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : (path.basename(target) || target),
      sessionIds,
      createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0,
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    });
  }

  const knownIds = new Set(workspaces.map((item) => item.workspaceId));
  const workspaceOrder = uniqueStrings(data.workspaceOrder).filter((id) => knownIds.has(id));
  for (const item of workspaces) {
    if (!workspaceOrder.includes(item.workspaceId)) workspaceOrder.push(item.workspaceId);
  }

  return {
    version: STATE_VERSION,
    workspaces,
    workspaceOrder,
    archivedSessionIds: uniqueStrings(data.archivedSessionIds),
    pinnedSessionIds: uniqueStrings(data.pinnedSessionIds),
  };
}

/**
 * 登记的硬边界：绝对路径、没有 .. 段、已经存在的目录。路径只做 resolve 规范化，
 * 不创建目录、不写登记目录里的任何文件。
 */
function normalizeForRegister(input) {
  if (typeof input !== 'string' || input === '') return { error: 'path 必须是非空字符串' };
  const raw = input;
  if (raw.includes('\0')) return { error: 'path 不能包含空字符' };
  if (!path.isAbsolute(raw)) return { error: '只接受绝对路径' };
  if (raw.split(/[\\/]+/).includes('..')) return { error: 'path 不接受 .. 穿越' };

  const target = path.resolve(raw);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { error: `路径不存在或不可访问: ${target}` };
    }
    throw error;
  }
  if (!stat.isDirectory()) return { error: `路径不是目录: ${target}` };
  return { value: target };
}

function createWorkspaceRegistry({ configPath, initialRoots = [] } = {}) {
  if (typeof configPath !== 'string' || configPath.trim() === '') {
    throw new TypeError('configPath 必须是非空字符串');
  }
  const configFile = path.resolve(configPath);
  const state = loadState(configFile);

  /** 只写 configPath 自己所在的目录，绝不碰登记目录。 */
  function persist() {
    const dir = path.dirname(configFile);
    fs.mkdirSync(dir, { recursive: true });
    const temp = path.join(dir, `.${path.basename(configFile)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(temp, configFile);
    } catch (error) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // 临时文件可能还没建出来，原错误才是要紧的。
      }
      throw error;
    }
  }

  function addRoot(rawPath, title) {
    const normalized = normalizeForRegister(rawPath);
    if (normalized.error) return { error: normalized.error };
    const target = normalized.value;
    if (state.workspaces.some((item) => item.path === target)) return { duplicate: true, path: target };
    const now = Date.now();
    const item = {
      workspaceId: workspaceIdOf(target),
      path: target,
      title: typeof title === 'string' && title.trim() ? title.trim() : (path.basename(target) || target),
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    };
    state.workspaces.push(item);
    state.workspaceOrder.push(item.workspaceId);
    persist();
    return { item };
  }

  // 初始根来自本机配置，不是手机请求；无效配置直接报错，重复的按已登记跳过。
  for (const root of Array.isArray(initialRoots) ? initialRoots : []) {
    const added = addRoot(root, undefined);
    if (added.error) throw new Error(`initialRoots: ${added.error}`);
  }

  function orderedWorkspaces() {
    const rank = new Map(state.workspaceOrder.map((id, index) => [id, index]));
    return [...state.workspaces]
      .sort((a, b) => (rank.get(a.workspaceId) ?? Infinity) - (rank.get(b.workspaceId) ?? Infinity));
  }

  function list() {
    const marked = orderedWorkspaces().map(copyItem);
    return {
      ok: true,
      items: marked,
      generatedAt: Date.now(),
      revision: revisionOf(marked, state.archivedSessionIds, state.pinnedSessionIds),
      emptyConfirmed: marked.length === 0,
    };
  }

  function roots() {
    return orderedWorkspaces().map((item) => item.path);
  }

  function byId(id) {
    const item = state.workspaces.find((row) => row.workspaceId === id);
    return item ? { ok: true, item: copyItem(item) } : null;
  }

  function register(options) {
    const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const added = addRoot(input.path, input.title);
    if (added.error) return failure('bad-path', added.error);
    if (added.duplicate) return failure('duplicate-path', `工作区路径已登记: ${added.path}`);
    return { ok: true, item: copyItem(added.item) };
  }

  function unregister(id) {
    const index = state.workspaces.findIndex((item) => item.workspaceId === id);
    if (index < 0) return failure('not-found', `工作区不存在: ${String(id)}`);
    const [removed] = state.workspaces.splice(index, 1);
    const orderIndex = state.workspaceOrder.indexOf(removed.workspaceId);
    if (orderIndex >= 0) state.workspaceOrder.splice(orderIndex, 1);
    persist();
    return { ok: true, workspaceId: removed.workspaceId };
  }

  /**
   * 原地原子改一行：路径变动按既有哈希算出新 workspaceId，标题/路径冲突与路径边界
   * 全部在写盘前校验；sessionIds 是行级权威归属，改路径时一并跟着行迁走。
   */
  function update(options) {
    const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const index = state.workspaces.findIndex((item) => item.workspaceId === input.workspaceId);
    if (index < 0) return failure('not-found', `工作区不存在: ${String(input.workspaceId)}`);
    const previous = state.workspaces[index];
    const patch = {};

    if (Object.prototype.hasOwnProperty.call(input, 'path')) {
      const normalized = normalizeForRegister(input.path);
      if (normalized.error) return failure('bad-path', normalized.error);
      const target = normalized.value;
      if (state.workspaces.some((item, at) => at !== index && item.path === target)) {
        return failure('duplicate-path', `工作区路径已登记: ${target}`);
      }
      patch.path = target;
      patch.workspaceId = workspaceIdOf(target);
    }

    if (Object.prototype.hasOwnProperty.call(input, 'title')) {
      if (typeof input.title !== 'string' || input.title.trim() === '') {
        return failure('bad-title', 'title 必须是非空字符串');
      }
      const title = input.title.trim();
      if (state.workspaces.some((item, at) => at !== index && item.title === title)) {
        return failure('workspace/name-conflict', `工作区名称已存在: ${title}`);
      }
      patch.title = title;
    }

    let sessionIds;
    if (Object.prototype.hasOwnProperty.call(input, 'sessionIds')) {
      if (!Array.isArray(input.sessionIds)) return failure('bad-request', 'sessionIds 必须是数组');
      sessionIds = uniqueStrings(input.sessionIds);
    }

    const nextId = patch.workspaceId || previous.workspaceId;
    if (nextId !== previous.workspaceId
      && state.workspaces.some((item, at) => at !== index && item.workspaceId === nextId)) {
      return failure('duplicate-path', `工作区路径已登记: ${patch.path}`);
    }

    const updated = {
      ...previous,
      ...patch,
      createdAt: previous.createdAt,
      updatedAt: Date.now(),
    };
    if (sessionIds !== undefined) {
      const owned = new Set(sessionIds);
      for (const item of state.workspaces) {
        if (item === previous) continue;
        item.sessionIds = item.sessionIds.filter((id) => !owned.has(id));
      }
      updated.sessionIds = sessionIds;
    }
    state.workspaces[index] = updated;
    const orderIndex = state.workspaceOrder.indexOf(previous.workspaceId);
    if (orderIndex >= 0) state.workspaceOrder[orderIndex] = nextId;
    else state.workspaceOrder.push(nextId);
    persist();
    return { ok: true, item: copyItem(updated), previousWorkspaceId: previous.workspaceId };
  }

  function setWorkspaceOrder(workspaceIds) {
    if (!Array.isArray(workspaceIds)) return failure('bad-request', 'workspaceIds 必须是数组');
    const knownIds = new Set(state.workspaces.map((item) => item.workspaceId));
    const next = uniqueStrings(workspaceIds).filter((id) => knownIds.has(id));
    for (const item of orderedWorkspaces()) {
      if (!next.includes(item.workspaceId)) next.push(item.workspaceId);
    }
    state.workspaceOrder = next;
    persist();
    return { ok: true, workspaceIds: [...next] };
  }

  function changeSessionFlag(kind, sessionId, present) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return failure('bad-request', 'sessionId 必须是非空字符串');
    }
    const id = sessionId.trim();
    const ids = kind === 'archived' ? state.archivedSessionIds : state.pinnedSessionIds;
    const index = ids.indexOf(id);
    if (present && index < 0) ids.push(id);
    else if (!present && index >= 0) ids.splice(index, 1);
    else return { ok: true, sessionId: id, changed: false };
    persist();
    return { ok: true, sessionId: id, changed: true };
  }

  function archivedSessionIds() {
    return [...state.archivedSessionIds];
  }

  function pinnedSessionIds() {
    return [...state.pinnedSessionIds];
  }

  function snapshot() {
    const workspaces = orderedWorkspaces().map(copyItem);
    return {
      version: STATE_VERSION,
      workspaces,
      archivedSessionIds: archivedSessionIds(),
      pinnedSessionIds: pinnedSessionIds(),
      generatedAt: Date.now(),
      revision: revisionOf(workspaces, state.archivedSessionIds, state.pinnedSessionIds),
    };
  }

  return {
    list,
    roots,
    byId,
    register,
    unregister,
    update,
    setWorkspaceOrder,
    workspaceOrder: () => [...state.workspaceOrder],
    archiveSession: (sessionId) => changeSessionFlag('archived', sessionId, true),
    unarchiveSession: (sessionId) => changeSessionFlag('archived', sessionId, false),
    pinSession: (sessionId) => changeSessionFlag('pinned', sessionId, true),
    unpinSession: (sessionId) => changeSessionFlag('pinned', sessionId, false),
    archivedSessionIds,
    pinnedSessionIds,
    snapshot,
  };
}

module.exports = { createWorkspaceRegistry };
