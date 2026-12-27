'use strict';

// 2026-12-20：本机 Agent 探测表。命令名和产品名经常对不上——Antigravity 装出来是 agy、
// Cursor 是 cursor-agent、Mistral Vibe 是 vibe、Qoder 是 qodercli——只按 id 或清单里的 bin 找会漏。
// 这里一张表写清每个 Agent 该探哪些命令；探测顺序是 PATH → 常见安装目录 → 绝对路径直判，
// 结论一律给出解析到的绝对路径，找不到就是没装，不猜。
// 2026-12-26：Windows 扩展名优先 .exe/.cmd/.bat，无扩展名的 sh 脚本排最后。
// 只做命令查找，不执行命令；版本由调用方按解析到的路径取。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DETECTION_COMMANDS = Object.freeze({
  agy: ['agy'],
  antigravity: ['agy'],
  claude: ['claude'],
  codex: ['codex'],
  cursor: ['cursor-agent', 'cursor'],
  dsh: ['dsh'],
  gemini: ['gemini'],
  kimi: ['kimi', 'kimi-code'],
  kiro: ['kiro-cli', 'kiro'],
  copilot: ['copilot'],
  opencode: ['opencode'],
  opencode2: ['opencode2'],
  qodercli: ['qodercli', 'qoder'],
  qodercncli: ['qoderclicn', 'qodercn'],
  qwen: ['qwen', 'qwen-code'],
  zcode: ['zcode'],
  commandcode: ['command-code', 'commandcode'],
  codebuddy: ['codebuddy', 'cbc'],
  mistralvibe: ['vibe', 'mistral-vibe'],
  mimocode: ['mimo'],
  primeagent: ['prime-agent'],
  grokbuildcli: ['grok'],
  reasonix: ['reasonix'],
  crush: ['crush'],
  cline: ['cline'],
  droid: ['droid'],
  goose: ['goose'],
  hermes: ['hermes'],
  jcode: ['jcode'],
  openclaw: ['openclaw'],
  muse: ['muse'],
  omp: ['omp'],
  devin: ['devin'],
});

/** GUI 启动的桌面程序拿不到登录 shell 的 PATH，装在这些目录里的命令得再找一遍。 */
function installDirs({ platform, homeDir, env }) {
  const home = homeDir || os.homedir();
  if (platform === 'darwin') {
    return [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(home, '.local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, 'Library', 'pnpm'),
    ];
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(appData, 'npm'),
      path.join(localAppData, 'Volta', 'bin'),
      path.join(localAppData, 'pnpm'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.bun', 'bin'),
    ];
  }
  return [
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'share', 'pnpm'),
  ];
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function createAgentDetector({
  fs: fsys = fs,
  pathEnv = process.env.PATH,
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const pathDirs = (Array.isArray(pathEnv) ? pathEnv : text(pathEnv).split(path.delimiter)).filter(Boolean);
  const extras = installDirs({ platform, homeDir, env });
  // Windows 上 npm 全局安装常同时留一个无扩展名的 shell 脚本和 .cmd 启动器；优先能直接 spawn 的
  // .exe/.cmd，别把无扩展名的 sh 脚本当成可执行文件。
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const cache = new Map();

  function executable(file) {
    try {
      fsys.accessSync(file, (fsys.constants && fsys.constants.X_OK) || 1);
      return true;
    } catch {
      return false;
    }
  }

  function findIn(dir, name) {
    if (!dir) return '';
    for (const ext of extensions) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (executable(candidate)) return candidate;
    }
    return '';
  }

  /** 解析一条命令：绝对路径只判文件，裸命令按 PATH 再按安装目录。 */
  function resolveCommand(command) {
    const name = text(command);
    if (!name) return null;
    if (cache.has(name)) return cache.get(name);
    let hit = null;
    if (name.includes('/') || name.includes('\\')) {
      if (executable(name)) hit = { command: name, via: 'override' };
    } else {
      for (const dir of pathDirs) {
        const found = findIn(dir, name);
        if (found) { hit = { command: found, via: 'path' }; break; }
      }
      if (!hit) {
        for (const dir of extras) {
          const found = findIn(dir, name);
          if (found) { hit = { command: found, via: 'install-dir' }; break; }
        }
      }
    }
    cache.set(name, hit);
    return hit;
  }

  function commandsFor(id, fallback = []) {
    const names = [...(DETECTION_COMMANDS[id] || []), ...fallback];
    return [...new Set(names.map(text).filter(Boolean))];
  }

  /** 按表探测一个 Agent：fallback 是清单里给的 id/bin，表里没有这个 Agent 时才轮到它。 */
  function probe(id, fallback = []) {
    for (const name of commandsFor(id, fallback)) {
      const hit = resolveCommand(name);
      if (hit) {
        return { installed: true, command: hit.command, via: hit.via, viaCommand: name };
      }
    }
    return { installed: false, command: '', via: '', viaCommand: '' };
  }

  return {
    probe,
    resolveCommand,
    commandsFor,
    clear() { cache.clear(); },
  };
}

module.exports = { createAgentDetector, DETECTION_COMMANDS, installDirs };
