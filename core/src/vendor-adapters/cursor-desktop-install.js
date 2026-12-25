'use strict';

// 2026-12-24：Cursor / Grok Build 桌面端与本机共享守护进程的识别。
// 只做存在性、可执行性和套接字路径判断；不启动进程、不读凭据。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAC_APPS = ['Grok Build.app', 'Cursor.app'];
const WINDOW_EXES = [
  path.join('Programs', 'Grok Build', 'Grok Build.exe'),
  path.join('Programs', 'Cursor', 'Cursor.exe'),
];

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isFile(fsys, candidate, platform = process.platform) {
  try {
    if (!candidate || !fsys.existsSync(candidate)) return false;
    if (typeof fsys.statSync === 'function' && !fsys.statSync(candidate).isFile()) return false;
    if (typeof fsys.accessSync === 'function' && platform !== 'win32') {
      fsys.accessSync(candidate, (fsys.constants && fsys.constants.X_OK) || 1);
    }
    return true;
  } catch {
    return false;
  }
}

function isSocket(fsys, candidate) {
  try {
    return Boolean(candidate) && fsys.existsSync(candidate)
      && (typeof fsys.statSync !== 'function' || fsys.statSync(candidate).isSocket());
  } catch {
    return false;
  }
}

function socketCandidates({ platform, homeDir, pathModule, env }) {
  const override = text(env.CURSOR_DESKTOP_DAEMON_SOCKET);
  const roots = [pathModule.join(homeDir, '.cursor-agents'), pathModule.join(homeDir, '.grok', 'agent-host-daemon')];
  const names = platform === 'win32' ? ['daemon.sock', 'daemon.pipe'] : ['daemon.sock', 'daemon.daemon'];
  const list = override ? [override] : [];
  for (const root of roots) {
    for (const name of names) list.push(pathModule.join(root, name));
  }
  return [...new Set(list)];
}

function cliCandidates({ platform, homeDir, pathModule, env }) {
  const override = text(env.CURSOR_DESKTOP_CLI);
  const ext = platform === 'win32' ? '.exe' : '';
  const list = override ? [override] : [
    pathModule.join(homeDir, '.grok', 'bin', `grok${ext}`),
    pathModule.join(homeDir, '.local', 'bin', `grok${ext}`),
    pathModule.join(homeDir, '.local', 'bin', `cursor-agent${ext}`),
    pathModule.join(homeDir, '.local', 'bin', `agent${ext}`),
  ];
  return [...new Set(list)];
}

function appCandidates({ platform, homeDir, pathModule, env }) {
  const override = text(env.CURSOR_DESKTOP_APP);
  if (override) return [override];
  if (platform === 'darwin') {
    return [
      pathModule.join('/Applications', 'Grok Build.app'),
      pathModule.join('/Applications', 'Cursor.app'),
      pathModule.join(homeDir, 'Applications', 'Grok Build.app'),
      pathModule.join(homeDir, 'Applications', 'Cursor.app'),
    ];
  }
  if (platform === 'win32') {
    const local = text(env.LOCALAPPDATA) || pathModule.join(homeDir, 'AppData', 'Local');
    return WINDOW_EXES.map((rel) => pathModule.join(local, rel));
  }
  return [];
}

function detectCursorDesktop({
  platform = process.platform,
  env = process.env,
  fs: fsys = fs,
  homeDir = os.homedir(),
  pathModule = path,
} = {}) {
  const appPath = appCandidates({ platform, homeDir, pathModule, env }).find((p) => fsys.existsSync(p)) || '';
  const cliPath = cliCandidates({ platform, homeDir, pathModule, env })
    .find((p) => isFile(fsys, p, platform)) || '';
  const socketPath = socketCandidates({ platform, homeDir, pathModule, env })
    .find((p) => isSocket(fsys, p)) || '';
  // 只有能起共享服务的命令行，或已经有在跑的守护进程，才算可接入；只装了桌面应用不够。
  const found = Boolean(cliPath || socketPath);
  const reason = found ? '' : 'unsupported-platform';
  return {
    found,
    reason,
    cliPath,
    appPath,
    socketPath,
    socketCandidates: socketCandidates({ platform, homeDir, pathModule, env }),
    leaderPath: pathModule.join(homeDir, '.cursor-agents', 'daemon'),
    desktopSocketPath: pathModule.join(homeDir, '.cursor-agents', 'daemon.sock'),
  };
}

module.exports = { detectCursorDesktop, socketCandidates, cliCandidates, appCandidates };
