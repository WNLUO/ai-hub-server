'use strict';

// 2026-12-15：Codex 桌面端的安装位置识别。只做存在性/可执行性检查，不启动进程、不读凭据。
// macOS 的桌面端在 ChatGPT.app / Codex.app 里，自带 Codex CLI；Windows 目前是 MSIX 包，
// 也可能被用户复制到 %LOCALAPPDATA%\OpenAI\Codex\bin。识别不到就明确返回原因，不硬猜。
// 2026-12-28：Windows 的 WindowsApps 安装目录限制外部直接启动；补可运行 CLI 副本的缓存位置与
// 准备函数、桌面应用执行别名（launchPath），否则内置 CLI 与桌面窗口都会 EPERM。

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

// 桌面端 resources 目录里和 codex.exe 平级的辅助程序。复制内置 CLI 时一并带上，
// 让 Windows 沙箱、代码模式与搜索在副本目录里仍能找到它们；缺一个不挡 app-server 启动。
const WINDOWS_CLI_HELPERS = Object.freeze([
  'codex-code-mode-host.exe',
  'codex-command-runner.exe',
  'codex-windows-sandbox-service.exe',
  'codex-windows-sandbox-setup.exe',
  'rg.exe',
]);
const WINDOWS_CLI_RUNTIME_DIR = 'codex-desktop-runtime';
const WINDOWS_DESKTOP_ALIASES = Object.freeze(['chatgpt-desktop.exe', 'codex-desktop.exe']);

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

function isWindowsAppsPath(target, env, pathModule) {
  const value = text(target);
  if (!value) return false;
  for (const root of windowsAppsRoots(env, pathModule)) {
    if (!root) continue;
    const rel = pathModule.relative(root, value);
    if (rel && !rel.startsWith('..') && !pathModule.isAbsolute(rel)) return true;
  }
  return false;
}

/** Windows 应用执行别名（AppExecLink）在 Node 里 stat 会 EACCES，只能用 lstat 判断有没有。 */
function windowsLaunchAlias(fsys, env, pathModule, homeDir) {
  const local = text(env.LOCALAPPDATA) || pathModule.join(homeDir || os.homedir(), 'AppData', 'Local');
  const dir = pathModule.join(local, 'Microsoft', 'WindowsApps');
  for (const name of WINDOWS_DESKTOP_ALIASES) {
    const alias = pathModule.join(dir, name);
    try {
      if (typeof fsys.lstatSync === 'function') {
        fsys.lstatSync(alias);
        return alias;
      }
    } catch {
      // 换下一个别名，或退回到 existsSync 再判一次。
    }
    try {
      if (fsys.existsSync(alias)) return alias;
    } catch {
      // 没有这个别名。
    }
  }
  return '';
}

function windowsCliCachePath({ cliPath, dataDir, pathModule }) {
  const parts = String(cliPath || '').split(/[\\/]+/).filter(Boolean);
  const packageDir = parts.find((part) => /^OpenAI\.Codex_/i.test(part)) || '';
  if (!packageDir) return cliPath;
  const safe = packageDir.replace(/[^A-Za-z0-9._-]/g, '_');
  return pathModule.join(text(dataDir), WINDOWS_CLI_RUNTIME_DIR, safe, pathModule.basename(cliPath));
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
  dataDir = text(env.DSH_DESKTOP_HOME) || pathModule.join(homeDir || os.homedir(), '.dsh-desktop'),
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
  const packagedApp = platform === 'win32' && isWindowsAppsPath(appPath, env, pathModule);
  const launchPath = packagedApp
    ? (windowsLaunchAlias(fsys, env, pathModule, homeDir) || appPath)
    : appPath;
  // WindowsApps 里的内置 CLI 只允许应用包身份启动；复制到数据目录再执行，
  // 和 macOS 一样仍用桌面端自带的这份 CLI，不依赖另一套 npm 安装。
  const bundledCliPath = cliPath;
  const needsCliCopy = platform === 'win32' && !overrideCli
    && isWindowsAppsPath(cliPath, env, pathModule);
  const runnableCli = needsCliCopy
    ? windowsCliCachePath({ cliPath, dataDir, pathModule })
    : cliPath;
  return {
    found: true,
    appPath,
    launchPath,
    cliPath: runnableCli,
    bundledCliPath,
    needsCliCopy,
    appName,
    platform,
    reason: '',
  };
}

/**
 * 在 Windows 上把桌面端内置 CLI 准备成一份可执行副本。非 WindowsApps 安装不需要复制。
 * 返回 { ok, cliPath, copied } 或 { ok:false, error }；失败时由调用方决定怎么提示。
 */
function prepareCodexDesktopCli(desktop, { fs: fsys = fs, pathModule = path } = {}) {
  if (!desktop || !desktop.found) return { ok: false, error: '没有找到 Codex 桌面端' };
  const bundled = text(desktop.bundledCliPath) || text(desktop.cliPath);
  const target = text(desktop.cliPath);
  if (!desktop.needsCliCopy) return { ok: true, cliPath: target || bundled, copied: false };
  if (!bundled || !target) return { ok: false, error: 'Codex CLI 路径为空' };
  try {
    const sourceStat = fsys.statSync(bundled);
    const sourceDir = pathModule.dirname(bundled);
    const dir = pathModule.dirname(target);
    const copyHelpers = (force = false) => {
      for (const name of WINDOWS_CLI_HELPERS) {
        const helper = pathModule.join(sourceDir, name);
        try {
          if (!fsys.existsSync(helper)) continue;
          const dest = pathModule.join(dir, name);
          if (!force) {
            try {
              const source = fsys.statSync(helper);
              const existing = fsys.statSync(dest);
              if (existing.isFile() && existing.size === source.size) continue;
            } catch {
              // 目标不存在或读不到，按缺了再复制。
            }
          }
          fsys.copyFileSync(helper, dest);
        } catch {
          // 可选辅助程序缺一个不挡 app-server 启动，下次准备时还会再试。
        }
      }
    };
    let ready = false;
    try {
      const destStat = fsys.statSync(target);
      ready = Boolean(destStat && destStat.isFile() && destStat.size === sourceStat.size);
    } catch {
      // 还没复制过。
    }
    if (ready) {
      copyHelpers(false);
      return { ok: true, cliPath: target, copied: false };
    }
    fsys.mkdirSync(dir, { recursive: true });
    fsys.copyFileSync(bundled, target);
    copyHelpers(true);
    return { ok: true, cliPath: target, copied: true };
  } catch (error) {
    return { ok: false, error: `准备 Codex CLI 副本失败：${error.message}` };
  }
}

module.exports = {
  detectCodexDesktop,
  prepareCodexDesktopCli,
  MAC_APP_NAMES,
  MAC_CLI_RELATIVE,
  WINDOWS_CLI_RELATIVE,
  WINDOWS_CLI_HELPERS,
  WINDOWS_DESKTOP_ALIASES,
};
