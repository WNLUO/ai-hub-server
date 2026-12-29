'use strict';

// 2026-12-30：核心服务自动更新常开、不设开关：忽略 auto-update.json 的 service:false 与
// /api/update/auto 的 enabled，只保留检查间隔配置。
// 2026-12-28：桌面核心首查前先拉签名线路清单，国内 GitHub 不通时也能从镜像取 core.json；
// 静态 HTML 禁缓存，换代刷新窗口不会读到旧界面。
// 2026-12-28：退出时 dispose 插件宿主，收掉 sidecar / tailcat / cloudflared 子进程，避免孤儿。
// 2026-12-27：把当前激活的 Agent 身份供给手机心跳（只透传 id/名称/vendor，不暴露启动参数）。
// 2026-12-12：核心服务有两种形态：--supervisor 是一机多设备的总控，普通启动是一个
// 设备槽位；设备槽位开手机路由的局域网入口，总控只管本机设备与 Agent 清单。
// 2026-12-13：控制口按来源收口——写接口拦跨源页面、CORS 不再通配；Agent 激活经启动前
// 校验；配置面补工作区/插件/模型/待审批/总控线路只读接口和包回滚，总控放宽 404。
// 2026-12-13：本机 Claude Code 会话只读发现并入 /api/sessions，默认开启且只给元数据；
// 手机路径判定与设备口 deviceOnly 清单保持原样。
// 2026-12-16：退出时主动断开长连接并限时收口，同一数据目录只允许一个实例。
// 2026-12-13：Agent 列表补 version / connectedToApp，接入状态只按配对与设备槽位真值投影。
// 2026-12-23：无头服务器（systemd）的服务自动更新先换 versioned core/resources 软链，再换插件包。
// 2026-12-18：加插件宿主开关（DSH_DESKTOP_PLUGIN_HOST=1），把移动端插件整包装进来，
// 网络层与控制面由插件自己装配，桌面端只做 HTTP 进出与本机来源判定。
// 2026-12-23：桌面端只用自己的独立实例，不检测或借用用户本机 DSH。
// 2026-12-23：网关接通目录浏览门面，ACP 客户端 rootsProvider 接已登记工作区根。
// 2026-12-24：只有桌面外壳拉起的核心才关掉插件自带自动更新；无头独立部署放行，
// 否则只发插件版时核心清单没动，插件永远到不了新版本。
// 2026-12-24：手机侧应用更新页由分代适配层装配，给它投一份只含换代方法的插件运行时门面。
// 2026-12-24：槽位启动不替用户自动拉起普通 Agent；改用设备提示给一颗「启动」按钮。
// 2026-12-24：桌面端插件宿主启动即保证远程控制与局域网开启，配对不再要求用户先手动翻开关。
// 2026-12-24：加 Cursor / Grok Build 桌面端共享守护进程适配器，随槽位只起共享后端。
// 2026-12-24：加 Claude 桌面端本机跨会话消息适配器。
// 2026-12-25：桌面外壳改用完整核心包静默换代（core-update），外壳不再自更新或重启。
// 2026-12-26：补桌面端登录自启读写接口，/api/health 的 pairing 改读 pairingManager 真读数。
// 2026-12-26：总控槽位看门狗优先盯 SUPERVISOR_PID；插件宿主的非移动写也过 Origin/令牌闸。
// 2026-12-26：Windows .cmd/.bat 由厂商适配器或通用 ACP 经 cmd.exe 包装，启动校验不再一律拒绝。
// 2026-12-27：加 Codex 桌面端「手动打开时自动接上」开关的读写接口；默认关，只在设备模式生效。
// 2026-12-27：记住上次选的 Agent，设备模式重启自动连回来（桌面端只连共享服务、不碰窗口）；补 /api/agent/status 给界面读连接状态。
// 2026-12-27：/api/workspaces 读取前先按 Codex 项目清单对齐，桌面面板与手机看到同一份工作区。
// 2026-12-28：新增本机手动释放 Codex 会话占用的接口，只供桌面控制台用，不开放给手机侧。
// 2026-12-29：更新检查首查提前并去掉重复触发；检查阶段/耗时可见，手动检查复用在跑的那轮。

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AcpClient } = require('./acp-client.js');
const { GenerationManager } = require('./generation-manager.js');
const { resolvePackageDir } = require('./package-loader.js');
const { createHistoryStore } = require('./history-store.js');
const { createWorkspaceRegistry } = require('./desktop-workspace-registry.js');
const { createProjectSync } = require('./desktop-project-sync.js');
const { createModelCatalog } = require('./desktop-model-catalog.js');
const { createDesktopImageStore } = require('./desktop-image-store.js');
const { wrapShellCommand } = require('./windows-shell.js');
const { createPluginInventory, createGatewayShim } = require('./desktop-plugin-inventory.js');
const { createHostCapabilities } = require('./host-capabilities.js');
const { createAgentCatalog } = require('./agent-catalog.js');
const {
  createPackageManager,
  chooseStartupPackage,
  GITHUB_MIRROR_PREFIXES,
  targetKey,
} = require('./package-manager.js');
const { createUpgradeDispatcher } = require('./upgrade-dispatcher.js');
const { createPackageLink } = require('./package-generation-link.js');
const { createHeadlessCoreUpdater } = require('./headless-update.js');
const { createCoreUpdater } = require('./core-update.js');
const { createHostUpgradeServices } = require('./host-upgrade-services.js');
const { createAgentLauncher } = require('./agent-launcher.js');
const { createDiagnostics } = require('./diagnostics.js');
const { createAutostart } = require('./autostart.js');
const { createCodexDesktopPrefs } = require('./codex-desktop-prefs.js');
const { createAgentChoice } = require('./agent-choice.js');
const { createClaudeCodeAdapter } = require('./vendor-adapters/claude-code.js');
const { createCodexDesktopAdapter } = require('./vendor-adapters/codex-desktop.js');
const { createCursorDesktopAdapter } = require('./vendor-adapters/cursor-desktop.js');
const { createClaudeDesktopAdapter } = require('./vendor-adapters/claude-desktop.js');
const { createClaudeSessionHistory } = require('./claude-session-history.js');
const { createInteractionBroker } = require('./interaction-broker.js');
const { createPluginHost } = require('./plugin-host.js');
const { createHostNoticeService } = require('./host-notice.js');
const { fetchDesktopLines, cachedLineBases } = require('./desktop-lines.js');

const HOST = '127.0.0.1';
const PORT = Number(process.env.DSH_DESKTOP_PORT || 37811);
const DIST = path.resolve(__dirname, '..', '..', 'dist');
const DEFAULT_ADAPTER = path.resolve(__dirname, 'dsh-generation.js');
const CONTROL_COOKIE = 'dsh_control';
const CONTROL_TOKEN_HEADER = 'x-dsh-control-token';
const CONTROL_TOKEN_FILE = 'control-token';
// 合法调用方：Tauri 外壳（生产打包资源 / 开发 Vite）、直连本机静态界面、同一台机的脚本。
// 页面 Origin 由浏览器给出、脚本无法伪造，所以按这张表放行即可挡住任意网页的跨源写。
const CONTROL_ORIGINS = new Set([
  'http://tauri.localhost',
  'tauri://localhost',
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'http://127.0.0.1:37811',
  'http://localhost:37811',
]);

function allowedControlOrigin(req) {
  const origin = String((req && req.headers && req.headers.origin) || '');
  if (!origin) return null;
  if (CONTROL_ORIGINS.has(origin)) return origin;
  if (origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`) return origin;
  return null;
}

function applyCors(req, res) {
  const origin = allowedControlOrigin(req);
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', `content-type, ${CONTROL_TOKEN_HEADER}`);
  if (origin) res.setHeader('access-control-allow-origin', origin);
}

function tokenFromRequest(req) {
  const headers = (req && req.headers) || {};
  const direct = String(headers[CONTROL_TOKEN_HEADER] || '');
  if (direct) return direct;
  for (const pair of String(headers.cookie || '').split(';')) {
    const index = pair.indexOf('=');
    if (index < 0) continue;
    if (pair.slice(0, index).trim() === CONTROL_COOKIE) return pair.slice(index + 1).trim();
  }
  return '';
}

function sameToken(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** 手机审批按钮的两种结论 → ACP 选项 id；按 kind 认，认不出就不猜。 */
function optionIdForOutcome(options, outcome) {
  const rows = Array.isArray(options) ? options : [];
  const kind = outcome === 'allowed-once' ? 'allow' : outcome === 'rejected' ? 'reject' : '';
  if (!kind) return '';
  const pick = (option) => {
    const id = String((option && (option.optionId ?? option.id)) || '');
    return id ? id : '';
  };
  const byKind = rows.find((option) => String((option && (option.kind || option.type)) || '').toLowerCase().startsWith(kind));
  if (byKind) return pick(byKind);
  const byId = rows.find((option) => String((option && (option.optionId ?? option.id)) || '').toLowerCase().includes(kind));
  return byId ? pick(byId) : '';
}

/** 手机路径由局域网桥转进来，走插件自己的鉴权；控制口令牌不套到这些路径上。 */
function isMobilePath(pathname) {
  return pathname === '/__lan_pair' || pathname === '/api/mobile/v1'
    || pathname.startsWith('/api/mobile/v1/');
}

/**
 * 非 ACP 厂商 CLI 的进程工厂。只有 Agent 显式标了 vendor 才替换默认 spawn；
 * 按命令名猜会把用户自定义命令误判成厂商 CLI，所以绝不隐式推断。
 * 返回的 createProcess 交给 AcpClient.connect，让厂商输出归一到同一条 JSON-RPC 链路。
 */
function vendorProcessOf(spec, onAdapter, options = {}) {
  const vendor = spec && spec.vendor;
  // 换 Agent 时一律先清掉上一家（尤其切到同族但走独立路径的 codex-cli），
  // 只有 Codex 桌面端真正连上时才重新登记自己的提示适配器。
  if (typeof onAdapter === 'function') onAdapter(null);
  if (!vendor) return null;
  if (vendor === 'claude-code') {
    return ({ command, args, cwd, env }) => createClaudeCodeAdapter({
      command,
      args,
      cwd,
      env,
    });
  }
  if (vendor === 'codex-desktop') {
    return ({ command, args, cwd, env }) => {
      const adapter = createCodexDesktopAdapter({
        command,
        args,
        cwd,
        env,
        ...(options.autoReconnect ? { autoReconnect: options.autoReconnect } : {}),
      });
      // 适配器要知道自己那一代是不是当前这一代：设备提示只认最近连上的那个适配器。
      if (typeof onAdapter === 'function') onAdapter(adapter);
      return adapter;
    };
  }
  // Codex CLI：同一套 app-server 协议，但起独立会话，不重启也不接管桌面窗口。
  if (vendor === 'codex-cli') {
    return ({ command, args, cwd, env }) => createCodexDesktopAdapter({
      command,
      args,
      cwd,
      env,
      standalone: true,
    });
  }
  if (vendor === 'cursor-desktop') {
    return ({ command, args, cwd, env }) => createCursorDesktopAdapter({ command, args, cwd, env });
  }
  if (vendor === 'claude-desktop') {
    return () => createClaudeDesktopAdapter();
  }
  return null;
}

/**
 * 激活前校验照搬总控加设备的写法：目录只负责拼出命令行，能不能起由 launcher 的
 * accessSync 说了算。未装的 binary / 路径里没有的可执行文件在 connect 之前就返回错误。
 */
function resolveActivation({ launcher, catalog, id, platform = process.platform }) {
  const found = catalog && typeof catalog.resolveLaunch === 'function'
    ? catalog.resolveLaunch(id)
    : { ok: false, error: 'backend-unavailable' };
  if (!found.ok) return found;
  if (!launcher || typeof launcher.resolve !== 'function') return found;
  const detail = catalog && typeof catalog.get === 'function' ? catalog.get(id) : null;
  const spec = {
    command: found.command,
    args: found.args,
    ...(found.cwd !== undefined ? { cwd: found.cwd } : {}),
    ...(detail && detail.agent && detail.agent.distribution ? { distribution: detail.agent.distribution } : {}),
  };
  // 厂商适配器（Claude Code / Codex CLI）自己包 cmd.exe；通用 ACP 在这里包好后交给客户端。
  const resolved = launcher.resolve(spec, { allowShellScript: true });
  if (!resolved.ok) return resolved;
  const launch = resolved.launch;
  const wrapped = found.vendor ? null : wrapShellCommand(launch.command, launch.args, { platform, env: process.env });
  const isMock = launch.command === 'node' && Array.isArray(launch.args)
    && launch.args.includes('core/src/mock-agent.js');
  return {
    ok: true,
    command: wrapped ? wrapped.command : launch.command,
    args: wrapped ? wrapped.args : launch.args,
    cwd: launch.cwd || (isMock ? path.resolve(__dirname, '..', '..') : undefined),
    ...(wrapped ? { windowsVerbatimArguments: true } : {}),
    ...(found.vendor ? { vendor: found.vendor } : {}),
  };
}

function dataHome() {
  return process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop');
}

/** 外壳的更新渠道：桌面端自己取清单，切换渠道不用换安装包。 */
const UPDATE_REPO = 'WNLUO/ai-hub-server';
const UPDATE_TAGS = { stable: 'desktop-latest', beta: 'desktop-beta' };

function readUpdateChannel() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataHome(), 'update-channel.json'), 'utf8'));
    return data && data.channel === 'beta' ? 'beta' : 'stable';
  } catch {
    return 'stable';
  }
}

function writeUpdateChannel(channel) {
  fs.mkdirSync(dataHome(), { recursive: true });
  fs.writeFileSync(path.join(dataHome(), 'update-channel.json'), `${JSON.stringify({ channel }, null, 2)}\n`, 'utf8');
}

/** 核心服务跟着桌面端的更新渠道走：同一发布仓、同一个固定 tag 下的 core.json。 */
function coreManifestUrl() {
  const tag = UPDATE_TAGS[readUpdateChannel()] || UPDATE_TAGS.stable;
  return `https://github.com/${UPDATE_REPO}/releases/download/${tag}/core.json`;
}
/** 核心清单也按签名线路清单多源回退；先拉签名线路，国内用户在 GitHub 不通时也能取到 core.json。 */
async function coreManifestUrls() {
  await fetchDesktopLines().catch(() => null);
  return [coreManifestUrl(), ...cachedLineBases().server.map((base) => `${base}/core.json`)];
}

/**
 * 桌面端自己管核心更新（只认桌面发布源）。插件自身还带着一套面向 DSH 插件市场的
 * 自动更新，在桌面端里必须关掉，否则它照样会去市场/npm 查新版并尝试装包。
 * 开关文件由插件按 DSH_HOME 读取；桌面端启动时已经把 DSH_HOME 固定到自己的数据目录。
 */
function disablePluginSelfUpdate() {
  try {
    const file = path.join(dataHome(), 'storages', 'mobile-plugin', 'auto-update.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ enabled: false }, null, 2)}\n`, 'utf8');
  } catch (error) {
    process.stderr.write(`关闭插件自带自动更新失败: ${error.message}\n`);
  }
}

/** 桌面外壳拉起核心时会带上父进程号；无头 systemd 直启没有，整包换代归插件自己。 */
function shouldDisablePluginSelfUpdate(env = process.env) {
  return Number(env.DSH_DESKTOP_PARENT_PID || 0) > 0;
}

/**
 * 槽位进程可能继承桌面外壳的 PARENT_PID，但它实际挂在总控下面；有 SUPERVISOR_PID
 * 时看门狗只认总控，否则总控被强杀后槽位还会盯着仍然活着的外壳，变成孤儿。
 */
function watchdogPidOf(env = process.env) {
  return Number(env.DSH_DESKTOP_SUPERVISOR_PID || env.DSH_DESKTOP_PARENT_PID || 0);
}

/**
 * App 的应用更新页走 dsh-generation 的 ctx.get('dshMobilePluginRuntime')，而真正能换代的
 * 运行时住在插件宿主的 Cordis 上下文里。只放行 status / apply / setAutoUpdate / deferUpdate
 * 这几个换代方法；扩展注册等能力仍不放行，宿主 capabilities 白名单也不动。
 */
function createMobileUpdateRuntime(getRuntime) {
  const live = () => {
    try { return typeof getRuntime === 'function' ? getRuntime() || null : null; } catch { return null; }
  };
  return {
    status: () => {
      const runtime = live();
      return runtime && typeof runtime.status === 'function'
        ? runtime.status()
        : { version: null, installedVersion: null, source: null, autoUpdate: false, lastApply: null, shellChanged: false };
    },
    apply: options => {
      const runtime = live();
      return runtime && typeof runtime.apply === 'function'
        ? runtime.apply(options)
        : Promise.resolve({ installed: false, skipped: true, failure: { code: 'plugin_update_unavailable', message: '插件宿主还没起来' } });
    },
    setAutoUpdate: enabled => {
      const runtime = live();
      return typeof runtime?.setAutoUpdate === 'function' ? runtime.setAutoUpdate(enabled) : false;
    },
    deferUpdate: minutes => {
      const runtime = live();
      return typeof runtime?.deferUpdate === 'function' ? runtime.deferUpdate(minutes) : null;
    },
    consentStatus: () => {
      const runtime = live();
      return typeof runtime?.consentStatus === 'function' ? runtime.consentStatus() : null;
    },
  };
}

/**
 * 外壳更新清单由本机服务代取：Tauri 的更新端点写死在本机（见 tauri.conf.json），
 * 渠道是运行时设置，所以清单按当前渠道去公开发布仓取，缓存一分钟。
 */
function githubCandidates(url) {
  const text = String(url || '');
  const list = [text];
  if (/^https:\/\/github\.com\//.test(text)) {
    for (const prefix of GITHUB_MIRROR_PREFIXES) {
      list.push(prefix.replace(/\/+$/, '') + '/' + text);
    }
  }
  return [...new Set(list)];
}

const UPDATE_PROBE_BYTES = 256 * 1024;
const UPDATE_PROBE_TIMEOUT_MS = 8_000;

/** 实测一小段下载速度：只探 1 字节会把用户留在能连通但很慢的那条线上。 */
async function probeUpdateUrl(url) {
  try {
    const started = Date.now();
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { Range: `bytes=0-${UPDATE_PROBE_BYTES - 1}` },
      signal: AbortSignal.timeout(UPDATE_PROBE_TIMEOUT_MS),
    });
    if (!response.ok && response.status !== 206) return null;
    let bytes = 0;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
      }
    } else {
      bytes = (await response.arrayBuffer()).byteLength;
    }
    try { await response.body?.cancel(); } catch { /* 已关闭 */ }
    return { url, bytes, bps: bytes / Math.max((Date.now() - started) / 1000, 0.001) };
  } catch {
    return null;
  }
}

async function useReachableDownloadUrl(body, bases = []) {
  const target = targetKey(process.platform, process.arch);
  const entry = target && body && body.platforms ? body.platforms[target] : null;
  if (!entry || typeof entry.url !== 'string' || !/^https:\/\/github\.com\//.test(entry.url)) return;
  const name = encodeURIComponent(entry.url.split('/').pop());
  const candidates = [...new Set([entry.url, ...githubCandidates(entry.url).slice(1), ...bases.map((base) => `${base}/${name}`)])];
  const probed = await Promise.all(candidates.map((url) => probeUpdateUrl(url)));
  const best = probed.filter(Boolean).sort((a, b) => b.bps - a.bps)[0];
  if (best && best.url !== entry.url) entry.url = best.url;
}

let updateManifestCache = { at: 0, channel: '', body: null, status: 0 };
async function fetchUpdateManifest(channel) {
  const now = Date.now();
  if (updateManifestCache.channel === channel && updateManifestCache.body && now - updateManifestCache.at < 60_000) {
    return updateManifestCache;
  }
  const tag = UPDATE_TAGS[channel] || UPDATE_TAGS.stable;
  const url = `https://github.com/${UPDATE_REPO}/releases/download/${tag}/latest.json`;
  let entry = { at: now, channel, body: null, status: 0 };
  await fetchDesktopLines().catch(() => null);
  const bases = cachedLineBases().server;
  for (const candidate of [...githubCandidates(url), ...bases.map((base) => `${base}/latest.json`)]) {
    try {
      const response = await fetch(candidate, { redirect: 'follow', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        if (!entry.status) entry.status = response.status;
        continue;
      }
      entry = { at: now, channel, body: JSON.parse(await response.text()), status: 200 };
      break;
    } catch {
      /* 换下一个来源 */
    }
  }
  if (entry.body) {
    await useReachableDownloadUrl(entry.body, bases);
    updateManifestCache = entry;
  }
  return entry;
}

/** 服务自动更新：常开、不设开关；只改「内置移动端服务」，与外壳更新是两条线。 */
function readAutoUpdateConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataHome(), 'auto-update.json'), 'utf8'));
    return {
      service: true,
      intervalMs: Number(data.intervalMs) > 0 ? Number(data.intervalMs) : 6 * 60 * 60 * 1000,
    };
  } catch {
    return { service: true, intervalMs: 6 * 60 * 60 * 1000 };
  }
}

function writeAutoUpdateConfig(patch) {
  const next = { ...readAutoUpdateConfig(), ...patch, service: true };
  fs.mkdirSync(dataHome(), { recursive: true });
  fs.writeFileSync(path.join(dataHome(), 'auto-update.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/**
 * 插件宿主启动前把远程控制与局域网默认打开。
 * 插件底层默认关（无头部署不该一装就对外开门），但桌面端本来就是给手机配对用的，
 * 不该让用户在配对弹窗里撞「请先启用远程控制并保存配置」再去找开关。
 * 直接落进 relay.json，插件首次读到状态就是开启的；端口同时保证 ≥1024
 * （旧适配层曾把 0 写进状态，插件侧对 <1024 直接拒收）。已有合法值一律不动。
 *
 * 这份半成品里没有实例身份。插件宿主与分代适配会先后各自 loadState，文件只有半份时
 * 两边各生成一个 instanceId（后写者覆盖文件），第一次配对必 401。传入 packageDir 时
 * 用插件自己的 core 把完整默认状态补齐落盘，让两边读到同一个身份。
 */
function seedPluginRelayState(file, packageDir) {
  if (typeof file !== 'string' || typeof packageDir !== 'string' || !packageDir) return false;
  const home = process.env.DSH_HOME;
  if (typeof home !== 'string' || !home.trim()) return false;
  if (path.resolve(path.join(home, 'relay.json')) !== path.resolve(file)) return false;
  try {
    const core = require(path.join(path.resolve(packageDir), 'lib', 'relay', 'core.js'));
    if (typeof core.loadState !== 'function' || typeof core.saveState !== 'function') return false;
    core.saveState(core.loadState());
    return true;
  } catch {
    // 插件包不完整时不拦启动；配对仍会在加载阶段给出明确错误。
    return false;
  }
}

function ensurePluginHostDefaults(file = path.join(dataHome(), 'relay.json'), options = {}) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* 文件不存在或读坏都按新装处理 */ }
  const next = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
  const port = Number(next.lanPort);
  const complete = next.enabled === true && next.lanEnabled === true
    && Number.isInteger(port) && port >= 1024;
  if (!complete) {
    next.enabled = true;
    next.lanEnabled = true;
    if (!Number.isInteger(port) || port < 1024) next.lanPort = 51887;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  }
  if (options && options.packageDir) seedPluginRelayState(file, options.packageDir);
}

/**
 * 同一份数据目录只允许一个设备服务在跑。只靠端口冲突不够：旧进程还连着手机时，
 * 新进程换一个端口照样能起，两个都会去动同一批会话和配对状态。
 */
function acquireSingleInstance(mode) {
  const home = dataHome();
  const lockPath = path.join(home, `core-${mode || 'device'}.lock`);
  fs.mkdirSync(home, { recursive: true });
  const readPid = () => {
    try {
      return Number.parseInt(fs.readFileSync(lockPath, 'utf8'), 10) || 0;
    } catch {
      return 0;
    }
  };
  const alive = (pid) => {
    if (!pid || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return Boolean(error && error.code === 'EPERM');
    }
  };
  const existing = readPid();
  if (existing && alive(existing)) return { ok: false, pid: existing };
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const raced = readPid();
    if (raced && alive(raced)) return { ok: false, pid: raced };
    try { fs.unlinkSync(lockPath); } catch { /* 刚被别人删掉 */ }
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
    } catch {
      return { ok: false, pid: readPid() };
    }
  }
  return {
    ok: true,
    release: () => {
      try {
        if (readPid() === process.pid) fs.unlinkSync(lockPath);
      } catch { /* 锁已经不在了 */ }
    },
  };
}

function defaultMode() {
  return process.argv.includes('--supervisor') ? 'supervisor' : 'device';
}

/** 总控订阅只读视图：凭据来自本机配对落盘，拿不到就回 unavailable，不造空线路。 */
function createDirectoryStatusDep({ home, pairingManager }) {
  const { createDirectorySubscription } = require('./directory-subscription.js');
  let subscription = null;
  let key = '';
  return {
    status() {
      const manager = typeof pairingManager === 'function' ? pairingManager() : pairingManager;
      const paired = manager && typeof manager.status === 'function' ? manager.status() : null;
      const instanceId = paired && paired.instanceId ? String(paired.instanceId) : '';
      let saved = null;
      try {
        saved = JSON.parse(fs.readFileSync(path.join(home, 'directory-credentials.json'), 'utf8'));
      } catch { /* 没配总控时按未接入处理 */ }
      const baseUrl = saved && typeof saved.baseUrl === 'string' ? saved.baseUrl : '';
      const token = saved && typeof saved.token === 'string' ? saved.token : '';
      const historyKey = saved && typeof saved.historyKey === 'string' ? saved.historyKey : '';
      if (!instanceId || !baseUrl || !token || !historyKey) return { ok: false, error: 'backend-unavailable' };
      const nextKey = [instanceId, baseUrl, token, historyKey].join('\0');
      if (!subscription || key !== nextKey) {
        if (subscription && typeof subscription.close === 'function') subscription.close();
        subscription = createDirectorySubscription({ instanceId, baseUrl, token, historyKey });
        key = nextKey;
        void subscription.refresh('panel').catch(() => {});
      }
      return { ok: true, ...subscription.status() };
    },
  };
}

/** 直启时构造本机能力实例；测试注入 deps 时完全跳过，不碰用户目录。 */
function buildRuntimeDeps({ client, shell, mode, hostNotice, bundledDir = '' }) {
  const home = dataHome();
  const diagnostics = createDiagnostics({ slotsDir: path.join(home, 'slots') });
  const launcher = createAgentLauncher({ pathEnv: process.env.PATH });
  if (mode === 'supervisor') {
    const { createDeviceSupervisor } = require('./device-supervisor.js');
    const { createAgentCatalog } = require('./agent-catalog.js');
    return {
      diagnostics,
      agentLauncher: launcher,
      packageManager: createPackageManager({
        rootDir: path.resolve(__dirname, '..'),
        stateDir: dataHome(),
        manifestUrls: coreManifestUrls,
        bundledDir: () => bundledDir,
      }),
      deviceSupervisor: createDeviceSupervisor({ rootDir: path.resolve(__dirname, '..', '..'), homeDir: home, spawn }),
      agentCatalog: createAgentCatalog({
        configPath: path.join(home, 'agent-catalog.json'),
        homeDir: os.homedir(),
        platform: os.platform(),
        arch: os.arch(),
      }),
    };
  }
  const historyStore = createHistoryStore({ dir: path.join(home, 'history') });
  const imageStore = createDesktopImageStore({ dir: path.join(home, 'images') });
  // 只读发现默认开启：配置放桌面数据目录，只有显式写 false 才不读厂商目录。
  const claudeSessions = createClaudeSessionHistory({
    homeDir: os.homedir(),
    configPath: path.join(home, 'claude-session-history.json'),
  });
  const modelCatalog = createModelCatalog({ configPath: path.join(home, 'model-catalog.json'), acp: client });
  const workspace = createWorkspaceRegistry({
    configPath: path.join(home, 'workspaces.json'),
    initialRoots: [process.cwd()],
  });
  const pluginInventory = createPluginInventory({
    configPath: path.join(home, 'plugins.json'),
    packagesDir: path.resolve(process.cwd(), '.dsh-desktop', 'packages'),
  });
  const typertGateway = createGatewayShim(pluginInventory, undefined, hostNotice,
    () => shell.services.directoryPicker || null);
  const hostCapabilities = createHostCapabilities({
    workspaceRegistry: {
      list: () => workspace.list().items.map((item) => ({ id: item.workspaceId, ...item })),
      get archivedSessionIds() { return workspace.archivedSessionIds(); },
      get pinnedSessionIds() { return workspace.pinnedSessionIds(); },
    },
    modelCatalog,
    pluginInventory,
    imageStore,
    typertGateway,
  });
  Object.assign(shell.services, {
    historyStore,
    desktopWorkspaceRegistry: workspace,
    workspaceRegistry: hostCapabilities.get('workspaceRegistry'),
    modelCatalog,
    imageStore,
    pluginInventory,
    typertGateway,
    hostCapabilities,
  });
  // 设备面板仍读旧的 presets 字段，底层换成注册表驱动的目录；mock 的相对路径按桌面根目录解析。
  const agentCatalog = createAgentCatalog({
    configPath: path.join(home, 'agent-catalog.json'),
    homeDir: os.homedir(),
    platform: os.platform(),
    arch: os.arch(),
  });
  const agentRegistry = {
    list: () => {
      const result = agentCatalog.list();
      return { ...result, presets: result.agents };
    },
    add: (preset) => agentCatalog.addCustom(preset),
    remove: (id) => agentCatalog.removeCustom(id),
    activate: (id) => resolveActivation({ launcher, catalog: agentCatalog, id }),
  };
  // 配对状态由当前一代适配层创建，换代后会换实例，这里只按名字现取。
  const pairingManager = () => shell.services.pairingManager || null;
  return {
    historyStore,
    imageStore,
    claudeSessions,
    hostCapabilities,
    diagnostics,
    agentLauncher: launcher,
    agentRegistry,
    agentCatalog,
    workspaceRegistry: workspace,
    pluginInventory,
    modelCatalog,
    packageManager: createPackageManager({
      rootDir: path.resolve(__dirname, '..'),
      stateDir: dataHome(),
      manifestUrls: coreManifestUrls,
      bundledDir: () => bundledDir,
    }),
    pairingManager,
    // 只读视图按本机凭据现建，不碰适配层正在用的那条订阅。
    directoryStatus: createDirectoryStatusDep({ home, pairingManager }),
  };
}

// 延迟 require 的候选模块：别的代理还没写完时也不影响服务启动。
const DEP_MODULES = {
  pairingManager: './pairing-manager.js',
  packageManager: './package-manager.js',
  historyStore: './history-store.js',
  hostCapabilities: './host-capabilities.js',
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' || Buffer.isBuffer(body) ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) reject(new Error('请求体过大'));
      else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/**
 * 外链交给系统浏览器：桌面窗口本身不导航到站外，也不再依赖 Tauri 的新窗口能力。
 * 只收 http(s)，由调用方先把 URL 解析好。
 */
function openExternal(url) {
  const options = { stdio: 'ignore', detached: true, windowsHide: true };
  const child = process.platform === 'darwin'
    ? spawn('open', [url], options)
    : process.platform === 'win32'
      ? spawn('rundll32', ['url.dll,FileProtocolHandler', url], options)
      : spawn('xdg-open', [url], options);
  child.on('error', () => {});
  child.unref();
}

function serveStatic(urlPath, res) {
  if (!fs.existsSync(DIST)) {
    send(res, 200, '<!doctype html><meta charset="utf-8"><h1>核心服务已启动</h1><p>界面开发请用 pnpm dev；正式界面请跑 pnpm build。</p>', { 'content-type': 'text/html; charset=utf-8' });
    return;
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.resolve(DIST, rel);
  if (!file.startsWith(DIST + path.sep)) {
    send(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  fs.readFile(file, (error, data) => {
    if (error) send(res, 404, { ok: false, error: 'not found' });
    else send(res, 200, data, {
      'content-type': contentType(file),
      ...(file.endsWith('.html') ? { 'cache-control': 'no-store' } : {}),
    });
  });
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function withOk(result) {
  if (result && typeof result === 'object' && result.ok === false) return result;
  if (Array.isArray(result)) return { ok: true, items: result };
  return { ok: true, ...(result && typeof result === 'object' ? result : { value: result }) };
}

function createServer({ deps = {}, mode } = {}) {
  const serverMode = mode || defaultMode();
  // 随包核心是出厂基线；运行中热更后环境变量会指向新包，这里先记下真正的随包路径。
  const bundledPackageDir = process.env.DSH_DESKTOP_PACKAGE ? path.resolve(process.env.DSH_DESKTOP_PACKAGE) : '';
  // 插件按 DSH_HOME 找 relay.json 与凭据库。桌面端必须先把它固定到自己的数据目录：
  // 插件宿主与分代适配的启动是异步的，谁先跑不确定；不固定时插件可能读到 DSH 那份状态，
  // 在用户的 DSH 实例上出码、改配对码，两台实例互相踩。
  if (process.env.DSH_DESKTOP_PLUGIN_HOST === '1') {
    if (!process.env.DSH_DESKTOP_HOME) {
      process.env.DSH_DESKTOP_HOME = path.join(os.homedir(), '.dsh-desktop');
    }
    process.env.DSH_HOME = process.env.DSH_DESKTOP_HOME;
  }
  const client = new AcpClient({
    rootsProvider: () => {
      const registry = shell.services.desktopWorkspaceRegistry || resolveDep('workspaceRegistry');
      return typeof registry?.roots === 'function' ? registry.roots() : [];
    },
  });
  // 设备提示：适配器报「有事要用户点一下」，这里供给本机界面与手机（插件经网关取）。
  let agentStartNotice = null;
  const hostNotice = createHostNoticeService({ logger: console, defaultAdapter: () => agentStartNotice });
  // 当前厂商适配器：桌面控制台手动释放 Codex 会话占用时用，不给手机侧开放。
  let currentVendorAdapter = null;
  /**
   * 厂商适配器工厂。适配器连上 / 被替换时登记到 hostNotice：提示只认最近这一代，
   * 换成普通 ACP Agent（没有厂商适配器）时清空，旧提示不会留到下一个 Agent 头上。
   */
  const vendorProcess = (spec) => vendorProcessOf(spec, (adapter) => {
    currentVendorAdapter = adapter;
    hostNotice.setAdapter(adapter);
  }, {
    autoReconnect: () => codexDesktop.status().autoReconnect,
  });
  // 当前跑着的 Agent 预设。重复激活同一个预设时直接复用——每次重连都会重建厂商适配器，
  // 连点两下会把已经连上的那一代换掉。
  let activeAgentId = null;
  let activeAgentAt = 0;
  let bootstrapSpec = null;
  const controlToken = crypto.randomBytes(24).toString('hex');
  const streams = new Set();
  const permissions = new Map();
  const approvalBridged = new WeakSet();
  const generationRoutes = new Map();
  const generationUpgrades = new Map();
  const interactionBroker = createInteractionBroker({ logger: console });
  const shell = {
    logger: console,
    services: {
      acpClient: client,
      interactionBroker,
      /**
       * 手机状态心跳用它认「现在连的是哪一家 Agent」。未连接 / 还没选定时不报；
       * 只给展示用的身份，不带命令、参数或环境变量。
       */
      currentAgentInfo: () => {
        if (!activeAgentId || client.connected !== true) return null;
        let name = '';
        let vendor = '';
        try {
          const detail = agentCatalog.get(activeAgentId);
          const agent = detail && detail.agent ? detail.agent : detail;
          if (agent && typeof agent === 'object') {
            if (typeof agent.name === 'string') name = agent.name;
            if (typeof agent.vendor === 'string') vendor = agent.vendor;
          }
        } catch { /* 名称读不到不影响 id 上报 */ }
        return { id: activeAgentId, ...(name ? { name } : {}), ...(vendor ? { vendor } : {}) };
      },
    },
    registerGenerationRoute: (id, route) => generationRoutes.set(route.path, { id, route }),
    registerGenerationUpgrade: (id, route) => generationUpgrades.set(route.path, { id, route }),
    unregisterGeneration: (id) => {
      for (const [key, value] of generationRoutes) if (value.id === id) generationRoutes.delete(key);
      for (const [key, value] of generationUpgrades) if (value.id === id) generationUpgrades.delete(key);
    },
  };
  const generations = new GenerationManager({
    onError: (text) => process.stderr.write(`${text}\n`),
    shell,
  });
  const runtime = Object.keys(deps).length === 0
    ? buildRuntimeDeps({ client, shell, mode: serverMode, hostNotice, bundledDir: bundledPackageDir })
    : null;
  // 直启时把令牌放在本机数据目录，供 IPC / 脚本显式带上；测试注入 deps 不落盘。
  if (runtime && require.main === module) {
    try {
      fs.mkdirSync(dataHome(), { recursive: true });
      fs.writeFileSync(path.join(dataHome(), CONTROL_TOKEN_FILE), controlToken, { mode: 0o600 });
    } catch {
      process.stderr.write('本机控制令牌无法落盘，跨源写将只按来源放行\n');
    }
  }
  let effectiveDeps = runtime ? { ...runtime, ...deps } : deps;
  const packageLink = runtime && effectiveDeps.packageManager
    ? createPackageLink({
      packageManager: effectiveDeps.packageManager,
      swap: (spec) => generations.swap(spec),
      rollbackPointer: (arg) => effectiveDeps.packageManager.rollback(arg),
      statusProvider: () => generations.status(),
      logger: (text) => process.stderr.write(`${text}\n`),
    })
    : null;
  if (packageLink) effectiveDeps = { ...effectiveDeps, packageLink };
  const autostart = typeof effectiveDeps.autostart === 'function'
    ? effectiveDeps.autostart()
    : effectiveDeps.autostart || createAutostart({ dataDir: dataHome() });
  // Codex 桌面端自动接上开关：适配器轮询时读它，本机接口写它。测试可注入假体。
  const codexDesktop = typeof effectiveDeps.codexDesktop === 'function'
    ? effectiveDeps.codexDesktop()
    : effectiveDeps.codexDesktop || createCodexDesktopPrefs({ dataDir: dataHome() });
  // 上次选中的 Agent：设备模式没有设备清单可读，重启后靠它把 Agent 自动连回来。测试可注入假体。
  const agentChoice = typeof effectiveDeps.agentChoice === 'function'
    ? effectiveDeps.agentChoice()
    : effectiveDeps.agentChoice || createAgentChoice({ dataDir: dataHome() });
  let watcher = null;
  let watchSpec = null;
  let lanBridge = null;
  let shuttingDown = false;
  const depCache = new Map();

  function resolveDep(name) {
    if (depCache.has(name)) return depCache.get(name);
    let dep = effectiveDeps[name];
    const live = typeof dep === 'function';
    if (typeof dep === 'function') {
      try {
        dep = dep();
      } catch {
        dep = null;
      }
    }
    if (!dep) {
      const file = DEP_MODULES[name];
      if (file) {
        try {
          const mod = require(file);
          dep = mod && typeof mod.create === 'function' ? mod.create() : mod;
        } catch {
          dep = null;
        }
      }
    }
    dep = dep || null;
    // 函数型依赖是「现取」的（配对管理器随适配层换代换实例），不缓存，避免早期读到的空值留到后面。
    if (!live) depCache.set(name, dep);
    return dep;
  }

  async function callDep(name, method, args = []) {
    const dep = resolveDep(name);
    if (!dep || typeof dep[method] !== 'function') return { ok: false, error: 'backend-unavailable' };
    try {
      return await dep[method](...args);
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  }

  /**
   * Agent 行的手机接入状态只认真实读数：配对状态，加上能拿到的设备槽位。
   * 设备模式没有槽位，配对是整台设备一份，手机实际连的是当前激活的那一代 Agent：
   * 只把正在跑的这条标成可用，不再因为"已配对 + 已安装"给所有 Agent 都打标。
   * 拿得到槽位时按启用槽位的 agentId 匹配（总控没有自己的配对状态，各槽位的配对身份
   * 彼此独立）。任一依赖读不到都退成 false / 空版本，绝不让列表接口失败。
   */
  async function withAgentConnectionState(result, rowKeys) {
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.ok === false) return result;
    let paired = false;
    let slots = null;
    try {
      const status = await callDep('pairingManager', 'status');
      paired = !!(status && status.ok !== false && status.paired === true);
      const listed = await callDep('deviceSupervisor', 'list');
      if (listed && listed.ok !== false && Array.isArray(listed.devices)) slots = listed.devices;
    } catch {
      paired = false;
      slots = null;
    }
    const out = { ...result };
    try {
      for (const key of rowKeys) {
        if (!Array.isArray(out[key])) continue;
        out[key] = out[key].map((row) => {
          const item = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
          // 总控自己并没有一份手机配对状态：每台设备槽位各有独立身份与凭据。有槽位时
          // 只认「启用的槽位且 agentId 对上」，不能再拿总控那份永远不存在的 paired 当前提，
          // 否则总控下所有 Agent 的「手机可用」都恒为 false。设备模式没有槽位，只认当前激活的那条。
          const connectedToApp = slots
            ? slots.some((slot) => slot && slot.enabled === true && slot.agentId === item.id)
            : paired
              && item.installed !== false
              && client.connected === true
              && item.id === activeAgentId;
          return { ...item, version: typeof item.version === 'string' ? item.version : '', connectedToApp };
        });
      }
    } catch {
      return result;
    }
    return out;
  }

  /**
   * 本机会话历史优先走当前一代的会话镜像：它和手机用的是同一份事件与回放能力；
   * 镜像没装载或调用失败时再退回落盘存储。这样换代后/外部会话的读取不会只认磁盘一份。
   */
  async function readSessionHistory(sessionId, opts) {
    const mirror = shell.services.sessionMirror;
    if (mirror && typeof mirror.history === 'function') {
      try {
        const out = await mirror.history({ sessionId, ...opts });
        const result = out && out.result;
        if (result && result.ok === true) return { ok: true, ...(result.value || {}) };
      } catch { /* 镜像不可用时退回落盘存储 */ }
    }
    return callDep('historyStore', 'read', [sessionId, opts]);
  }

  function broadcast(message) {
    const payload = `data: ${JSON.stringify(message)}\n\n`;
    for (const res of streams) res.write(payload);
  }

  /**
   * 插件的 /approval/respond 走 guarded 后才落到这里：本桥没装时它退回 apiProxy.respond，
   * 桌面那边原本是 backend-unavailable。只补这一格，不动其它命名空间，也不绕开 guarded。
   */
  function answerPermission(message) {
    const value = message && message.result && typeof message.result.value === 'object'
      ? message.result.value : {};
    const rpcId = String((message && message.rpcId) || value.rpcId || '');
    if (!rpcId) return null;
    const entry = permissions.get(rpcId);
    if (!entry) return null;
    if (value.sessionId && entry.sessionId !== String(value.sessionId)) return null;
    const optionId = optionIdForOutcome(entry.options, value.outcome);
    if (!optionId) return null;
    const respond = entry.request && typeof entry.request.respond === 'function' ? entry.request.respond : entry.respond;
    if (typeof respond !== 'function') return null;
    try {
      respond(optionId);
    } catch {
      return null;
    }
    permissions.delete(rpcId);
    if (shell.services.settleApproval) shell.services.settleApproval(rpcId, optionId);
    return {
      accepted: true,
      result: { ok: true, value: { sessionId: entry.sessionId, approvalId: String(value.approvalId || rpcId), optionId, outcome: value.outcome } },
    };
  }

  function ensureApprovalBridge() {
    const ctx = shell.services.currentContext;
    if (!ctx || !ctx.apiProxy) return;
    const original = ctx.apiProxy;
    if (approvalBridged.has(original)) return;
    ctx.apiProxy = new Proxy(original, {
      get(target, prop) {
        if (prop === 'respond') {
          return (message) => {
            const handled = answerPermission(message);
            if (handled) return handled;
            const next = target.respond;
            return typeof next === 'function' ? next(message) : null;
          };
        }
        return Reflect.get(target, prop);
      },
    });
    approvalBridged.add(original);
    approvalBridged.add(ctx.apiProxy);
  }

  // 厂商提问的答案由 core 的交互中间层收；gen 换代后包装要能重新挂上。
  shell.services.clearApproval = (rpcId) => {
    permissions.delete(String(rpcId));
  };

  client.on('update', (params) => broadcast({ kind: 'update', ...params }));
  client.on('permission', (request) => {
    const tool = request.toolCall && typeof request.toolCall === 'object' ? request.toolCall : {};
    const toolName = String(tool.title || request.toolName || request.title || '');
    const toolKind = String(tool.kind || request.toolKind || '');
    const toolCallId = String(tool.toolCallId || request.toolCallId || '');
    permissions.set(String(request.id), {
      id: String(request.id),
      sessionId: request.sessionId,
      options: request.options,
      toolName,
      toolKind,
      toolCallId,
      respond: request.respond,
      request,
    });
    broadcast({
      kind: 'permission', id: request.id, sessionId: request.sessionId, options: request.options,
      toolName, toolKind, toolCallId,
    });
  });
  client.on('permission-cancelled', (event) => {
    if (event && event.id != null) permissions.delete(String(event.id));
  });
  client.on('exit', () => {
    permissions.clear();
    interactionBroker.cancelAll('disconnected');
  });
  client.on('log', (text) => {
    process.stderr.write(text);
    const diagnostics = resolveDep('diagnostics');
    if (diagnostics && typeof diagnostics.writeLog === 'function') {
      try {
        diagnostics.writeLog(String(process.env.DSH_DESKTOP_DEVICE_NAME || 'device'), text);
      } catch { /* 诊断写盘失败不影响会话 */ }
    }
  });

  function startWatch(spec) {
    if (watcher) watcher.close();
    let dir;
    try {
      dir = resolvePackageDir(spec.packageDir);
    } catch {
      return;
    }
    const watched = new Set(['package.json', path.basename(spec.entry || 'generation.cjs')]);
    let timer = null;
    watcher = fs.watch(dir, (event, filename) => {
      if (!filename || !watched.has(String(filename))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { generations.swap(spec).catch(() => {}); }, 300);
      timer.unref();
    });
    watcher.on('error', (error) => process.stderr.write(`监听包目录失败: ${error.message}\n`));
  }

  // 服务自动更新：只换代内置插件包（sidecar / 隧道跟着换），外壳不重启。
  const autoUpdate = { config: readAutoUpdateConfig(), timer: null, running: false, lastCheckedAt: 0, lastResult: null, lastError: null, bundledVersion: bundledPluginVersion };
  let autoUpdateFlight = null;
  // 无头服务器没有父进程句柄；桌面外壳启动核心时一定带 DSH_DESKTOP_PARENT_PID。
  const headlessMode = process.env.DSH_DESKTOP_PLUGIN_HOST === '1' && !process.env.DSH_DESKTOP_PARENT_PID;
  const headlessUpdater = headlessMode
    ? createHeadlessCoreUpdater({
      resourcesDir: path.resolve(__dirname, '..', '..'),
      dataHome: dataHome(),
      manifestUrls: async () => {
        autoUpdate.stage = '正在读取下载线路';
        await fetchDesktopLines().catch(() => null);
        autoUpdate.stage = '正在检查核心清单';
        return coreManifestUrls();
      },
      logger: (text) => process.stderr.write(`${text}\n`),
    })
    : null;
  const coreUpdater = process.env.DSH_DESKTOP_PLUGIN_HOST === '1' && !headlessMode
    ? createCoreUpdater({
      resourcesDir: path.resolve(__dirname, '..', '..'),
      dataHome: dataHome(),
      manifestUrls: async () => {
        autoUpdate.stage = '正在读取下载线路';
        const urls = await coreManifestUrls();
        autoUpdate.stage = '正在检查核心清单';
        return urls;
      },
      onStage: (text) => { autoUpdate.stage = text; },
      logger: (text) => process.stderr.write(`${text}\n`),
    })
    : null;

  /** 随包核心的版本：没装过更新版时它就是当前版本。 */
  function bundledPluginVersion() {
    try {
      const bundled = bundledPackageDir;
      if (!bundled) return '';
      return String(JSON.parse(fs.readFileSync(path.join(bundled, 'package.json'), 'utf8')).version || '');
    } catch {
      return '';
    }
  }

  async function runServiceUpdate() {
    // 手动点「检查更新」撞上启动/定时后台检查时，直接复用在跑的那轮结果，不再报「没有可更新的服务」。
    if (autoUpdateFlight) return autoUpdateFlight;
    if (!pluginHost) return { ok: false, error: '没有可更新的服务' };
    autoUpdate.running = true;
    autoUpdate.lastError = null;
    autoUpdate.stage = '正在读取下载线路';
    autoUpdate.startedAt = Date.now();
    autoUpdateFlight = (async () => {
      try {
        // 无头服务器没有桌面外壳的 Tauri updater：先让 core / 内置 Node 跟着版本目录换一代。
        if (headlessUpdater) {
          const headlessPlan = await headlessUpdater.check();
          if (headlessPlan.available) {
            autoUpdate.stage = '正在下载核心包';
            const swapped = await headlessUpdater.install(headlessPlan);
            if (!swapped.ok) {
              autoUpdate.lastError = swapped.error;
              return { ok: false, error: swapped.error };
            }
            autoUpdate.lastResult = { version: swapped.version, restarting: true, at: Date.now() };
            return { ok: true, ...autoUpdate.lastResult };
          }
        }
        // 桌面外壳：下载完整核心资源包、切指针后退出子进程，由外壳按新指针拉起；窗口不关。
        if (coreUpdater) {
          const plan = await coreUpdater.check();
          autoUpdate.lastCheckedAt = Date.now();
          if (plan.ok === false) {
            autoUpdate.lastError = plan.error;
            return { ok: false, error: plan.error };
          }
          if (plan.available) {
            const installed = await coreUpdater.install(plan);
            if (!installed.ok) {
              autoUpdate.lastError = installed.error;
              return { ok: false, error: installed.error };
            }
            autoUpdate.lastResult = { version: installed.version, restarting: true, at: Date.now() };
            return { ok: true, ...autoUpdate.lastResult };
          }
          autoUpdate.lastResult = { upToDate: true, version: plan.currentVersion, at: autoUpdate.lastCheckedAt };
          return { ok: true, ...autoUpdate.lastResult };
        }
        const manager = resolveDep('packageManager');
        autoUpdate.stage = '正在检查插件包';
        const checked = manager && typeof manager.check === 'function' ? await manager.check() : null;
        autoUpdate.lastCheckedAt = Date.now();
        if (!checked || checked.ok === false) {
          autoUpdate.lastError = (checked && checked.error) || '检查更新失败';
          return { ok: false, error: autoUpdate.lastError };
        }
        const currentVersion = checked.currentVersion || autoUpdate.bundledVersion();
        if (!checked.available) {
          autoUpdate.lastResult = { upToDate: true, version: currentVersion, at: autoUpdate.lastCheckedAt };
          return { ok: true, ...autoUpdate.lastResult };
        }
        const link = resolveDep('packageLink');
        if (!link || typeof link.install !== 'function') {
          autoUpdate.lastError = '包管理器不可用';
          return { ok: false, error: autoUpdate.lastError };
        }
        // 桌面端的一代后端是自己的适配层（不是包里的 generation.cjs），换代时必须显式指定。
        const entry = process.env.DSH_DESKTOP_ADAPTER || path.join(__dirname, 'dsh-generation.js');
        const installed = await link.install({ version: checked.latestVersion, ...(entry ? { entry } : {}) });
        if (!installed || installed.ok === false) {
          autoUpdate.lastError = (installed && installed.error) || '安装更新失败';
          return { ok: false, error: autoUpdate.lastError };
        }
        // 内置服务换代：插件宿主按新包目录重启一次，外壳不动。失败就保留下次重试。
        if (installed.packageDir) {
          process.env.DSH_DESKTOP_PACKAGE = String(installed.packageDir);
          try {
            await pluginHost.dispose();
            await pluginHost.start();
          } catch (error) {
            autoUpdate.lastError = '服务已安装，但重载失败：' + (error && error.message ? error.message : error);
          }
        }
        autoUpdate.lastResult = { version: checked.latestVersion, at: Date.now() };
        return { ok: true, ...autoUpdate.lastResult };
      } catch (error) {
        autoUpdate.lastError = error && error.message ? error.message : String(error);
        return { ok: false, error: autoUpdate.lastError };
      } finally {
        autoUpdate.running = false;
        autoUpdate.stage = '';
        autoUpdate.startedAt = 0;
        autoUpdateFlight = null;
      }
    })();
    return autoUpdateFlight;
  }

  function scheduleServiceUpdate() {
    if (autoUpdate.timer) clearInterval(autoUpdate.timer);
    autoUpdate.timer = null;
    if (!pluginHost || !autoUpdate.config.service) return;
    autoUpdate.timer = setInterval(() => { void runServiceUpdate(); }, autoUpdate.config.intervalMs);
    if (typeof autoUpdate.timer.unref === 'function') autoUpdate.timer.unref();
    if (coreUpdater) {
      const first = setTimeout(() => { void runServiceUpdate(); }, 10_000);
      if (typeof first.unref === 'function') first.unref();
    }
  }

  /** 非移动的写请求必须来自本机界面，或带本机控制令牌；插件宿主的路由也一样。 */
  function controlWriteAllowed(req) {
    if (allowedControlOrigin(req)) return true;
    const token = tokenFromRequest(req);
    return Boolean(token && sameToken(token, controlToken));
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${HOST}`);
    const pathname = url.pathname;

    applyCors(req, res);
    ensureApprovalBridge();
    if (req.method === 'OPTIONS') {
      // 没有 Origin 的是本机非浏览器调用，浏览器预检一定会带 Origin 并走上面的白名单。
      const legacy = req.headers.origin ? {} : {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
      return send(res, 204, '', legacy);
    }
    // 插件宿主注册的路由会在主控制口校验之前分流；非移动的写同样要过这道闸，
    // 否则同机无 Origin 的 POST 或跨源页面可以借插件路由绕过控制面保护。
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isMobilePath(pathname)
      && !controlWriteAllowed(req)) {
      return send(res, 401, { ok: false, error: 'cross-origin-write-denied' });
    }
    // 插件宿主的控制面/网络接口优先：插件自己挂路由，桌面端只做进出与本机来源判定。
    if (pluginHost && pluginHost.handle(req, res)) return;
    if (pathname === '/api/health') {
      const generation = generations.status();
      // 插件就地换代后，启动时的包代记录不会自己变；健康状态照样报运行中的真实版本。
      const live = pluginHost && typeof pluginHost.getRuntime === 'function' ? pluginHost.getRuntime() : null;
      const liveStatus = live && typeof live.status === 'function' ? live.status() : null;
      if (liveStatus && liveStatus.version && serverMode !== 'supervisor') {
        generation.version = liveStatus.version;
        generation.id = `dsh-mobile-plugin@${liveStatus.version}`;
      }
      const diagnostics = resolveDep('diagnostics');
      let health = null;
      if (diagnostics && typeof diagnostics.health === 'function') {
        let devices = [];
        let pairing = null;
        if (serverMode === 'supervisor') {
          const supervisor = resolveDep('deviceSupervisor');
          const listed = supervisor && typeof supervisor.list === 'function' ? supervisor.list() : null;
          devices = listed && Array.isArray(listed.devices) ? listed.devices : [];
          pairing = { deviceCount: devices.length };
        } else {
          const status = await callDep('pairingManager', 'status');
          if (status && status.ok !== false) {
            pairing = {
              paired: status.paired === true,
              devices: Array.isArray(status.devices) ? status.devices : [],
            };
          }
        }
        const envLanPort = Number(process.env.DSH_DESKTOP_LAN_PORT || 0) || 0;
        let lanPort = envLanPort;
        let lanHasAddress = envLanPort > 0;
        // 插件宿主模式下局域网监听在插件的 sidecar，它不写 DSH_DESKTOP_LAN_PORT；
        // 此时按插件宿主已就绪判定有地址，并优先读它实际落盘的监听端口。
        if (!lanHasAddress && pluginHost && serverMode !== 'supervisor') {
          let pluginState = null;
          try {
            pluginState = typeof pluginHost.status === 'function' ? pluginHost.status() : null;
          } catch { /* 状态读不到按没有地址 */ }
          if (pluginState && pluginState.state === 'ready') {
            lanHasAddress = true;
            try {
              const saved = JSON.parse(fs.readFileSync(path.join(dataHome(), 'relay.json'), 'utf8'));
              const savedPort = Number(saved && saved.lanPort);
              if (Number.isInteger(savedPort) && savedPort >= 1024) lanPort = savedPort;
            } catch { /* 端口读不到就只报有地址 */ }
          }
        }
        health = diagnostics.health({
          mode: serverMode,
          devices,
          pairing,
          generation,
          agent: { connected: client.connected },
          lan: { port: lanPort, hasAddress: lanHasAddress },
        });
      }
      return send(res, 200, {
        ok: true,
        service: 'dsh-desktop',
        generation,
        ...(health || {}),
      });
    }
    if (req.method === 'GET' && pathname === '/api/desktop/status') {
      return send(res, 200, {
        ok: true,
        shellVersion: String(process.env.DSH_DESKTOP_SHELL_VERSION || ''),
        platform: process.platform,
        appPath: String(process.env.DSH_DESKTOP_APP_PATH || ''),
        autostart: autostart.status(),
        codexDesktop: codexDesktop.status(),
        // 插件宿主负责 /api/relay/* 与高级设置里的网络接口；装载失败时界面要能说清原因。
        pluginHost: pluginHost ? pluginHost.status() : null,
      });
    }
    if (req.method === 'GET' && pathname === '/api/mode') {
      return send(res, 200, {
        ok: true,
        mode: serverMode,
        deviceName: serverMode === 'device' ? String(process.env.DSH_DESKTOP_DEVICE_NAME || '') : '',
      });
    }
    if (req.method === 'GET' && pathname === '/api/host-notice') {
      return send(res, 200, { ok: true, notice: await hostNotice.current() });
    }
    if (req.method === 'GET' && pathname === '/api/update/channel') {
      return send(res, 200, { ok: true, channel: readUpdateChannel() });
    }
    if (req.method === 'GET' && pathname === '/api/update/manifest') {
      const entry = await fetchUpdateManifest(readUpdateChannel());
      if (!entry.body) return send(res, 502, { ok: false, error: '取不到更新清单，请检查网络后重试' });
      return send(res, 200, entry.body);
    }
    if (req.method === 'GET' && pathname === '/api/update/auto') {
      return send(res, 200, {
        ok: true,
        ...autoUpdate.config,
        running: autoUpdate.running,
        ...(autoUpdate.running ? { stage: autoUpdate.stage || '正在检查更新', startedAt: autoUpdate.startedAt } : {}),
        lastCheckedAt: autoUpdate.lastCheckedAt,
        lastResult: autoUpdate.lastResult,
        lastError: autoUpdate.lastError,
      });
    }

    if (serverMode === 'supervisor') {
      if (req.method === 'GET' && pathname === '/api/devices') {
        const listed = withOk(await callDep('deviceSupervisor', 'list'));
        if (Array.isArray(listed.devices)) {
          const installed = await callDep(packageLink ? 'packageLink' : 'packageManager', 'status');
          const version = installed && installed.ok !== false && installed.current ? installed.current.version : null;
          return send(res, 200, {
            ...listed,
            devices: listed.devices.map((device) => ({ ...device, ...(version ? { version } : {}) })),
          });
        }
        return send(res, 200, listed);
      }
      if (req.method === 'GET' && pathname === '/api/agent-catalog') {
        const catalog = withOk(await callDep('agentCatalog', 'list'));
        return send(res, 200, await withAgentConnectionState(catalog, ['agents', 'items']));
      }
      // 总控模式不再把包/换代/配置读数一并 404；只有设备槽位自己的会话与配对读数不在这里。
      const deviceOnly = ['/api/pairing/status', '/api/sessions', '/api/agent-presets'];
      if (req.method === 'GET' && (deviceOnly.includes(pathname) || pathname.startsWith('/api/sessions/'))) {
        return send(res, 404, { ok: false, error: 'not found' });
      }
    }

    if (req.method === 'GET' && pathname === '/api/generation/status') {
      return send(res, 200, { ok: true, ...generations.status() });
    }

    if (req.method === 'GET' && pathname === '/api/generation/health') {
      const health = await generations.health();
      return send(res, health.ok === false ? 503 : 200, health);
    }

    if (req.method === 'GET' && pathname === '/api/generation/routes') {
      return send(res, 200, {
        ok: true,
        routes: [...generationRoutes.keys()],
        upgrades: [...generationUpgrades.keys()],
      });
    }

    // 配置面：新能力由 deps 注入，缺省时回 backend-unavailable，不 500。
    if (req.method === 'GET' && pathname === '/api/pairing/status') {
      return send(res, 200, withOk(await callDep('pairingManager', 'status')));
    }
    if (req.method === 'GET' && pathname === '/api/packages/status') {
      return send(res, 200, withOk(await callDep(packageLink ? 'packageLink' : 'packageManager', 'status')));
    }
    if (req.method === 'GET' && pathname === '/api/workspaces') {
      const registry = resolveDep('workspaceRegistry');
      if (registry && typeof registry.reconcileProjects === 'function') {
        try {
          await createProjectSync({ acp: client, registry }).sync();
        } catch { /* 同步失败仍回已有登记，不能因为 Agent 没连上就报 500 */ }
      }
      return send(res, 200, withOk(await callDep('workspaceRegistry', 'list')));
    }
    if (req.method === 'GET' && pathname === '/api/plugins') {
      return send(res, 200, withOk(await callDep('pluginInventory', 'listBundles')));
    }
    if (req.method === 'GET' && pathname === '/api/plugins/entries') {
      return send(res, 200, withOk(await callDep('pluginInventory', 'list')));
    }
    const pluginDetail = req.method === 'GET' && /^\/api\/plugins\/detail\/([^/]+)$/.exec(pathname);
    if (pluginDetail) {
      return send(res, 200, withOk(await callDep('pluginInventory', 'detail', [
        decodeURIComponent(pluginDetail[1]),
        url.searchParams.get('language') || 'en',
      ])));
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      return send(res, 200, withOk(await callDep('modelCatalog', 'models')));
    }
    if (req.method === 'GET' && pathname === '/api/models/providers') {
      return send(res, 200, withOk(await callDep('modelCatalog', 'providers')));
    }
    if (req.method === 'GET' && pathname === '/api/permissions') {
      return send(res, 200, {
        ok: true,
        pending: [...permissions.values()].map(({ id, sessionId, options, toolName, toolKind, toolCallId }) => ({
          id, sessionId, options, toolName, toolKind, toolCallId,
        })),
      });
    }
    if (req.method === 'GET' && pathname === '/api/directory/status') {
      return send(res, 200, withOk(await callDep('directoryStatus', 'status')));
    }
    if (req.method === 'GET' && pathname === '/api/agent-presets') {
      const presets = withOk(await callDep('agentRegistry', 'list'));
      return send(res, 200, await withAgentConnectionState(presets, ['presets', 'agents', 'items']));
    }
    // 界面上「手机连不上」那张卡读这个：Agent 连没连上、上次选的是谁。
    if (req.method === 'GET' && pathname === '/api/agent/status') {
      const connected = client.connected === true;
      const lastAgentId = agentChoice.read();
      let lastAgentName = '';
      try {
        const listed = await callDep('agentRegistry', 'list');
        const rows = (listed && (listed.presets || listed.agents)) || [];
        const row = Array.isArray(rows) ? rows.find((item) => item && item.id === lastAgentId) : null;
        lastAgentName = row && typeof row.name === 'string' ? row.name : '';
      } catch { /* 列表读不到就只给 id，界面按 id 也能启动 */ }
      return send(res, 200, {
        ok: true,
        connected,
        activeId: connected ? activeAgentId : null,
        lastAgentId,
        lastAgentName,
      });
    }
    const historyMatch = req.method === 'GET' && /^\/api\/sessions\/([^/]+)\/history$/.exec(pathname);
    if (historyMatch) {
      const opts = {};
      if (url.searchParams.has('maxMessages')) opts.maxMessages = Number(url.searchParams.get('maxMessages'));
      if (url.searchParams.has('beforeSeq')) opts.beforeSeq = Number(url.searchParams.get('beforeSeq'));
      return send(res, 200, withOk(await readSessionHistory(decodeURIComponent(historyMatch[1]), opts)));
    }
    if (req.method === 'GET' && pathname === '/api/host/capabilities') {
      return send(res, 200, withOk(await callDep('hostCapabilities', 'status')));
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      try {
        const listed = client.connected ? await client.listSessions() : null;
        const acpSessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
        const claudeSessions = resolveDep('claudeSessions');
        const discovered = claudeSessions && typeof claudeSessions.list === 'function' ? claudeSessions.list() : [];
        const seen = new Set();
        const sessions = [];
        for (const session of [...acpSessions, ...(Array.isArray(discovered) ? discovered : [])]) {
          if (!session || typeof session !== 'object') continue;
          const id = session.sessionId === undefined || session.sessionId === null ? '' : String(session.sessionId);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          sessions.push(session);
        }
        return send(res, 200, { ok: true, sessions });
      } catch (error) {
        // 读取失败不能装作「没有会话」：手机与界面会据此把旧列表当成已清空。
        return send(res, 500, {
          ok: false,
          error: '读取会话失败',
          ...(error && error.message ? { detail: error.message } : {}),
        });
      }
    }

    if (pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
      });
      res.write(': connected\n\n');
      streams.add(res);
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
      heartbeat.unref();
      req.on('close', () => { clearInterval(heartbeat); streams.delete(res); });
      return;
    }

    const mounted = generationRoutes.get(pathname);
    if (mounted) return mounted.route.handler(req, res);

    if (req.method !== 'POST') {
      if (pathname.startsWith('/api/')) return send(res, 404, { ok: false, error: 'not found' });
      return serveStatic(pathname, res);
    }

    // 写类控制口：网页的 Origin 由浏览器给出、改不了；只放行本机界面，或持显式令牌的脚本。
    // 不再放行「没有 Origin」的请求——同机任意进程都能发这种请求，等于把控制面彻底放开。
    // Tauri 窗口与 Vite 开发页的 fetch 都会带合法 Origin；脚本从 control-token 取令牌。
    if (!isMobilePath(pathname)) {
      if (!controlWriteAllowed(req)) {
        return send(res, 401, { ok: false, error: 'cross-origin-write-denied' });
      }
    }

    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return send(res, 400, { ok: false, error: error.message });
    }

  try {
    if (pathname === '/api/desktop/autostart') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
      }
      const patch = {};
      for (const key of ['enabled', 'startHidden']) {
        if (body[key] === undefined) continue;
        if (typeof body[key] !== 'boolean') return send(res, 400, { ok: false, error: `${key} 必须是布尔值` });
        patch[key] = body[key];
      }
      const result = await autostart.set(patch);
      if (!result || result.ok === false) {
        const unsupported = !autostart.status().supported;
        return send(res, unsupported ? 400 : 500, { ok: false, error: (result && result.error) || '设置登录自启失败' });
      }
      return send(res, 200, { ok: true, autostart: autostart.status() });
    }
      if (pathname === '/api/desktop/codex-desktop') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
      }
      if (body.autoReconnect !== undefined && typeof body.autoReconnect !== 'boolean') {
        return send(res, 400, { ok: false, error: 'autoReconnect 必须是布尔值' });
      }
      const patch = {};
      if (body.autoReconnect !== undefined) patch.autoReconnect = body.autoReconnect;
      try {
        return send(res, 200, { ok: true, codexDesktop: codexDesktop.set(patch) });
      } catch (error) {
        return send(res, 500, { ok: false, error: error && error.message ? error.message : '保存 Codex 桌面端设置失败' });
      }
    }
    if (pathname === '/api/desktop/codex-release') {
      try {
        const released = currentVendorAdapter && typeof currentVendorAdapter.releaseHeldThreads === 'function'
          ? await currentVendorAdapter.releaseHeldThreads() : 0;
        return send(res, 200, { ok: true, released });
      } catch (error) {
        return send(res, 500, { ok: false, error: error && error.message ? error.message : '释放 Codex 会话失败' });
      }
    }
    if (pathname === '/api/host-notice/action') {
      try {
        const notice = await hostNotice.act(String(body.noticeId || ''), String(body.actionId || ''));
        return send(res, 200, { ok: true, notice });
      } catch (error) {
        const code = error && typeof error.code === 'string' ? error.code : 'host-notice-action-failed';
        const status = code === 'bad-request' ? 400 : code === 'notice-stale' ? 409 : code === 'host-unsupported' ? 501 : 500;
        return send(res, status, { ok: false, error: { code, message: error && error.message ? error.message : '动作没有执行成功' } });
      }
    }

    if (pathname === '/api/update/channel') {
      const wanted = String(body.channel || '');
      if (wanted !== 'stable' && wanted !== 'beta') {
        return send(res, 400, { ok: false, error: 'channel 只能是 stable 或 beta' });
      }
      writeUpdateChannel(wanted);
      updateManifestCache = { at: 0, channel: '', body: null, status: 0 };
      return send(res, 200, { ok: true, channel: wanted });
    }
    if (pathname === '/api/update/auto') {
      const patch = {};
      // 自动更新常开，不再提供关掉它的开关；保留 enabled 入参兼容旧调用，但不落关停值。
      if (body.intervalMs !== undefined && Number(body.intervalMs) > 0) patch.intervalMs = Number(body.intervalMs);
      autoUpdate.config = writeAutoUpdateConfig(patch);
      scheduleServiceUpdate();
      return send(res, 200, { ok: true, ...autoUpdate.config });
    }
    if (pathname === '/api/update/check') {
      const result = await runServiceUpdate();
      return send(res, result.ok ? 200 : 500, result);
    }
    if (pathname === '/api/open-external') {
      const target = String(body.url || '');
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        return send(res, 400, { ok: false, error: '链接格式不对' });
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return send(res, 400, { ok: false, error: '只支持 http/https 链接' });
      }
      if (parsed.href.length > 2048) {
        return send(res, 400, { ok: false, error: '链接太长' });
      }
      try {
        openExternal(parsed.href);
      } catch {
        return send(res, 500, { ok: false, error: '打开链接失败' });
      }
      return send(res, 200, { ok: true });
    }

    // 扫描本机已装 Agent：两种模式都用同一份目录，设备模式也能扫。
    if (pathname === '/api/agent-catalog/refresh') {
      const refreshed = await callDep('agentCatalog', 'refresh');
      // 成功时同样补上 version / connectedToApp 投影，让 refresh 与两个 GET 的行形状一致。
      return send(res, 200, withOk(await withAgentConnectionState(refreshed, ['agents', 'items'])));
    }
    if (pathname === '/api/packages/rollback') {
      const restored = await callDep(packageLink ? 'packageLink' : 'packageManager', 'rollback', [
        { id: String(body.id || '') },
      ]);
      if (restored && restored.ok !== false && restored.packageDir) {
        watchSpec = { packageDir: restored.packageDir, entry: restored.entry || undefined };
        if (process.env.DSH_DESKTOP_WATCH === '1') startWatch(watchSpec);
      }
      return send(res, 200, withOk(restored));
    }
    if (serverMode === 'supervisor') {
      if (pathname === '/api/devices') {
        const agentId = String(body.agentId || '');
        const found = agentId ? await callDep('agentCatalog', 'get', [agentId]) : null;
        const agent = found && found.ok !== false ? (found.agent || found) : null;
        const spec = {
          name: String(body.name || ''),
          agentId,
          ...(agent && agent.command ? { command: String(agent.command) } : {}),
          ...(agent && Array.isArray(agent.args) ? { args: agent.args.map(String) } : {}),
          ...(agent && agent.cwd ? { cwd: String(agent.cwd) } : {}),
          ...(agent && agent.distribution ? { distribution: agent.distribution } : {}),
        };
        const launcher = resolveDep('agentLauncher');
        if (launcher && typeof launcher.resolve === 'function') {
          const resolved = launcher.resolve(spec);
          if (!resolved.ok) return send(res, 400, { ok: false, error: resolved.error.message || resolved.error });
        }
        const installed = await callDep('packageManager', 'status');
        if (installed && installed.ok !== false && installed.current && installed.current.dir) {
          spec.packageDir = installed.current.dir;
          if (installed.current.entry) spec.entry = String(installed.current.entry);
        }
        return send(res, 200, withOk(await callDep('deviceSupervisor', 'add', [spec])));
      }
      const enabledMatch = /^\/api\/devices\/([^/]+)\/(enable|disable)$/.exec(pathname);
      if (enabledMatch) {
        return send(res, 200, withOk(await callDep('deviceSupervisor', 'setEnabled', [
          decodeURIComponent(enabledMatch[1]),
          enabledMatch[2] === 'enable',
        ])));
      }
      const deviceAction = /^\/api\/devices\/([^/]+)\/(start|stop|remove)$/.exec(pathname);
      if (deviceAction) {
        const method = deviceAction[2] === 'remove' ? 'remove' : deviceAction[2];
        return send(res, 200, withOk(await callDep('deviceSupervisor', method, [decodeURIComponent(deviceAction[1])])));
      }
      return send(res, 404, { ok: false, error: 'not found' });
    }

    // 模型目录整份写入：只落本机 configPath，写入形状由 catalog 自己校验，失败结构化回错误。
    if (pathname === '/api/models/save') {
      return send(res, 200, withOk(await callDep('modelCatalog', 'save', [body])));
    }

    if (pathname === '/api/pairing/code') {
        return send(res, 200, withOk(await callDep('pairingManager', 'createCode', [{ ttlMs: body.ttlMs }])));
      }
      if (pathname === '/api/pairing/revoke') {
        return send(res, 200, withOk(await callDep('pairingManager', 'revoke', [{ deviceId: String(body.deviceId || '') }])));
      }
      if (pathname === '/api/agent-presets') {
        return send(res, 200, withOk(await callDep('agentRegistry', 'add', [body.preset])));
      }
      if (pathname === '/api/agent-presets/activate') {
        const presetId = String(body.id || '');
        const activated = await callDep('agentRegistry', 'activate', [presetId]);
        if (!activated || activated.ok === false) {
          const unavailable = activated && activated.error === 'backend-unavailable';
          return send(res, unavailable ? 200 : 404, withOk(activated));
        }
        if (!activated.command) return send(res, 200, withOk(activated));
        // 短窗口内重复激活同一个预设直接复用：防连点导致窗口反复退出重开。
        // 隔一会儿再点就是要重新接管（比如用户自己把桌面窗口关了又打开），照常重建。
        if (activeAgentId === presetId && client.connected && Date.now() - activeAgentAt < 30000) {
          agentChoice.remember(presetId);
          return send(res, 200, { ok: true, agentInfo: null, reused: true });
        }
        client.close();
        // 换 Agent 期间先把上一代标记清掉：连接失败时旧 Agent 已经不在了，不能让列表继续标可用。
        activeAgentId = null;
        const result = await client.connect({
          command: String(activated.command || ''),
          args: Array.isArray(activated.args) ? activated.args.map(String) : [],
          cwd: activated.cwd ? String(activated.cwd) : undefined,
          ...(activated.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
          createProcess: vendorProcess(activated) || undefined,
        });
        activeAgentId = presetId;
        activeAgentAt = Date.now();
        // 记下来：桌面端重启后靠它把 Agent 自动连回来，手机才不会一开就报连不上。
        agentChoice.remember(presetId);
        return send(res, 200, { ok: true, agentInfo: result?.agentInfo ?? null });
      }
      const removeMatch = /^\/api\/agent-presets\/([^/]+)\/remove$/.exec(pathname);
      if (removeMatch) {
        return send(res, 200, withOk(await callDep('agentRegistry', 'remove', [decodeURIComponent(removeMatch[1])])));
      }

      if (pathname === '/api/generation/swap') {
        const spec = {
          packageDir: String(body.packageDir || ''),
          entry: body.entry ? String(body.entry) : undefined,
        };
        const status = await generations.swap(spec);
        watchSpec = spec;
        if (process.env.DSH_DESKTOP_WATCH === '1') startWatch(spec);
        return send(res, 200, { ok: true, ...status });
      }

      if (pathname === '/api/agent') {
        const args = Array.isArray(body.args) ? body.args.map(String) : [];
        currentVendorAdapter = null;
        hostNotice.setAdapter(null);
        client.close();
        const result = await client.connect({ command: String(body.command || ''), args, cwd: body.cwd ? String(body.cwd) : undefined });
        return send(res, 200, { ok: true, agentInfo: result?.agentInfo ?? null });
      }

      if (pathname === '/api/sessions') {
        const result = await client.newSession({ cwd: body.cwd ? String(body.cwd) : undefined });
        return send(res, 200, { ok: true, ...result });
      }

      const promptMatch = /^\/api\/sessions\/([^/]+)\/prompt$/.exec(pathname);
      if (promptMatch) {
        const sessionId = decodeURIComponent(promptMatch[1]);
        const text = String(body.text || '');
        const mirror = shell.services.sessionMirror;
        if (mirror && typeof mirror.noteExternalPromptStart === 'function') mirror.noteExternalPromptStart(sessionId, text);
        let result;
        try {
          result = await client.prompt(sessionId, text);
        } catch (error) {
          // 轮次已经开始记账，ACP 抛错时必须补一条收尾；否则历史里会永远留着一个 running 的轮次。
          if (mirror && typeof mirror.noteExternalPromptEnd === 'function') {
            try { mirror.noteExternalPromptEnd(sessionId, 'error'); } catch { /* 收尾失败不盖住原错误 */ }
          }
          throw error;
        }
        if (mirror && typeof mirror.noteExternalPromptEnd === 'function') mirror.noteExternalPromptEnd(sessionId, result?.stopReason);
        return send(res, 200, { ok: true, ...result });
      }

      const cancelMatch = /^\/api\/sessions\/([^/]+)\/cancel$/.exec(pathname);
      if (cancelMatch) {
        await client.cancel(decodeURIComponent(cancelMatch[1]));
        return send(res, 200, { ok: true });
      }

      const permissionMatch = /^\/api\/permissions\/([^/]+)$/.exec(pathname);
      if (permissionMatch) {
        const id = decodeURIComponent(permissionMatch[1]);
        const entry = permissions.get(id);
        if (!entry) return send(res, 404, { ok: false, error: 'permission not found' });
        permissions.delete(id);
        const optionId = String(body.optionId || '');
        entry.respond(optionId);
        if (shell.services.settleApproval) shell.services.settleApproval(id, optionId);
        return send(res, 200, { ok: true });
      }

      return send(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      return send(res, 500, { ok: false, error: error.message });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => send(res, 500, { ok: false, error: error.message }));
  });
  // 插件宿主：整包装载移动端插件，网络层与控制面由插件自己装配（见 plugin-host.js）。
  // 默认关，DSH_DESKTOP_PLUGIN_HOST=1 才起；接管插件注册的非移动路由。
  const pluginPackageDir = () => {
    // 随包那份是基线，从桌面发布源装过的更新版只有比它新才用 —— 见 chooseStartupPackage 的说明。
    const bundledDir = bundledPackageDir || null;
    let current = null;
    try {
      const manager = resolveDep('packageManager');
      const state = manager && typeof manager.status === 'function' ? manager.status() : null;
      current = state && state.current ? state.current : null;
    } catch { /* 读不到指针就用随包的 */ }
    const chosen = chooseStartupPackage({ bundledDir, current });
    return chosen ? chosen.dir : null;
  };
  const pluginHost = process.env.DSH_DESKTOP_PLUGIN_HOST === '1'
    ? createPluginHost({
      packageDir: pluginPackageDir,
      server,
      logger: console,
      services: shell.services,
    })
    : null;
  if (pluginHost) ensurePluginHostDefaults(undefined, { packageDir: pluginPackageDir() });
  if (pluginHost) shell.services.dshMobilePluginRuntime = createMobileUpdateRuntime(() => pluginHost.getRuntime());
  server.pluginHost = pluginHost;
  if (pluginHost && runtime) {
    if (shouldDisablePluginSelfUpdate()) disablePluginSelfUpdate();
    scheduleServiceUpdate();
  }
  if (pluginHost) {
    server.on('listening', () => {
      pluginHost.start().then((state) => {
        if (state.state === 'failed') process.stderr.write(`插件宿主未启动: ${state.error}\n`);
      });
    });
  }
  const shellUpgradePaths = {
    '/api/mobile/v1/preview': 'preview',
    '/api/mobile/v1/mux': 'mux',
    '/api/mobile/v1/voice/stream': 'voice',
  };
  let hostUpgrades = null;
  function ensureHostUpgrades() {
    if (hostUpgrades) return hostUpgrades;
    try {
      // 传 getter：同代内引用稳定，换代后自动用新包和新依赖建实例，旧连接保留。
      hostUpgrades = createHostUpgradeServices({
        packageDir: () => process.env.DSH_DESKTOP_PACKAGE,
        deps: () => shell.services.upgradeDeps,
        logger: console,
      });
      shell.services.hostUpgrades = hostUpgrades;
    } catch (error) {
      process.stderr.write(`升级服务装载失败: ${error.message}\n`);
      hostUpgrades = null;
    }
    return hostUpgrades;
  }
  const upgradeRoutes = {
    get(pathname) {
      const key = shellUpgradePaths[pathname];
      if (key) {
        const services = ensureHostUpgrades();
        const service = services && services[key];
        if (service && typeof service.handleUpgrade === 'function') {
          return { id: 'shell', route: { handler: service.handleUpgrade } };
        }
      }
      return generationUpgrades.get(pathname);
    },
  };
  const upgrades = createUpgradeDispatcher({
    routes: upgradeRoutes,
    logger: console,
    contextProvider: () => shell.services.currentContext || null,
  });
  // 插件宿主的升级路由（mux / 语音流 / 预览）先问它，剩下的照旧走分代升级服务。
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url, `http://${HOST}`).pathname;
    if (pluginHost && pluginHost.upgrade(pathname, req, socket, head)) return;
    upgrades.handleUpgrade(req, socket, head);
  });

  function bootstrapInitialPackage() {
    const bundled = bundledPackageDir || process.env.DSH_DESKTOP_PACKAGE || null;
    let current = null;
    try {
      const manager = resolveDep('packageManager');
      const state = manager && typeof manager.status === 'function' ? manager.status() : null;
      current = state && state.current ? state.current : null;
    } catch { /* 读不到指针就只用随包那份 */ }
    // 和插件宿主同一把尺：启动时也要用下载好的新版，不能只认环境变量里的随包目录。
    const chosen = chooseStartupPackage({ bundledDir: bundled, current });
    if (!chosen) return;
    if (chosen.dir !== process.env.DSH_DESKTOP_PACKAGE) process.env.DSH_DESKTOP_PACKAGE = chosen.dir;
    watchSpec = {
      packageDir: chosen.dir,
      entry: process.env.DSH_DESKTOP_ADAPTER || DEFAULT_ADAPTER,
    };
    generations.swap(watchSpec).catch(() => {});
    if (process.env.DSH_DESKTOP_WATCH === '1') startWatch(watchSpec);
  }

  function fullSpecOf(spec) {
    const catalog = resolveDep('agentCatalog');
    const found = catalog && typeof catalog.get === 'function' ? catalog.get(String(spec.agentId || '')) : null;
    return {
      ...spec,
      ...(found && found.agent && found.agent.distribution ? { distribution: found.agent.distribution } : {}),
      ...(found && found.agent && found.agent.vendor ? { vendor: found.agent.vendor } : {}),
    };
  }

  async function connectBootstrapAgent() {
    if (client.connected || !bootstrapSpec) return;
    const fullSpec = fullSpecOf(bootstrapSpec);
    const agentId = String(bootstrapSpec.agentId || '');
    const launcher = resolveDep('agentLauncher');
    let launch;
    if (!launcher || typeof launcher.resolve !== 'function') {
      launch = {
        command: String(bootstrapSpec.command),
        args: Array.isArray(bootstrapSpec.args) ? bootstrapSpec.args.map(String) : [],
        cwd: bootstrapSpec.cwd ? String(bootstrapSpec.cwd) : undefined,
      };
    } else {
      const resolved = launcher.resolve(fullSpec);
      if (!resolved.ok) {
        const error = new Error(resolved.error?.message || '启动前校验失败');
        error.code = resolved.error?.code || 'launch-check-failed';
        throw error;
      }
      launch = resolved.launch;
    }
    await client.connect({ ...launch, createProcess: vendorProcess(fullSpec) || undefined });
    activeAgentId = agentId;
    activeAgentAt = Date.now();
  }

  /** 厂商桌面端（*-desktop）：连的是对方桌面应用自己的共享服务，不打开也不重启窗口。 */
  function isDesktopVendor(vendor) {
    return String(vendor || '').endsWith('-desktop');
  }

  /** 配对读数要等插件宿主装好才有；读不到返回 null，由调用方决定重试还是放弃。 */
  async function pairingRead() {
    try {
      const manager = resolveDep('pairingManager');
      if (!manager || typeof manager.status !== 'function') return null;
      const status = await manager.status();
      return status ? status.paired === true : null;
    } catch {
      return null;
    }
  }

  /**
   * 本机选过 Agent 就在开机后自动连回来。插件宿主是异步装载的，配对读数要等它起来，
   * 所以按拍重试最多 15 秒；一直读不到或没配过手机就不白起 Agent。
   * 厂商桌面端连的是它自己的共享服务，不开也不重启对方的窗口；窗口没接上仍由设备提示交给用户点。
   */
  function autoConnectRememberedAgent() {
    const id = agentChoice.read();
    if (!id) return;
    let attempts = 0;
    const attempt = async () => {
      attempts += 1;
      const paired = await pairingRead();
      if (paired === null && attempts < 30) {
        setTimeout(() => { attempt().catch(() => {}); }, 500);
        return;
      }
      if (paired !== true) return;
      let activation;
      try {
        activation = await callDep('agentRegistry', 'activate', [id]);
      } catch (error) {
        process.stderr.write(`上次选的 Agent 读不出来（${id}）：${error.message}\n`);
        return;
      }
      if (!activation || activation.ok === false || !activation.command) {
        process.stderr.write(`上次选的 Agent 启动不了（${id}），请在界面里重新选一个\n`);
        return;
      }
      const spec = {
        agentId: id,
        command: String(activation.command),
        args: Array.isArray(activation.args) ? activation.args.map(String) : [],
        ...(activation.cwd ? { cwd: String(activation.cwd) } : {}),
      };
      bootstrapSpec = spec;
      try {
        await connectBootstrapAgent();
      } catch (error) {
        process.stderr.write(`上次选的 Agent 自动连接失败：${error.message}\n`);
      }
    };
    void attempt().catch((error) => process.stderr.write(`自动连接 Agent 出错：${error.message}\n`));
  }

  function bootstrapAgent() {
    if (serverMode !== 'device') return;
    const raw = process.env.DSH_DESKTOP_AGENT;
    if (!raw) {
      autoConnectRememberedAgent();
      return;
    }
    try {
      const spec = JSON.parse(raw);
      if (!spec || !spec.command) return;
      bootstrapSpec = spec;
      // 桌面端共享服务只起后端，不碰用户桌面窗口；其它 Agent 等用户在 App 点一下再起。
      if (isDesktopVendor(fullSpecOf(spec).vendor)) {
        connectBootstrapAgent().catch((error) => process.stderr.write(`本机 Agent 启动失败: ${error.message}\n`));
      }
    } catch (error) {
      process.stderr.write(`本机 Agent 配置无效: ${error.message}\n`);
    }
  }

  agentStartNotice = {
    desktopNotice: async () => {
      if (serverMode !== 'device' || client.connected || !bootstrapSpec) return null;
      return {
        id: 'agent-start',
        tone: 'warning',
        title: 'Agent 还没启动',
        body: '这台电脑的 Agent 不会随桌面服务自动打开。点下面的按钮才会按当前预设启动它。',
        action: {
          id: 'start-agent',
          label: '启动 Agent',
          confirm: {
            title: '启动 Agent？',
            body: '会按这台设备选的 Agent 启动一次。',
            confirmLabel: '启动',
            destructive: false,
          },
        },
      };
    },
    runNoticeAction: async (actionId) => {
      if (actionId !== 'start-agent') {
        const error = new Error(`不支持的提示动作: ${actionId || '（空）'}`);
        error.code = 'UNKNOWN_NOTICE_ACTION';
        throw error;
      }
      await connectBootstrapAgent();
      return hostNotice.current();
    },
  };

  function bootstrapSupervisor() {
    const catalog = resolveDep('agentCatalog');
    if (catalog && typeof catalog.refresh === 'function') {
      Promise.resolve(catalog.refresh()).catch((error) => {
        process.stderr.write(`Agent 注册表刷新失败，先用本机清单: ${error.message}\n`);
      });
    }
    const supervisor = resolveDep('deviceSupervisor');
    const result = supervisor && typeof supervisor.list === 'function' ? supervisor.list() : null;
    const devices = result && Array.isArray(result.devices) ? result.devices : [];
    for (const device of devices) {
      const desired = device.desired === undefined ? (device.enabled ? 'running' : 'stopped') : device.desired;
      if (desired === 'running' && supervisor && typeof supervisor.start === 'function') {
        Promise.resolve(supervisor.start(device.id)).catch((error) => {
          process.stderr.write(`设备 ${device.name} 自启失败: ${error.message}\n`);
        });
      }
    }
  }

  function shutdown({ exit = false } = {}) {
    if (shuttingDown) {
      if (exit) process.exit(0);
      return;
    }
    shuttingDown = true;
    for (const res of streams) {
      try { res.end(); } catch { /* 已断开 */ }
      try { res.destroy(); } catch { /* 已断开 */ }
    }
    streams.clear();
    if (watcher) watcher.close();
    // 插件宿主里挂着 sidecar / tailcat / cloudflared 子进程；不 dispose 直接退出会留下孤儿
    // （实测桌面重启后 cloudflared 仍指着旧端口）。异步收口，下面的 close 兜底仍在。
    if (pluginHost && typeof pluginHost.dispose === 'function') {
      void Promise.resolve(pluginHost.dispose()).catch(() => {});
    }
    if (hostUpgrades && hostUpgrades.preview && typeof hostUpgrades.preview.close === 'function') {
      try { hostUpgrades.preview.close(); } catch { /* 退出时不阻塞 */ }
    }
    if (serverMode === 'supervisor') {
      const supervisor = resolveDep('deviceSupervisor');
      if (supervisor && typeof supervisor.shutdown === 'function') Promise.resolve(supervisor.shutdown()).catch(() => {});
    }
    if (lanBridge) lanBridge.close().catch(() => {});
    if (runtime) {
      runtime.historyStore.close();
      runtime.imageStore.close();
    }
    client.close();
    interactionBroker.cancelAll('shutdown');
    // 手机长连接、keep-alive 和升级后的长连接都会拦住 close，主动断掉再收口。
    try { server.closeIdleConnections?.(); } catch { /* 老运行时没有这个接口 */ }
    try { server.closeAllConnections?.(); } catch { /* 老运行时没有这个接口 */ }
    server.close(() => {
      if (exit) process.exit(0);
    });
    if (exit) {
      // 兜底：关停被某个句柄卡住时也不能一直挂着。
      const timer = setTimeout(() => process.exit(0), 1500);
      if (typeof timer.unref === 'function') timer.unref();
    }
  }

  server.startLanBridge = async () => {
    if (lanBridge) return lanBridge.port || Number(process.env.DSH_DESKTOP_LAN_PORT || 0) || 0;
    try {
      const { createLanBridge } = require('./dsh-pairing.js');
      let preferred = Number(process.env.DSH_DESKTOP_LAN_PORT || 0) || 0;
      if (!preferred) {
        try {
          const saved = JSON.parse(fs.readFileSync(path.join(dataHome(), 'relay.json'), 'utf8'));
          preferred = Number(saved && saved.lanPort) || 0;
        } catch {
          preferred = 0;
        }
      }
      let bridge = createLanBridge({ handler: handle, ...(preferred > 0 ? { port: preferred } : {}) });
      let port;
      try {
        port = await bridge.listen();
      } catch (error) {
        if (!preferred) throw error;
        bridge = createLanBridge({ handler: handle });
        port = await bridge.listen();
      }
      lanBridge = bridge;
      process.env.DSH_DESKTOP_LAN_PORT = String(port);
      return port;
    } catch (error) {
      process.stderr.write(`局域网配对入口未启动: ${error.message}\n`);
      return 0;
    }
  };

  server.bootstrapInitialPackage = bootstrapInitialPackage;
  server.bootstrapAgent = bootstrapAgent;
  server.bootstrapSupervisor = bootstrapSupervisor;
  server.mode = serverMode;
  // 只给同进程测试用；令牌不进任何 HTTP 响应与日志。
  Object.defineProperty(server, 'controlToken', { value: controlToken, enumerable: false });
  Object.defineProperty(server, 'client', { value: client, enumerable: false });
  Object.defineProperty(server, 'shell', { value: shell, enumerable: false });
  server.shutdown = shutdown;
  return server;
}

module.exports = { createServer, ensurePluginHostDefaults, resolveActivation, optionIdForOutcome, vendorProcessOf, shouldDisablePluginSelfUpdate, watchdogPidOf, createMobileUpdateRuntime, useReachableDownloadUrl };

if (require.main === module) {
  const lock = acquireSingleInstance(defaultMode());
  if (!lock.ok) {
    process.stderr.write(`AI-HUB Server 已经在运行（进程 ${lock.pid}），这次启动退出\n`);
    process.exit(0);
  }
  process.on('exit', () => lock.release());
  const server = createServer();
  server.on('error', (error) => {
    if (error && error.code === 'EADDRINUSE') {
      process.stderr.write(`端口 ${PORT} 已被占用，AI-HUB Server 无法启动\n`);
    } else {
      process.stderr.write(`AI-HUB Server 启动失败: ${error && error.message ? error.message : error}\n`);
    }
    process.exit(1);
  });
  // 父进程（桌面外壳）被强杀时 Drop 不保证执行，这里自己盯着它：父进程没了就退出，
  // 避免留下占着端口的孤儿核心。
  // 桌面外壳走 PARENT_PID（同时决定不随插件自更新）；总控槽位的看门狗单独给 SUPERVISOR_PID，
  // 且优先于从外壳继承来的 PARENT_PID，不改槽位自己的更新/换代行为。
  const parentPid = watchdogPidOf();
  if (Number.isInteger(parentPid) && parentPid > 0) {
    const watchdog = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        process.exit(0);
      }
    }, 3000);
    if (typeof watchdog.unref === 'function') watchdog.unref();
  }

  server.listen(PORT, HOST, () => {
    process.stderr.write(`AI-HUB Server${server.mode === 'supervisor' ? '总控' : '设备'}服务: http://${HOST}:${PORT}\n`);
    if (server.mode === 'supervisor') {
      server.bootstrapSupervisor();
    } else {
      server.bootstrapAgent();
      if (server.pluginHost) {
        // 插件宿主接管后局域网监听归插件的 sidecar，桌面端不再自己开一条桥，
        // 否则两个进程抢同一个入口、状态里的端口还会被写成 0。
        void server.bootstrapInitialPackage();
      } else {
        void server.startLanBridge().finally(() => server.bootstrapInitialPackage());
      }
    }
  });
  process.on('SIGINT', () => server.shutdown({ exit: true }));
  process.on('SIGTERM', () => server.shutdown({ exit: true }));
}
