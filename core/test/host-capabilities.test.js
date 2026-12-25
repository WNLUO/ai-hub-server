'use strict';

// 2026-12-12：宿主能力门面测试。注入体全是本地假体，不连后端、不起服务、不碰文件。

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createHostCapabilities,
  create,
  CAPABILITY_NAMES,
} = require('../src/host-capabilities.js');

function fullDeps() {
  return {
    workspaceRegistry: { list() {}, roots() {} },
    modelCatalog: { providers() {}, models() {} },
    pluginInventory: { list() {} },
    imageStore: { readImage() {} },
  };
}

test('四项全注入：capabilities 全 true，unavailable 为空，hostInfo 取自进程', () => {
  const result = createHostCapabilities(fullDeps()).status();

  assert.equal(result.ok, true);
  assert.deepEqual(result.capabilities, { images: true, models: true, plugins: true, workspaces: true });
  assert.deepEqual(result.unavailable, {});
  assert.deepEqual(result.hostInfo, { platform: process.platform, arch: process.arch });
});

test('全缺省：四项全 false，unavailable 四项齐全且都写明后端还没接上', () => {
  const result = createHostCapabilities().status();

  assert.equal(result.ok, true);
  assert.deepEqual([...CAPABILITY_NAMES], ['images', 'models', 'plugins', 'workspaces']);
  for (const name of CAPABILITY_NAMES) {
    assert.equal(result.capabilities[name], false, `${name} 不该算接上`);
    assert.match(result.unavailable[name], /后端还没接上/);
  }
  assert.equal(Object.keys(result.unavailable).length, 4);
  assert.deepEqual(result.hostInfo, { platform: process.platform, arch: process.arch });
});

test('get 只放行四个白名单名字，返回注入的同一个实例', () => {
  const deps = {
    ...fullDeps(),
    typertGateway: { invoke() {} },
    llm: { complete() {} },
  };
  const facade = createHostCapabilities(deps);

  assert.equal(facade.get('workspaceRegistry'), deps.workspaceRegistry);
  assert.equal(facade.get('typertGateway'), deps.typertGateway);
  assert.equal(facade.get('llm'), deps.llm);
  assert.equal(facade.get('desktopImageStore'), deps.imageStore);
});

test('get 对未知名字、非白名单服务与原型键一律回 null', () => {
  const facade = createHostCapabilities(fullDeps());

  for (const name of [
    'shell', 'settings', 'systemSettings', 'fs', 'fileWriter', 'childProcess',
    'pluginInventory', 'modelCatalog', 'imageStore', 'connection',
    'toString', '__proto__', 'constructor', '', undefined, null,
  ]) {
    assert.equal(facade.get(name), null, `${String(name)} 不该被放行`);
  }
});

test('get 白名单名字没注入时也回 null，不拿别的服务顶替', () => {
  const facade = createHostCapabilities(fullDeps());

  assert.equal(facade.get('typertGateway'), null);
  assert.equal(facade.get('llm'), null);
});

test('只有写方法的注入体不算接上，坏 getter 与标量也不算，status 不抛', () => {
  const throwing = new Proxy({}, { get() { throw new Error('注入体读属性失败'); } });
  const facade = createHostCapabilities({
    workspaceRegistry: { register() {}, unregister() {} },
    modelCatalog: throwing,
    pluginInventory: 42,
    imageStore: 'not-an-object',
  });

  assert.doesNotThrow(() => facade.status());
  const result = facade.status();
  assert.deepEqual(result.capabilities, { images: false, models: false, plugins: false, workspaces: false });
  assert.equal(Object.keys(result.unavailable).length, 4);
});

test('CAPABILITY_NAMES 是冻结的四项能力名；create 别名等价于无参工厂', () => {
  assert.ok(Object.isFrozen(CAPABILITY_NAMES));
  assert.deepEqual([...CAPABILITY_NAMES], ['images', 'models', 'plugins', 'workspaces']);
  assert.deepEqual(create().status(), createHostCapabilities().status());
});
