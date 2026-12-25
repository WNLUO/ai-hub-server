'use strict';

// 2026-12-23：用途——手机侧工作区写桥接，改名/迁移/排序与会话归属全部原子落在登记状态里。
// 2026-12-23：手机侧「添加工作区」是全文件系统浏览与采纳，路径不按已登记根划沙箱。
// 只让写操作改 registry 自己的 JSON：登记与新建文件夹都不删目录、不碰用户已有文件。
// 所有路径先 path.resolve 校验绝对与无 .. 穿越，目录浏览形状与插件自带 browse 对齐。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_ENTRIES = 1000;

function ok(value) {
  return { result: { ok: true, value } };
}

function fail(code, message) {
  return { result: { ok: false, error: { code, message: String(message) } } };
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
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

  function wrap(handler) {
    return (input) => {
      // 插件可能把整个 request 转过来，也可能只转 payload，两种都认。
      let payload = input && typeof input === 'object' ? input : {};
      if (payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload)) {
        payload = payload.payload;
      }
      try {
        return handler(payload);
      } catch (error) {
        return fail('workspace-unavailable', `工作区后端不可用: ${messageOf(error)}`);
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
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined;
    const added = registry.register({ path: checked.value, ...(title ? { title } : {}) });
    if (added && added.ok === false && added.error && added.error.code === 'duplicate-path') {
      const existing = findRowByPath(registry, checked.value);
      if (existing) return ok({ workspace: project(existing), created: false });
    }
    const result = fromRegistry(added, 'workspace-create-failed');
    if (result.result.ok === false) return result;
    return ok({ workspace: project(added.item || added.workspace), created: true });
  });

  const rename = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    const title = typeof payload.title === 'string' ? payload.title.trim() : '';
    if (!title) return fail('bad-request', 'title 必须是非空字符串');
    if (typeof registry.update !== 'function') {
      return fail('backend-unavailable', '工作区登记没有实现 rename 所需的 update');
    }
    const updated = fromRegistry(
      registry.update({ workspaceId: owned.row.workspaceId, title }),
      'workspace-rename-failed',
    );
    if (updated.result.ok === false) return updated;
    return ok({ workspace: project(updated.result.value.item) });
  });

  const remove = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    if (typeof registry.unregister !== 'function') return fail('backend-unavailable', '工作区登记没有实现 unregister');
    const result = fromRegistry(registry.unregister(owned.row.workspaceId), 'workspace-remove-failed');
    if (result.result.ok === false) return result;
    return ok({ workspaceId: owned.row.workspaceId, deleted: true, removed: true });
  });

  const move = wrap((payload) => {
    const owned = ownedRow(payload.workspaceId);
    if (owned.code) return fail(owned.code, owned.message);
    if (typeof registry.update !== 'function') {
      return fail('backend-unavailable', '工作区登记没有实现 move 所需的方法');
    }
    const checked = checkTarget(payload.path);
    if (checked.error) return fail('outside-workspace', checked.error);
    const updated = fromRegistry(
      registry.update({ workspaceId: owned.row.workspaceId, path: checked.value }),
      'workspace-move-failed',
    );
    if (updated.result.ok === false) return updated;
    return ok({ workspace: project(updated.result.value.item) });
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
    const at = before ? ids.indexOf(before) : -1;
    if (at >= 0) ids.splice(at, 0, owned.row.workspaceId);
    else ids.push(owned.row.workspaceId);
    const updated = fromRegistry(registry.setWorkspaceOrder(ids), 'workspace-order-failed');
    if (updated.result.ok === false) return updated;
    return ok({ workspaceIds: updated.result.value.workspaceIds });
  });

  function flag(method, payload) {
    if (typeof registry[method] !== 'function') {
      return fail('backend-unavailable', `工作区登记没有实现 ${method}`);
    }
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (!sessionId) return fail('bad-request', 'sessionId 必须是非空字符串');
    const result = fromRegistry(registry[method](sessionId), `workspace-${method}-failed`);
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
