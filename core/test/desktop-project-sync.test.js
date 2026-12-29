'use strict';

// 2026-12-29：挂起的项目删除已送达而复读时断线，仍要保住磁盘登记和待补删。
// 2026-12-27：Codex 项目 ↔ 桌面工作区双向同步守卫：清单对齐、写路径先落项目、异步桥接。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceRegistry } = require('../src/desktop-workspace-registry.js');
const { createProjectSync } = require('../src/desktop-project-sync.js');
const { createApiProxy } = require('../src/dsh-generation.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-project-sync-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeAcp(initial, { supported = true } = {}) {
  let projects = initial.map((project) => ({ ...project, paths: [...project.paths] }));
  const calls = [];
  return {
    calls,
    can: (method) => supported && typeof method === 'string' && method.startsWith('project/'),
    listProjects: async () => {
      calls.push(['listProjects']);
      return projects.map((project) => ({ ...project, paths: [...project.paths] }));
    },
    createProject: async ({ path: target, title } = {}) => {
      calls.push(['createProject', target, title]);
      const project = { id: `p${projects.length + 1}`, name: title || target, paths: [target] };
      projects.push(project);
      return { project };
    },
    updateProject: async (payload = {}) => {
      calls.push(['updateProject', payload]);
      const project = projects.find((item) => item.id === payload.projectId);
      if (project) {
        if (payload.name) project.name = payload.name;
        if (Array.isArray(payload.paths)) project.paths = [...payload.paths];
      }
      return { project: project ? { ...project, paths: [...project.paths] } : null };
    },
    deleteProject: async (id) => {
      calls.push(['deleteProject', id]);
      projects = projects.filter((item) => item.id !== id);
      return {};
    },
    moveProject: async (payload = {}) => {
      calls.push(['moveProject', payload]);
      return {};
    },
  };
}

test('sync 以 Codex 项目清单对齐登记：新增/改名/删除都跟上；不支持项目清单时不动登记', async (t) => {
  const dir = tempDir(t, 'sync');
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const c = path.join(dir, 'c');
  for (const target of [a, b, c]) fs.mkdirSync(target);
  const registry = createWorkspaceRegistry({ configPath: path.join(dir, 'workspaces.json') });
  registry.register({ path: a, title: '甲' });
  registry.register({ path: b, title: '乙' });

  const acp = fakeAcp([
    { id: 'p1', name: '乙的新名', paths: [b] },
    { id: 'p2', name: '甲的新名', paths: [a] },
    { id: 'p3', name: '丙', paths: [c] },
  ]);
  const sync = createProjectSync({ acp, registry });
  const first = await sync.sync();
  assert.equal(first.supported, true);
  assert.equal(first.changed, true);
  assert.deepEqual(registry.list().items.map((item) => item.path), [b, a, c]);
  assert.deepEqual(registry.list().items.map((item) => item.title), ['乙的新名', '甲的新名', '丙']);

  acp.calls.length = 0;
  const unchanged = await sync.sync();
  assert.equal(unchanged.changed, false);

  const unsupported = createProjectSync({ acp: fakeAcp([], { supported: false }), registry });
  const skipped = await unsupported.sync();
  assert.equal(skipped.supported, false);
  assert.equal(skipped.changed, false);
  assert.equal(registry.list().items.length, 3);
});

test('待补删后的复读失去项目能力，或助手返回无清单，都保留登记', async (t) => {
  const dir = tempDir(t, 'deferred');
  const kept = path.join(dir, 'keep');
  const pending = path.join(dir, 'pending');
  fs.mkdirSync(kept);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  registry.register({ path: kept });
  registry.deferProjectDelete(pending);
  const before = fs.readFileSync(configPath, 'utf8');
  let connected = true;
  const acp = fakeAcp([{ id: 'pending', paths: [pending] }]);
  acp.can = method => connected && method === 'project/list';
  acp.deleteProject = async id => { assert.equal(id, 'pending'); connected = false; };
  const sync = createProjectSync({ acp, registry });
  await assert.rejects(sync.sync(), /项目清单/);
  assert.deepEqual(registry.roots(), [kept]);
  assert.deepEqual(registry.pendingProjectDeletes(), [pending]);
  connected = true;
  acp.listProjects = async () => null;
  await assert.rejects(sync.sync(), /项目清单/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  acp.listProjects = async () => [{ id: 'keep', paths: [kept] }];
  await sync.sync();
  assert.deepEqual(registry.roots(), [kept]);
  assert.deepEqual(registry.pendingProjectDeletes(), []);
});

test('写路径：已有项目直接复用，缺项目先创建；改名/删除/排序都落到项目 id', async (t) => {
  const dir = tempDir(t, 'writes');
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const c = path.join(dir, 'c');
  for (const target of [a, b, c]) fs.mkdirSync(target);
  const registry = createWorkspaceRegistry({ configPath: path.join(dir, 'workspaces.json') });
  const acp = fakeAcp([
    { id: 'p1', name: '甲', paths: [a] },
    { id: 'p2', name: '乙', paths: [b] },
  ]);
  const sync = createProjectSync({ acp, registry });

  const existing = await sync.ensureProject({ path: a, title: '不会用' });
  assert.equal(existing.id, 'p1');
  assert.equal(acp.calls.filter((call) => call[0] === 'createProject').length, 0);

  const created = await sync.ensureProject({ path: c, title: '丙' });
  assert.equal(created.id, 'p3');
  assert.deepEqual(acp.calls.at(-1), ['createProject', c, '丙']);

  await sync.renameProject({ path: a, title: '甲改' });
  assert.deepEqual(acp.calls.at(-1), ['updateProject', { projectId: 'p1', name: '甲改' }]);
  await sync.renameProject({ path: path.join(dir, 'd'), title: '丁' });
  assert.deepEqual(acp.calls.at(-1).slice(0, 2), ['createProject', path.join(dir, 'd')]);

  await sync.moveProject({ path: b, beforePath: a });
  assert.deepEqual(acp.calls.at(-1), ['moveProject', { projectId: 'p2', beforeProjectId: 'p1' }]);

  await sync.deleteProject({ path: b });
  assert.deepEqual(acp.calls.at(-1), ['deleteProject', 'p2']);
  const missing = await sync.deleteProject({ path: b });
  assert.equal(missing.removed, false);

  const moved = await sync.changePath({ from: a, to: c, title: '甲改' });
  assert.equal(moved.id, 'p1');
  assert.deepEqual(acp.calls.at(-1), [
    'updateProject',
    { projectId: 'p1', name: '甲改', paths: [c] },
  ]);
});

test('apiProxy 接受异步 bridge：成功等 Promise，失败结构化回 host-unavailable', async () => {
  const proxy = createApiProxy(
    {},
    () => [],
    null,
    null,
    {
      list: async () => ({
        result: { ok: true, value: { ok: true, items: [{ path: '/tmp/async-workspace' }] } },
      }),
    },
    null,
    async () => {},
  );
  const listed = await proxy.workspace.list({});
  assert.deepEqual(listed.result.value.items, [{ path: '/tmp/async-workspace' }]);

  const broken = createApiProxy(
    {},
    () => [],
    null,
    null,
    { list: async () => { throw new Error('项目清单拿不到'); } },
    null,
    async () => {},
  );
  const failed = await broken.workspace.list({});
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.error.code, 'host-unavailable');
  assert.match(failed.result.error.message, /项目清单拿不到/);
});
