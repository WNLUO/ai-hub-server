'use strict';

// 2026-12-27：Codex 桌面端自动接上开关的读写守卫：默认关、只落布尔值、坏文件按关处理、
// 不支持的平台如实返回。测试只用临时目录与假 fs 边界，不碰用户主目录。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodexDesktopPrefs, FILE_NAME } = require('../src/codex-desktop-prefs.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-codex-desktop-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('默认关闭，macOS / Windows 支持，其它平台标明不支持', (t) => {
  const mac = createCodexDesktopPrefs({ dataDir: tempDir(t), platform: 'darwin' });
  assert.deepEqual(mac.status(), { supported: true, platform: 'darwin', autoReconnect: false });

  const win = createCodexDesktopPrefs({ dataDir: tempDir(t), platform: 'win32' });
  assert.equal(win.status().supported, true);

  const linux = createCodexDesktopPrefs({ dataDir: tempDir(t), platform: 'linux' });
  assert.equal(linux.status().supported, false);
});

test('写入后能读回，文件里只落一个布尔值', (t) => {
  const dir = tempDir(t);
  const prefs = createCodexDesktopPrefs({ dataDir: dir, platform: 'darwin' });

  const saved = prefs.set({ autoReconnect: true });
  assert.equal(saved.autoReconnect, true);
  assert.equal(prefs.status().autoReconnect, true);

  const raw = JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8'));
  assert.deepEqual(raw, { autoReconnect: true });

  assert.equal(prefs.set({ autoReconnect: false }).autoReconnect, false);
  assert.equal(prefs.status().autoReconnect, false);
});

test('非布尔值被拒，空 patch 保留原值', (t) => {
  const prefs = createCodexDesktopPrefs({ dataDir: tempDir(t), platform: 'darwin' });
  assert.throws(() => prefs.set({ autoReconnect: 'yes' }), /布尔值/);
  assert.throws(() => prefs.set([]), /对象/);

  prefs.set({ autoReconnect: true });
  assert.equal(prefs.set({}).autoReconnect, true, '只改没给的键时不能把开关碰掉');
});

test('坏文件按关闭处理，不会因为配置坏了去动桌面窗口', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, FILE_NAME), '{ 这不是 JSON', 'utf8');
  const prefs = createCodexDesktopPrefs({ dataDir: dir, platform: 'darwin' });
  assert.equal(prefs.status().autoReconnect, false);

  fs.writeFileSync(path.join(dir, FILE_NAME), JSON.stringify({ autoReconnect: 'true' }), 'utf8');
  assert.equal(prefs.status().autoReconnect, false, '字符串 true 不算打开');
});
