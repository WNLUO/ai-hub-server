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
// 2026-12-26：ACP 注册表条目并入列表可见面；修它读真实 binary 平台表和能力分类；
// 只有真的能按 ACP 启动的本机命令才进列表，Claude 桌面端不再被同步清单的同名条目顶掉。
// 2026-12-26：注册表分发条目一律标 installed=false；npx/uvx 在 PATH 只说明可按需下载，不代表本机装了这个 Agent。
// 2026-12-28：Windows 版 Codex 桌面端在激活前准备好可运行的内置 CLI 副本；版本探测统一走
// windows-shell 包装，`.cmd` 启动器也能读到版本。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { detectCodexDesktop, prepareCodexDesktopCli } = require('./codex-desktop-install.js');
const { detectCursorDesktop } = require('./vendor-adapters/cursor-desktop-install.js');
const { discoverClaudeSessions } = require('./vendor-adapters/claude-desktop.js');
const { createAgentDetector, DETECTION_COMMANDS } = require('./agent-detection.js');
const { wrapShellCommand } = require('./windows-shell.js');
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

// 同步清单里只有这些本机命令能直接按 ACP 启动（参数取自 ACP 官方注册表的当前条目）。
// 清单里其余程序只是「本机装了」，不代表它是 ACP Agent：不能把它们当 Agent 展示并拉起。
// 命令名与产品名对不上的已在检测表里统一，这里是它们各自的 ACP 启动参数。
const SYNCED_ACP_ARGS = Object.freeze({
  agy: Object.freeze(['acp']),
  antigravity: Object.freeze(['acp']),
  gemini: Object.freeze(['--acp']),
  cline: Object.freeze(['--acp']),
  goose: Object.freeze(['acp']),
  cursor: Object.freeze(['acp']),
  devin: Object.freeze(['acp']),
  kimi: Object.freeze(['acp']),
  'minimax-code': Object.freeze(['acp']),
  opencode: Object.freeze(['acp']),
  qwen: Object.freeze(['--acp', '--experimental-skills']),
  qodercli: Object.freeze(['--acp']),
  qodercncli: Object.freeze(['--acp']),
  copilot: Object.freeze(['--acp']),
  grokbuildcli: Object.freeze(['agent', 'stdio']),
  droid: Object.freeze(['exec', '--output-format', 'acp-daemon']),
  codebuddy: Object.freeze(['--acp']),
  muse: Object.freeze(['acp']),
  mistralvibe: Object.freeze([]),
});
const SYNCED_IDS = new Set((Array.isArray(SYNCED_AGENTS) ? SYNCED_AGENTS : [])
  .map((item) => item && item.id)
  .filter((id) => typeof id === 'string' && id));

// 注册表里的产品 id 与 magpie 同步清单不完全同名；本机已经识别到同产品时不再把注册表那条
// 当作第二只 Agent 列出来（产品重复比「列表少一条」更难判断）。
const REGISTRY_ALIASES = Object.freeze({
  'antigravity-acp': ['agy', 'antigravity'],
  'claude-acp': ['claude'],
  'codebuddy-code': ['codebuddy'],
  'codex-acp': ['codex'],
  'factory-droid': ['droid'],
  'github-copilot-cli': ['copilot'],
  'grok-build': ['grokbuildcli'],
  'kimi-code': ['kimi'],
  'mistral-vibe': ['mistralvibe'],
  'muse-code': ['muse'],
  'opencode-v2': ['opencode', 'opencode2'],
  'qoder': ['qodercli', 'qodercncli'],
  'qwen-code': ['qwen'],
});

// 注册表只给 id/name，不带 magpie 那套图标名；这里把能对上本仓图标资产的补上。
const REGISTRY_ICONS = Object.freeze({
  'antigravity-acp': 'antigravity-color',
  'claude-acp': 'claude-color',
  cline: 'cline',
  'codebuddy-code': 'codebuddy-color',
  'codex-acp': 'codex-color',
  cursor: 'cursor',
  devin: 'devin',
  dimcode: 'dim-color',
  'factory-droid': 'factory',
  gemini: 'geminicli-color',
  'github-copilot-cli': 'githubcopilot',
  goose: 'goose',
  'grok-build': 'grok',
  kimi: 'kimi',
  'kimi-code': 'kimi',
  'minimax-code': 'minimax-color',
  opencode: 'opencode',
  'opencode-v2': 'opencode',
  qoder: 'qoder',
  'qwen-code': 'qwen-color',
});

/** Windows 上 npm 全局安装常落 .cmd / .bat 启动器，识别产品时不能只看裸名。 */
function commandBase(command) {
  const name = String(command || '').split(/[\\/]/).pop().toLowerCase();
  return name.replace(/\.(?:exe|cmd|bat)$/i, '');
}

/** 本机 codex 命令本身（不是 uvx codex-acp 那类第三方桥）才走 Codex CLI 适配器。 */
function isCodexCli(command) {
  return commandBase(command) === 'codex';
}

/** 本机 claude 命令走 Claude Code 适配器；别家的同名命令不猜。 */
function isClaudeCli(command) {
  return commandBase(command) === 'claude';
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

const REGISTRY_FETCH_TIMEOUT_MS = 15000;
const REGISTRY_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const REGISTRY_MAX_REDIRECTS = 5;

/** 取 ACP 注册表：限时、限大小、跟重定向；失败的文案不带 URL 上的查询参数。 */
function defaultFetchJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : REGISTRY_FETCH_TIMEOUT_MS;
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? Math.floor(opts.maxBytes)
    : REGISTRY_FETCH_MAX_BYTES;
  const maxRedirects = Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0
    ? opts.maxRedirects
    : REGISTRY_MAX_REDIRECTS;

  return new Promise((resolve, reject) => {
    let settled = false;
    function finish(error, value) {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    }

    function request(target, redirects) {
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        finish(new Error('注册表 URL 无效'));
        return;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        finish(new Error('注册表只支持 HTTP(S)'));
        return;
      }
      const transport = parsed.protocol === 'http:' ? require('node:http') : require('node:https');
      let req;
      try {
        req = transport.get(parsed, { headers: { accept: 'application/json' } }, (res) => {
          const status = Number(res.statusCode) || 0;
          if (status >= 300 && status < 400 && res.headers && res.headers.location) {
            res.resume();
            if (redirects >= maxRedirects) {
              finish(new Error('注册表重定向次数过多'));
              return;
            }
            let next;
            try {
              next = new URL(String(res.headers.location), parsed).toString();
            } catch {
              finish(new Error('注册表重定向地址无效'));
              return;
            }
            request(next, redirects + 1);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            finish(new Error(`注册表请求失败: HTTP ${status}`));
            return;
          }
          let body = '';
          let bytes = 0;
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (settled) return;
            bytes += Buffer.byteLength(String(chunk), 'utf8');
            if (bytes > maxBytes) {
              finish(new Error(`注册表响应过大（超过 ${maxBytes} 字节）`));
              res.destroy();
              return;
            }
            body += chunk;
          });
          res.on('end', () => {
            if (settled) return;
            try {
              finish(null, JSON.parse(body));
            } catch {
              finish(new Error('注册表响应不是合法 JSON'));
            }
          });
          res.on('error', (error) => finish(error));
          res.on('aborted', () => finish(new Error('注册表响应中断')));
        });
      } catch (error) {
        finish(error);
        return;
      }
      const timer = setTimeout(() => {
        finish(new Error(`注册表请求超时（${timeoutMs}ms）`));
        try { req.destroy(); } catch { /* 请求可能已经结束 */ }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      req.on('error', (error) => {
        clearTimeout(timer);
        finish(error);
      });
      req.on('close', () => clearTimeout(timer));
    }

    request(url, 0);
  });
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
    // 官方注册表把平台直接铺在 distribution.binary 下面（darwin-aarch64: {...}）；
    // 旧测试假体和早期写法多包一层 platform。两种都认，避免把真实 binary 条目全丢掉。
    const platforms = body.platform && typeof body.platform === 'object' && !Array.isArray(body.platform)
      ? body.platform
      : (body && typeof body === 'object' && !Array.isArray(body) ? body : null);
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

function parseRegistryAgents(data, platform, arch) {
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
      installed: false,
      distribution: parsed.descriptor,
      ...(REGISTRY_ICONS[id] ? { icon: REGISTRY_ICONS[id] } : {}),
      ...(text(item.version) ? { version: text(item.version) } : {}),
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
  detectDesktop = detectCodexDesktop,
  execFileSync: runFileSync = execFileSync,
} = {}) {
  if (!text(configPath)) throw new Error('configPath 不能为空');
  const dataDir = path.dirname(configPath);
  const detector = createAgentDetector({ fs: fsys, pathEnv, platform, homeDir, env });
  // 可用性判断和启动解析走同一张探测表（PATH + 常见安装目录），免得「列表里装了、启动时找不到」。
  const isAvailable = (command) => Boolean(detector.resolveCommand(command));
  isAvailable.clear = () => detector.clear();
  const versions = new Map();
  const VERSION_CACHE_TTL_MS = 5 * 60 * 1000;
  /** 跑一次命令取版本号；拿不到就返回空串，前端会显示「未知」。 */
  function versionOf(command) {
    const key = String(command || '');
    if (!key) return '';
    const cached = versions.get(key);
    if (cached && Date.now() - cached.at < VERSION_CACHE_TTL_MS) return cached.version;
    let version = '';
    for (const flag of ['--version', '-v']) {
      try {
        const wrapped = wrapShellCommand(key, [flag], { platform, env });
        const out = runFileSync(wrapped ? wrapped.command : key, wrapped ? wrapped.args : [flag], {
          timeout: 2000,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          ...(wrapped ? { windowsVerbatimArguments: true } : {}),
        });
        const match = /(\d+\.\d+(?:[\w.+-]*))/.exec(String(out));
        if (match) { version = match[1]; break; }
      } catch {
        // 命令没有这个参数或跑不起来，换下一个。
      }
    }
    versions.set(key, { version, at: Date.now() });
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
  let registry = parseRegistryAgents(cached, platform, arch);

  function listAgents() {
    const agents = [];
    const seen = new Set();
    const seenCommands = new Set();
    // 内置 mock 只留给协议层测试，不进列表：它不是本机装的 Agent。
    const desktop = desktopInfo();
    for (const item of Array.isArray(SYNCED_AGENTS) ? SYNCED_AGENTS : []) {
      const row = syncedRow(item);
      if (!row || seen.has(row.id)) continue;
      const decorated = decorateSyncedRow(row);
      if (!isSyncedAcp(decorated)) continue;
      // 同一可执行文件（如 agy 与 antigravity）只保留先出现的那条；被并掉的行仍然记入 seen，
      // 这样注册表里的同产品条目也会跟着跳过。
      const commandKey = text(decorated.command).toLowerCase();
      if (commandKey && seenCommands.has(commandKey)) {
        seen.add(row.id);
        continue;
      }
      if (commandKey) seenCommands.add(commandKey);
      if (!decorated.version) decorated.version = versionOf(decorated.command);
      seen.add(row.id);
      agents.push(decorated);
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
    const claudeSessions = discoverClaudeSessions({ fs: fsys, pathModule: path, homeDir });
    if (claudeSessions.length && !seen.has(CLAUDE_DESKTOP_ID)) {
      seen.add(CLAUDE_DESKTOP_ID);
      agents.push(claudeDesktopRow(claudeSessions));
    }
    for (const item of custom) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      agents.push(toAgent(item, 'custom', null, isAvailable(item.command)));
    }
    // 注册表条目不论本机装没装都列出来（installed 如实为 false），用户才能看到可接入的 Agent。
    for (const item of registry) {
      if (!item || seen.has(item.id) || BUILTIN_IDS.has(item.id)) continue;
      const aliases = REGISTRY_ALIASES[item.id];
      if (Array.isArray(aliases) && aliases.some((alias) => seen.has(alias))) continue;
      if (aliases) for (const alias of aliases) seen.add(alias);
      seen.add(item.id);
      agents.push(cloneAgent(item));
    }
    return agents;
  }

  /**
   * 清单里的一条：先按探测表找命令（命令名与产品名不一致的靠表）。没找到可执行命令
   * 就不算装了——只有应用名对得上却起不来的条目，以前会让界面显示「已安装」然后配对失败。
   */
  function syncedRow(item) {
    if (!item || !ID_PATTERN.test(text(item.id))) return null;
    // Claude 桌面端由内置条目负责（有真实适配器）；同步清单里的同名行没有可执行命令。
    if (item.id === CLAUDE_DESKTOP_ID) return null;
    const hit = detector.probe(item.id, [item.bin, item.id].filter(Boolean));
    if (!hit.installed || !hit.command) return null;
    if (item.id === 'magpie') return null;
    return {
      id: item.id,
      name: text(item.name) || item.id,
      source: 'installed',
      command: hit.command,
      args: [],
      description: '',
      installed: true,
      version: '',
      distribution: null,
      ...(text(item.icon) ? { icon: text(item.icon) } : {}),
    };
  }

  /** Claude / Codex 按适配器标记；能按 ACP 启动的补参数；其余没有适配器的会被 list 挡掉。 */
  function decorateSyncedRow(row) {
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
      if (isCodexCli(row.command) && !row.vendor) {
        row.vendor = 'codex-cli';
        row.description = 'Codex CLI（独立会话，不接管桌面窗口）';
      }
      return row;
    }
    if (Object.prototype.hasOwnProperty.call(SYNCED_ACP_ARGS, row.id)) {
      row.args = [...SYNCED_ACP_ARGS[row.id]];
      if (!row.description) row.description = 'ACP Agent（本机 CLI，独立会话）';
    }
    return row;
  }

  /** 同步清单里的程序，只有带厂商适配器或明确 ACP 启动参数的那几条才是可启动的 Agent。 */
  function isSyncedAcp(row) {
    return Boolean(row && row.vendor) || Boolean(row && Object.prototype.hasOwnProperty.call(SYNCED_ACP_ARGS, row.id));
  }

  function claudeDesktopRow(sessions) {
    const count = Array.isArray(sessions) ? sessions.length : 0;
    return {
      id: CLAUDE_DESKTOP_ID,
      name: 'Claude 桌面端',
      source: 'builtin',
      // 适配器不 spawn 这个命令；给启动校验一个本机必有的可执行文件，免得空 command 被挡。
      command: process.execPath,
      args: [],
      description: count > 0
        ? `Claude 桌面端 / Claude Code 本机共享会话（${count} 个在线会话，跨会话消息投递）`
        : 'Claude 桌面端 / Claude Code 本机共享会话（等 Claude 会话启动后可见）',
      vendor: 'claude-desktop',
      installed: true,
      version: '',
      distribution: null,
      icon: 'claudecode-color',
    };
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
    const grok = detected.product === 'grok';
    return {
      id: CURSOR_DESKTOP_ID,
      name: grok ? 'Grok Build 桌面端' : 'Cursor 桌面端',
      source: 'builtin',
      command: detected.cliPath,
      args: [],
      description: grok
        ? 'Grok Build 桌面端（共享本机 agent-host 守护进程；会话与桌面窗口共用）。'
        : 'Cursor 桌面端（共享本机 agent-host 守护进程；会话与桌面窗口共用）。',
      vendor: 'cursor-desktop',
      installed: true,
      // 列在列表里只说明装了；共享服务没起来时配对会在适配器里失败，前端据此禁用按钮。
      running: Boolean(detected.socketPath),
      version: detected.cliPath ? versionOf(detected.cliPath) : '',
      distribution: null,
      icon: grok ? 'grok' : 'cursor',
    };
  }

  function desktopInfo() {
    return detectDesktop({
      platform,
      env: { ...env, HOME: env.HOME || homeDir },
      fs: fsys,
      pathModule: path,
      homeDir,
      dataDir,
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
      return sessions.length ? claudeDesktopRow(sessions) : null;
    }
    const synced = (Array.isArray(SYNCED_AGENTS) ? SYNCED_AGENTS : [])
      .find((item) => item && item.id === key);
    if (synced) {
      const row = syncedRow(synced);
      if (row) {
        const decorated = decorateSyncedRow(row);
        if (isSyncedAcp(decorated)) {
          if (!decorated.version) decorated.version = versionOf(decorated.command);
          return decorated;
        }
      }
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
      // 扫描的语义是「重新看一眼本机」：先清命令与版本缓存，注册表抓不到也不能挡住本机重扫。
      isAvailable.clear();
      detector.clear();
      versions.clear();
      try {
        let raw = await fetchJson(registryUrl);
        if (typeof raw === 'string') raw = JSON.parse(raw);
        if (raw && typeof raw.json === 'function') raw = await raw.json();
        if (!raw || !Array.isArray(raw.agents)) throw new Error('注册表格式无效：缺少 agents 数组');
        registry = parseRegistryAgents(raw, platform, arch);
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
      // 本机已装的行优先；同 id 的注册表条目不能覆盖真实探测到的命令。
      const agents = new Map();
      for (const agent of listAgents()) agents.set(agent.id, agent);
      for (const agent of [...registry, ...BUILTIN_AGENTS.map((item) => toAgent(item, 'builtin', null, true))]) {
        if (!agents.has(agent.id)) agents.set(agent.id, agent);
      }
      for (const id of new Set([...agents.keys(), ...Object.keys(CONFIG_DIRS)])) {
        const agent = agents.get(id);
        const command = agent ? agent.command : (Object.prototype.hasOwnProperty.call(CONFIG_DIRS, id) ? id : '');
        const segments = CONFIG_DIRS[id] || [];
        const configFound = segments.length > 0 && dirExists(path.join(homeDir, ...segments));
        let hit = command ? detector.resolveCommand(command) : null;
        // 产品 id 与命令名对不上的（antigravity → agy）即使没有列表行，也按探测表认一次。
        if (!hit && Object.prototype.hasOwnProperty.call(DETECTION_COMMANDS, id)) {
          const probed = detector.probe(id, []);
          if (probed.installed) hit = { command: probed.command, via: probed.via };
        }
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
      if (SYNCED_IDS.has(spec.id)) return { ok: false, error: `Agent id 已存在（本机清单）: ${spec.id}` };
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
        const prepared = prepareCodexDesktopCli(desktop, { fs: fsys, pathModule: path });
        if (!prepared.ok) return { ok: false, error: prepared.error };
        return { ok: true, command: prepared.cliPath, args: [], vendor: 'codex-desktop' };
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
        return { ok: true, command: process.execPath, args: [], vendor: 'claude-desktop' };
      }
      const agent = find(id);
      if (!agent) {
        const rawSynced = (Array.isArray(SYNCED_AGENTS) ? SYNCED_AGENTS : [])
          .find((item) => item && item.id === id);
        const hit = rawSynced
          ? detector.probe(rawSynced.id, [rawSynced.bin, rawSynced.id].filter(Boolean))
          : null;
        if (hit && hit.installed) {
          return { ok: false, error: `${rawSynced.name || id} 已安装，但还没有接入 ACP 适配器` };
        }
        return { ok: false, error: `Agent 不存在: ${String(id)}` };
      }
      const resolved = detector.resolveCommand(agent.command);
      // 探测器的常见安装目录（Homebrew / ~/.local/bin 等）不在 GUI 的 PATH 里时，启动要用绝对路径。
      const command = resolved && resolved.via === 'install-dir' ? resolved.command : agent.command;
      // Codex CLI 走 app-server（ACP 适配器）；桌面应用在时才有把握这条 CLI 支持 app-server。
      if (id === 'claude' && isClaudeCli(command)) {
        return {
          ok: true,
          command,
          args: [...agent.args],
          vendor: 'claude-code',
        };
      }
      if (id === 'codex') {
        const desktop = desktopInfo();
        if (isCodexCli(command) || (!command && desktop.found)) {
          return {
            ok: true,
            command: command || desktop.cliPath,
            args: [...agent.args],
            vendor: 'codex-cli',
          };
        }
      }
      return {
        ok: true,
        command,
        args: [...agent.args],
        ...(agent.cwd !== undefined ? { cwd: agent.cwd } : {}),
        ...(validVendor(agent.vendor) ? { vendor: agent.vendor } : {}),
      };
    },
  };
}

module.exports = { createAgentCatalog, BUILTIN_AGENTS, DEFAULT_REGISTRY_URL, defaultFetchJson };
