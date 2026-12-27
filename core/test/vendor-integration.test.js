'use strict';

// 2026-12-13：非 ACP 厂商适配器的接入链守卫——自定义 Agent 的 vendor 字段透传，
// 以及 server 只按显式 vendor 选进程工厂（绝不按命令名猜）。不真 spawn、不联网。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentCatalog } = require('../src/agent-catalog.js');
const { vendorProcessOf, resolveActivation } = require('../src/server.js');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vendor-'));
}

function catalogWith(tmp) {
  return createAgentCatalog({ configPath: `${tmp}/agent-catalog.json`, homeDir: tmp, platform: 'darwin', arch: 'arm64' });
}

test('自定义 Agent 的 vendor 字段落盘并在列表/resolveLaunch 中透传', () => {
  const dir = tmpdir();
  const catalog = catalogWith(dir);
  const added = catalog.addCustom({
    id: 'my-claude', name: '我的 Claude', command: 'claude', vendor: 'claude-code',
  });
  assert.equal(added.ok, true);
  assert.equal(added.agent.vendor, 'claude-code');

  const found = catalog.list().agents.find((a) => a.id === 'my-claude');
  assert.equal(found.vendor, 'claude-code');
  const launch = catalog.resolveLaunch('my-claude');
  assert.equal(launch.vendor, 'claude-code');

  // 重启后（重新读盘）仍在。
  const reloaded = catalogWith(dir).list().agents.find((a) => a.id === 'my-claude');
  assert.equal(reloaded.vendor, 'claude-code');
});

test('非法 vendor 被拒，未知 vendor 不落盘', () => {
  const dir = tmpdir();
  const catalog = catalogWith(dir);
  assert.match(catalog.addCustom({ id: 'bad', name: '坏 vendor', command: 'x', vendor: 'codex' }).error, /vendor/);
  assert.equal(catalog.list().agents.some((a) => a.id === 'bad'), false);
});

test('vendorProcessOf 只为显式 claude-code 返回工厂，其余一律 null', () => {
  assert.equal(typeof vendorProcessOf({ vendor: 'claude-code' }), 'function');
  assert.equal(vendorProcessOf({ vendor: 'codex' }), null);
  assert.equal(vendorProcessOf({ command: 'claude' }), null); // 按命令名不猜
  assert.equal(vendorProcessOf({}), null);
  assert.equal(vendorProcessOf(null), null);
});

test('Claude 桌面端激活：目录解析出非空 command 与 vendor，激活层原样带到连接参数', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionsDir = path.join(dir, '.claude', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, '1.json'), JSON.stringify({
    pid: process.pid,
    sessionId: 'vendor-session',
    name: 'vendor chat',
    cwd: dir,
    messagingSocketPath: path.join(dir, '.claude', 'sock'),
  }));
  const catalog = createAgentCatalog({
    configPath: path.join(dir, 'agent-catalog.json'),
    homeDir: dir,
    platform: 'darwin',
    arch: 'arm64',
  });
  const got = catalog.get('claude-desktop');
  assert.equal(got.ok, true);
  assert.equal(got.agent.vendor, 'claude-desktop');
  assert.equal(got.agent.command, process.execPath);

  const activated = resolveActivation({
    launcher: { resolve: (spec) => ({ ok: true, launch: spec }) },
    catalog,
    id: 'claude-desktop',
  });
  assert.equal(activated.ok, true);
  assert.equal(activated.vendor, 'claude-desktop');
  assert.equal(activated.command, process.execPath);
  assert.deepEqual(activated.args, []);
});
