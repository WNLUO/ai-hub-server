'use strict';

// 2026-12-26：桌面端登录自启。只有桌面外壳传入应用路径（DSH_DESKTOP_APP_PATH）才算支持；
// 配置落数据目录 autostart.json，macOS 写 LaunchAgent、Windows 写 HKCU Run、Linux 写
// XDG autostart 文件；注册/撤销失败一律收成 { ok, error }，不向调用方抛出。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const LABEL = 'com.dsh.desktop.autostart';
const WINDOWS_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const WINDOWS_VALUE = 'AI-HUB Server';
const LINUX_FILE = 'ai-hub-server.desktop';
const COMMAND_TIMEOUT_MS = 5000;
const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux']);

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error || '未知错误');
}

function defaultRunCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', ...options }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || '').trim() || messageOf(error)));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** macOS LaunchAgent：登录时用 `open -a 应用` 拉起，需要时追加 --args --hidden。 */
function buildPlist(appPath, startHidden) {
  const args = ['/usr/bin/open', '-a', String(appPath), ...(startHidden ? ['--args', '--hidden'] : [])];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function desktopExecArg(value) {
  const text = String(value);
  if (!/[\s"'\\$`]/.test(text)) return text;
  return `"${text.replace(/(["`$\\])/g, '\\$1')}"`;
}

/** Linux XDG autostart 项：登录后拉起同一个可执行文件，需要时追加 --hidden。 */
function buildDesktopEntry(appPath, startHidden) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=AI-HUB Server',
    `Exec=${desktopExecArg(appPath)}${startHidden ? ' --hidden' : ''}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

/**
 * 登录项读写。homeDir / dataDir / runCommand 都可注入：测试只用临时目录与假执行器，
 * 不会跑真实的 launchctl / reg，也不会碰用户主目录。
 */
function createAutostart({
  appPath = process.env.DSH_DESKTOP_APP_PATH || '',
  platform = process.platform,
  homeDir = os.homedir(),
  dataDir = process.env.DSH_DESKTOP_HOME || path.join(homeDir, '.dsh-desktop'),
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  runCommand = defaultRunCommand,
} = {}) {
  const app = String(appPath || '');
  const system = String(platform || '');
  const supported = app !== '' && SUPPORTED_PLATFORMS.has(system);
  const configFile = path.join(dataDir, 'autostart.json');
  const macFile = path.join(homeDir, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const linuxFile = path.join(homeDir, '.config', 'autostart', LINUX_FILE);
  let lastError = '';

  function readConfig() {
    try {
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      return { enabled: saved && saved.enabled === true, startHidden: saved && saved.startHidden === true };
    } catch {
      return { enabled: false, startHidden: false };
    }
  }

  function writeConfig(config) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }

  async function run(command, args) {
    try {
      await runCommand(command, args, { timeout: COMMAND_TIMEOUT_MS });
      return { ok: true, error: '' };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async function register(startHidden) {
    if (system === 'darwin') {
      const loadedBefore = fs.existsSync(macFile);
      try {
        fs.mkdirSync(path.dirname(macFile), { recursive: true });
        fs.writeFileSync(macFile, buildPlist(app, startHidden), 'utf8');
      } catch (error) {
        return { ok: false, error: `写入登录项失败：${messageOf(error)}` };
      }
      // 已加载的 LaunchAgent 再 bootstrap 会报 already loaded；先撤掉旧项再注册，改动才会生效。
      if (loadedBefore) await run('launchctl', ['bootout', `gui/${uid}`, macFile]);
      const bootstrapped = await run('launchctl', ['bootstrap', `gui/${uid}`, macFile]);
      if (bootstrapped.ok) return bootstrapped;
      const loaded = await run('launchctl', ['load', '-w', macFile]);
      if (loaded.ok) return loaded;
      return { ok: false, error: `注册登录项失败：${loaded.error || bootstrapped.error}` };
    }
    if (system === 'win32') {
      const value = `"${app}"${startHidden ? ' --hidden' : ''}`;
      const result = await run('reg', ['add', WINDOWS_RUN_KEY, '/v', WINDOWS_VALUE, '/t', 'REG_SZ', '/d', value, '/f']);
      return result.ok ? result : { ok: false, error: `写入登录项失败：${result.error}` };
    }
    try {
      fs.mkdirSync(path.dirname(linuxFile), { recursive: true });
      fs.writeFileSync(linuxFile, buildDesktopEntry(app, startHidden), 'utf8');
      return { ok: true, error: '' };
    } catch (error) {
      return { ok: false, error: `写入登录项失败：${messageOf(error)}` };
    }
  }

  async function unregister() {
    if (system === 'darwin') {
      let failure = '';
      if (fs.existsSync(macFile)) {
        const booted = await run('launchctl', ['bootout', `gui/${uid}`, macFile]);
        if (!booted.ok) {
          const unloaded = await run('launchctl', ['unload', macFile]);
          if (!unloaded.ok) failure = `撤销登录项失败：${unloaded.error || booted.error}`;
        }
      }
      try {
        fs.rmSync(macFile, { force: true });
      } catch (error) {
        return { ok: false, error: `删除登录项失败：${messageOf(error)}` };
      }
      return failure ? { ok: false, error: failure } : { ok: true, error: '' };
    }
    if (system === 'win32') {
      const result = await run('reg', ['delete', WINDOWS_RUN_KEY, '/v', WINDOWS_VALUE, '/f']);
      return result.ok ? result : { ok: false, error: `撤销登录项失败：${result.error}` };
    }
    try {
      fs.rmSync(linuxFile, { force: true });
      return { ok: true, error: '' };
    } catch (error) {
      return { ok: false, error: `删除登录项失败：${messageOf(error)}` };
    }
  }

  function status() {
    const config = readConfig();
    return { supported, enabled: config.enabled, startHidden: config.startHidden, error: lastError };
  }

  async function set(patch = {}) {
    if (!supported) {
      lastError = '当前环境不支持登录时启动';
      return { ok: false, error: lastError };
    }
    for (const key of ['enabled', 'startHidden']) {
      if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
        lastError = `${key} 必须是布尔值`;
        return { ok: false, error: lastError };
      }
    }
    const current = readConfig();
    const next = {
      enabled: patch.enabled === undefined ? current.enabled : patch.enabled,
      startHidden: patch.startHidden === undefined ? current.startHidden : patch.startHidden,
    };
    const result = next.enabled ? await register(next.startHidden) : await unregister();
    if (!result.ok) {
      lastError = result.error;
      return result;
    }
    try {
      writeConfig(next);
    } catch (error) {
      lastError = `保存自启配置失败：${messageOf(error)}`;
      return { ok: false, error: lastError };
    }
    lastError = '';
    return { ok: true, error: '' };
  }

  return { status, set };
}

module.exports = { createAutostart, buildPlist, buildDesktopEntry };
