/**
 * 桌面端插件只读清单的定向测试：临时目录只放本轮自己建的文件，收尾逐个删掉。
 * 2026-12-13：补会话命名空间转发的定向用例。
 * 2026-12-23：补网关 directoryPicker 两条与插件 host.listDirectory / createDirectory 的端到端守卫。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPluginInventory, createGatewayShim } = require('../src/desktop-plugin-inventory.js');
const { createWorkspaceBridge } = require('../src/workspace-bridge.js');
const pluginDir = path.dirname(require.resolve('dsh-mobile-plugin/package.json'));
const { createApiProxy: createPluginApiProxy } = require(
  path.join(pluginDir, 'lib/mobile/host-bridge.js'),
);
const { hostServesBrowse } = require(
  path.join(pluginDir, 'lib/mobile/directory-browse.js'),
);

function tempRoot(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-inventory-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function fixture(t) {
  const root = tempRoot(t, 'config');
  const packagesDir = path.join(root, 'packages');
  const configPath = path.join(root, 'plugin-config.json');
  const pkgDir = path.join(packagesDir, 'dsh-foo');
  fs.mkdirSync(path.join(pkgDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: 'dsh-foo',
    version: '1.2.3',
    description: '包里的描述',
    meta: { title: '包里的标题', detail: { 'zh-CN': 'docs/README.zh-CN.md' } },
  }));
  fs.writeFileSync(path.join(pkgDir, 'README.md'), '# 本地说明\n这是 README 正文。\n');
  fs.writeFileSync(path.join(pkgDir, 'docs', 'README.zh-CN.md'), '# 中文说明\n这一段来自本地文档。\n');

  writeJson(configPath, {
    entries: [
      { entryId: 'entry-1', moduleName: 'dsh-foo', enabled: true, fiberPhase: 'active' },
      { entryId: 'entry-2', moduleName: 'dsh-bar', enabled: false, fiberPhase: 'mystery' },
      { entryId: '', moduleName: 'dsh-bad' },
    ],
    bundles: [
      { name: 'dsh-foo', version: '1.2.3', enabled: true, installed: true, removable: false, update: 'registry',
        meta: { title: '配置里的标题' } },
      { name: 'dsh-bar', version: '2.0.0', enabled: false, installed: true, updatable: true },
      { name: '../evil', version: '9.9.9' },
    ],
    registries: {
      registry: 'https://registry.npmjs.org',
      fallbackRegistries: ['https://registry.example.com', 'https://registry.example.com'],
      resolved: 'https://registry.npmjs.org',
    },
    versions: {
      'dsh-foo': [{ version: '1.2.4', tags: ['latest', 'beta'], prerelease: true, bundle: true },
        { version: '1.2.3', tags: [] }],
    },
    details: {
      'dsh-foo': { en: 'README.md' },
    },
  });
  return { root, configPath, packagesDir, pkgDir };
}

test('configPath / packagesDir 不存在时给空清单，不抛异常，也不暴露任何写方法', (t) => {
  const root = tempRoot(t, 'empty');
  const inv = createPluginInventory({
    configPath: path.join(root, 'no-config.json'),
    packagesDir: path.join(root, 'no-packages'),
  });

  assert.deepEqual(inv.list(), { ok: true, entries: [] });
  assert.deepEqual(inv.listBundles(), { ok: true, items: [] });
  assert.deepEqual(inv.registries(), { ok: true, registry: null, fallbackRegistries: [], resolved: null });
  const versions = inv.listVersions('dsh-foo');
  assert.equal(versions.ok, true);
  assert.deepEqual(versions.versions, []);
  assert.equal(versions.installed, null);
  assert.equal(inv.detail('dsh-foo', 'zh-CN').ok, false);
  assert.deepEqual(Object.keys(inv).sort(), [
    'detail', 'list', 'listBundles', 'listVersions', 'readBundleDetail', 'registries',
  ]);

  // 配置损坏也按空清单处理；没有入参的工厂同样不抛。
  const broken = path.join(root, 'broken.json');
  fs.writeFileSync(broken, '{ not json');
  assert.deepEqual(createPluginInventory({ configPath: broken, packagesDir: root }).list(), { ok: true, entries: [] });
  assert.deepEqual(createPluginInventory().list(), { ok: true, entries: [] });
});

test('配置存在时四个查询接口都给出约定的形状', (t) => {
  const { configPath, packagesDir } = fixture(t);
  const inv = createPluginInventory({ configPath, packagesDir });

  const listed = inv.list();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.entries, [
    { entryId: 'entry-1', moduleName: 'dsh-foo', enabled: true, fiberPhase: 'active' },
    { entryId: 'entry-2', moduleName: 'dsh-bar', enabled: false, fiberPhase: null },
  ]);

  const bundles = inv.listBundles();
  assert.equal(bundles.ok, true);
  assert.deepEqual(bundles.items.map((item) => item.name), ['dsh-foo', 'dsh-bar']);
  assert.deepEqual(Object.keys(bundles.items[0]).sort(), [
    'description', 'enabled', 'installed', 'name', 'official', 'optional', 'removable',
    'source', 'title', 'update', 'version',
  ]);
  assert.equal(bundles.items[0].version, '1.2.3');
  assert.equal(bundles.items[0].title, '配置里的标题');
  assert.equal(bundles.items[1].update, 'registry');

  assert.deepEqual(inv.registries(), {
    ok: true,
    registry: 'https://registry.npmjs.org',
    fallbackRegistries: ['https://registry.example.com'],
    resolved: 'https://registry.npmjs.org',
  });

  const versions = inv.listVersions('dsh-foo');
  assert.equal(versions.ok, true);
  assert.equal(versions.status, 'listed');
  assert.equal(versions.name, 'dsh-foo');
  assert.equal(versions.installed, '1.2.3');
  assert.deepEqual(versions.versions.map((item) => item.version), ['1.2.4', '1.2.3']);
  assert.deepEqual(versions.versions[0].tags, ['latest', 'beta']);
  assert.equal(versions.versions[0].prerelease, true);
  assert.equal(inv.listVersions('../evil').ok, false);
});

test('detail / readBundleDetail 读包目录里的本地说明文本', (t) => {
  const { configPath, packagesDir } = fixture(t);
  const inv = createPluginInventory({ configPath, packagesDir });

  const zh = inv.detail('dsh-foo', 'zh-CN');
  assert.equal(zh.ok, true);
  assert.equal(zh.status, 'found');
  assert.equal(zh.name, 'dsh-foo');
  assert.equal(zh.origin, 'detail');
  assert.equal(zh.path, 'docs/README.zh-CN.md');
  assert.match(zh.markdown, /这一段来自本地文档/);

  const en = inv.detail('dsh-foo', 'en');
  assert.equal(en.ok, true);
  assert.equal(en.path, 'README.md');
  assert.equal(en.origin, 'detail');
  assert.match(en.markdown, /这是 README 正文/);
  assert.deepEqual(inv.readBundleDetail('dsh-foo', 'en'), en);

  const scoped = path.join(packagesDir, '@scope', 'bar');
  fs.mkdirSync(scoped, { recursive: true });
  fs.writeFileSync(path.join(scoped, 'README.md'), '# scoped\n作用域包也能读。\n');
  const scopedDetail = inv.detail('@scope/bar', 'en');
  assert.equal(scopedDetail.ok, true);
  assert.equal(scopedDetail.origin, 'readme');
  assert.match(scopedDetail.markdown, /作用域包也能读/);
});

test('文档相对路径、包名与语言标记都拒绝路径穿越', (t) => {
  const { configPath, packagesDir, pkgDir } = fixture(t);
  // 拿掉合法的 README，让包里只剩下恶意路径候选。
  fs.rmSync(path.join(pkgDir, 'README.md'));
  fs.rmSync(path.join(pkgDir, 'docs'), { recursive: true, force: true });
  const secret = path.join(path.dirname(configPath), 'secret.md');
  fs.writeFileSync(secret, '# 绝不能读出来\nSECRET-CANARY\n');

  writeJson(configPath, {
    details: {
      'dsh-foo': {
        zh: '../secret.md',
        en: '/etc/passwd',
        default: 'docs/../../../secret.md',
        fr: 'C:\\secret.md',
      },
    },
  });
  const inv = createPluginInventory({ configPath, packagesDir });

  for (const language of ['zh', 'en', 'default', 'fr']) {
    const result = inv.detail('dsh-foo', language);
    assert.equal(result.ok, false, `${language} 不该读到文档`);
    assert.equal(result.markdown, undefined);
  }
  for (const name of ['../evil', 'dsh-foo/../../secret', '..', '', '.', 'a\\b', null, 42]) {
    const result = inv.detail(name, 'en');
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'invalid-name', `${String(name)} 应被拒绝`);
  }
  const badLanguage = inv.detail('dsh-foo', '../../etc/passwd');
  assert.equal(badLanguage.ok, false);
  assert.equal(badLanguage.error.code, 'invalid-language');
});

test('网关 shim 只放行只读方法，并按插件认识的形状返回', (t) => {
  const { configPath, packagesDir } = fixture(t);
  const shim = createGatewayShim(createPluginInventory({ configPath, packagesDir }));

  const listed = shim.invoke({ namespace: 'pluginInventory', method: 'list', args: {} });
  assert.equal(listed.result.ok, true);
  assert.deepEqual(listed.result.value.entries.map((row) => row.moduleName), ['dsh-foo', 'dsh-bar']);

  const bundles = shim.invoke({ namespace: 'pluginManager', method: 'listBundles', args: {} });
  assert.equal(bundles.result.ok, true);
  assert.deepEqual(bundles.result.value.map((row) => row.name), ['dsh-foo', 'dsh-bar']);

  const registries = shim.invoke({ namespace: 'pluginManager', method: 'listRegistries', args: {} });
  assert.equal(registries.result.ok, true);
  assert.equal(registries.result.value.registry, 'https://registry.npmjs.org');
  assert.equal('ok' in registries.result.value, false);
  const registriesByMobileName = shim.invoke({ namespace: 'pluginManager', method: 'registries', args: {} });
  assert.equal(registriesByMobileName.result.ok, true);
  assert.equal(registriesByMobileName.result.value.registry, 'https://registry.npmjs.org');

  const versions = shim.invoke({ namespace: 'pluginManager', method: 'listVersions', args: { name: 'dsh-foo' } });
  assert.equal(versions.result.ok, true);
  assert.equal(versions.result.value.status, 'listed');
  assert.deepEqual(versions.result.value.versions.map((row) => row.version), ['1.2.4', '1.2.3']);

  const detail = shim.invoke({ namespace: 'pluginManager', method: 'readBundleDetail', args: { name: 'dsh-foo', language: 'en' } });
  assert.equal(detail.result.ok, true);
  assert.equal(detail.result.value.status, 'found');
  assert.match(detail.result.value.markdown, /这是 README 正文/);
});

test('装/卸/更新/启停/取消等危险方法一律 host-unavailable，没有未列出就转发的兜底', (t) => {
  const { configPath, packagesDir } = fixture(t);
  const shim = createGatewayShim(createPluginInventory({ configPath, packagesDir }));
  const dangerous = [
    ['pluginManager', 'installBundle'],
    ['pluginManager', 'removeBundle'],
    ['pluginManager', 'updateBundle'],
    ['pluginManager', 'setBundleEnabled'],
    ['pluginManager', 'cancelInstall'],
    ['pluginManager', 'inspect'],
    ['pluginInventory', 'enable'],
    ['shell', 'exec'],
    ['system', 'setSetting'],
    ['files', 'write'],
    ['pluginManager', 'listBundlesEx'],
    [undefined, undefined],
  ];

  for (const [namespace, method] of dangerous) {
    const response = shim.invoke({ namespace, method, args: { name: 'dsh-foo', spec: 'anything' } });
    assert.equal(response.result.ok, false, `${namespace}.${method} 必须拒绝`);
    if (namespace === 'pluginManager') {
      assert.equal(response.result.error.code, 'desktop-plugin-market-readonly');
      assert.match(response.result.error.message, /AI-HUB Server/);
      assert.doesNotMatch(response.result.error.message, /版本太旧/);
    } else {
      assert.deepEqual(response.result.error, {
        code: 'host-unavailable',
        message: `后端还没接上: ${String(namespace)}.${String(method)}`,
      });
    }
    assert.equal('value' in response.result, false);
  }
  assert.equal(shim.invoke().result.error.code, 'host-unavailable');
  assert.equal('stream' in shim, false);
});

test('会话四个必需方法按 request 解包后转发，业务值原样返回，原插件白名单不变', (t) => {
  const { configPath, packagesDir } = fixture(t);
  const calls = [];
  const sessions = {};
  for (const method of ['fork', 'search', 'selectModel', 'projections']) {
    sessions[method] = (payload) => {
      calls.push({ method, payload });
      return { marker: method };
    };
  }
  const shim = createGatewayShim(createPluginInventory({ configPath, packagesDir }), sessions);

  for (const method of ['fork', 'search', 'selectModel', 'projections']) {
    const response = shim.invoke({
      namespace: 'session',
      method,
      args: { request: { sessionId: `s-${method}`, atSeq: 7 } },
    });
    assert.deepEqual(response, { result: { ok: true, value: { marker: method } } });
  }
  assert.deepEqual(calls, ['fork', 'search', 'selectModel', 'projections'].map((method) => ({
    method,
    payload: { sessionId: `s-${method}`, atSeq: 7 },
  })));

  const listed = shim.invoke({ namespace: 'pluginInventory', method: 'list', args: {} });
  assert.equal(listed.result.ok, true);
  assert.deepEqual(listed.result.value.entries.map((row) => row.moduleName), ['dsh-foo', 'dsh-bar']);
});

test('会话方法接受直接 payload、支持异步返回，失败收敛成结构化错误且不泄露凭据', async (t) => {
  const { configPath, packagesDir } = fixture(t);
  const calls = [];
  const sessions = {
    list: async (payload) => { calls.push(payload); return { items: [payload.sessionId] }; },
    prompt: () => { throw Object.assign(new Error('会话已锁住'), { code: 'session-busy' }); },
    cancel: () => Promise.reject(new Error('取消失败，请重试')),
    load: (payload) => payload,
  };
  const shim = createGatewayShim(createPluginInventory({ configPath, packagesDir }), sessions);

  const listed = await shim.invoke({ namespace: 'session', method: 'list', args: { sessionId: 's-1' } });
  assert.deepEqual(listed, { result: { ok: true, value: { items: ['s-1'] } } });
  assert.deepEqual(calls, [{ sessionId: 's-1' }]);

  const loaded = shim.invoke({
    namespace: 'session',
    method: 'load',
    args: { request: { sessionId: 's-2' } },
    signal: { aborted: false },
    peer: { token: 'SECRET-SHOULD-NOT-LEAK' },
  });
  assert.deepEqual(loaded, { result: { ok: true, value: { sessionId: 's-2' } } });
  assert.equal(JSON.stringify(loaded).includes('SECRET-SHOULD-NOT-LEAK'), false);

  const busy = await shim.invoke({ namespace: 'session', method: 'prompt', args: { sessionId: 's-3' } });
  assert.deepEqual(busy.result.error, { code: 'session-busy', message: '会话已锁住' });
  assert.equal('value' in busy.result, false);

  const cancelled = await shim.invoke({ namespace: 'session', method: 'cancel', args: { sessionId: 's-4' } });
  assert.deepEqual(cancelled.result.error, { code: 'session-call-failed', message: '取消失败，请重试' });
});

test('带 sessions 时会话表外方法与危险命名空间仍一律 host-unavailable', (t) => {
  const { configPath, packagesDir } = fixture(t);
  const touched = [];
  const sessions = {
    fork: () => { touched.push('fork'); return {}; },
    exec: () => { touched.push('exec'); return {}; },
    setSetting: () => { touched.push('setSetting'); return {}; },
  };
  const shim = createGatewayShim(createPluginInventory({ configPath, packagesDir }), sessions);
  const rejected = [
    ['session', 'exec'],
    ['session', 'setSetting'],
    ['session', 'writeFile'],
    ['shell', 'exec'],
    ['system', 'setSetting'],
    ['files', 'write'],
    ['pluginManager', 'installBundle'],
    ['pluginManager', 'removeBundle'],
    ['pluginManager', 'setBundleEnabled'],
  ];

  for (const [namespace, method] of rejected) {
    const response = shim.invoke({ namespace, method, args: { request: { anything: 1 } } });
    assert.equal(response.result.ok, false, `${namespace}.${method} 必须拒绝`);
    if (namespace === 'pluginManager') {
      assert.equal(response.result.error.code, 'desktop-plugin-market-readonly');
    } else {
      assert.deepEqual(response.result.error, {
        code: 'host-unavailable',
        message: `后端还没接上: ${namespace}.${method}`,
      });
    }
  }

  // 表内但注入体没提供：同样拒绝，不兜底转发。
  const missing = shim.invoke({ namespace: 'session', method: 'prompt', args: {} });
  assert.deepEqual(missing.result.error, {
    code: 'host-unavailable',
    message: '后端还没接上: session.prompt',
  });
  // 没传 sessions 时四个必需方法也只是 host-unavailable，不会调到 undefined 崩掉。
  const bare = createGatewayShim(createPluginInventory({ configPath, packagesDir }));
  assert.equal(bare.invoke({ namespace: 'session', method: 'projections', args: {} }).result.error.code,
    'host-unavailable');
  assert.deepEqual(touched, []);
});

test('网关拆目录浏览门面信封，插件 host.listDirectory / createDirectory 经网关拿到真结果', async (t) => {
  const { root, configPath, packagesDir } = fixture(t);
  const reg = {
    roots: () => [root],
    list: () => ({ ok: true, items: [{ workspaceId: 'ws', path: root }] }),
    byId: () => ({ ok: true, item: { workspaceId: 'ws', path: root } }),
  };
  const bridge = createWorkspaceBridge({ registry: reg });
  const picker = {
    capability: () => ({ kind: 'browse' }),
    list: (payload) => bridge.listDirectory(payload),
    createDirectory: (payload) => bridge.createDirectory(payload),
  };
  let currentPicker = picker;
  const shim = createGatewayShim(createPluginInventory({ configPath, packagesDir }), undefined, null,
    () => currentPicker);
  const ctx = {
    get: (key) => (key === 'typertGateway' ? shim : key === 'directoryPicker' ? picker : null),
    logger: { warn() {} },
  };
  const api = createPluginApiProxy(ctx);

  assert.equal(hostServesBrowse(ctx), true);
  const listed = await api.host.listDirectory({ rpcId: 'mobile', payload: { path: root } });
  assert.equal(listed.result.ok, true);
  assert.equal(listed.result.value.path, root);
  assert.ok(listed.result.value.entries.some((entry) => entry.name === 'packages'));

  const created = await api.host.createDirectory({ rpcId: 'mobile', payload: { path: root, name: '新建目录' } });
  assert.deepEqual(created.result.value, { path: path.join(root, '新建目录') });
  assert.equal(fs.statSync(path.join(root, '新建目录')).isDirectory(), true);

  const bad = await api.host.listDirectory({ rpcId: 'mobile', payload: { path: 'relative' } });
  assert.equal(bad.result.ok, false);
  assert.equal(bad.result.error.code, 'directory-picker/unreadable');

  currentPicker = null;
  const missing = await api.host.listDirectory({ rpcId: 'mobile', payload: { path: root } });
  assert.equal(missing.result.ok, false);
  assert.equal(missing.result.error.code, 'host-unavailable');
});
