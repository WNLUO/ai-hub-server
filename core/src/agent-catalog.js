'use strict';

// 2026-12-12：桌面端「一机多 Agent」目录。Agent 有三种来源：ACP 官方注册表、
// 用户自定义、内置 mock；2026-12-15 起加内置 Codex 桌面端（识别本机安装）。注册表只经注入的 fetchJson 抓取，
// 测试不联网；binary 分布只按 platform/arch 取官方 cmd，不编造本地路径。
// 各厂商桌面 GUI 与 CLI 会话是否共享存储未知，不承诺跨端可见。
// 2026-12-20：本机安装判断改走探测表（agent-detection.js）：命令名和产品名对不上的按表探，
// 解析到的绝对路径与版本就是结论；get(id) 只算这一条，不再为此重扫整张清单。
// 2026-12-24：加 Cursor / Grok Build 桌面端内置条目，走本机共享 agent-host 守护进程。
// 2026-12-24：Antigravity CLI（agy）按原生 ACP 启动，避免落到交互式 TUI。
// 2026-12-24：加 Claude 桌面端内置条目，按本机收件箱套接字发现在线会话。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { detectCodexDesktop } = require('./codex-desktop-install.js');
const { detectCursorDesktop } = require('./vendor-adapters/cursor-desktop-install.js');
const { discoverClaudeSessions } = require('./vendor-adapters/claude-desktop.js');
const { detectInstalled, normName } = require('./magpie-detect.js');
const { createAgentDetector } = require('./agent-detection.js');
// 2026-12-17：本机已装 Agent 清单从 magpie 同步（tools/sync-magpie-agents.mjs），
// 列表只展示确实装在这台机器上的那些。
const SYNCED_AGENTS = require(path.join(__dirname, '..', 'data', 'agents.json'));

const DEFAULT_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STORAGE_NOTE = '各厂商桌面 GUI 与 CLI 会话是否共享存储未知，不承诺跨端可见。';
// 非 ACP 厂商 CLI 的适配器标记：只有显式标注才走适配器，绝不按命令名猜（会误判用户自定义命令）。
// Antigravity 原生就是 ACP（agy acp），不在这里——它按普通自定义 ACP Agent 接。
const VENDORS = Object.freeze(['claude-code', 'codex-desktop', 'cursor-desktop', 'claude-desktop']);
const validVendor = (value) => typeof value === 'string' && VENDORS.includes(value);

const BUILTIN_AGENTS = Object.freeze([
  Object.freeze({
    id: 'mock',
    name: '本机模拟 ACP Agent',
    command: 'node',
    args: Object.freeze(['core/src/mock-agent.js']),
    description: `本机模拟 ACP Agent，只在本进程运行；${STORAGE_NOTE}`,
  }),
]);

const CODEX_DESKTOP_ID = 'codex-desktop';
const CURSOR_DESKTOP_ID = 'cursor-desktop';
const CLAUDE_DESKTOP_ID = 'claude-desktop';

/** 本机 codex 命令本身（不是 uvx codex-acp 那类第三方桥）才走 Codex CLI 适配器。 */
function isCodexCli(command) {
  const name = String(command || '').split(/[\\/]/).pop().toLowerCase();
  return name === 'codex' || name === 'codex.exe';
}

/** 本机 claude 命令走 Claude Code 适配器；别家的同名命令不猜。 */
function isClaudeCli(command) {
  const name = String(command || '').split(/[\\/]/).pop().toLowerCase();
  return name === 'claude' || name === 'claude.exe';
}
const BUILTIN_IDS = new Set([...BUILTIN_AGENTS.map((agent) => agent.id), CODEX_DESKTOP_ID, CURSOR_DESKTOP_ID, CLAUDE_DESKTOP_ID]);

const CONFIG_DIRS = Object.freeze({
  claude: ['.claude'],
  codex: ['.codex'],
  gemini: ['.gemini'],
  opencode: ['.config', 'opencode'],
  cursor: ['.cursor'],
  kiro: ['.kiro'],
  copilot: ['.copilot'],
  antigravity: ['.antigravity'],
});

const ARCH_ALIASES = Object.freeze({ x64: 'x86_64', arm64: 'aarch64', ia32: 'x86', arm: 'armv7' });
const PLATFORM_ALIASES = Object.freeze({ win32: 'windows' });

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function stringArgs(value) {
  return Array.isArray(value) ? value.filter((arg) => typeof arg === 'string') : [];
}

function defaultFetchJson(url) {
  const https = require('node:https');
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { accept: 'application/json' } }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`注册表请求失败: HTTP ${res.statusCode}`));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

function createCommandFinder({ fs: fsys, pathEnv, platform }) {
  const dirs = Array.isArray(pathEnv) ? pathEnv : text(pathEnv).split(path.delimiter);
  const extensions = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  const cache = new Map();

  function canAccess(candidate) {
    try {
      fsys.accessSync(candidate, (fsys.constants && fsys.constants.X_OK) || 1);
      return true;
    } catch {
      return false;
    }
  }

  function isAvailable(command) {
    const cmd = text(command);
    if (!cmd) return false;
    if (cache.has(cmd)) return cache.get(cmd);
    let found = false;
    if (cmd.includes('/') || cmd.includes('\\')) {
      found = canAccess(cmd);
    } else {
      for (const dir of dirs) {
        if (!dir) continue;
        if (extensions.some((ext) => canAccess(path.join(dir, `${cmd}${ext}`)))) {
          found = true;
          break;
        }
      }
    }
    cache.set(cmd, found);
    return found;
  }
  isAvailable.clear = () => cache.clear();
  return isAvailable;
}

function platformKeys(platform, arch) {
  const plat = text(platform);
  const archName = text(arch);
  const keys = [
    `${PLATFORM_ALIASES[plat] || plat}-${ARCH_ALIASES[archName] || archName}`,
    `${plat}-${archName}`,
  ];
  return [...new Set(keys.filter((key) => !key.startsWith('-') && !key.endsWith('-')))];
}

function normalizeDistribution(raw, platform, arch) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let type = text(raw.type);
  let body = raw;
  if (!type) {
    const key = ['npx', 'uvx', 'binary'].find((name) => raw[name] && typeof raw[name] === 'object' && !Array.isArray(raw[name]));
    if (!key) return null;
    type = key;
    body = raw[key];
  }
  if (type === 'npx' || type === 'uvx') {
    const pkg = text(body.package);
    if (!pkg) return null;
    const args = stringArgs(body.args);
    return {
      descriptor: { type, package: pkg, args: [...args] },
      command: type,
      args: type === 'npx' ? ['-y', pkg, ...args] : [pkg, ...args],
      binary: false,
    };
  }
  if (type === 'binary') {
    const platforms = body.platform && typeof body.platform === 'object' && !Array.isArray(body.platform)
      ? body.platform : null;
    if (!platforms) return null;
    const key = platformKeys(platform, arch).find((candidate) => platforms[candidate] && text(platforms[candidate].cmd));
    if (!key) return null;
    const entry = platforms[key];
    const cmd = text(entry.cmd);
    const args = stringArgs(entry.args);
    return {
      descriptor: {
        type, platform: key, cmd, args: [...args],
        ...(text(entry.archive) ? { archive: text(entry.archive) } : {}),
        ...(text(entry.sha256) ? { sha256: text(entry.sha256) } : {}),
      },
      command: cmd,
      args: [...args],
      binary: true,
    };
  }
  return null;
}

function parseRegistryAgents(data, platform, arch, isAvailable) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(data && data.agents) ? data.agents : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = text(item.id);
    if (!ID_PATTERN.test(id) || seen.has(id)) continue;
    const parsed = normalizeDistribution(item.distribution, platform, arch);
    if (!parsed) continue;
    seen.add(id);
    out.push({
      id,
      name: text(item.name) || id,
      source: 'registry',
      command: parsed.command,
      args: parsed.args,
      description: text(item.description) || '',
      installed: parsed.binary ? false : isAvailable(parsed.command),
      distribution: parsed.descriptor,
    });
  }
  return out;
}

function loadCustom(fsys, configPath) {
  try {
    const stored = JSON.parse(fsys.readFileSync(configPath, 'utf8'));
    const items = stored && Array.isArray(stored.customs) ? stored.customs : [];
    return items.filter((item) => item && typeof item === 'object' && !Array.isArray(item)
      && ID_PATTERN.test(text(item.id)) && !BUILTIN_IDS.has(item.id)
      && text(item.name) && text(item.command))
      .map((item) => ({
        id: item.id,
        name: item.name,
        command: item.command,
        args: stringArgs(item.args),
        ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(validVendor(item.vendor) ? { vendor: item.vendor } : {}),
      }));
  } catch {
    return [];
  }
}

function atomicWrite(fsys, target, payload) {
  const dir = path.dirname(target);
  fsys.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    fsys.writeFileSync(temp, JSON.stringify(payload, null, 2));
    fsys.renameSync(temp, target);
  } catch (error) {
    try { fsys.unlinkSync(temp); } catch { /* 临时文件没建出来时，原错误才是要紧的。 */ }
    throw error;
  }
}

function validateCustom(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return 'Agent 配置必须是对象';
  if (!ID_PATTERN.test(text(spec.id))) return 'id 只能由字母、数字、下划线和连字符组成，且以字母或数字开头，最长 64 个字符';
  if (!text(spec.name)) return 'name 不能为空';
  if (!text(spec.command)) return 'command 不能为空';
  if (spec.args !== undefined && (!Array.isArray(spec.args) || spec.args.some((arg) => typeof arg !== 'string'))) return 'args 必须是字符串数组';
  if (spec.cwd !== undefined && typeof spec.cwd !== 'string') return 'cwd 必须是字符串';
  if (spec.description !== undefined && typeof spec.description !== 'string') return 'description 必须是字符串';
  if (spec.vendor !== undefined && !validVendor(spec.vendor)) return `vendor 只能是 ${VENDORS.join('、')}`;
  return null;
}

function toAgent(entry, source, distribution, installed) {
  return {
    id: entry.id,
    name: entry.name,
    source,
    command: entry.command,
    args: [...entry.args],
    ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
    description: text(entry.description),
    ...(validVendor(entry.vendor) ? { vendor: entry.vendor } : {}),
    installed,
    distribution,
  };
}

function cloneAgent(agent) {
  return {
    ...agent,
    args: [...agent.args],
    distribution: agent.distribution ? { ...agent.distribution, args: stringArgs(agent.distribution.args) } : null,
  };
}

function createAgentCatalog({
  configPath,
  registryUrl = DEFAULT_REGISTRY_URL,
  fetchJson = defaultFetchJson,
  fs: fsys = fs,
  pathEnv = process.env.PATH,
  homeDir = os.homedir(),
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  detectExternal = detectInstalled,
  detectDesktop = detectCodexDesktop,
} = {}) {
  if (!text(configPath)) throw new Error('configPath 不能为空');
  const isAvailable = createCommandFinder({ fs: fsys, pathEnv, platform });
  const detector = createAgentDetector({ fs: fsys, pathEnv, platform, homeDir, env });
  const versions = new Map();
  /** 跑一次命令取版本号；拿不到就返回空串，前端会显示「未知」。 */
  function versionOf(command) {
    const key = String(command || '');
    if (!key) return '';
    if (versions.has(key)) return versions.get(key);
    let version = '';
    for (const flag of ['--version', '-v']) {
      try {
        const out = execFileSync(key, [flag], { timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const match = /(\d+\.\d+(?:[\w.+-]*))/.exec(String(out));
        if (match) { version = match[1]; break; }
      } catch {
        // 命令没有这个参数或跑不起来，换下一个。
      }
    }
    versions.set(key, version);
    return version;
  }
  const cacheFile = path.join(path.dirname(configPath), 'agent-registry-cache.json');

  function readCache() {
    try {
      const cached = JSON.parse(fsys.readFileSync(cacheFile, 'utf8'));
      return cached && Array.isArray(cached.agents) ? cached : null;
    } catch {
      return null;
    }
  }

  let custom = loadCustom(fsys, configPath);
  const cached = readCache();
  let registry = parseRegistryAgents(cached, platform, arch, isAvailable);

  function listAgents() {
    const agents = [];
    const seen = new Set();
    // 内置 mock 只留给协议层测试，不进列表：它不是本机装的 Agent。
    const desktop = desktopInfo();
    for (const item of Array.isArray(SYNCED_AGENTS) ? SYNCED_AGENTS : []) {
      const row = syncedRow(item);
      if (!row || seen.has(row.id)) continue;
      seen.add(row.id);
      agents.push(decorateSyncedRow(row, desktop));
    }
    // 桌面端与 CLI 并列：它靠桌面应用自己的 app-server 共享会话，不是同一个东西。
    if (desktop.found && !seen.has(CODEX_DESKTOP_ID)) {
      seen.add(CODEX_DESKTOP_ID);
      agents.push(codexDesktopRow(desktop));
    }
    const cursorDesktop = cursorDesktopInfo();
    if (cursorDesktop.found && !seen.has(CURSOR_DESKTOP_ID)) {
      seen.add(CURSOR_DESKTOP_ID);
      agents.push(cursorDesktopRow(cursorDesktop));
    }
    if (!seen.has(CLAUDE_DESKTOP_ID)) {
      const claudeSessions = discoverClaudeSessions({ fs: fsys, pathModule: path, homeDir });
      if (claudeSessions.length) {
        seen.add(CLAUDE_DESKTOP_ID);
        agents.push({
          id: CLAUDE_DESKTOP_ID,
          name: 'Claude 桌面端',
          source: 'builtin',
          command: '',
          args: [],
          description: `Claude 桌面端 / Claude Code 本机共享会话（${claudeSessions.length} 个在线会话，跨会话消息投递）`,
          vendor: 'claude-desktop',
          installed: true,
          version: '',
          distribution: null,
          icon: 'claudecode-color',
        });
      }
    }
    for (const item of custom) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      agents.push(toAgent(item, 'custom', null, isAvailable(item.command)));
    }
    return agents;
  }

  /** 应用目录里有没有同名的 .app（macOS）。缓存一次，列表多次调用不重复读盘。 */
  let appNames = null;
  function installedApps() {
    if (appNames) return appNames;
    const names = new Set();
    if (platform === 'darwin') {
      for (const dir of ['/Applications', path.join(homeDir, 'Applications')]) {
        try {
          for (const entry of fsys.readdirSync(dir)) {
            if (entry.endsWith('.app')) names.add(entry.slice(0, -4).toLowerCase().replace(/[^a-z0-9]/g, ''));
          }
        } catch {
          // 目录不存在或读不了就跳过。
        }
      }
    }
    appNames = names;
    return names;
  }

  /** 名字与某个已安装 App 对得上（双向包含，容忍「Claude」与「Claude Desktop」这种写法）。 */
  const APP_SUFFIXES = ['desktop', 'app', 'ide', 'chat', 'code', 'cli', 'dsh'];
  function appInstalled(name) {
    const target = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (target.length < 3) return false;
    for (const app of installedApps()) {
      if (app.length < 3) continue;
      if (app === target) return true;
      // 「Claude Desktop」对「Claude.app」：允许目标名后面只多一个形态后缀。
      if (target.startsWith(app) && APP_SUFFIXES.includes(target.slice(app.length))) return true;
      if (app.startsWith(target)) return true;
    }
    return false;
  }

  let magpie = null;
  /** magpie 自己的检测结果（只探一次）；没装 magpie 时 available 为 false。 */
  function magpieList() {
    if (!magpie) magpie = detectExternal();
    return magpie;
  }

  /**
   * 清单里的一条：先按探测表找命令（命令名与产品名不一致的靠表），找不到再退回旧判断
   * （magpie 认过 + 命令或应用在）。返回 null 表示这台机器上没有。
   */
  function syncedRow(item) {
    if (!item || !ID_PATTERN.test(text(item.id))) return null;
    const hit = detector.probe(item.id, [item.bin, item.id].filter(Boolean));
    const listed = magpieList();
    const byMagpie = listed.available
      && (listed.names.has(normName(item.name)) || listed.names.has(normName(item.id)));
    const byApp = appInstalled(item.name) || appInstalled(item.id);
    // 配置在但命令和桌面应用都没有的，不算装了：列出来也用不上。
    const runnable = Boolean(hit.installed || byApp);
    const installed = hit.installed || (listed.available ? Boolean(byMagpie && runnable) : runnable);
    if (!installed) return null;
    if (item.id === 'magpie') return null;
    return {
      id: item.id,
      name: text(item.name) || item.id,
      source: 'installed',
      command: hit.installed ? hit.command : '',
      args: [],
      description: '',
      installed: true,
      version: hit.installed ? versionOf(hit.command) : '',
      distribution: null,
      ...(text(item.icon) ? { icon: text(item.icon) } : {}),
    };
  }

  /** Claude / Codex 按适配器标记；Antigravity 补 ACP 启动参数；别的条目原样返回。 */
  function decorateSyncedRow(row, desktop) {
    if (row.id === 'agy' || row.id === 'antigravity') {
      row.name = row.id === 'agy' ? 'Antigravity CLI' : 'Antigravity';
      row.args = ['acp'];
      row.description = 'Antigravity CLI（原生 ACP v1 独立会话；本机共享服务需账号登录）';
      return row;
    }
    if (row.id === 'claude') {
      if (isClaudeCli(row.command) && !row.vendor) {
        row.vendor = 'claude-code';
        row.description = 'Claude Code（本机 CLI，独立会话）';
      }
      return row;
    }
    if (row.id === 'codex') {
      row.name = 'Codex CLI';
      if (!row.version && desktop && desktop.found) row.version = versionOf(desktop.cliPath);
      if (isCodexCli(row.command) && !row.vendor) {
        row.vendor = 'codex-cli';
        row.description = 'Codex CLI（独立会话，不接管桌面窗口）';
      }
    }
    return row;
  }

  function codexDesktopRow(desktop) {
    return {
      id: CODEX_DESKTOP_ID,
      name: 'Codex 桌面端',
      source: 'builtin',
      command: desktop.cliPath,
      args: [],
      description: 'Codex 桌面端（ChatGPT/Codex 桌面应用内的 Codex）。启用时会启动共享服务并重启桌面端；会话与桌面窗口共用。',
      vendor: 'codex-desktop',
      installed: true,
      version: versionOf(desktop.cliPath),
      distribution: null,
      ...(desktop.appPath ? { appPath: desktop.appPath } : {}),
    };
  }

  function cursorDesktopInfo() {
    return detectCursorDesktop({
      platform,
      env: { ...env, HOME: env.HOME || homeDir },
      fs: fsys,
      pathModule: path,
      homeDir,
    });
  }

  function cursorDesktopRow(detected) {
    return {
      id: CURSOR_DESKTOP_ID,
      name: 'Cursor 桌面端',
      source: 'builtin',
      command: detected.cliPath,
      args: [],
      description: 'Cursor / Grok Build 桌面端（共享本机 agent-host 守护进程；会话与桌面窗口共用）。',
      vendor: 'cursor-desktop',
      installed: true,
      version: detected.cliPath ? versionOf(detected.cliPath) : '',
      distribution: null,
      icon: 'cursor',
    };
  }

  function desktopInfo() {
    return detectDesktop({
      platform,
      env: { ...env, HOME: env.HOME || homeDir },
      fs: fsys,
      pathModule: path,
      homeDir,
    });
  }

  function find(id) {
    // 按 id 只算这一条：取一个 Agent 不为此扫整张清单（detectLocal 与启动路径都走这里）。
    const key = text(id);
    if (key === CODEX_DESKTOP_ID) {
      const desktop = desktopInfo();
      return desktop.found ? codexDesktopRow(desktop) : null;
    }
    if (key === CURSOR_DESKTOP_ID) {
      const detected = cursorDesktopInfo();
      return detected.found ? cursorDesktopRow(detected) : null;
    }
    if (key === CLAUDE_DESKTOP_ID) {
      const sessions = discoverClaudeSessions({ fs: fsys, pathModule: path, homeDir });
      return sessions.length ? { ok: true, agent: { id: CLAUDE_DESKTOP_ID, name: 'Claude 桌面端', vendor: 'claude-desktop', installed: true } } : null;
    }
    const synced = (Array.isArray(SYNCED_AGENTS) ? SYNCED_AGENTS : [])
      .find((item) => item && item.id === key);
    if (synced) {
      const row = syncedRow(synced);
      if (row) return decorateSyncedRow(row, key === 'codex' ? desktopInfo() : null);
    }
    const customItem = custom.find((item) => item.id === key);
    if (customItem) return toAgent(customItem, 'custom', null, isAvailable(customItem.command));
    // 列表只留本机已装；注册表与内置条目仍可按 id 取到，供添加/启动时查配置。
    const fromRegistry = registry.find((agent) => agent.id === key);
    if (fromRegistry) return fromRegistry;
    const builtin = BUILTIN_AGENTS.find((agent) => agent.id === key);
    return builtin ? toAgent(builtin, 'builtin', null, true) : null;
  }

  function dirExists(dir) {
    if (typeof fsys.existsSync === 'function') return fsys.existsSync(dir);
    try { fsys.statSync(dir); return true; } catch { return false; }
  }

  return {
    list() {
      return { ok: true, agents: listAgents() };
    },

    get(id) {
      const agent = find(id);
      return agent ? { ok: true, agent } : null;
    },

    async refresh() {
      // 扫描的语义是「重新看一眼本机」：命令查找与 magpie 探测都重新来。
      try {
        let raw = await fetchJson(registryUrl);
        if (typeof raw === 'string') raw = JSON.parse(raw);
        if (raw && typeof raw.json === 'function') raw = await raw.json();
        if (!raw || !Array.isArray(raw.agents)) throw new Error('注册表格式无效：缺少 agents 数组');
        isAvailable.clear();
        detector.clear();
        magpie = null;
        registry = parseRegistryAgents(raw, platform, arch, isAvailable);
        const fetchedAt = new Date().toISOString();
        atomicWrite(fsys, cacheFile, { version: raw.version, fetchedAt, agents: raw.agents });
        return { ok: true, agents: listAgents(), fetchedAt };
      } catch (error) {
        return {
          ok: false,
          error: error && error.message ? String(error.message) : String(error),
          agents: listAgents(),
          cached: registry.length > 0,
        };
      }
    },

    detectLocal() {
      const detected = {};
      const all = [
        ...listAgents(),
        ...registry,
        ...BUILTIN_AGENTS.map((agent) => toAgent(agent, 'builtin', null, true)),
      ];
      const agents = new Map(all.map((agent) => [agent.id, agent]));
      for (const id of new Set([...agents.keys(), ...Object.keys(CONFIG_DIRS)])) {
        const agent = agents.get(id);
        const command = agent ? agent.command : (Object.prototype.hasOwnProperty.call(CONFIG_DIRS, id) ? id : '');
        const segments = CONFIG_DIRS[id] || [];
        const configFound = segments.length > 0 && dirExists(path.join(homeDir, ...segments));
        const hit = command ? detector.resolveCommand(command) : null;
        detected[id] = {
          commandFound: Boolean(hit),
          configFound,
          ...(hit ? { commandPath: hit.command, via: hit.via } : {}),
        };
      }
      const desktop = desktopInfo();
      detected[CODEX_DESKTOP_ID] = { commandFound: desktop.found, configFound: desktop.found };
      const cursorDesktop = cursorDesktopInfo();
      detected[CURSOR_DESKTOP_ID] = {
        commandFound: cursorDesktop.found,
        configFound: cursorDesktop.found,
      };
      const claudeSessions = discoverClaudeSessions({ fs: fsys, pathModule: path, homeDir });
      detected[CLAUDE_DESKTOP_ID] = { commandFound: claudeSessions.length > 0, configFound: claudeSessions.length > 0 };
      return { ok: true, detected };
    },

    addCustom(spec) {
      const invalid = validateCustom(spec);
      if (invalid) return { ok: false, error: invalid };
      if (BUILTIN_IDS.has(spec.id)) return { ok: false, error: `Agent id 已存在（内置）: ${spec.id}` };
      if (custom.some((item) => item.id === spec.id)) return { ok: false, error: `Agent id 已存在: ${spec.id}` };
      if (registry.some((item) => item.id === spec.id)) return { ok: false, error: `Agent id 已存在（注册表）: ${spec.id}` };
      const stored = {
        id: spec.id,
        name: spec.name,
        command: spec.command,
        args: spec.args ? [...spec.args] : [],
        ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
        ...(spec.description !== undefined ? { description: spec.description } : {}),
        ...(validVendor(spec.vendor) ? { vendor: spec.vendor } : {}),
      };
      const next = [...custom, stored];
      atomicWrite(fsys, configPath, { customs: next });
      custom = next;
      return { ok: true, agent: toAgent(stored, 'custom', null, isAvailable(stored.command)) };
    },

    removeCustom(id) {
      if (BUILTIN_IDS.has(id)) return { ok: false, error: `内置 Agent 不可删除: ${id}` };
      if (registry.some((item) => item.id === id)) return { ok: false, error: `注册表 Agent 不可删除: ${id}` };
      const next = custom.filter((item) => item.id !== id);
      if (next.length === custom.length) return { ok: false, error: `自定义 Agent 不存在: ${id}` };
      atomicWrite(fsys, configPath, { customs: next });
      custom = next;
      return { ok: true };
    },

    resolveLaunch(id) {
      if (id === 'agy' || id === 'antigravity') {
        const agent = find(id);
        if (!agent || !agent.command) return { ok: false, error: `Agent 不存在或未安装: ${id}` };
        return { ok: true, command: agent.command, args: ['acp'] };
      }
      if (id === CODEX_DESKTOP_ID) {
        const desktop = desktopInfo();
        if (!desktop.found) {
          return {
            ok: false,
            error: desktop.reason === 'unsupported-platform'
              ? 'Codex 桌面端目前只支持 macOS 和 Windows'
              : '未找到 Codex 桌面端（需要安装 ChatGPT/Codex 桌面应用）',
          };
        }
        return { ok: true, command: desktop.cliPath, args: [], vendor: 'codex-desktop' };
      }
      if (id === CURSOR_DESKTOP_ID) {
        const detected = cursorDesktopInfo();
        if (!detected.found) {
          return { ok: false, error: '未找到 Cursor / Grok Build 桌面端或本机共享服务' };
        }
        return {
          ok: true,
          command: detected.cliPath || detected.socketPath,
          args: [],
          vendor: 'cursor-desktop',
        };
      }
      if (id === CLAUDE_DESKTOP_ID) {
        if (!discoverClaudeSessions({ fs: fsys, pathModule: path, homeDir }).length) {
          return { ok: false, error: '未找到带本机收件箱套接字的 Claude 会话' };
        }
        return { ok: true, command: '', args: [], vendor: 'claude-desktop' };
      }
      const agent = find(id);
      if (!agent) return { ok: false, error: `Agent 不存在: ${String(id)}` };
      // Codex CLI 走 app-server（ACP 适配器）；桌面应用在时才有把握这条 CLI 支持 app-server。
      if (id === 'claude' && isClaudeCli(agent.command)) {
        return {
          ok: true,
          command: agent.command,
          args: [...agent.args],
          vendor: 'claude-code',
        };
      }
      if (id === 'codex') {
        const desktop = desktopInfo();
        if (isCodexCli(agent.command) || (!agent.command && desktop.found)) {
          return {
            ok: true,
            command: agent.command || desktop.cliPath,
            args: [...agent.args],
            vendor: 'codex-cli',
          };
        }
      }
      return {
        ok: true,
        command: agent.command,
        args: [...agent.args],
        ...(agent.cwd !== undefined ? { cwd: agent.cwd } : {}),
        ...(validVendor(agent.vendor) ? { vendor: agent.vendor } : {}),
      };
    },
  };
}

module.exports = { createAgentCatalog, BUILTIN_AGENTS, DEFAULT_REGISTRY_URL };
