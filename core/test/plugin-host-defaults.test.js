'use strict';

// 2026-12-24：桌面端插件宿主启动即开远程控制与局域网，配对不再多一个手动开关的步骤。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ensurePluginHostDefaults } = require('../src/server.js');
const pluginDir = path.dirname(require.resolve('dsh-mobile-plugin/package.json'));

function tempFile(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-defaults-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'relay.json');
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
}

test('新装桌面端直接落一份开启远程控制与局域网的状态', (t) => {
  const file = tempFile(t);
  ensurePluginHostDefaults(file);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.enabled, true);
  assert.equal(saved.lanEnabled, true);
  assert.equal(saved.lanPort, 51887);
});

test('已有桌面端保留实例身份与配对码，只把关掉的开关打开', (t) => {
  const file = tempFile(t, JSON.stringify({
    enabled: false, lanEnabled: true, lanPort: 52991, instanceId: 'abc', pairingCode: '123456',
  }));
  ensurePluginHostDefaults(file);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.enabled, true);
  assert.equal(saved.lanPort, 52991);
  assert.equal(saved.instanceId, 'abc');
  assert.equal(saved.pairingCode, '123456');
});

test('旧适配层写进 0 端口的状态会补成合法局域网端口', (t) => {
  const file = tempFile(t, JSON.stringify({ enabled: false, lanPort: 0 }));
  ensurePluginHostDefaults(file);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.enabled, true);
  assert.equal(saved.lanEnabled, true);
  assert.equal(saved.lanPort, 51887);
});

test('首次启动就把实例身份与票据补齐，后加载的两份状态读到同一份', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-defaults-identity-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'relay.json');
  const packageDir = pluginDir;
  ensurePluginHostDefaults(file, { packageDir });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.match(saved.instanceId, /^[0-9a-f]{32}$/);
  assert.ok(typeof saved.pairingTicket === 'string' && saved.pairingTicket.length > 20);
  assert.equal(saved.enabled, true);
  assert.equal(saved.lanEnabled, true);
  assert.equal(saved.lanPort, 51887);

  // 插件宿主与分代适配各自 loadState：文件里已经有完整身份，两边读到的 instanceId 必须一致。
  const core = require(path.join(packageDir, 'lib', 'relay', 'core.js'));
  assert.equal(core.loadState().instanceId, saved.instanceId);
  assert.equal(core.loadState().pairingTicket, saved.pairingTicket);
});
