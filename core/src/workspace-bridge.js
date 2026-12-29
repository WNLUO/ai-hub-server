'use strict';

// 已配对桌面的 Agent 身份由宿主读取，归档与撤销同本地工作区登记一起落盘。
// 2026-12-23：用途——手机侧工作区写桥接，改名/迁移/排序与会话归属全部原子落在登记状态里。
// 2026-12-23：手机侧「添加工作区」是全文件系统浏览与采纳，路径不按已登记根划沙箱。
// 只让写操作改 registry 自己的 JSON：登记与新建文件夹都不删目录、不碰用户已有文件。
// 所有路径先 path.resolve 校验绝对与无 .. 穿越，目录浏览形状与插件自带 browse 对齐。
// 2026-12-27：接上 Codex 项目同步——增/改名/删/排序先落到宿主项目，再改本地登记，两边界面对齐。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_ENTRIES = 1000;
// Codex 项目同步只是登记层面的操作，不能把手机的工作区写入一直拖到 ACP 默认 30 秒超时。
const PROJECT_SYNC_TIMEOUT_MS = 4000;
const PROJECT_DELETE_TIMEOUT_MS = 3000;

function ok(value) {
  return { result: { ok: true, value } };
}

function fail(code, message) {
  return { result: { ok: false, error: { code, message: String(message) } } };
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

function withDeadline(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Codex 项目同步超时（${ms}ms）`)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function iso(value) {
  const ms = Number(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString();
}

function unique(values) {
  const seen = new Set();
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value === 'string' && value && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/**
 * 路径校验：绝对路径、无 ..、目标与父目录都已存在；保留目录名末尾空格。
 */
function checkTarget(input) {
  if (typeof input !== 'string' || input === '') return { error: 'path 必须是非空绝对路径' };
  const raw = input;
  if (raw.includes('\0')) return { error: 'path 不能包含空字符' };
  if (raw.split(/[\\/]+/).includes('..')) return { error: 'path 不接受 .. 穿越' };
  if (!path.isAbsolute(raw)) return { error: '只接受绝对路径' };

  const target = path.resolve(raw);
  const parent = path.dirname(target);
  try {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return { error: `路径不是目录: ${target}` };
    if (!fs.statSync(parent).isDirectory()) return { error: `父目录不存在: ${parent}` };
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { error: `路径或父目录不存在: ${target}` };
    }
    return { error: `路径不可访问: ${target}` };
  }
  return { value: target };
}

function project(row) {
  const item = row && typeof row === 'object' ? row : {};
  return {
    workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : '',
    path: typeof item.path === 'string' ? item.path : '',
    title: typeof item.title === 'string' ? item.title : '',
    sessionIds: unique(item.sessionIds),
    ...(Array.isArray(item.directories) && item.directories.length > 1
      ? { directories: unique(item.directories) }
      : {}),
    createdAt: iso(item.createdAt),
    updatedAt: iso(item.updatedAt),
  };
}

function fromRegistry(result, fallbackCode) {
  if (result && result.ok === true) return ok(result);
  if (result && result.ok === false && result.error) {
    const code = typeof result.error.code === 'string' && result.error.code ? result.error.code : fallbackCode;
    return fail(code, result.error.message || fallbackCode);
  }
  return fail(fallbackCode, '工作区登记返回了异常结果');
}

function findRow(registry, workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
    return { error: 'workspaceId 必须是非空字符串', code: 'bad-request' };
  }
  const id = workspaceId.trim();
  try {
    if (typeof registry.byId === 'function') {
      const found = registry.byId(id);
      if (found && found.ok === true && found.item) return { row: found.item };
    }
    const listed = typeof registry.list === 'function' ? registry.list() : null;
    const items = listed && Array.isArray(listed.items) ? listed.items : [];
    const row = items.find((item) => item && item.workspaceId === id);
    if (row) return { row };
  } catch (error) {
    return { error: `读工作区失败: ${messageOf(error)}`, code: 'workspace-unavailable' };
  }
  return { error: `工作区不存在: ${id}`, code: 'not-found' };
}

function findRowByPath(registry, target) {
  try {
    const listed = typeof registry.list === 'function' ? registry.list() : null;
    const items = listed && Array.isArray(listed.items) ? listed.items : [];
    return items.find((item) => item && typeof item.path === 'string' && path.resolve(item.path) === target) || null;
  } catch {
    return null;
  }
}

function idsOf(registry, name) {
  try {
    const value = typeof registry[name] === 'function' ? registry[name]() : [];
    return unique(value);
  } catch {
    return [];
  }
}

function buildCrumbs(target) {
  const root = path.parse(target).root;
  const crumbs = [{ name: root, path: root, hidden: false }];
  const relative = path.relative(root, target);
  if (!relative) return crumbs;
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    crumbs.push({ name: segment, path: current, hidden: segment.startsWith('.') });
  }
  return crumbs;
}

function createWorkspaceBridge(options = {}) {
  const registry = options && typeof options === 'object' && options.registry && typeof options.registry === 'object'
    ? options.registry
    : {};
  const projects = options && typeof options === 'object' && options.projects && typeof options.projects === 'object'
    ? options.projects
    : null;

  function wrap(handler) {
    return (input) => {
      // 插件可能把整个 request 转过来，也可能只转 payload，两种都认。
      let payload = input && typeof input === 'object' ? input : {};
      if (payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload)) {
        payload = payload.payload;
      }
      const failure = (error) => fail(
        error && typeof error.code === 'string' && error.code ? error.code : 'workspace-unavailable',
        `工作区后端不可用: ${messageOf(error)}`,
      );
      try {
        const out = handler(payload);
        if (out && typeof out.then === 'function') return out.catch(failure);
        return out;
      } catch (error) {
        return failure(error);
      }
    };
  }

  function ownedRow(workspaceId) {
    const found = findRow(registry, workspaceId);
    if (found.error) return { code: found.code, message: found.error };
    return { row: found.row };
  }

  const list = wrap(() => {
    let snapshot;
    try {
      snapshot = typeof registry.snapshot === 'function'
        ? registry.snapshot()
        : (typeof registry.list === 'function' ? registry.list() : null);
    } catch (error) {
      return fail('workspace-unavailable', `读工作区失败: ${messageOf(error)}`);
    }
    if (!snapshot || (!Array.isArray(snapshot.items) && !Array.isArray(snapshot.workspaces))) {
      return fail('workspace-unavailable', '工作区登记返回了异常形状');
    }
    const rows = Array.isArray(snapshot.items) ? snapshot.items : snapshot.workspaces;
    const items = rows.map(project);
    return ok({
      ok: true,
      items,
      archivedSessionIds: idsOf(registry, 'archivedSessionIds'),
      pinnedSessionIds: idsOf(registry, 'pinnedSessionIds'),
      generatedAt: Number.isFinite(snapshot.generatedAt) ? snapshot.generatedAt : Date.now(),
      revision: typeof snapshot.revision === 'string' ? snapshot.revision : '',
      emptyConfirmed: typeof snapshot.emptyConfirmed === 'boolean' ? snapshot.emptyConfirmed : items.length === 0,
    });
  });

  const create = wrap((payload) => {
    if (typeof registry.register !== 'function') return fail('backend-unavailable', '工作区登记没有实现 register');
    const checked = checkTarget(payload.path);
    if (checked.error) return fail('outside-workspace', checked.error);
    const existing = findRowByPath(registry, checked.value);
    if (existing) {
      if (!projects || typeof projects.ensureProject !== 'function') {
        return ok({ workspace: project(existing), created: false });
      }
      // 老登记里可能还有 Codex 项目清单里没有的本地行；这次「添加」顺手补进 Codex，
      // 否则下一次清单对齐会把它当已删除项目清掉。
      return withDeadline(projects.ensureProject({ path: checked.value, title: existing.title }), PROJECT_SYNC_TIMEOUT_MS).then(
        () => ok({ workspace: project(existing), created: false }),
        (error) => fail('workspace-project-sync-failed', `Codex 项目同步失败: ${messageOf(error)}`),
      );
    }
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined;
    const register = (resolvedTitle) => {
      const added = registry.register({ path: checked.value, ...(resolvedTitle ? { title: resolvedTitle } : {}) });
      if (added && added.ok === false && added.error && added.error.code === 'duplicate-path') {
        const found = findRowByPath(registry, checked.value);
        if (found) return ok({ workspace: project(found), created: false });
      }
      const result = fromRegistry(added, 'workspace-create-failed');
      if (result.result.ok === false) return result;
      return ok({ workspace: project(added.item || added.workspace), created: true });
    };
    if (!projects || typeof projects.ensureProject !== 'function') return register(title);
    return withDeadline(projects.ensureProject({ path: checked.value, title }), PROJECT_SYNC_TIMEOUT_MS).then((synced) => {
      const resolved = title
        || (synced && typeof synced.name === 'string' && synced.name.trim() ? synced.name.trim() : undefined);
      return register(resolved);
    }, (error) => fail('workspace-project-sync-failed', `Codex 项目同步失败: ${messageOf(error)}`));
  });

  const rename = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    const title = typeof payload.title === 'string' ? payload.title.trim() : '';
    if (!title) return fail('bad-request', 'title 必须是非空字符串');
    const apply = () => {
      if (typeof registry.update !== 'function') {
        return fail('backend-unavailable', '工作区登记没有实现 rename 所需的 update');
      }
      const updated = fromRegistry(
        registry.update({ workspaceId: owned.row.workspaceId, title }),
        'workspace-rename-failed',
      );
      if (updated.result.ok === false) return updated;
      return ok({ workspace: project(updated.result.value.item) });
    };
    if (!projects || typeof projects.renameProject !== 'function') return apply();
    return withDeadline(projects.renameProject({ path: owned.row.path, title }), PROJECT_SYNC_TIMEOUT_MS).then(
      apply,
      (error) => fail('workspace-project-sync-failed', `Codex 项目同步失败: ${messageOf(error)}`),
    );
  });

  const remove = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    const synced = Boolean(projects && typeof projects.deleteProject === 'function');
    const apply = () => {
      if (typeof registry.unregister !== 'function') return fail('backend-unavailable', '工作区登记没有实现 unregister');
      const removed = registry.unregister(owned.row.workspaceId);
      // Codex 项目刚删完，列表同步可能先一步把本地行收走；这不是失败。
      if (synced && removed && removed.ok === false && removed.error && removed.error.code === 'not-found') {
        return ok({ workspaceId: owned.row.workspaceId, deleted: true, removed: true });
      }
      const result = fromRegistry(removed, 'workspace-remove-failed');
      if (result.result.ok === false) return result;
      return ok({ workspaceId: owned.row.workspaceId, deleted: true, removed: true });
    };
    if (!synced) return apply();
    return withDeadline(projects.deleteProject({ path: owned.row.path }), PROJECT_DELETE_TIMEOUT_MS).then(
      apply,
      (error) => {
        // Codex 没连上 / 超时：先把 App 这边的登记删掉并记下待补删，下一次清单对齐时再删项目。
        // 否则删除要等 ACP 默认超时，手机侧会看到「连接未完成」，而这一行又留了下来。
        if (registry && typeof registry.deferProjectDelete === 'function') {
          registry.deferProjectDelete(owned.row.path);
          return apply();
        }
        return fail('workspace-project-sync-failed', `Codex 项目同步失败: ${messageOf(error)}`);
      },
    );
  });

  const move = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    if (typeof registry.update !== 'function') {
      return fail('backend-unavailable', '工作区登记没有实现 move 所需的方法');
    }
    const checked = checkTarget(payload.path);
    if (checked.error) return fail('outside-workspace', checked.error);
    const apply = () => {
      const updated = fromRegistry(
        registry.update({ workspaceId: owned.row.workspaceId, path: checked.value }),
        'workspace-move-failed',
      );
      if (updated.result.ok === false) return updated;
      return ok({ workspace: project(updated.result.value.item) });
    };
    if (!projects || typeof projects.changePath !== 'function') return apply();
    return withDeadline(projects.changePath({ from: owned.row.path, to: checked.value, title: owned.row.title }), PROJECT_SYNC_TIMEOUT_MS).then(
      apply,
      (error) => fail('workspace-project-sync-failed', `Codex 项目同步失败: ${messageOf(error)}`),
    );
  });

  const moveSession = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (!sessionId) return fail('bad-request', 'sessionId 必须是非空字符串');
    if (typeof registry.update !== 'function') {
      return fail('backend-unavailable', '工作区登记没有实现会话归属所需的 update');
    }
    const before = typeof payload.beforeSessionId === 'string' ? payload.beforeSessionId.trim() : '';
    const ids = unique(owned.row.sessionIds).filter((id) => id !== sessionId);
    const at = before ? ids.indexOf(before) : -1;
    if (at >= 0) ids.splice(at, 0, sessionId);
    else ids.push(sessionId);
    const updated = fromRegistry(
      registry.update({ workspaceId: owned.row.workspaceId, sessionIds: ids }),
      'workspace-move-session-failed',
    );
    if (updated.result.ok === false) return updated;
    return ok({ workspace: project(updated.result.value.item) });
  });

  const insertBefore = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    if (typeof registry.setWorkspaceOrder !== 'function') {
      return fail('backend-unavailable', '工作区登记没有实现 setWorkspaceOrder');
    }
    const ids = list().result.value.items.map((item) => item.workspaceId).filter((id) => id !== owned.row.workspaceId);
    const before = typeof payload.beforeWorkspaceId === 'string' ? payload.beforeWorkspaceId.trim() : '';
    const apply = () => {
      const at = before ? ids.indexOf(before) : -1;
      if (at >= 0) ids.splice(at, 0, owned.row.workspaceId);
      else ids.push(owned.row.workspaceId);
      const updated = fromRegistry(registry.setWorkspaceOrder(ids), 'workspace-order-failed');
      if (updated.result.ok === false) return updated;
      return ok({ workspaceIds: updated.result.value.workspaceIds });
    };
    if (!projects || typeof projects.moveProject !== 'function') return apply();
    const beforeRow = before ? findRow(registry, before) : null;
    return withDeadline(projects.moveProject({
      path: owned.row.path,
      beforePath: beforeRow && beforeRow.row ? beforeRow.row.path : '',
    }), PROJECT_SYNC_TIMEOUT_MS).then(
      apply,
      (error) => fail('workspace-project-sync-failed', `Codex 项目同步失败: ${messageOf(error)}`),
    );
  });

  function flag(method, payload) {
    if (typeof registry[method] !== 'function') {
      return fail('backend-unavailable', `工作区登记没有实现 ${method}`);
    }
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (!sessionId) return fail('bad-request', 'sessionId 必须是非空字符串');
    const source = (method === 'archiveSession' || method === 'unarchiveSession') ? options.archiveSource?.() : '';
    const result = fromRegistry(source ? registry[method](sessionId, source) : registry[method](sessionId), `workspace-${method}-failed`);
    if (result.result.ok === false) return result;
    return ok({
      sessionId,
      changed: !!(result.result.value && result.result.value.changed),
      archivedSessionIds: idsOf(registry, 'archivedSessionIds'),
      pinnedSessionIds: idsOf(registry, 'pinnedSessionIds'),
    });
  }

  const clearArchived = wrap(() => {
    if (typeof registry.archivedSessionIds !== 'function' || typeof registry.unarchiveSession !== 'function') {
      return fail('backend-unavailable', '工作区登记没有实现 clearArchived 所需的方法');
    }
    const ids = idsOf(registry, 'archivedSessionIds');
    for (const sessionId of ids) {
      const result = fromRegistry(registry.unarchiveSession(sessionId), 'workspace-clear-archived-failed');
      if (result.result.ok === false) return result;
    }
    return ok({ archivedSessionIds: [], cleared: ids.length });
  });

  const listDirectory = wrap((payload) => {
    const home = os.homedir();
    const input = payload.path === undefined || payload.path === null || payload.path === '' ? home : payload.path;
    const checked = checkTarget(input);
    if (checked.error) return fail('directory-picker/unreadable', checked.error);

    let names;
    try {
      names = fs.readdirSync(checked.value).sort();
    } catch (error) {
      return fail('directory-picker/unreadable', `cannot list ${checked.value}: ${messageOf(error)}`);
    }
    const entries = [];
    let truncated = false;
    for (const name of names) {
      const full = path.join(checked.value, name);
      try {
        if (!fs.statSync(full).isDirectory()) continue;
      } catch {
        // 断链 / 读不到的单项静静跳过，不让整次列目录失败。
      }
      if (entries.length === MAX_ENTRIES) {
        truncated = true;
        break;
      }
      entries.push({ name, path: full, hidden: name.startsWith('.') });
    }
    return ok({
      ok: true,
      path: checked.value,
      home,
      crumbs: buildCrumbs(checked.value),
      entries,
      // 领导指定的形状与插件 host.listDirectory 的下游形状同源，两份都给。
      items: entries,
      truncated,
    });
  });

  const createDirectory = wrap((payload) => {
    const parent = checkTarget(payload.path);
    if (parent.error) return fail('directory-picker/create-failed', parent.error);
    const name = payload.name;
    if (typeof name !== 'string' || name.trim() === '' || name === '.' || name === '..' || /[/\\]/.test(name)) {
      return fail('directory-picker/create-failed', `"${String(name)}" is not a single path segment`);
    }
    const target = path.join(parent.value, name);
    try {
      fs.mkdirSync(target);
    } catch (error) {
      return fail(
        error && error.code === 'EEXIST' ? 'directory-picker/exists' : 'directory-picker/create-failed',
        `cannot create ${target}: ${messageOf(error)}`,
      );
    }
    return ok(target);
  });

  return {
    list,
    create,
    rename,
    remove,
    delete: remove,
    move,
    moveSession,
    insertSessionBefore: moveSession,
    insertBefore,
    archiveSession: wrap((payload) => flag('archiveSession', payload)),
    unarchiveSession: wrap((payload) => flag('unarchiveSession', payload)),
    pinSession: wrap((payload) => flag('pinSession', payload)),
    unpinSession: wrap((payload) => flag('unpinSession', payload)),
    clearArchived,
    listDirectory,
    createDirectory,
  };
}

module.exports = { createWorkspaceBridge };
