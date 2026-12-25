'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GenerationManager } = require('../src/generation-manager.js');
const { loadGeneration } = require('../src/package-loader.js');

function makePackage(t, label, { version, type = 'commonjs', entry = 'generation.cjs', body }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-gen-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `gen-${label}`,
    version,
    type,
  }));
  fs.writeFileSync(path.join(dir, entry), body);
  return dir;
}

const cjsGeneration = (version, tag, marker) => `
module.exports.create = () => ({
  version: '${version}',
  health: async () => ({ ok: true }),
  handle: async (method) => '${tag}:' + method,
  dispose: async () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done'); },
});
`;

test('换代：自检通过才切换，失败保留旧代，旧代清理被调用', async (t) => {
  const dirA = makePackage(t, 'a', {
    version: '1.0.0',
    body: cjsGeneration('1.0.0', 'v1', path.join(os.tmpdir(), 'unused-a')),
  });
  const marker = path.join(dirA, 'disposed');
  fs.writeFileSync(path.join(dirA, 'generation.cjs'), cjsGeneration('1.0.0', 'v1', marker));

  const dirB = makePackage(t, 'b', {
    version: '2.0.0',
    body: cjsGeneration('2.0.0', 'v2', path.join(os.tmpdir(), 'unused-b')),
  });
  const broken = makePackage(t, 'broken', {
    version: '9.0.0',
    body: "module.exports.create = () => ({ version: '9.0.0', health: async () => ({ ok: false, error: '自检失败' }) });",
  });

  const manager = new GenerationManager();
  const first = await manager.swap({ packageDir: dirA });
  assert.equal(first.version, '1.0.0');
  assert.equal(await manager.dispatch('ping'), 'v1:ping');

  const second = await manager.swap({ packageDir: dirB });
  assert.equal(second.version, '2.0.0');
  assert.equal(await manager.dispatch('ping'), 'v2:ping');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'done');

  await assert.rejects(manager.swap({ packageDir: broken }), /自检失败/);
  assert.equal(manager.status().version, '2.0.0');
  assert.equal(manager.status().failures, 1);
  assert.equal(await manager.dispatch('ping'), 'v2:ping');
});

test('入口既可以是 CommonJS 也可以是 ESM', async (t) => {
  const esmDir = makePackage(t, 'esm', {
    version: '3.0.0',
    type: 'module',
    entry: 'generation.js',
    body: "export function create() { return { version: '3.0.0', health: async () => ({ ok: true }), handle: async (m) => 'esm:' + m }; }",
  });

  const generation = await loadGeneration({ packageDir: esmDir, entry: 'generation.js' });
  assert.equal(generation.version, '3.0.0');
  assert.deepEqual(await generation.health(), { ok: true });
  assert.equal(await generation.handle('ping'), 'esm:ping');
});

test('适配模块可以住在包外，路由注册到稳定表并随换代撤掉', async (t) => {
  const pkgDir = makePackage(t, 'shellpkg', {
    version: '1.0.0',
    body: "module.exports.create = () => ({ health: async () => ({ ok: true }) });",
  });
  const adapterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-adapter-'));
  t.after(() => fs.rmSync(adapterDir, { recursive: true, force: true }));
  const adapter = path.join(adapterDir, 'adapter.cjs');
  fs.writeFileSync(adapter, `
module.exports.create = (context) => {
  context.shell.registerGenerationRoute(context.id, { path: '/api/probe', handler: async () => {} });
  return {
    version: '1.0.0',
    health: async () => ({ ok: true }),
    dispose: async () => context.shell.unregisterGeneration(context.id),
  };
};
`);

  const routes = new Map();
  const shell = {
    registerGenerationRoute: (id, route) => routes.set(route.path, { id }),
    unregisterGeneration: (id) => {
      for (const [key, value] of routes) if (value.id === id) routes.delete(key);
    },
  };
  const manager = new GenerationManager({ shell });

  const first = await manager.swap({ packageDir: pkgDir, entry: adapter, id: 'probe@1' });
  assert.equal(first.id, 'probe@1');
  assert.equal(routes.get('/api/probe').id, 'probe@1');

  await manager.swap({ packageDir: pkgDir, entry: adapter, id: 'probe@2' });
  assert.equal(routes.get('/api/probe').id, 'probe@2');
});
