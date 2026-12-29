'use strict';

// 2026-12-29：首次项目读与补删后的复读均校验完整性，断线时保留登记和待补删记录。
// 2026-12-27：桌面工作区与 Codex 桌面端项目清单的双向同步。
// 之前只把 ACP 报上来的项目根追加登记，Codex 里删掉/改名/换顺序后 App 一直留着旧列表；
// 现在读清单以项目为准对齐本地登记，手机侧新增/改名/删除/排序也先落到 Codex 项目。

const path = require('node:path');
const { isCompleteProjectList } = require('./desktop-project-list.js');

const PROJECT_LIST_TIMEOUT_MS = 5000;
const PROJECT_DELETE_TIMEOUT_MS = 3500;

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

function resolvePath(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return path.resolve(value);
  } catch {
    return '';
  }
}

function normalizeProject(project) {
  if (!project || typeof project !== 'object') return null;
  const id = typeof project.id === 'string' ? project.id.trim() : '';
  const name = typeof project.name === 'string' ? project.name : '';
  const paths = (Array.isArray(project.paths) ? project.paths : [])
    .map(resolvePath)
    .filter(Boolean);
  if (!paths.length) return null;
  return { id, name, paths };
}

function createProjectSync({ acp, registry } = {}) {
  const supported = () => Boolean(acp
    && typeof acp.can === 'function'
    && acp.can('project/list')
    && typeof acp.listProjects === 'function');

  const list = async () => {
    if (!supported()) throw new Error('项目清单暂不可读');
    const rows = await withDeadline(acp.listProjects(), PROJECT_LIST_TIMEOUT_MS);
    if (!supported() || !isCompleteProjectList(rows)) throw new Error('项目清单不完整');
    return rows.map(normalizeProject);
  };

  const find = (projects, target) => {
    const wanted = resolvePath(target);
    if (!wanted) return null;
    return (Array.isArray(projects) ? projects : [])
      .find((project) => project.paths.includes(wanted)) || null;
  };

  /** 从 Codex 项目清单对齐本地登记；取不到清单时抛错，由调用方保留旧登记。 */
  async function sync() {
    if (!supported()) return { ok: true, supported: false, changed: false };
    let projects = await list();
    if (!registry || typeof registry.reconcileProjects !== 'function') {
      return { ok: true, supported: true, changed: false };
    }
    // 之前 Codex 没连上、只删了本地登记的条目：这时项目还能查到就补删，删成功后再按新清单对齐。
    const pending = typeof registry.pendingProjectDeletes === 'function'
      ? registry.pendingProjectDeletes()
      : [];
    let deletedAny = false;
    for (const target of pending) {
      const found = find(projects, target);
      if (!found || !found.id || typeof acp.deleteProject !== 'function') continue;
      try {
        await withDeadline(acp.deleteProject(found.id), PROJECT_DELETE_TIMEOUT_MS);
        deletedAny = true;
      } catch { /* 这次没连上/没删掉，保留待补删，下一次再试 */ }
    }
    if (deletedAny) projects = await list();
    return { ok: true, supported: true, ...registry.reconcileProjects(projects) };
  }

  async function ensureProject({ path: target, title } = {}) {
    if (!supported()) return null;
    const projects = await list();
    const found = find(projects, target);
    if (found) return found;
    const name = typeof title === 'string' && title.trim()
      ? title.trim()
      : (path.basename(target) || target);
    const result = await acp.createProject({ path: target, title: name });
    return normalizeProject(result && result.project)
      || { id: '', name, paths: [resolvePath(target)].filter(Boolean) };
  }

  async function renameProject({ path: target, title } = {}) {
    if (!supported()) return null;
    const projects = await list();
    const found = find(projects, target);
    if (!found) return ensureProject({ path: target, title });
    if (!found.id || typeof acp.updateProject !== 'function') {
      return { ...found, name: title };
    }
    const result = await acp.updateProject({ projectId: found.id, name: title });
    return normalizeProject(result && result.project) || { ...found, name: title };
  }

  async function deleteProject({ path: target } = {}) {
    if (!supported()) return { removed: false };
    const projects = await list();
    const found = find(projects, target);
    if (!found) return { removed: false };
    if (found.id && typeof acp.deleteProject === 'function') {
      await acp.deleteProject(found.id);
    }
    return { removed: true };
  }

  async function moveProject({ path: target, beforePath } = {}) {
    if (!supported()) return;
    const projects = await list();
    const moved = find(projects, target) || await ensureProject({ path: target });
    const before = beforePath
      ? (find(projects, beforePath) || await ensureProject({ path: beforePath }))
      : null;
    if (!moved || !moved.id || typeof acp.moveProject !== 'function') return;
    await acp.moveProject({
      projectId: moved.id,
      beforeProjectId: before && before.id ? before.id : undefined,
    });
  }

  async function changePath({ from, to, title } = {}) {
    if (!supported()) return null;
    const projects = await list();
    const found = find(projects, from);
    if (!found) return ensureProject({ path: to, title });
    if (!found.id || typeof acp.updateProject !== 'function') {
      return { ...found, paths: [resolvePath(to)] };
    }
    const result = await acp.updateProject({
      projectId: found.id,
      ...(typeof title === 'string' && title.trim() ? { name: title.trim() } : {}),
      paths: [to],
    });
    return normalizeProject(result && result.project) || { ...found, paths: [resolvePath(to)] };
  }

  return {
    supported,
    sync,
    ensureProject,
    renameProject,
    deleteProject,
    moveProject,
    changePath,
  };
}

module.exports = { createProjectSync };
