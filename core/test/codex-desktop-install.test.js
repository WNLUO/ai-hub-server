'use strict';

// 2026-12-15：Codex 桌面端安装识别测试。只建临时目录和假文件，不起真实进程、不读真实凭据。
// 2026-12-28：补 Windows MSIX 的执行别名、CLI 缓存位置与副本准备（主程序 + 辅助程序）守卫。
// 2026-12-31：补 Windows 标准用户列不出 WindowsApps、包内 CLI 缺失时从执行别名与用户目录哈希 CLI 识别。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectCodexDesktop, prepareCodexDesktopCli } = require('../src/codex-desktop-install.js');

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
  assert.equal(result.launchPath, app);
  assert.equal(result.needsCliCopy, false);
  assert.equal(result.appName, 'Codex');
});

test('Windows 扫描 ProgramFiles\\WindowsApps 的 MSIX 安装：CLI 走可运行副本，应用走执行别名', (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'WindowsApps', 'OpenAI.Codex_26.900.1.0_x64__abc');
  const app = path.join(root, 'app', 'ChatGPT.exe');
  const cli = path.join(root, 'app', 'resources', 'codex.exe');
  const local = path.join(dir, 'local');
  const alias = path.join(local, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  const dataDir = path.join(dir, 'data');
  touch(app);
  touch(cli);
  touch(alias);
  const result = detectCodexDesktop({
    platform: 'win32',
    env: { ProgramFiles: dir, LOCALAPPDATA: local },
    homeDir: dir,
    dataDir,
  });
  assert.equal(result.found, true);
  assert.equal(result.appPath, app);
  assert.equal(result.launchPath, alias);
  assert.equal(result.bundledCliPath, cli);
  assert.equal(result.needsCliCopy, true);
  assert.equal(result.cliPath, path.join(dataDir, 'codex-desktop-runtime', 'OpenAI.Codex_26.900.1.0_x64__abc', 'codex.exe'));
});

test('Windows 准备 CLI 副本：主程序与辅助程序一起复制，已就绪时不重复复制', (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'WindowsApps', 'OpenAI.Codex_26.900.1.0_x64__abc');
  const app = path.join(root, 'app', 'ChatGPT.exe');
  const cli = path.join(root, 'app', 'resources', 'codex.exe');
  const helper = path.join(root, 'app', 'resources', 'rg.exe');
  const local = path.join(dir, 'local');
  const alias = path.join(local, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  const dataDir = path.join(dir, 'data');
  touch(app);
  touch(cli);
  touch(helper);
  fs.writeFileSync(cli, 'codex-binary');
  fs.writeFileSync(helper, 'rg-binary');
  touch(alias);
  const detected = detectCodexDesktop({
    platform: 'win32',
    env: { ProgramFiles: dir, LOCALAPPDATA: local },
    homeDir: dir,
    dataDir,
  });
  const first = prepareCodexDesktopCli(detected);
  assert.equal(first.ok, true);
  assert.equal(first.copied, true);
  assert.equal(first.cliPath, detected.cliPath);
  assert.equal(fs.readFileSync(first.cliPath, 'utf8'), 'codex-binary');
  assert.equal(fs.readFileSync(path.join(path.dirname(first.cliPath), 'rg.exe'), 'utf8'), 'rg-binary');
  const second = prepareCodexDesktopCli(detected);
  assert.equal(second.ok, true);
  assert.equal(second.copied, false);
});

test('不支持的平台明确返回 unsupported-platform', () => {
  const result = detectCodexDesktop({ platform: 'linux', env: {} });
  assert.equal(result.found, false);
  assert.equal(result.reason, 'unsupported-platform');
});

test('Windows 列不出 WindowsApps 时：从执行别名反查应用，并用用户目录哈希 CLI', (t) => {
  const dir = tempDir(t);
  const local = path.join(dir, 'local');
  const app = path.join(dir, 'WindowsApps', 'OpenAI.Codex_26.900.1.0_x64__abc', 'app', 'ChatGPT.exe');
  const cli = path.join(local, 'OpenAI', 'Codex', 'bin', 'd4f3af0af09861c7', 'codex.exe');
  const alias = path.join(local, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  touch(cli);
  touch(alias);
  const restricted = {
    ...fs,
    readdirSync(target, options) {
      if (String(target).includes('WindowsApps')) {
        const error = new Error('EACCES');
        error.code = 'EACCES';
        throw error;
      }
      return fs.readdirSync(target, options);
    },
    readlinkSync(target) {
      if (String(target) === alias) return app;
      return fs.readlinkSync(target);
    },
  };
  const result = detectCodexDesktop({
    platform: 'win32',
    env: { ProgramFiles: dir, LOCALAPPDATA: local },
    fs: restricted,
    homeDir: dir,
    dataDir: path.join(dir, 'data'),
  });
  assert.equal(result.found, true);
  assert.equal(result.appPath, app);
  assert.equal(result.launchPath, alias);
  assert.equal(result.cliPath, cli);
  assert.equal(result.needsCliCopy, false);
  assert.equal(result.appName, 'ChatGPT');
  assert.equal(prepareCodexDesktopCli(result, { fs: restricted }).ok, true);
});

test('Windows 包内 CLI 不存在时退回用户目录哈希 CLI，应用仍走执行别名', (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'WindowsApps', 'OpenAI.Codex_26.900.1.0_x64__abc');
  const app = path.join(root, 'app', 'ChatGPT.exe');
  const local = path.join(dir, 'local');
  const alias = path.join(local, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  const cli = path.join(local, 'OpenAI', 'Codex', 'bin', 'd4f3af0af09861c7', 'codex.exe');
  touch(app);
  touch(alias);
  touch(cli);
  const result = detectCodexDesktop({
    platform: 'win32',
    env: { ProgramFiles: dir, LOCALAPPDATA: local },
    homeDir: dir,
    dataDir: path.join(dir, 'data'),
  });
  assert.equal(result.found, true);
  assert.equal(result.appPath, app);
  assert.equal(result.launchPath, alias);
  assert.equal(result.cliPath, cli);
  assert.equal(result.needsCliCopy, false);
});

test('Windows 尊重 CODEX_CLI_PATH 覆盖；只有别名没有可用 CLI 时明确报 cli-missing', (t) => {
  const dir = tempDir(t);
  const local = path.join(dir, 'local');
  const alias = path.join(local, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  const cli = path.join(dir, 'custom-codex.exe');
  touch(alias);
  touch(cli);
  const base = { platform: 'win32', env: { ProgramFiles: dir, LOCALAPPDATA: local }, homeDir: dir };
  const missing = detectCodexDesktop(base);
  assert.equal(missing.found, false);
  assert.equal(missing.reason, 'cli-missing');
  const overridden = detectCodexDesktop({
    ...base,
    env: { ...base.env, CODEX_CLI_PATH: cli },
  });
  assert.equal(overridden.found, true);
  assert.equal(overridden.cliPath, cli);
  assert.equal(overridden.needsCliCopy, false);
});
