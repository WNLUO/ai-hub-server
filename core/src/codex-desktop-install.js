'use strict';

// 2026-12-15：Codex 桌面端的安装位置识别。只做存在性/可执行性检查，不启动进程、不读凭据。
// macOS 的桌面端在 ChatGPT.app / Codex.app 里，自带 Codex CLI；Windows 目前是 MSIX 包，
// 也可能被用户复制到 %LOCALAPPDATA%\OpenAI\Codex\bin。识别不到就明确返回原因，不硬猜。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAC_APP_NAMES = ['ChatGPT.app', 'Codex.app'];
const MAC_CLI_RELATIVE = [
  path.join('Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
  path.join('Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'),
  path.join('Contents', 'Resources', 'codex'),
  path.join('Contents', 'Resources', 'codex-cli', 'codex'),
  path.join('Contents', 'MacOS', 'codex'),
];

// 相对桌面应用的 app 目录（Windows）或 .app 包（macOS）。
const WINDOWS_CLI_RELATIVE = [
  path.join('resources', 'codex.exe'),
  path.join('resources', 'bin', 'codex.exe'),
  path.join('resources', 'codex-cli', 'bin', 'codex.exe'),
  path.join('resources', 'codex-cli', 'CodexCLI.exe'),
  path.join('bin', 'codex.exe'),
  'codex.exe',
];

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isDirectory(fsys, candidate) {
  try {
    return fsys.existsSync(candidate) && fsys.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isFile(fsys, candidate, platform = process.platform) {
  try {
    if (!fsys.existsSync(candidate)) return false;
    if (typeof fsys.statSync === 'function' && !fsys.statSync(candidate).isFile()) return false;
    if (typeof fsys.accessSync === 'function' && platform !== 'win32') {
      fsys.accessSync(candidate, (fsys.constants && fsys.constants.X_OK) || 1);
    }
    return true;
  } catch {
    return false;
  }
}

function firstFile(fsys, candidates, platform = process.platform) {
  for (const candidate of candidates) {
    if (isFile(fsys, candidate, platform)) return candidate;
  }
  return null;
}

function candidateCliPaths(appPath, platform, pathModule) {
  const rel = platform === 'win32' ? WINDOWS_CLI_RELATIVE : MAC_CLI_RELATIVE;
  return rel.map((item) => pathModule.join(appPath, item));
}

function windowsAppsRoots(env, pathModule) {
  const roots = [];
  for (const key of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const base = text(env[key]);
    if (base) roots.push(pathModule.join(base, 'WindowsApps'));
  }
  return [...new Set(roots)];
}

function scanWindowsApps(fsys, env, pathModule) {
  const found = [];
  for (const root of windowsAppsRoots(env, pathModule)) {
    if (!isDirectory(fsys, root)) continue;
    let entries = [];
    try {
      entries = fsys.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry && entry.name;
      if (!name || !/^OpenAI\.Codex_/i.test(name)) continue;
      const appRoot = pathModule.join(root, name, 'app');
      const appPath = firstFile(fsys, [
        pathModule.join(appRoot, 'ChatGPT.exe'),
        pathModule.join(appRoot, 'Codex.exe'),
      ], 'win32');
      if (!appPath) continue;
      found.push({ appPath, appRoot, version: name });
    }
  }
  // 同一种安装可能残留多个版本目录，按目录名倒序，优先当前版本。
  found.sort((a, b) => String(b.version).localeCompare(String(a.version)));
  return found.map((item) => item.appPath);
}

function windowsAppCandidates(fsys, env, pathModule) {
  const out = [];
  const local = text(env.LOCALAPPDATA);
  if (local) {
    out.push(
      pathModule.join(local, 'OpenAI', 'Codex', 'ChatGPT.exe'),
      pathModule.join(local, 'OpenAI', 'Codex', 'Codex.exe'),
      pathModule.join(local, 'Programs', 'Codex', 'Codex.exe'),
      pathModule.join(local, 'Programs', 'OpenAI', 'Codex', 'Codex.exe'),
    );
  }
  const scanned = scanWindowsApps(fsys, env, pathModule);
  return [...out, ...scanned];
}

function macAppCandidates(env, pathModule) {
  const home = text(env.HOME) || os.homedir();
  const roots = ['/Applications', pathModule.join(home, 'Applications')];
  const out = [];
  for (const root of roots) {
    for (const name of MAC_APP_NAMES) out.push(pathModule.join(root, name));
  }
  return out;
}

/**
 * 返回 { found, appPath, cliPath, appName, platform, reason }。
 * appPath / cliPath 都只有真存在才给；found 要求两者都有。
 * 可用 CODEX_DESKTOP_APP / CODEX_DESKTOP_CLI 指定非标准安装位置。
 */
function detectCodexDesktop({
  platform = process.platform,
  env = process.env,
  fs: fsys = fs,
  pathModule = path,
  homeDir = os.homedir(),
} = {}) {
  const overrideApp = text(env.CODEX_DESKTOP_APP);
  const overrideCli = text(env.CODEX_DESKTOP_CLI);
  let appCandidates = [];
  if (platform === 'darwin') {
    appCandidates = overrideApp ? [overrideApp] : macAppCandidates({ ...env, HOME: env.HOME || homeDir }, pathModule);
  } else if (platform === 'win32') {
    appCandidates = overrideApp ? [overrideApp] : windowsAppCandidates(fsys, env, pathModule);
  } else {
    return {
      found: false, appPath: null, cliPath: null, appName: '', platform,
      reason: 'unsupported-platform',
    };
  }

  let appPath = null;
  let cliPath = null;
  for (const candidate of appCandidates) {
    if (!candidate) continue;
    let appFile = candidate;
    if (platform === 'win32') {
      if (isDirectory(fsys, candidate)) {
        appFile = firstFile(fsys, [
          pathModule.join(candidate, 'ChatGPT.exe'),
          pathModule.join(candidate, 'Codex.exe'),
        ], platform);
        if (!appFile) continue;
      } else if (!isFile(fsys, candidate, platform)) {
        continue;
      }
    } else if (!isDirectory(fsys, candidate)) {
      continue;
    }
    const base = platform === 'win32' ? pathModule.dirname(appFile) : appFile;
    const clis = candidateCliPaths(base, platform, pathModule);
    if (overrideCli) clis.unshift(overrideCli);
    const foundCli = firstFile(fsys, clis, platform);
    if (!foundCli) continue;
    appPath = appFile;
    cliPath = foundCli;
    break;
  }

  if (!appPath && overrideApp && isDirectory(fsys, overrideApp) && overrideCli && isFile(fsys, overrideCli, platform)) {
    appPath = overrideApp;
    cliPath = overrideCli;
  }
  if (!appPath) {
    return {
      found: false, appPath: null, cliPath: null, appName: '', platform,
      reason: appCandidates.some((candidate) => isDirectory(fsys, candidate)) ? 'cli-missing' : 'app-not-found',
    };
  }

  const appName = platform === 'darwin'
    ? pathModule.basename(appPath, '.app')
    : pathModule.basename(appPath).replace(/\.exe$/i, '');
  return {
    found: true,
    appPath,
    cliPath,
    appName,
    platform,
    reason: '',
  };
}

module.exports = {
  detectCodexDesktop,
  MAC_APP_NAMES,
  MAC_CLI_RELATIVE,
  WINDOWS_CLI_RELATIVE,
};
