'use strict';

// 2026-12-15：Codex 桌面端安装识别测试。只建临时目录和假文件，不起真实进程、不读真实凭据。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectCodexDesktop } = require('../src/codex-desktop-install.js');

function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\n');
  try { fs.chmodSync(file, 0o755); } catch { /* Windows 不需要执行位 */ }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-codex-desktop-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('macOS 识别 ChatGPT.app 里 codex-cli/bin/codex', (t) => {
  const dir = tempDir(t);
  const app = path.join(dir, 'ChatGPT.app');
  const cli = path.join(app, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex');
  touch(cli);
  const result = detectCodexDesktop({
    platform: 'darwin',
    env: { HOME: dir, CODEX_DESKTOP_APP: app },
    homeDir: dir,
  });
  assert.equal(result.found, true);
  assert.equal(result.appPath, app);
  assert.equal(result.cliPath, cli);
  assert.equal(result.appName, 'ChatGPT');
});

test('macOS 找到应用但内置 CLI 缺失时给出 cli-missing', (t) => {
  const dir = tempDir(t);
  const app = path.join(dir, 'Codex.app');
  fs.mkdirSync(app, { recursive: true });
  const result = detectCodexDesktop({
    platform: 'darwin',
    env: { HOME: dir, CODEX_DESKTOP_APP: app },
    homeDir: dir,
  });
  assert.equal(result.found, false);
  assert.equal(result.reason, 'cli-missing');
});

test('Windows 识别 LOCALAPPDATA 下的桌面端与 resources/codex.exe', (t) => {
  const dir = tempDir(t);
  const app = path.join(dir, 'OpenAI', 'Codex', 'Codex.exe');
  const cli = path.join(dir, 'OpenAI', 'Codex', 'resources', 'codex.exe');
  touch(app);
  touch(cli);
  const result = detectCodexDesktop({
    platform: 'win32',
    env: { LOCALAPPDATA: dir },
    homeDir: dir,
  });
  assert.equal(result.found, true);
  assert.equal(result.appPath, app);
  assert.equal(result.cliPath, cli);
  assert.equal(result.appName, 'Codex');
});

test('Windows 可以扫描 ProgramFiles\\WindowsApps 里的 MSIX 安装', (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'WindowsApps', 'OpenAI.Codex_26.900.1.0_x64__abc');
  const app = path.join(root, 'app', 'ChatGPT.exe');
  const cli = path.join(root, 'app', 'resources', 'codex.exe');
  touch(app);
  touch(cli);
  const result = detectCodexDesktop({
    platform: 'win32',
    env: { ProgramFiles: dir },
    homeDir: dir,
  });
  assert.equal(result.found, true);
  assert.equal(result.appPath, app);
  assert.equal(result.cliPath, cli);
});

test('不支持的平台明确返回 unsupported-platform', () => {
  const result = detectCodexDesktop({ platform: 'linux', env: {} });
  assert.equal(result.found, false);
  assert.equal(result.reason, 'unsupported-platform');
});
