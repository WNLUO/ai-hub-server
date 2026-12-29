'use strict';

// 已知 Agent 的归档与旧编号一起原子落盘，重启后仍能区分另一 Agent 的同号会话。
// 2026-12-29：项目清单和本地登记共用根目录判据，目录暂未挂载时仍按原路径识别。
// 2026-12-23：用途——桌面端工作区登记：路径哈希 id、原子落盘与原地更新，顺带持久工作区顺序与会话归属。
// 2026-12-16：路径按原样保存，末尾空格属于目录名，不当普通文本裁掉。
// 2026-12-12：桌面端工作区登记。登记只由本机配置口调用，手机请求只能经
// apiProxy.workspace.list 读清单；这里不建登记目录、不往登记目录写文件，
// 只把状态原子落到 configPath。归档/置顶集合参与 revision，但不混进 items。
// 2026-12-27：项目清单对齐（reconcileProjects）——Codex 桌面端的项目是权威清单，增/改/删/排序
// 一次落盘，保留本地会话归属；多目录项目把全部根路径带进 directories。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { projectRoot } = require('./desktop-project-list.js');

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
    ...(Array.isArray(item.directories) && item.directories.length > 1
      ? { directories: [...item.directories] }
      : {}),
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
    archiveOwners: [],
    pinnedSessionIds: [],
    pendingProjectDeletes: [],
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
    const directories = uniqueStrings(row.directories)
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => path.resolve(dir));
    workspaces.push({
      workspaceId: id,
      path: target,
      title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : (path.basename(target) || target),
      sessionIds,
      ...(directories.length > 1 ? { directories } : {}),
      createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0,
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    });
  }

  const knownIds = new Set(workspaces.map((item) => item.workspaceId));
  const workspaceOrder = uniqueStrings(data.workspaceOrder).filter((id) => knownIds.has(id));
  for (const item of workspaces) {
    if (!workspaceOrder.includes(item.workspaceId)) workspaceOrder.push(item.workspaceId);
  }

  const archivedSessionIds = uniqueStrings(data.archivedSessionIds);
  const archivedIds = new Set(archivedSessionIds);
  const archiveOwners = (Array.isArray(data.archiveOwners) ? data.archiveOwners : [])
    .filter(row => archivedIds.has(row?.sessionId) && typeof row.source === 'string' && row.source.startsWith('desktop:') && row.source.length > 8);
  return {
    version: STATE_VERSION,
    workspaces,
    workspaceOrder,
    archivedSessionIds,
    archiveOwners,
    pinnedSessionIds: uniqueStrings(data.pinnedSessionIds),
    pendingProjectDeletes: uniqueStrings(data.pendingProjectDeletes)
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => path.resolve(dir)),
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

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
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
    // 用户重新添加这个目录：撤销之前留下的待补删，别让下一次清单对齐又把它藏起来。
    if (state.pendingProjectDeletes.includes(target)) {
      state.pendingProjectDeletes = state.pendingProjectDeletes.filter((dir) => dir !== target);
    }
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

  /**
   * 用宿主报上来的项目清单对齐本地登记。
   *
   * 只在宿主明确支持项目清单时调用：这里的「不在清单里」就是删除，不能拿空数组当
   * 「没取到」——调用方负责在取不到时直接抛错、不要进来。登记里由手机手动加、但宿主
   * 项目里还没有的条目会被移除；写路径会先把它建成宿主项目再登记（见 project-sync）。
   */
  function reconcileProjects(projects) {
    const previous = new Map(state.workspaces.map((item) => [item.path, item]));
    const pendingBefore = [...state.pendingProjectDeletes];
    const hidden = new Set(pendingBefore);
    const seenProjectPaths = new Set();
    const now = Date.now();
    const added = [];
    const updated = [];
    const next = [];
    const seen = new Set();
    for (const project of Array.isArray(projects) ? projects : []) {
      if (!project || typeof project !== 'object') continue;
      const rawPaths = Array.isArray(project.paths)
        ? project.paths
        : (Array.isArray(project.roots)
          ? project.roots.map((root) => (root && typeof root === 'object' ? root.path : root))
          : []);
      const directories = [];
      for (const raw of rawPaths) {
        const resolved = projectRoot(raw);
        if (resolved && !directories.includes(resolved)) directories.push(resolved);
      }
      if (!directories.length) continue;
      for (const dir of directories) seenProjectPaths.add(dir);
      // 用户已经删过、但 Codex 还没补删的项目先别放回列表；补删成功后由项目清单自然消失。
      if (directories.some((dir) => hidden.has(dir))) continue;
      // 项目换过主目录/根顺序时，只要还有一条根落在旧登记上就复用旧行，避免 workspaceId 漂移。
      const existing = directories.map((dir) => previous.get(dir)).find(Boolean) || null;
      const primary = existing ? existing.path : directories.find(isDirectory);
      if (!primary || seen.has(primary)) continue;
      seen.add(primary);
      const orderedDirectories = [primary, ...directories.filter((dir) => dir !== primary)];
      const title = typeof project.name === 'string' && project.name.trim()
        ? project.name.trim()
        : (path.basename(primary) || primary);
      const nextDirectories = orderedDirectories.length > 1 ? orderedDirectories : undefined;
      if (!existing) {
        const item = {
          workspaceId: workspaceIdOf(primary),
          path: primary,
          title,
          sessionIds: [],
          ...(nextDirectories ? { directories: nextDirectories } : {}),
          createdAt: now,
          updatedAt: now,
        };
        added.push(item.workspaceId);
        next.push(item);
        continue;
      }
      previous.delete(existing.path);
      const changedTitle = existing.title !== title;
      const changedDirectories = JSON.stringify(existing.directories || []) !== JSON.stringify(nextDirectories || []);
      if (changedTitle || changedDirectories) {
        const item = {
          ...existing,
          title,
          ...(nextDirectories ? { directories: nextDirectories } : {}),
          updatedAt: now,
        };
        if (!nextDirectories) delete item.directories;
        updated.push(existing.workspaceId);
        next.push(item);
        continue;
      }
      next.push(existing);
    }
    const removed = [...previous.values()].map((item) => item.workspaceId);
    // 项目已经从 Codex 消失（补删成功，或在桌面端删掉了）：待补删记录也该清了。
    state.pendingProjectDeletes = state.pendingProjectDeletes.filter((dir) => seenProjectPaths.has(dir));
    const nextOrder = next.map((item) => item.workspaceId);
    const changed = added.length > 0 || updated.length > 0 || removed.length > 0
      || JSON.stringify(pendingBefore) !== JSON.stringify(state.pendingProjectDeletes)
      || nextOrder.length !== state.workspaceOrder.length
      || nextOrder.some((id, index) => state.workspaceOrder[index] !== id);
    if (!changed) return { ok: true, changed: false, added, updated, removed };
    state.workspaces = next;
    state.workspaceOrder = nextOrder;
    persist();
    return { ok: true, changed: true, added, updated, removed };
  }

  /** 记下「本地已删、Codex 项目还没删掉」的目录；下一次清单对齐时补删。 */
  function deferProjectDelete(input) {
    const target = projectRoot(input);
    if (!target) return failure('bad-request', 'path 必须是非空绝对路径');
    if (state.pendingProjectDeletes.includes(target)) return { ok: true, path: target, added: false };
    state.pendingProjectDeletes.push(target);
    persist();
    return { ok: true, path: target, added: true };
  }

  function clearProjectDelete(input) {
    const target = projectRoot(input);
    if (!target) return failure('bad-request', 'path 必须是非空绝对路径');
    const index = state.pendingProjectDeletes.indexOf(target);
    if (index < 0) return { ok: true, path: target, cleared: false };
    state.pendingProjectDeletes.splice(index, 1);
    persist();
    return { ok: true, path: target, cleared: true };
  }

  function pendingProjectDeletes() {
    return [...state.pendingProjectDeletes];
  }

  function changeSessionFlag(kind, sessionId, present, source = '') {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return failure('bad-request', 'sessionId 必须是非空字符串');
    }
    const id = sessionId.trim();
    const field = kind === 'archived' ? 'archivedSessionIds' : 'pinnedSessionIds';
    const previousIds = state[field];
    const hadId = previousIds.includes(id);
    const previousOwners = state.archiveOwners;
    let owners = previousOwners;
    if (kind === 'archived') {
      if (present && source && !owners.some(row => row.sessionId === id && row.source === source)) {
        owners = owners.concat({ sessionId: id, source });
      } else if (!present) {
        owners = owners.filter(row => row.sessionId !== id || (source && row.source !== source));
        // 两个 Agent 可以分别归档同一编号。撤销其中一个不撤销另一份登记。
        present = owners.some(row => row.sessionId === id);
      }
    }
    if (present === hadId && owners.length === previousOwners.length) {
      return { ok: true, sessionId: id, changed: false };
    }
    state.archiveOwners = owners;
    if (present !== hadId) state[field] = present ? previousIds.concat(id) : previousIds.filter(value => value !== id);
    try { persist(); } catch (error) {
      state.archiveOwners = previousOwners;
      state[field] = previousIds;
      throw error;
    }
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
    reconcileProjects,
    deferProjectDelete,
    clearProjectDelete,
    pendingProjectDeletes,
    workspaceOrder: () => [...state.workspaceOrder],
    archiveSession: (sessionId, source) => changeSessionFlag('archived', sessionId, true, source),
    unarchiveSession: (sessionId, source) => changeSessionFlag('archived', sessionId, false, source),
    archivedSessionIdsFor: source => state.archiveOwners.filter(row => row.source === source).map(row => row.sessionId),
    pinSession: (sessionId) => changeSessionFlag('pinned', sessionId, true),
    unpinSession: (sessionId) => changeSessionFlag('pinned', sessionId, false),
    archivedSessionIds,
    pinnedSessionIds,
    snapshot,
  };
}

module.exports = { createWorkspaceRegistry };
