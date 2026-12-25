/**
 * 装包/回滚与换代串联层的定向测试：全部走注入假体，不写盘、不联网、不启子进程。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPackageLink, toSwapSpec } = require('../src/package-generation-link.js');

function basePm(overrides = {}) {
  return {
    status: () => ({
      ok: true,
      current: { id: 'pkg@1.0.0', name: 'pkg', version: '1.0.0', dir: '/p/old', loaded: true },
      update: { state: 'done' },
      history: [{ id: 'pkg@1.0.0', dir: '/p/old' }],
    }),
    install: async () => ({ ok: true, packageDir: '/p/new', entry: 'adapter.cjs', version: '2.0.0' }),
    ...overrides,
  };
}

test('toSwapSpec 归一化 packageDir/entry，不改入参', () => {
  const result = { packageDir: '  /p/new  ', entry: '  adapter.cjs  ', version: '2.0.0' };
  assert.deepEqual(toSwapSpec(result), { packageDir: '/p/new', entry: 'adapter.cjs' });
  assert.deepEqual(result, { packageDir: '  /p/new  ', entry: '  adapter.cjs  ', version: '2.0.0' });
  assert.deepEqual(toSwapSpec({ packageDir: '/p/new' }), { packageDir: '/p/new', entry: undefined });
  assert.deepEqual(toSwapSpec({}), { packageDir: '', entry: undefined });
  assert.deepEqual(toSwapSpec(null), { packageDir: '', entry: undefined });
  assert.deepEqual(toSwapSpec({ packageDir: '  ', entry: '' }), { packageDir: '', entry: undefined });
});

test('install 成功：先记旧指针 id，换代只拿 packageDir/entry，结果带上 generation', async () => {
  const events = [];
  const pm = basePm({
    status: () => { events.push('status'); return basePm().status(); },
    install: async (spec) => { events.push(`install:${spec}`); return basePm().install(); },
  });
  const swaps = [];
  const swap = async (spec) => { swaps.push(spec); return { loaded: true, version: '2.0.0' }; };
  const link = createPackageLink({ packageManager: pm, swap, rollbackPointer: async () => { throw new Error('不该回滚'); } });

  const result = await link.install('pkg@2.0.0');
  assert.equal(result.ok, true);
  assert.equal(result.packageDir, '/p/new');
  assert.equal(result.version, '2.0.0');
  assert.deepEqual(result.generation, { loaded: true, version: '2.0.0' });
  assert.deepEqual(swaps, [{ packageDir: '/p/new', entry: 'adapter.cjs' }]);
  assert.deepEqual(events, ['status', 'install:pkg@2.0.0']);
});

test('install 换代失败（抛出/promise 拒绝/返回 ok:false）都回退旧指针', async () => {
  for (const swap of [
    () => { throw new Error('同步失败'); },
    async () => { throw new Error('异步失败'); },
    async () => ({ ok: false, error: '自检没过' }),
  ]) {
    const rolled = [];
    const logs = [];
    const link = createPackageLink({
      packageManager: basePm(),
      swap,
      rollbackPointer: async (arg) => { rolled.push(arg); return { ok: true }; },
      logger: (text) => logs.push(text),
    });
    const result = await link.install('pkg@2.0.0');
    assert.equal(result.ok, false);
    assert.equal(result.rollback, true);
    assert.match(result.error, /同步失败|异步失败|自检没过/);
    assert.deepEqual(rolled, [{ id: 'pkg@1.0.0' }]);
    assert.match(logs.join('\n'), /回退指针/);
  }
});

test('install 自身失败或抛错时不换代、不回退，也不抛异常', async () => {
  for (const install of [
    async () => ({ ok: false, error: '安装失败' }),
    async () => { throw new Error('安装炸了'); },
  ]) {
    let swapped = false;
    let rolled = false;
    const link = createPackageLink({
      packageManager: basePm({ install }),
      swap: async () => { swapped = true; },
      rollbackPointer: async () => { rolled = true; },
    });
    const result = await link.install('pkg@2.0.0');
    assert.equal(result.ok, false);
    assert.equal(swapped, false);
    assert.equal(rolled, false);
  }
});

test('rollback 成功：先把 id 交给 rollbackPointer，再拿返回的目录/入口换代', async () => {
  const rolled = [];
  const swaps = [];
  const link = createPackageLink({
    packageManager: basePm(),
    rollbackPointer: async (arg) => {
      rolled.push(arg);
      return { ok: true, packageDir: '/p/old', entry: 'generation.cjs', id: 'pkg@1.0.0' };
    },
    swap: async (spec) => { swaps.push(spec); return { loaded: true, dir: '/p/old' }; },
  });
  const result = await link.rollback('pkg@1.0.0');
  assert.equal(result.ok, true);
  assert.equal(result.packageDir, '/p/old');
  assert.deepEqual(result.generation, { loaded: true, dir: '/p/old' });
  assert.deepEqual(rolled, [{ id: 'pkg@1.0.0' }]);
  assert.deepEqual(swaps, [{ packageDir: '/p/old', entry: 'generation.cjs' }]);
});

test('rollback 失败如实回 ok:false/error，不换代也不带 rollback 标记', async () => {
  const rollbackPointer = async () => ({ ok: false, error: '历史里没有 pkg@9.9.9' });
  let swapped = false;
  const link = createPackageLink({
    packageManager: basePm(),
    rollbackPointer,
    swap: async () => { swapped = true; },
  });
  const result = await link.rollback({ id: 'pkg@9.9.9' });
  assert.deepEqual(result, { ok: false, error: '历史里没有 pkg@9.9.9' });
  assert.equal(swapped, false);
  // 需求变更：换代失败的用例移到下面带指针恢复的守卫，那里要恢复指针并标 rollback。
});

test('rollback 换代失败：用回滚前的指针 id 再调一次 rollbackPointer 恢复', async () => {
  const calls = [];
  const pm = basePm({
    status: () => ({
      ok: true,
      current: { id: 'pkg@2.0.0', dir: '/p/new', loaded: true },
      update: {},
      history: [],
    }),
  });
  const logs = [];
  const link = createPackageLink({
    packageManager: pm,
    rollbackPointer: async (arg) => {
      calls.push({ kind: 'rollback', arg });
      return { ok: true, packageDir: '/p/old', entry: 'generation.cjs', id: 'pkg@1.0.0' };
    },
    swap: async (spec) => {
      calls.push({ kind: 'swap', spec });
      return { ok: false, error: '自检没过' };
    },
    logger: (text) => logs.push(text),
  });

  const result = await link.rollback({ id: 'pkg@1.0.0' });
  assert.equal(result.ok, false);
  assert.equal(result.error, '自检没过');
  assert.equal(result.rollback, true);
  assert.deepEqual(calls, [
    { kind: 'rollback', arg: { id: 'pkg@1.0.0' } },
    { kind: 'swap', spec: { packageDir: '/p/old', entry: 'generation.cjs' } },
    { kind: 'rollback', arg: { id: 'pkg@2.0.0' } },
  ]);
  assert.match(logs.join('\n'), /恢复指针/);
});

test('rollback 换代失败后恢复指针本身失败：如实回 error，仍带 rollback', async () => {
  for (const fail of [
    async () => { throw new Error('指针恢复炸了'); },
    async () => ({ ok: false, error: '找不到 pkg@2.0.0' }),
  ]) {
    const calls = [];
    const link = createPackageLink({
      packageManager: basePm({
        status: () => ({ ok: true, current: { id: 'pkg@2.0.0', dir: '/p/new' }, update: {}, history: [] }),
      }),
      rollbackPointer: async (arg) => {
        calls.push(arg);
        if (calls.length === 1) return { ok: true, packageDir: '/p/old', entry: 'generation.cjs' };
        return fail();
      },
      swap: async () => ({ ok: false, error: '换代自检没过' }),
    });

    const result = await link.rollback({ id: 'pkg@1.0.0' });
    assert.equal(result.ok, false);
    assert.equal(result.rollback, true);
    assert.match(result.error, /换代自检没过/);
    assert.match(result.error, /指针恢复炸了|找不到 pkg@2\.0\.0/);
    assert.deepEqual(calls, [{ id: 'pkg@1.0.0' }, { id: 'pkg@2.0.0' }]);
  }
});

test('status 合并指针与代状态，一致时不报 mismatch', () => {
  const link = createPackageLink({
    packageManager: basePm(),
    statusProvider: () => ({ loaded: true, dir: '/p/old', version: '1.0.0', swaps: 1 }),
  });
  const result = link.status();
  assert.equal(result.ok, true);
  assert.equal(result.current.id, 'pkg@1.0.0');
  assert.deepEqual(result.update, { state: 'done' });
  assert.deepEqual(result.history, [{ id: 'pkg@1.0.0', dir: '/p/old' }]);
  assert.deepEqual(result.generation, { loaded: true, dir: '/p/old', version: '1.0.0', swaps: 1 });
  assert.equal('mismatch' in result, false);
});

test('status 不一致给 mismatch:true 与中文原因', () => {
  const link = createPackageLink({
    packageManager: basePm({
      status: () => ({
        ok: true,
        current: { id: 'pkg@3.0.0', version: '3.0.0', dir: '/p/old', loaded: true },
        update: { state: 'done' },
        history: [],
      }),
    }),
    statusProvider: () => ({ loaded: true, dir: '/p/new', version: '2.0.0' }),
  });
  const result = link.status();
  assert.equal(result.mismatch, true);
  assert.match(result.reason, /不一致/);
  assert.match(result.reason, /pkg|old|new/);

  const unloaded = createPackageLink({ packageManager: basePm(), statusProvider: () => ({ loaded: false }) });
  assert.match(unloaded.status().reason, /尚未装载/);
});

test('随包版本不低于指针版本时按随包装载，不算换代不一致', () => {
  const link = createPackageLink({
    packageManager: basePm({
      status: () => ({
        ok: true,
        current: { id: 'pkg@0.5.210', version: '0.5.210', dir: '/installed', loaded: true },
        update: {},
        history: [],
      }),
    }),
    statusProvider: () => ({ loaded: true, dir: '/bundled', version: '0.5.210' }),
  });
  assert.equal('mismatch' in link.status(), false);
});

test('非法结果与坏注入都不崩，统一回 ok:false', async () => {
  const empty = createPackageLink();
  assert.equal((await empty.install('pkg')).ok, false);
  assert.equal((await empty.rollback({ id: 'x' })).ok, false);
  assert.equal(empty.status().ok, true);

  const link = createPackageLink({
    packageManager: {
      status: () => { throw new Error('读状态炸了'); },
      install: async () => 'not an object',
    },
    swap: async () => ({ loaded: true }),
    rollbackPointer: async () => 42,
    statusProvider: () => { throw new Error('读代状态炸了'); },
    logger: () => { throw new Error('日志也炸了'); },
  });
  assert.equal((await link.install('pkg')).ok, false);
  assert.equal((await link.rollback({ id: 'x' })).ok, false);
  const statusResult = link.status();
  assert.equal(statusResult.ok, true);
  assert.deepEqual(statusResult.history, []);
});
