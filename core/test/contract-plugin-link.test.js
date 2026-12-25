/**
 * 桌面端插件契约的定向测试：清单内容、包内路径/导出校验，以及换代链路的拒收行为。
 * 全部走临时目录与小假体，不装包、不联网、不启外壳。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CONTRACT_VERSION,
  PLUGIN_CONTRACT,
  sourceExports,
  validatePluginContract,
  checkSpecContract,
  contractErrorMessage,
} = require('../src/plugin-contract.js');
const { GenerationManager } = require('../src/generation-manager.js');
const { createPackageLink } = require('../src/package-generation-link.js');

function makePluginPackage(t, { brokenPath, brokenExport } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-mobile-plugin',
    version: '1.0.0',
    type: 'commonjs',
  }));
  fs.writeFileSync(path.join(dir, 'generation.cjs'), [
    "module.exports.create = () => ({",
    "  version: '1.0.0',",
    "  health: async () => ({ ok: true }),",
    "  handle: async (method) => 'v1:' + method,",
    "});",
  ].join('\n'));
  for (const entry of PLUGIN_CONTRACT) {
    const abs = path.join(dir, entry.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (entry.path === brokenPath && !brokenExport) continue;
    const names = entry.exports.filter((name) => !(entry.path === brokenPath && brokenExport === name));
    fs.writeFileSync(abs, `module.exports = { ${names.join(', ')} };\n`);
  }
  return dir;
}

function makeOtherPackage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-contract-other-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'other-backend', version: '1.0.0' }));
  return dir;
}

const rejected = (message) => ({ ok: false, errors: [{ message }] });

test('契约清单钉住桌面端实际用到的包内路径与导出', () => {
  assert.equal(CONTRACT_VERSION, 1);
  const flat = PLUGIN_CONTRACT.map((entry) => [entry.path, ...entry.exports].join(':'));
  assert.deepEqual(flat, [
    'lib/routes/mobile-api.js:registerMobileRoutes',
    'lib/mobile/guarded.js:createGuarded',
    'lib/mobile/auth.js:authOutcome',
    'lib/mobile/permissions.js:createUpgradePermission:resolvePermission:hasPermission',
    'lib/relay/preview.js:createPreviewService',
    'lib/mobile/mux.js:createMuxService',
    'lib/mobile/voice/stream.js:createVoiceStreamService',
    'lib/relay/core.js:rotatePairing:ensureHistoryKey',
    'lib/relay/pairing-payload.cjs:pairingPayload:pairingText:pairingHasAddress',
    'lib/relay/pairing-policy.js:evaluate:hostPlatform',
    'dsh-mobile-credentials/lib/credentials.js:findByKeyId',
    'lib/shared/e2ee-request.js:readRawBody',
    'lib/relay/lan-network.cjs:lanCandidates:ipv6Candidates',
  ]);
});

test('sourceExports 认得 CJS 对象、exports.x 与 ESM 命名导出', () => {
  const cjs = sourceExports('module.exports = {\n  alpha, beta,\n  gamma: () => {},\n};\n');
  assert.equal(cjs.has('alpha'), true);
  assert.equal(cjs.has('beta'), true);
  assert.equal(cjs.has('gamma'), true);
  assert.equal(sourceExports('module.exports = { delta, epsilon };').has('epsilon'), true);
  assert.equal(sourceExports('module.exports = { noSemi, second }').has('second'), true);
  assert.equal(sourceExports('exports.zeta = 1;').has('zeta'), true);
  const esm = sourceExports('export function eta() {}\nexport const theta = 1;\nexport { iota };');
  for (const name of ['eta', 'theta', 'iota']) assert.equal(esm.has(name), true);
});

test('包齐了就通过；缺文件说清文件、缺导出说清文件与导出', (t) => {
  const good = makePluginPackage(t);
  assert.deepEqual(
    { ok: validatePluginContract(good).ok, checked: validatePluginContract(good).checked },
    { ok: true, checked: PLUGIN_CONTRACT.length },
  );

  const missingFile = validatePluginContract(makePluginPackage(t, { brokenPath: 'lib/mobile/auth.js' }));
  assert.equal(missingFile.ok, false);
  assert.match(missingFile.errors[0].message, /lib\/mobile\/auth\.js/);
  assert.match(contractErrorMessage(missingFile), /缺少文件 lib\/mobile\/auth\.js/);

  const missingExport = validatePluginContract(makePluginPackage(t, {
    brokenPath: 'lib/relay/core.js',
    brokenExport: 'ensureHistoryKey',
  }));
  assert.equal(missingExport.ok, false);
  assert.equal(missingExport.errors[0].path, 'lib/relay/core.js');
  assert.equal(missingExport.errors[0].exportName, 'ensureHistoryKey');
  assert.match(contractErrorMessage(missingExport), /lib\/relay\/core\.js 缺少导出 ensureHistoryKey/);

  assert.equal(contractErrorMessage(rejected('自定义原因')), '自定义原因');
  assert.equal(validatePluginContract('').ok, false);
});

test('非插件后端和没有 package.json 的假体不被契约拦住', (t) => {
  const other = makeOtherPackage(t);
  assert.deepEqual(checkSpecContract({ packageDir: other }), { ok: true, skipped: true });
  assert.deepEqual(checkSpecContract({ packageDir: '/no/such/dir' }), { ok: true, skipped: true });
  assert.deepEqual(checkSpecContract(''), { ok: true, skipped: true });
  assert.equal(checkSpecContract({ packageDir: makePluginPackage(t) }).ok, true);
});

test('GenerationManager 换代前过契约：不合格拒收，原因进 stats 与 onError，旧代不动', async (t) => {
  const good = makePluginPackage(t);
  const broken = makePluginPackage(t, { brokenPath: 'lib/mobile/guarded.js' });
  const logs = [];
  const manager = new GenerationManager({ onError: (text) => logs.push(text) });

  const first = await manager.swap({ packageDir: good });
  assert.equal(first.loaded, true);
  assert.equal(await manager.dispatch('ping'), 'v1:ping');

  await assert.rejects(manager.swap({ packageDir: broken }), /lib\/mobile\/guarded\.js/);
  assert.equal(manager.status().failures, 1);
  assert.match(manager.status().lastError, /缺少文件 lib\/mobile\/guarded\.js/);
  assert.match(logs.join('\n'), /换代失败.*缺少文件 lib\/mobile\/guarded\.js/);
  assert.equal(await manager.dispatch('ping'), 'v1:ping');
});

test('GenerationManager 的校验器抛错也拒收，不把异常吞掉', async () => {
  const logs = [];
  const manager = new GenerationManager({
    onError: (text) => logs.push(text),
    contractValidator: () => { throw new Error('清单读炸了'); },
  });
  await assert.rejects(manager.swap({ packageDir: '/no/such/dir' }), /清单读炸了/);
  assert.match(manager.status().lastError, /契约校验失败/);
  assert.match(logs.join('\n'), /清单读炸了/);
});

test('packageLink 装包换代先过契约：不合格退指针、不换代，原因留给面板', async () => {
  for (const action of ['install', 'rollback']) {
    const calls = [];
    const logs = [];
    const link = createPackageLink({
      packageManager: {
        status: () => ({ current: { id: 'pkg@2.0.0', dir: '/p/new' } }),
        install: async () => ({ ok: true, packageDir: '/p/new', entry: 'generation.cjs' }),
      },
      rollbackPointer: async (arg) => { calls.push({ kind: 'rollback', arg }); return { ok: true, packageDir: '/p/old', entry: 'generation.cjs' }; },
      swap: async (spec) => { calls.push({ kind: 'swap', spec }); return { loaded: true }; },
      logger: (text) => logs.push(text),
      contractValidator: () => rejected('契约红: lib/x.js 缺少导出 y'),
    });
    const result = action === 'install'
      ? await link.install('pkg@2.0.0')
      : await link.rollback('pkg@1.0.0');
    assert.equal(result.ok, false);
    assert.equal(result.rollback, true);
    assert.match(result.error, /契约红: lib\/x\.js 缺少导出 y/);
    assert.equal(calls.some((item) => item.kind === 'swap'), false);
    assert.match(logs.join('\n'), /回退指针|恢复指针/);
  }
});

test('packageLink 契约通过才换代，校验器抛错同样按拒收处理', async () => {
  let swapped = 0;
  const okLink = createPackageLink({
    packageManager: {
      status: () => ({ current: { id: 'pkg@1.0.0', dir: '/p/old' } }),
      install: async () => ({ ok: true, packageDir: '/p/new', entry: 'generation.cjs' }),
    },
    rollbackPointer: async () => ({ ok: true }),
    swap: async () => { swapped += 1; return { loaded: true }; },
    contractValidator: () => ({ ok: true, skipped: false }),
  });
  assert.equal((await okLink.install('pkg@2.0.0')).ok, true);
  assert.equal(swapped, 1);

  let swappedAfterThrow = 0;
  const thrown = createPackageLink({
    packageManager: {
      status: () => ({ current: { id: 'pkg@1.0.0', dir: '/p/old' } }),
      install: async () => ({ ok: true, packageDir: '/p/new', entry: 'generation.cjs' }),
    },
    rollbackPointer: async () => ({ ok: true }),
    swap: async () => { swappedAfterThrow += 1; return { loaded: true }; },
    contractValidator: () => { throw new Error('清单读炸了'); },
  });
  const result = await thrown.install('pkg@2.0.0');
  assert.equal(result.ok, false);
  assert.match(result.error, /清单读炸了/);
  assert.equal(swappedAfterThrow, 0);
});
