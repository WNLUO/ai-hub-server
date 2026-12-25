'use strict';

// 2026-12-13：模型目录写入口守卫。配置一律写在临时目录，t.after 只删本测试建的目录；
// 不碰项目里的配置文件，也不起 Agent。既有只读测试文件不动，这里只加写入相关断言。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelCatalog } = require('../src/desktop-model-catalog.js');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-model-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, configPath: path.join(dir, 'models.json') };
}

const SAMPLE = {
  revision: 3,
  providers: [{ provider: 'deepseek', displayName: 'DeepSeek', active: true }],
  models: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] }],
  defaultModel: { provider: 'deepseek', model: 'chat' },
  routable: true,
  routableProviders: ['deepseek'],
};

test('save 原子落盘，新实例读到同一份目录，临时文件不残留', (t) => {
  const { dir, configPath } = setup(t);
  const catalog = createModelCatalog({ configPath });

  const result = catalog.save(SAMPLE);
  assert.deepEqual(result, { ok: true, revision: 3, providers: 1, groups: 1 });
  assert.deepEqual(fs.readdirSync(dir), ['models.json']);

  const reopened = createModelCatalog({ configPath });
  assert.deepEqual(reopened.providers(), {
    ok: true,
    providers: [{ provider: 'deepseek', displayName: 'DeepSeek', active: true }],
    revision: 3,
  });
  assert.deepEqual(reopened.models().groups, [{
    provider: 'deepseek', displayName: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }],
  }]);
  const session = reopened.sessionModels('s1');
  assert.equal(session.routable, true);
  assert.deepEqual(session.routableProviders, ['deepseek']);
  assert.deepEqual(session.defaultModel, { provider: 'deepseek', model: 'chat' });
});

test('写完后本实例的读取三接口立刻反映新快照，语义不变', (t) => {
  const { configPath } = setup(t);
  const catalog = createModelCatalog({ configPath });
  assert.deepEqual(catalog.providers().providers, []);

  catalog.save({ providers: [{ provider: 'p', active: true }], models: [{ id: 'p', models: [{ id: 'm' }] }] });
  assert.deepEqual(catalog.providers().providers, [{ provider: 'p', displayName: 'p', active: true }]);
  assert.deepEqual(catalog.models().groups, [{ provider: 'p', displayName: 'p', models: [{ id: 'm', name: 'm' }] }]);
  assert.equal(catalog.sessionModels('s1').current, null);
  assert.equal(catalog.sessionModels('s1').routable, false);
});

test('update 以磁盘现状为基线浅合并，磁盘被外部改过也跟得上', (t) => {
  const { configPath } = setup(t);
  const catalog = createModelCatalog({ configPath });
  catalog.save(SAMPLE);

  fs.writeFileSync(configPath, JSON.stringify({ ...SAMPLE, revision: 9, failures: [{ reason: 'x' }] }));
  catalog.update({ routable: false });
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(raw.revision, 9, '外部改过的 revision 不该被 update 抹掉');
  assert.equal(raw.routable, false);
  assert.deepEqual(raw.failures, [{ reason: 'x' }]);
  assert.deepEqual(catalog.providers().providers, SAMPLE.providers.map((p) => ({ ...p })));
});

test('坏形状一律拒绝，且旧文件一个字节都不动', (t) => {
  const { configPath } = setup(t);
  const catalog = createModelCatalog({ configPath });
  catalog.save(SAMPLE);
  const before = fs.readFileSync(configPath, 'utf8');

  const bad = [
    null,
    [],
    { providers: [{ displayName: '缺 id' }] },
    { models: [{ id: 'p', models: [{ name: '缺 id' }] }] },
    { routable: 'yes' },
    { routableProviders: 'deepseek' },
    { defaultModel: { provider: '只有 provider' } },
    { failures: 'no' },
    { revision: {} },
  ];
  for (const value of bad) {
    assert.throws(() => catalog.save(value), (error) => error.code === 'model-catalog-invalid');
    assert.equal(fs.readFileSync(configPath, 'utf8'), before, '拒绝写入时不许覆盖旧目录');
  }
  assert.throws(() => catalog.update(null), (error) => error.code === 'model-catalog-invalid');
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('落点只认注入的 configPath：写入内容里的路径字段改不了目标', (t) => {
  const { dir, configPath } = setup(t);
  const other = path.join(dir, 'elsewhere.json');
  const catalog = createModelCatalog({ configPath });

  catalog.save({ configPath: other, targetPath: other, providers: [{ provider: 'p' }] });
  assert.equal(fs.existsSync(other), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).providers, [{ provider: 'p', displayName: 'p', active: false }]);
});

test('没有注入 configPath 时 save 拒绝，不往当前目录乱写', (t) => {
  const catalog = createModelCatalog({});
  assert.throws(() => catalog.save(SAMPLE), (error) => error.code === 'model-catalog-invalid');
});
