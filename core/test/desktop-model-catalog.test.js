'use strict';

// 2026-12-12：桌面端只读模型目录测试。配置一律写在临时目录里，
// t.after 只删自己建的目录；不碰项目里的配置文件，也不起 Agent。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelCatalog } = require('../src/desktop-model-catalog.js');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-model-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, configPath: path.join(dir, 'models.json') };
}

function writeConfig(configPath, value) {
  fs.writeFileSync(configPath, JSON.stringify(value));
}

test('配置缺失：三接口回空目录，routable:false，current 为 null', (t) => {
  const { configPath } = setup(t);
  const catalog = createModelCatalog({ configPath });

  assert.deepEqual(catalog.providers(), { ok: true, providers: [] });
  assert.deepEqual(catalog.models(), { ok: true, groups: [] });
  assert.deepEqual(catalog.sessionModels('s1'), {
    ok: true,
    current: null,
    defaultModel: null,
    routable: false,
    routableProviders: [],
    groups: [],
    failures: [],
  });
  assert.deepEqual(catalog.capabilities(), {});
});

test('配置存在：三接口读到同一份目录，形状与模型契约一致', (t) => {
  const { configPath } = setup(t);
  writeConfig(configPath, {
    revision: 7,
    providers: [
      { provider: 'deepseek', displayName: 'DeepSeek', active: true },
      { provider: 'openai', displayName: 'OpenAI', active: false },
    ],
    models: [
      {
        id: 'deepseek', name: 'DeepSeek', models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoningEfforts: { low: 'low', high: 'high' } },
          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
        ],
      },
    ],
    defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
    routable: true,
    routableProviders: ['deepseek'],
  });
  const catalog = createModelCatalog({ configPath });

  const providers = catalog.providers();
  assert.equal(providers.ok, true);
  assert.equal(providers.revision, 7);
  assert.deepEqual(providers.providers, [
    { provider: 'deepseek', displayName: 'DeepSeek', active: true },
    { provider: 'openai', displayName: 'OpenAI', active: false },
  ]);

  const models = catalog.models();
  assert.equal(models.ok, true);
  assert.equal(models.revision, 7);
  assert.deepEqual(models.groups, [{
    provider: 'deepseek',
    displayName: 'DeepSeek',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoningEfforts: ['low', 'high'] },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
  }]);

  const session = catalog.sessionModels('s1');
  assert.equal(session.ok, true);
  assert.deepEqual(session.groups, models.groups);
  assert.deepEqual(session.routableProviders, ['deepseek']);
  assert.equal(session.routable, true);
  assert.deepEqual(session.defaultModel, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual(session.failures, []);
  assert.equal(session.current, null);
});

test('坏 JSON 不抛，回空目录且 routable:false', (t) => {
  const { configPath } = setup(t);
  fs.writeFileSync(configPath, '{ 这不是 json');

  const catalog = createModelCatalog({ configPath });
  assert.doesNotThrow(() => catalog.providers());
  assert.deepEqual(catalog.providers().providers, []);
  assert.deepEqual(catalog.models().groups, []);
  assert.equal(catalog.sessionModels('s1').routable, false);
  assert.deepEqual(catalog.sessionModels('s1').current, null);
});

test('capabilities 从注入的 acp 透传，没有则空对象', (t) => {
  const { configPath } = setup(t);
  const caps = { image: true, prompt: true, session: { list: true } };

  assert.deepEqual(createModelCatalog({ configPath, acp: { agentCapabilities: caps } }).capabilities(), caps);
  assert.deepEqual(createModelCatalog({ configPath, acp: { capabilities: caps } }).capabilities(), caps);
  assert.deepEqual(createModelCatalog({ configPath }).capabilities(), {});
});

test('sessionId 不影响目录，current 恒为 null（不读会话里的选择）', (t) => {
  const { configPath } = setup(t);
  writeConfig(configPath, {
    providers: [{ provider: 'p', displayName: 'P', active: true }],
    models: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }],
    routable: true,
    routableProviders: ['p'],
    sessions: { s1: { current: { provider: 'p', model: 'm' } } },
  });
  const catalog = createModelCatalog({ configPath });

  const a = catalog.sessionModels('s1');
  const b = catalog.sessionModels('another-session');
  assert.deepEqual(a.groups, b.groups);
  assert.deepEqual(a.routableProviders, b.routableProviders);
  assert.equal(a.routable, b.routable);
  assert.equal(a.current, null);
  assert.equal(b.current, null);
  assert.equal(a.defaultModel, null);
});

test('缺 id 的条目被跳过，不编造 provider / model id', (t) => {
  const { configPath } = setup(t);
  writeConfig(configPath, {
    providers: [
      { displayName: '无 id' },
      { provider: 'p', displayName: 'P', active: true },
    ],
    models: [
      { name: '无 id 的组', models: [{ id: 'm', name: 'M' }] },
      { id: 'p', name: 'P', models: [
        { name: '无 id 的模型' },
        { id: 'm', name: 'M' },
      ] },
    ],
    defaultModel: { provider: '只有 provider' },
  });
  const catalog = createModelCatalog({ configPath });

  assert.deepEqual(catalog.providers().providers, [{ provider: 'p', displayName: 'P', active: true }]);
  assert.deepEqual(catalog.models().groups, [{
    provider: 'p', displayName: 'P', models: [{ id: 'm', name: 'M' }],
  }]);
  assert.equal(catalog.sessionModels('s1').defaultModel, null);
  assert.equal(catalog.sessionModels('s1').routable, false);
});
