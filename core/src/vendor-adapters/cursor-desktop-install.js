'use strict';

// 2026-12-24：Cursor / Grok Build 桌面端与本机共享守护进程的识别。
// 只做存在性、可执行性和套接字路径判断；不启动进程、不读凭据。
// 2026-12-26：补 Grok 真实守护套接字（~/.grok/agent-host/daemon*.sock）与 Cursor 的
// agent-host 目录；有桌面应用时按应用判产品，避免装了 Cursor 却被 grok CLI 抢走。
// Windows 的命名管道无法用 stat.isSocket 判定，本轮诚实报不支持。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

function productOfApp(candidate) {
  const name = String(candidate).split(/[\\/]/).pop() || '';
  return /grok/i.test(name) ? 'grok' : 'cursor';
}

function daemonSocketsIn(fsys, root, pathModule) {
  try {
    return fsys.readdirSync(root)
      .filter((name) => /^(daemon(?:-.*)?\.(?:sock|pipe)|daemon\.daemon)$/.test(name))
      .map((name) => pathModule.join(root, name))
      .sort((a, b) => {
        try { return fsys.statSync(b).mtimeMs - fsys.statSync(a).mtimeMs; } catch { return 0; }
      });
  } catch {
    return [];
  }
}

function cursorSocketCandidates({ platform, homeDir, pathModule, fs: fsys = fs, env = {} }) {
  const root = pathModule.join(homeDir, '.cursor-agents');
  const hostRoot = pathModule.join(homeDir, '.cursor', 'agent-host');
  const legacyRoot = pathModule.join(homeDir, '.cursor-agent');
  const list = [
    pathModule.join(root, 'daemon.sock'),
    pathModule.join(root, 'daemon.daemon'),
    pathModule.join(hostRoot, 'daemon.sock'),
    pathModule.join(hostRoot, 'daemon.daemon'),
    ...daemonSocketsIn(fsys, hostRoot, pathModule),
    pathModule.join(legacyRoot, 'daemon.sock'),
    pathModule.join(legacyRoot, 'daemon.daemon'),
    ...daemonSocketsIn(fsys, legacyRoot, pathModule),
    ...(platform === 'win32' ? [pathModule.join(root, 'daemon.pipe')] : []),
  ];
  if (text(env.CURSOR_DESKTOP_DAEMON_SOCKET)) list.unshift(text(env.CURSOR_DESKTOP_DAEMON_SOCKET));
  return [...new Set(list)];
}

function grokSocketCandidates({ homeDir, pathModule, fs: fsys = fs, env = {} }) {
  const root = pathModule.join(homeDir, '.grok', 'agent-host');
  const list = [
    pathModule.join(root, 'daemon.sock'),
    pathModule.join(homeDir, '.grok', 'leader.sock.daemon'),
    ...daemonSocketsIn(fsys, root, pathModule),
    pathModule.join(homeDir, '.grok', 'agent-host-daemon', 'daemon.sock'),
    pathModule.join(homeDir, '.grok', 'agent-host-daemon', 'daemon.daemon'),
  ];
  if (text(env.CURSOR_DESKTOP_DAEMON_SOCKET)) list.unshift(text(env.CURSOR_DESKTOP_DAEMON_SOCKET));
  return [...new Set(list)];
}

/** 默认 Cursor 优先；传 product 时把该产品的候选排前面。 */
function socketCandidates({ platform, homeDir, pathModule, env, fs: fsys = fs, product = 'cursor' }) {
  const cursor = cursorSocketCandidates({ platform, homeDir, pathModule, env, fs: fsys });
  const grok = grokSocketCandidates({ homeDir, pathModule, env, fs: fsys });
  const ordered = product === 'grok' ? [...grok, ...cursor] : [...cursor, ...grok];
  return [...new Set(ordered)];
}

function cursorCliCandidates({ platform, homeDir, pathModule, env }) {
  const ext = platform === 'win32' ? '.exe' : '';
  return [
    pathModule.join(homeDir, '.local', 'bin', `cursor-agent${ext}`),
    pathModule.join(homeDir, '.cursor-agent', `cursor-agent${ext}`),
    ...(text(env.CURSOR_DESKTOP_CLI) ? [text(env.CURSOR_DESKTOP_CLI)] : []),
  ];
}

function grokCliCandidates({ platform, homeDir, pathModule, env }) {
  const ext = platform === 'win32' ? '.exe' : '';
  return [
    pathModule.join(homeDir, '.grok', 'bin', `grok${ext}`),
    pathModule.join(homeDir, '.local', 'bin', `grok${ext}`),
    ...(text(env.CURSOR_DESKTOP_CLI) ? [text(env.CURSOR_DESKTOP_CLI)] : []),
  ];
}

function cliCandidates({ platform, homeDir, pathModule, env, product = 'cursor' }) {
  const cursor = cursorCliCandidates({ platform, homeDir, pathModule, env });
  const grok = grokCliCandidates({ platform, homeDir, pathModule, env });
  const ordered = product === 'grok' ? [...grok, ...cursor] : [...cursor, ...grok];
  return [...new Set(ordered)];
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

function chooseProduct({ platform, homeDir, pathModule, env, fs: fsys }) {
  const override = text(env.CURSOR_DESKTOP_PRODUCT).toLowerCase();
  if (override === 'cursor' || override === 'grok') return override;
  const apps = appCandidates({ platform, homeDir, pathModule, env }).filter((p) => fsys.existsSync(p));
  if (apps.length === 1) return productOfApp(apps[0]);
  if (apps.length > 1) return 'cursor'; // 两个都装时以 Cursor 为准，避免 grok 抢走
  const cursor = cursorCliCandidates({ platform, homeDir, pathModule, env }).find((p) => isFile(fsys, p, platform));
  const grok = grokCliCandidates({ platform, homeDir, pathModule, env }).find((p) => isFile(fsys, p, platform));
  if (cursor && !grok) return 'cursor';
  if (grok && !cursor) return 'grok';
  return 'cursor';
}

function detectCursorDesktop({
  platform = process.platform,
  env = process.env,
  fs: fsys = fs,
  homeDir = os.homedir(),
  pathModule = path,
} = {}) {
  const product = chooseProduct({ platform, homeDir, pathModule, env, fs: fsys });
  const apps = appCandidates({ platform, homeDir, pathModule, env });
  const appPath = apps.find((p) => fsys.existsSync(p) && productOfApp(p) === product)
    || apps.find((p) => fsys.existsSync(p)) || '';
  const cliPath = cliCandidates({ platform, homeDir, pathModule, env, product })
    .find((p) => isFile(fsys, p, platform)) || '';
  const sockets = socketCandidates({ platform, homeDir, pathModule, env, fs: fsys, product });
  const socketPath = sockets.find((p) => isSocket(fsys, p)) || '';
  const supported = platform !== 'win32';
  const found = supported && Boolean(cliPath || socketPath);
  return {
    found,
    reason: supported ? (found ? '' : 'not-found') : 'unsupported-platform',
    product,
    cliPath,
    appPath,
    socketPath,
    socketCandidates: sockets,
    leaderPath: product === 'grok'
      ? pathModule.join(homeDir, '.grok', 'leader.sock')
      : pathModule.join(homeDir, '.cursor-agents', 'daemon'),
    desktopSocketPath: pathModule.join(homeDir, '.cursor-agents', 'daemon.sock'),
  };
}

module.exports = { detectCursorDesktop, socketCandidates, cliCandidates, appCandidates };
