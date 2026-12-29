'use strict';

// 归档来源随本机旧编号落盘；两家 Agent 的同号记录各自撤销。
// 2026-12-23：用途——桌面端工作区登记守卫，覆盖原子原地更新与顺序/会话归属落盘。
// 2026-12-16：补目录名末尾带空格的登记读回用例。
// 2026-12-12：桌面端工作区登记的单测，只用临时目录，t.after 只删自己建的目录。
// 2026-12-27：补按 Codex 项目清单对齐（增/改名/删/排序/多目录）的守卫。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceRegistry } = require('../src/desktop-workspace-registry.js');
const { createWorkspaceBridge } = require('../src/workspace-bridge.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-workspace-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('登记落盘：换实例再读还在，list 与 roots 形状对齐', (t) => {
  const dir = tempDir(t, 'persist');
  const first = path.join(dir, '项目 A');
  const second = path.join(dir, 'b');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const configPath = path.join(dir, 'config', 'workspaces.json');

  const original = createWorkspaceRegistry({ configPath });
  const added = original.register({ path: first, title: '甲' });
  assert.equal(added.ok, true);
  assert.equal(original.register({ path: second }).ok, true);
  assert.ok(fs.existsSync(configPath));

  const reopened = createWorkspaceRegistry({ configPath });
  const listed = reopened.list();
  assert.equal(listed.ok, true);
  assert.deepEqual(Object.keys(listed).sort(), ['emptyConfirmed', 'generatedAt', 'items', 'ok', 'revision']);
  assert.equal(listed.items.length, 2);
  assert.deepEqual(listed.items[0], {
    workspaceId: added.item.workspaceId,
    path: first,
    title: '甲',
    sessionIds: [],
    createdAt: added.item.createdAt,
    updatedAt: added.item.updatedAt,
  });
  assert.equal(typeof listed.generatedAt, 'number');
  assert.match(listed.revision, /^[0-9a-f]{16}$/);
  assert.equal(listed.emptyConfirmed, false);
  assert.deepEqual(reopened.roots(), [first, second]);
  assert.equal(reopened.byId(added.item.workspaceId).ok, true);
  assert.equal(reopened.byId('missing'), null);
});

test('只收已存在的绝对路径：不存在、相对、穿越、文件与重复都报错', (t) => {
  const dir = tempDir(t, 'paths');
  const project = path.join(dir, 'p');
  fs.mkdirSync(project);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });

  assert.equal(registry.register({ path: path.join(dir, 'nope') }).ok, false);
  assert.equal(registry.register({ path: 'p' }).ok, false);
  assert.equal(registry.register({ path: '..' + path.sep + 'p' }).ok, false);
  assert.equal(registry.register({ path: `${dir}/p/../../../etc` }).ok, false);
  assert.equal(registry.register({ path: file }).ok, false);
  assert.equal(registry.register({}).ok, false);
  assert.deepEqual(registry.roots(), []);

  const added = registry.register({ path: project });
  assert.equal(added.ok, true);
  const duplicate = registry.register({ path: `${project}${path.sep}` });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, 'duplicate-path');
  assert.equal(registry.list().items.length, 1);
  assert.deepEqual(createWorkspaceRegistry({ configPath }).roots(), [project]);
});

test('目录名末尾的空格是路径的一部分，登记与读回都不去掉', (t) => {
  const dir = tempDir(t, 'spaces');
  const project = path.join(dir, '项目 A ');
  fs.mkdirSync(project);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  const added = registry.register({ path: project });
  assert.equal(added.ok, true);
  assert.equal(added.item.path, project);
  assert.deepEqual(createWorkspaceRegistry({ configPath }).roots(), [project]);
});

test('归档/置顶参与 revision，不混进 items，且落盘后仍在', (t) => {
  const dir = tempDir(t, 'flags');
  const project = path.join(dir, 'p');
  fs.mkdirSync(project);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  registry.register({ path: project });

  const base = registry.list();
  assert.deepEqual(Object.keys(base.items[0]).sort(),
    ['createdAt', 'path', 'sessionIds', 'title', 'updatedAt', 'workspaceId']);
  assert.deepEqual(base.items[0].sessionIds, []);

  assert.equal(registry.archiveSession('s1').ok, true);
  const archived = registry.list();
  assert.notEqual(archived.revision, base.revision);
  assert.deepEqual(registry.archivedSessionIds(), ['s1']);
  assert.deepEqual(archived.items[0].sessionIds, []);
  assert.equal(archived.archivedSessionIds, undefined);
  assert.equal(archived.pinnedSessionIds, undefined);

  assert.equal(registry.pinSession('s1').ok, true);
  const pinned = registry.list();
  assert.notEqual(pinned.revision, archived.revision);
  assert.deepEqual(registry.pinnedSessionIds(), ['s1']);
  assert.equal(pinned.items[0].sessionIds.length, 0);

  assert.equal(registry.unarchiveSession('s1').changed, true);
  assert.equal(registry.unpinSession('s1').changed, true);
  assert.equal(registry.list().revision, base.revision);

  assert.equal(registry.archiveSession('s1').changed, true);
  assert.equal(registry.archiveSession('s1').changed, false);
  const snapshot = registry.snapshot();
  assert.deepEqual(snapshot.archivedSessionIds, ['s1']);
  assert.deepEqual(snapshot.workspaces[0].path, project);
  assert.equal(snapshot.revision, registry.list().revision);

  const reopened = createWorkspaceRegistry({ configPath });
  assert.deepEqual(reopened.archivedSessionIds(), ['s1']);
  assert.deepEqual(reopened.pinnedSessionIds(), []);
});

test('同一份桌面登记重开后，归档与撤销只对实际 Agent 生效', (t) => {
  const configPath = path.join(tempDir(t, 'archive-owners'), 'workspaces.json');
  let source = 'desktop:a';
  const open = () => {
    const registry = createWorkspaceRegistry({ configPath });
    const bridge = createWorkspaceBridge({ registry, archiveSource: () => source });
    return { registry, bridge };
  };
  let { registry, bridge } = open();
  // 旧档只有共享编号，不能在重开时认作任何 Agent 的回执。
  registry.archiveSession('unknown');
  assert.equal(bridge.archiveSession({ sessionId: 'same' }).result.ok, true);
  ({ registry, bridge } = open());
  assert.deepEqual(registry.archivedSessionIdsFor('desktop:a'), ['same']);
  assert.deepEqual(registry.archivedSessionIdsFor('desktop:b'), []);
  source = 'desktop:b';
  bridge.archiveSession({ sessionId: 'same' });
  bridge.unarchiveSession({ sessionId: 'same' });
  ({ registry, bridge } = open());
  assert.deepEqual(registry.archivedSessionIds(), ['unknown', 'same']);
  assert.deepEqual(registry.archivedSessionIdsFor('desktop:a'), ['same']);
  assert.deepEqual(registry.archivedSessionIdsFor('desktop:b'), []);
  source = 'desktop:a';
  bridge.unarchiveSession({ sessionId: 'same' });
  assert.deepEqual(open().registry.archivedSessionIds(), ['unknown']);
});

test('注销后 roots 不再包含该路径，另一个实例也同步', (t) => {
  const dir = tempDir(t, 'unregister');
  const keep = path.join(dir, 'keep');
  const drop = path.join(dir, 'drop');
  fs.mkdirSync(keep);
  fs.mkdirSync(drop);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  const kept = registry.register({ path: keep });
  const dropped = registry.register({ path: drop });

  assert.equal(registry.unregister(dropped.item.workspaceId).ok, true);
  assert.deepEqual(registry.roots(), [keep]);
  assert.equal(registry.byId(dropped.item.workspaceId), null);
  assert.equal(registry.unregister(dropped.item.workspaceId).ok, false);
  assert.equal(registry.byId(kept.item.workspaceId).ok, true);

  const reopened = createWorkspaceRegistry({ configPath });
  assert.deepEqual(reopened.roots(), [keep]);
  assert.equal(reopened.byId(dropped.item.workspaceId), null);
  assert.equal(reopened.list().items.length, 1);
});

test('initialRoots 只播种已存在的目录，重复根不重复入库', (t) => {
  const dir = tempDir(t, 'roots');
  const project = path.join(dir, 'p');
  fs.mkdirSync(project);
  const configPath = path.join(dir, 'workspaces.json');

  const registry = createWorkspaceRegistry({ configPath, initialRoots: [project, `${project}${path.sep}`] });
  assert.equal(registry.list().items.length, 1);
  assert.deepEqual(registry.roots(), [project]);
  assert.throws(() => createWorkspaceRegistry({
    configPath: path.join(dir, 'bad.json'),
    initialRoots: [path.join(dir, 'missing')],
  }), /initialRoots/);
});

test('空登记表明确报空；配置损坏不静默清空', (t) => {
  const dir = tempDir(t, 'empty');
  const registry = createWorkspaceRegistry({ configPath: path.join(dir, 'workspaces.json') });
  assert.equal(registry.list().emptyConfirmed, true);
  assert.deepEqual(registry.list().items, []);
  assert.deepEqual(registry.roots(), []);

  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, 'not json');
  assert.throws(() => createWorkspaceRegistry({ configPath: broken }), /不是合法 JSON/);
});

test('update 原子原地改标题/路径：保留 sessionIds、随路径迁移 id，校验失败不落盘', (t) => {
  const dir = tempDir(t, 'update');
  const first = path.join(dir, 'first');
  const second = path.join(dir, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  const added = registry.register({ path: first, title: '甲' });
  registry.register({ path: second, title: '乙' });
  const oldId = added.item.workspaceId;

  const titled = registry.update({ workspaceId: oldId, title: '甲改', sessionIds: ['s1', 's2'] });
  assert.equal(titled.ok, true);
  assert.equal(titled.item.workspaceId, oldId);
  assert.equal(titled.item.title, '甲改');
  assert.equal(titled.item.createdAt, added.item.createdAt);
  assert.deepEqual(titled.item.sessionIds, ['s1', 's2']);

  const moved = registry.update({ workspaceId: oldId, path: second });
  assert.equal(moved.ok, false);
  assert.equal(moved.error.code, 'duplicate-path');
  const named = registry.update({ workspaceId: oldId, title: '乙' });
  assert.equal(named.ok, false);
  assert.equal(named.error.code, 'workspace/name-conflict');
  for (const bad of ['relative', path.join(dir, '..', 'first'), path.join(dir, 'missing')]) {
    assert.equal(registry.update({ workspaceId: oldId, path: bad }).error.code, 'bad-path');
  }
  assert.equal(registry.update({ workspaceId: 'nope', title: '丙' }).error.code, 'not-found');
  const beforeFailure = fs.readFileSync(configPath, 'utf8');
  assert.equal(registry.byId(oldId).item.title, '甲改');
  assert.deepEqual(registry.byId(oldId).item.sessionIds, ['s1', 's2']);
  assert.equal(fs.readFileSync(configPath, 'utf8'), beforeFailure, '失败时不能改写配置');

  const relocated = path.join(dir, 'relocated');
  fs.mkdirSync(relocated);
  const movedOk = registry.update({ workspaceId: oldId, path: relocated, title: '甲迁' });
  assert.equal(movedOk.ok, true);
  assert.equal(movedOk.previousWorkspaceId, oldId);
  assert.notEqual(movedOk.item.workspaceId, oldId);
  assert.equal(movedOk.item.path, relocated);
  assert.equal(movedOk.item.title, '甲迁');
  assert.deepEqual(movedOk.item.sessionIds, ['s1', 's2'], '改路径不能抹掉会话归属');
  assert.equal(registry.byId(oldId), null);

  const reopened = createWorkspaceRegistry({ configPath });
  assert.equal(reopened.byId(movedOk.item.workspaceId).item.title, '甲迁');
  assert.deepEqual(reopened.byId(movedOk.item.workspaceId).item.sessionIds, ['s1', 's2']);
});

test('workspaceOrder 与各行 sessionIds 落盘，list/snapshot 对外形状不变', (t) => {
  const dir = tempDir(t, 'order');
  const first = path.join(dir, 'first');
  const second = path.join(dir, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  const a = registry.register({ path: first });
  const b = registry.register({ path: second });

  const ordered = registry.setWorkspaceOrder([b.item.workspaceId, a.item.workspaceId]);
  assert.equal(ordered.ok, true);
  assert.deepEqual(ordered.workspaceIds, [b.item.workspaceId, a.item.workspaceId]);
  const moved = registry.update({ workspaceId: a.item.workspaceId, sessionIds: ['s1', 's3'] });
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.item.sessionIds, ['s1', 's3']);

  const reopened = createWorkspaceRegistry({ configPath });
  const listed = reopened.list();
  assert.deepEqual(Object.keys(listed).sort(), ['emptyConfirmed', 'generatedAt', 'items', 'ok', 'revision']);
  assert.deepEqual(listed.items.map((item) => item.workspaceId), [b.item.workspaceId, a.item.workspaceId]);
  assert.deepEqual(listed.items[1].sessionIds, ['s1', 's3']);
  assert.deepEqual(reopened.roots(), [second, first]);
  const snapshot = reopened.snapshot();
  assert.deepEqual(Object.keys(snapshot).sort(),
    ['archivedSessionIds', 'generatedAt', 'pinnedSessionIds', 'revision', 'version', 'workspaces']);
  assert.deepEqual(snapshot.workspaces.map((item) => item.workspaceId), [b.item.workspaceId, a.item.workspaceId]);
  assert.equal(snapshot.revision, listed.revision);
});

test('reconcileProjects 以宿主项目清单为准：增/改名/删/排序/多目录，会话与归档置顶保留', (t) => {
  const dir = tempDir(t, 'reconcile');
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const c = path.join(dir, 'c');
  const d = path.join(dir, 'd');
  const e = path.join(dir, 'e');
  for (const target of [a, b, c, d, e]) fs.mkdirSync(target);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  const rowA = registry.register({ path: a, title: '甲' }).item;
  const rowB = registry.register({ path: b, title: '乙' }).item;
  registry.register({ path: c, title: '丙' });
  registry.update({ workspaceId: rowA.workspaceId, sessionIds: ['s-a'] });
  registry.archiveSession('s-arch');
  registry.pinSession('s-pin');

  const projects = [
    { name: '乙的新名', paths: [b] },
    { name: '甲的新名', paths: [a, d] },
    { name: '戊', paths: [e] },
  ];
  const result = registry.reconcileProjects(projects);
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.deepEqual(result.added.length, 1);
  assert.deepEqual(result.updated.sort(), [rowA.workspaceId, rowB.workspaceId].sort());
  assert.equal(result.removed.length, 1);

  const listed = registry.list();
  assert.deepEqual(listed.items.map((item) => item.path), [b, a, e]);
  assert.deepEqual(listed.items.map((item) => item.title), ['乙的新名', '甲的新名', '戊']);
  assert.equal(listed.items[0].workspaceId, rowB.workspaceId);
  assert.equal(listed.items[1].workspaceId, rowA.workspaceId);
  assert.deepEqual(listed.items[1].directories, [a, d]);
  assert.deepEqual(listed.items[1].sessionIds, ['s-a']);
  assert.deepEqual(registry.archivedSessionIds(), ['s-arch']);
  assert.deepEqual(registry.pinnedSessionIds(), ['s-pin']);
  assert.deepEqual(registry.roots(), [b, a, e]);

  const before = fs.readFileSync(configPath, 'utf8');
  const revision = listed.revision;
  const again = registry.reconcileProjects(projects);
  assert.equal(again.changed, false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before, '无变化不能重写配置');
  assert.equal(registry.list().revision, revision);

  const reopened = createWorkspaceRegistry({ configPath });
  assert.deepEqual(reopened.list().items.map((item) => item.path), [b, a, e]);
  assert.deepEqual(reopened.byId(rowA.workspaceId).item.directories, [a, d]);
  assert.deepEqual(reopened.archivedSessionIds(), ['s-arch']);
  assert.deepEqual(reopened.pinnedSessionIds(), ['s-pin']);
});

test('reconcileProjects 空清单清空登记但保留归档；不存在的新项目跳过，已有行不因目录掉线被删', (t) => {
  const dir = tempDir(t, 'reconcile-empty');
  const project = path.join(dir, 'p');
  const gone = path.join(dir, 'gone');
  fs.mkdirSync(project);
  fs.mkdirSync(gone);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  const row = registry.register({ path: project, title: '项目' }).item;
  registry.register({ path: gone, title: '外接盘' });
  registry.archiveSession('s1');

  const kept = registry.reconcileProjects([
    { name: '项目改名', paths: [project] },
    { name: '外接盘', paths: [gone] },
    { name: '不存在的新项目', paths: [path.join(dir, 'missing')] },
  ]);
  assert.equal(kept.changed, true);
  assert.deepEqual(registry.list().items.map((item) => item.path), [project, gone]);
  assert.equal(registry.byId(row.workspaceId).item.title, '项目改名');

  // 外接盘卸载：清单仍然列它，已有登记不能被同步删掉。
  fs.rmSync(gone, { recursive: true });
  assert.equal(registry.reconcileProjects([
    { name: '项目改名', paths: [project] },
    { name: '外接盘', paths: [gone] },
  ]).changed, false);
  assert.deepEqual(registry.list().items.map((item) => item.path), [project, gone]);

  const cleared = registry.reconcileProjects([]);
  assert.equal(cleared.changed, true);
  assert.equal(cleared.removed.length, 2);
  assert.equal(registry.list().emptyConfirmed, true);
  assert.deepEqual(registry.archivedSessionIds(), ['s1']);
  assert.equal(createWorkspaceRegistry({ configPath }).list().items.length, 0);
});

test('待补删：本地删掉的项目先隐藏并落盘，Codex 回来后补删完才清掉', (t) => {
  const dir = tempDir(t, 'pending-delete');
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const c = path.join(dir, 'c');
  for (const target of [a, b, c]) fs.mkdirSync(target);
  const configPath = path.join(dir, 'workspaces.json');
  const registry = createWorkspaceRegistry({ configPath });
  registry.register({ path: a, title: '甲' });
  registry.register({ path: b, title: '乙' });

  const deferred = registry.deferProjectDelete(a);
  assert.equal(deferred.added, true);
  assert.deepEqual(registry.pendingProjectDeletes(), [a]);
  const listed = registry.list();
  assert.deepEqual(listed.items.map((item) => item.path), [a, b]);

  const hidden = registry.reconcileProjects([
    { name: '甲', paths: [a] },
    { name: '乙', paths: [b] },
  ]);
  assert.equal(hidden.changed, true);
  assert.deepEqual(registry.list().items.map((item) => item.path), [b]);
  assert.deepEqual(registry.pendingProjectDeletes(), [a]);
  const reopened = createWorkspaceRegistry({ configPath });
  assert.deepEqual(reopened.pendingProjectDeletes(), [a], '待补删要落盘，重启后不能把已删项目放回来');
  assert.deepEqual(reopened.list().items.map((item) => item.path), [b]);

  // 项目已经不在 Codex 清单里：待补删记录清掉，列表保持已删。
  const cleared = registry.reconcileProjects([{ name: '乙', paths: [b] }]);
  assert.equal(cleared.changed, true);
  assert.deepEqual(registry.pendingProjectDeletes(), []);

  // 重新添加同一目录：撤销待补删。
  registry.deferProjectDelete(c);
  registry.register({ path: c, title: '丙' });
  assert.deepEqual(registry.pendingProjectDeletes(), []);
});
