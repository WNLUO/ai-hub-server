'use strict';

// 2026-12-23：用途——workspace-bridge 守卫，覆盖原子改名/迁移与顺序、会话归属重启留存。
// 2026-12-13：workspace-bridge 单测，只用临时目录 + 真 registry，t.after 只删自己建的目录。
// 2026-12-27：补接上 Codex 项目同步后的写顺序与失败不落地守卫。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceRegistry } = require('../src/desktop-workspace-registry.js');
const { createWorkspaceBridge } = require('../src/workspace-bridge.js');
const { createProjectSync } = require('../src/desktop-project-sync.js');

function fixture(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-workspace-bridge-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  const child = path.join(root, 'child');
  const other = path.join(root, 'other');
  const outside = path.join(dir, 'outside');
  for (const target of [root, child, other, outside]) fs.mkdirSync(target);
  fs.writeFileSync(path.join(root, 'note.txt'), 'x');
  const configPath = path.join(dir, 'config', 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath, initialRoots: [root] });
  return { dir, root, child, other, outside, configPath, registry, bridge: createWorkspaceBridge({ registry }) };
}

function value(envelope) {
  assert.equal(envelope && envelope.result && envelope.result.ok, true, JSON.stringify(envelope));
  return envelope.result.value;
}

function errorOf(envelope) {
  assert.equal(envelope && envelope.result && envelope.result.ok, false, JSON.stringify(envelope));
  return envelope.result.error;
}

const METHODS = [
  'list', 'create', 'rename', 'remove', 'delete', 'move', 'moveSession',
  'insertSessionBefore', 'insertBefore', 'archiveSession', 'unarchiveSession',
  'pinSession', 'unpinSession', 'clearArchived', 'listDirectory', 'createDirectory',
];

test('list 字段齐全：完整工作区行、ISO 时间、归档/置顶集合与空态都在 value 里', (t) => {
  const { bridge, root } = fixture(t, 'list');
  const listed = value(bridge.list());
  assert.deepEqual(Object.keys(listed).sort(), [
    'archivedSessionIds', 'emptyConfirmed', 'generatedAt', 'items', 'ok', 'pinnedSessionIds', 'revision',
  ]);
  assert.equal(listed.items.length, 1);
  assert.deepEqual(Object.keys(listed.items[0]).sort(), [
    'createdAt', 'path', 'sessionIds', 'title', 'updatedAt', 'workspaceId',
  ]);
  assert.equal(listed.items[0].path, root);
  assert.match(listed.items[0].createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(listed.items[0].updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(listed.archivedSessionIds, []);
  assert.deepEqual(listed.pinnedSessionIds, []);
  assert.equal(listed.emptyConfirmed, false);
  assert.match(listed.revision, /^[0-9a-f]{16}$/);

  const archived = value(bridge.archiveSession({ sessionId: 's1' }));
  assert.deepEqual(archived.archivedSessionIds, ['s1']);
  assert.deepEqual(value(bridge.pinSession({ sessionId: 's2' })).pinnedSessionIds, ['s2']);
  const next = value(bridge.list());
  assert.notEqual(next.revision, listed.revision);
  assert.deepEqual(next.archivedSessionIds, ['s1']);
  assert.deepEqual(next.pinnedSessionIds, ['s2']);

  // 插件可能把整个 request 转过来，只认 payload 也应该工作。
  assert.deepEqual(value(bridge.list({ rpcId: 'mobile', payload: {} })).items, next.items);
});

test('create / rename / move 成功，只改 registry JSON，不碰用户已有文件', (t) => {
  const { bridge, registry, configPath, root, child, other, outside } = fixture(t, 'writes');
  const before = fs.readdirSync(root).sort();

  const created = value(bridge.create({ path: child, title: '子项目' }));
  assert.equal(created.created, true);
  assert.equal(created.workspace.title, '子项目');
  assert.equal(created.workspace.path, child);
  // 手机「添加工作区」采纳任意已存在的绝对路径，不受已登记根约束。
  const adopted = value(bridge.create({ path: outside }));
  assert.equal(adopted.created, true);
  assert.equal(adopted.workspace.path, outside);
  assert.deepEqual(fs.readdirSync(root).sort(), before, '不能新建任何目录');
  assert.ok(fs.existsSync(configPath));
  assert.ok(fs.existsSync(path.join(root, 'note.txt')), '不能碰用户文件');

  const renamed = value(bridge.rename({ workspaceId: created.workspace.workspaceId, title: '改过名' }));
  assert.equal(renamed.workspace.title, '改过名');
  assert.equal(renamed.workspace.workspaceId, created.workspace.workspaceId);
  assert.equal(registry.byId(created.workspace.workspaceId).item.title, '改过名');

  const moved = value(bridge.move({ workspaceId: created.workspace.workspaceId, path: other }));
  assert.equal(moved.workspace.path, other);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
  assert.equal(createWorkspaceRegistry({ configPath }).list().items.some((item) => item.path === other), true);
});

test('相对 / 穿越 / 父目录不存在 / 文件一律 outside-workspace，已登记根外的真实目录可采纳', (t) => {
  const { bridge, root, child, outside } = fixture(t, 'outside');
  const link = path.join(root, 'link');
  fs.mkdirSync(path.join(outside, 'secret'));
  fs.symlinkSync(outside, link, 'dir');

  const rejected = [
    'child',
    `${root}${path.sep}..${path.sep}outside`,
    path.join(root, 'missing', 'deep'),
    path.join(root, 'note.txt'),
  ];
  for (const target of rejected) {
    const error = errorOf(bridge.create({ path: target }));
    assert.equal(error.code, 'outside-workspace', `path=${target} → ${JSON.stringify(error)}`);
  }
  const adopted = value(bridge.create({ path: path.join(link, 'secret') }));
  assert.equal(adopted.created, true);
  const created = value(bridge.create({ path: child }));
  const moved = value(bridge.move({ workspaceId: created.workspace.workspaceId, path: outside }));
  assert.equal(moved.workspace.path, outside);
  assert.equal(value(bridge.list()).items.length, 3, '被拒的写不能污染登记');
});

test('rename / delete / archive / pin / clearArchived 落盘，换实例仍在，目录不删', (t) => {
  const { bridge, configPath, child } = fixture(t, 'persist');
  const created = value(bridge.create({ path: child, title: '甲' }));
  const id = created.workspace.workspaceId;

  value(bridge.rename({ workspaceId: id, title: '乙' }));
  value(bridge.archiveSession({ sessionId: 's1' }));
  value(bridge.pinSession({ sessionId: 's2' }));
  const reopened = createWorkspaceRegistry({ configPath });
  assert.equal(reopened.byId(id).item.title, '乙');
  assert.deepEqual(reopened.archivedSessionIds(), ['s1']);
  assert.deepEqual(reopened.pinnedSessionIds(), ['s2']);

  assert.deepEqual(value(bridge.unarchiveSession({ sessionId: 's1' })).archivedSessionIds, []);
  assert.deepEqual(value(bridge.unpinSession({ sessionId: 's2' })).pinnedSessionIds, []);
  value(bridge.archiveSession({ sessionId: 's3' }));
  assert.deepEqual(value(bridge.clearArchived()).archivedSessionIds, []);
  assert.deepEqual(createWorkspaceRegistry({ configPath }).archivedSessionIds(), []);

  const removed = value(bridge.delete({ workspaceId: id }));
  assert.equal(removed.deleted, true);
  assert.equal(createWorkspaceRegistry({ configPath }).byId(id), null);
  assert.equal(fs.existsSync(child), true, '删登记不能删用户目录');
  assert.equal(errorOf(bridge.remove({ workspaceId: id })).code, 'not-found');
});

test('listDirectory 全盘只读列目录，只给可进入的目录行，条数封顶', (t) => {
  const { bridge, root, child, outside } = fixture(t, 'directory');
  const listed = value(bridge.listDirectory({ path: root }));
  assert.equal(listed.ok, true);
  assert.equal(listed.path, root);
  assert.equal(listed.home, os.homedir());
  assert.ok(Array.isArray(listed.items));
  assert.deepEqual(listed.items, listed.entries);
  const names = listed.items.map((item) => item.name);
  assert.deepEqual(names, [...names].sort());
  assert.deepEqual(names, ['child', 'other'], '只列能进去的目录，不给文件行');
  assert.deepEqual(listed.items[0], { name: 'child', path: child, hidden: false });
  assert.equal(listed.truncated, false);
  assert.equal(listed.crumbs[0].path, path.parse(root).root);
  assert.equal(listed.crumbs[listed.crumbs.length - 1].path, root);

  assert.equal(value(bridge.listDirectory({})).path, os.homedir(), '缺省路径 = 被控端主目录');
  assert.equal(value(bridge.listDirectory({ path: child })).path, child);
  assert.equal(value(bridge.listDirectory({ path: outside })).path, outside, '已登记根外也能浏览');
  assert.equal(value(bridge.listDirectory({ path: path.parse(root).root })).ok, true);
  for (const target of ['child', path.join(root, '..', 'missing')]) {
    assert.equal(errorOf(bridge.listDirectory({ path: target })).code, 'directory-picker/unreadable', `path=${target}`);
  }

  const many = path.join(root, 'many');
  fs.mkdirSync(many);
  for (let i = 0; i < 1002; i += 1) fs.mkdirSync(path.join(many, `d${String(i).padStart(4, '0')}`));
  const capped = value(bridge.listDirectory({ path: many }));
  assert.equal(capped.items.length, 1000);
  assert.equal(capped.truncated, true);

  let deep = root;
  for (let i = 0; i < 10; i += 1) {
    deep = path.join(deep, `d${i}`);
    fs.mkdirSync(deep);
  }
  assert.equal(value(bridge.listDirectory({ path: deep })).path, deep);
});

test('createDirectory 在指定父目录下真建目录，同名与非法名字报错；方法齐全', (t) => {
  const { bridge, root, outside } = fixture(t, 'methods');
  for (const method of METHODS) {
    assert.equal(typeof bridge[method], 'function', `缺方法: ${method}`);
  }
  const target = path.join(outside, '新建 目录 ');
  assert.equal(value(bridge.createDirectory({ path: outside, name: '新建 目录 ' })), target);
  assert.equal(fs.statSync(target).isDirectory(), true);
  assert.equal(errorOf(bridge.createDirectory({ path: outside, name: '新建 目录 ' })).code, 'directory-picker/exists');
  for (const name of ['', '..', 'a/b', 'a\\b']) {
    assert.equal(errorOf(bridge.createDirectory({ path: root, name })).code, 'directory-picker/create-failed', `name=${name}`);
  }
  assert.equal(errorOf(bridge.createDirectory({ path: 'relative', name: 'x' })).code, 'directory-picker/create-failed');
});

test('坏 registry 不崩：每个方法都给结构化信封', (t) => {
  const broken = [
    undefined,
    {},
    { list() { throw new Error('boom'); } },
    { roots() { return 'not-an-array'; }, list() { return null; }, register() { throw new Error('bad'); } },
  ];
  const calls = {
    list: {},
    create: { path: '/tmp' },
    rename: { workspaceId: 'w1', title: 'x' },
    remove: { workspaceId: 'w1' },
    delete: { workspaceId: 'w1' },
    move: { workspaceId: 'w1', path: '/tmp' },
    moveSession: { workspaceId: 'w1', sessionId: 's1' },
    insertSessionBefore: { workspaceId: 'w1', sessionId: 's1' },
    insertBefore: { workspaceId: 'w1' },
    archiveSession: { sessionId: 's1' },
    unarchiveSession: { sessionId: 's1' },
    pinSession: { sessionId: 's1' },
    unpinSession: { sessionId: 's1' },
    clearArchived: {},
    listDirectory: { path: '/tmp' },
    createDirectory: {},
  };
  for (const registry of broken) {
    const bridge = createWorkspaceBridge({ registry });
    for (const method of METHODS) {
      const envelope = bridge[method](calls[method]);
      assert.ok(envelope && typeof envelope === 'object', `${method} 没给信封`);
      assert.equal(typeof envelope.result.ok, 'boolean', `${method} 信封形状不对`);
      if (envelope.result.ok) assert.ok(envelope.result.value !== undefined);
      else assert.equal(typeof envelope.result.error.code, 'string');
    }
  }
});

test('接上项目同步：新增/改名/删除/排序先落到宿主项目，再改本地登记；失败不落地', async (t) => {
  const { dir, root, child, other, outside, registry } = fixture(t, 'projects');
  const calls = [];
  const projects = {
    ensureProject: async (args) => {
      calls.push(['ensure', args]);
      return { id: 'p-new', name: 'Codex 侧名字', paths: [args.path] };
    },
    renameProject: async (args) => { calls.push(['rename', args]); },
    deleteProject: async (args) => { calls.push(['delete', args]); },
    moveProject: async (args) => { calls.push(['move', args]); },
    changePath: async (args) => { calls.push(['changePath', args]); },
  };
  const bridge = createWorkspaceBridge({ registry, projects });

  const created = value(await bridge.create({ path: child }));
  assert.equal(created.created, true);
  assert.equal(created.workspace.title, 'Codex 侧名字', '没有标题时沿用 Codex 项目的名字');
  assert.deepEqual(calls[0][1].path, child);
  const firstId = created.workspace.workspaceId;

  const second = value(await bridge.create({ path: other, title: '另一个' }));
  const secondId = second.workspace.workspaceId;
  assert.equal(second.workspace.title, '另一个');

  const renamed = value(await bridge.rename({ workspaceId: firstId, title: '改过名' }));
  assert.equal(renamed.workspace.title, '改过名');
  assert.deepEqual(calls.at(-1), ['rename', { path: child, title: '改过名' }]);

  const ordered = value(await bridge.insertBefore({ workspaceId: secondId, beforeWorkspaceId: firstId }));
  assert.ok(ordered.workspaceIds.indexOf(secondId) < ordered.workspaceIds.indexOf(firstId));
  assert.deepEqual(calls.at(-1), ['move', { path: other, beforePath: child }]);

  const moved = value(await bridge.move({ workspaceId: secondId, path: outside }));
  assert.equal(moved.workspace.path, outside);
  assert.deepEqual(calls.at(-1), ['changePath', { from: other, to: outside, title: '另一个' }]);

  value(await bridge.delete({ workspaceId: firstId }));
  assert.deepEqual(calls.at(-1), ['delete', { path: child }]);
  assert.equal(registry.byId(firstId), null);
  assert.ok(fs.existsSync(child), '删除只删项目与登记，不删目录');

  const third = path.join(root, 'third');
  fs.mkdirSync(third);
  projects.ensureProject = async () => { throw new Error('Codex 没响应'); };
  const failed = errorOf(await bridge.create({ path: third }));
  assert.equal(failed.code, 'workspace-project-sync-failed');
  assert.match(failed.message, /Codex 没响应/);
  assert.equal(registry.list().items.some((item) => item.path === third), false);
});

test('Codex 项目删完后的列表同步先收走本地行，删除仍按成功返回', async (t) => {
  const { child, registry } = fixture(t, 'projects-delete-race');
  const row = registry.register({ path: child, title: '要删的' }).item;
  const bridge = createWorkspaceBridge({
    registry,
    projects: {
      deleteProject: async ({ path: target }) => {
        assert.equal(target, child);
        registry.unregister(row.workspaceId);
      },
    },
  });
  const removed = value(await bridge.delete({ workspaceId: row.workspaceId }));
  assert.equal(removed.deleted, true);
  assert.equal(registry.byId(row.workspaceId), null);
});

test('Codex 项目删失败时本地仍删掉并记待补删，下次清单对齐自动补删', async (t) => {
  const { child, registry } = fixture(t, 'projects-delete-deferred');
  const projects = {
    ensureProject: async ({ path: target }) => ({ id: 'p1', name: '子项目', paths: [target] }),
    deleteProject: async () => { throw new Error('Codex 还没连上'); },
  };
  const bridge = createWorkspaceBridge({ registry, projects });
  const created = value(await bridge.create({ path: child }));
  assert.equal(created.created, true);
  const row = registry.list().items.find((item) => item.path === child);

  const removed = value(await bridge.delete({ workspaceId: row.workspaceId }));
  assert.equal(removed.deleted, true);
  assert.equal(registry.byId(row.workspaceId), null, '手机侧先删掉，不能卡住');
  assert.deepEqual(registry.pendingProjectDeletes(), [child]);

  let projectList = [{ id: 'p1', name: '子项目', paths: [child] }];
  const acp = {
    can: (method) => method === 'project/list',
    listProjects: async () => projectList.map((project) => ({ ...project, paths: [...project.paths] })),
    deleteProject: async (id) => {
      assert.equal(id, 'p1');
      acp.deleted = true;
      projectList = projectList.filter((project) => project.id !== id);
      return {};
    },
  };
  const sync = createProjectSync({ acp, registry });
  await sync.sync();
  assert.equal(acp.deleted, true, '下次同步要补删 Codex 项目');
  assert.deepEqual(registry.pendingProjectDeletes(), []);
  assert.equal(registry.list().items.some((item) => item.path === child), false);
});

test('rename / move 原子且不丢 sessionIds，迁移后旧 id 的会话归属跟着走', (t) => {
  const { bridge, registry, configPath, root, child, other } = fixture(t, 'atomic');
  const created = value(bridge.create({ path: child, title: '甲' }));
  const id = created.workspace.workspaceId;
  assert.deepEqual(value(bridge.moveSession({ workspaceId: id, sessionId: 's1' })).workspace.sessionIds, ['s1']);

  const renamed = value(bridge.rename({ workspaceId: id, title: '乙' }));
  assert.equal(renamed.workspace.title, '乙');
  assert.equal(renamed.workspace.workspaceId, id);
  assert.deepEqual(renamed.workspace.sessionIds, ['s1'], '改名不能抹掉会话归属');
  assert.deepEqual(value(bridge.list()).items.find((item) => item.workspaceId === id).sessionIds, ['s1']);

  const moved = value(bridge.move({ workspaceId: id, path: other }));
  const nextId = moved.workspace.workspaceId;
  assert.notEqual(nextId, id, '路径哈希决定 workspaceId，移动后必须换 id');
  assert.deepEqual(moved.workspace.sessionIds, ['s1'], '迁移不能抹掉会话归属');
  assert.equal(errorOf(bridge.rename({ workspaceId: id, title: '丙' })).code, 'not-found');
  assert.deepEqual(value(bridge.list()).items.find((item) => item.workspaceId === nextId).sessionIds, ['s1']);
  assert.equal(value(bridge.list()).items.find((item) => item.sessionIds.includes('s1')).workspaceId, nextId);

  const reopened = createWorkspaceBridge({ registry: createWorkspaceRegistry({ configPath }) });
  const rows = value(reopened.list()).items;
  assert.deepEqual(rows.find((item) => item.workspaceId === nextId).sessionIds, ['s1']);
  assert.equal(rows.some((item) => item.sessionIds.includes('s1') && item.workspaceId === id), false);
  assert.equal(errorOf(bridge.move({ workspaceId: nextId, path: root })).code, 'duplicate-path');
  assert.equal(value(bridge.list()).items.find((item) => item.workspaceId === nextId).path, other);
  assert.equal(registry.byId(nextId).item.sessionIds.includes('s1'), true);
});

test('insertBefore / insertSessionBefore 顺序与归属落盘，beforeSessionId 锚点生效', (t) => {
  const { bridge, configPath, child, other } = fixture(t, 'order-persist');
  const rootId = value(bridge.list()).items[0].workspaceId;
  const created = value(bridge.create({ path: child, title: '子' }));
  const childId = created.workspace.workspaceId;
  value(bridge.create({ path: other, title: '它' }));

  const ordered = value(bridge.insertBefore({ workspaceId: childId, beforeWorkspaceId: rootId }));
  assert.equal(ordered.workspaceIds[0], childId);
  assert.deepEqual(value(bridge.moveSession({ workspaceId: childId, sessionId: 's1' })).workspace.sessionIds, ['s1']);
  value(bridge.insertSessionBefore({ workspaceId: childId, sessionId: 's2' }));
  const anchored = value(bridge.insertSessionBefore({ workspaceId: childId, sessionId: 's3', beforeSessionId: 's1' }));
  assert.deepEqual(anchored.workspace.sessionIds, ['s3', 's1', 's2']);
  const moved = value(bridge.moveSession({ workspaceId: rootId, sessionId: 's2', beforeSessionId: 's9' }));
  assert.deepEqual(moved.workspace.sessionIds, ['s2']);

  const reopened = createWorkspaceBridge({ registry: createWorkspaceRegistry({ configPath }) });
  const rows = value(reopened.list()).items;
  assert.equal(rows[0].workspaceId, childId);
  assert.deepEqual(rows.find((item) => item.workspaceId === childId).sessionIds, ['s3', 's1']);
  assert.deepEqual(rows.find((item) => item.workspaceId === rootId).sessionIds, ['s2']);
  assert.equal(rows.filter((item) => item.sessionIds.includes('s2')).length, 1, '会话只能归属一个工作区');
});
