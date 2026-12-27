'use strict';

// 2026-12-16：局域网桥关闭时主动断开长连接，避免退出被手机连接拖住。
// 2026-12-13：装配总控订阅这条新腿——配对回包里的目录地址/令牌/HK 落本机凭据区，
// 再把总控解出的线路合进 lanCandidates / ipv6Candidates；没配就原样走局域网机制。
// 2026-12-12：桌面端的配对装配层。装好的移动端插件包里已有出码、换码、凭据校验、
// 权限判定和局域网桥接的全部实现，这里只做装配：先把环境变量指向桌面自己的数据目录，
// 再按包内路径 require 七个模块，最后把它们接到生成层与移动路由表上。
// 凭据库刻意走普通 require：带 ?v= 的动态 import 会另起一份 CJS 实例，签发侧与校验侧
// 就会各看一份凭据库。这里也不碰凭据库的 setReadOnly。

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createDirectorySubscription } = require('./directory-subscription.js');

const CREDENTIALS_FILE = 'relay-device-credentials.json';
const DIRECTORY_CREDENTIALS_FILE = 'directory-credentials.json';
const DIRECTORY_SUBSCRIPTION = Symbol('dsh-pairing.directory');

const MODULES = {
  core: 'lib/relay/core.js',
  pairingPayload: 'lib/relay/pairing-payload.cjs',
  pairingApproval: 'lib/relay/pairing-policy.js',
  credentials: 'dsh-mobile-credentials/lib/credentials.js',
  e2eeRequest: 'lib/shared/e2ee-request.js',
  permissions: 'lib/mobile/permissions.js',
  lanNetwork: 'lib/relay/lan-network.cjs',
};

/** 必须在加载任何插件模块前调用；缺包时明确报错，不造空实现。 */
function requireModule(dir, rel) {
  const abs = path.resolve(dir, rel);
  if (!fs.existsSync(abs)) {
    throw new Error(`[dsh-pairing] 插件包缺少模块 ${rel}：${abs}（请先安装完整的移动端插件包）`);
  }
  return require(abs);
}

function needFn(value, label) {
  if (typeof value !== 'function') throw new Error(`[dsh-pairing] 插件模块的 ${label} 不是函数`);
  return value;
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function credentialsDir() {
  const file = process.env.DEVICE_CREDENTIALS_FILE;
  if (typeof file === 'string' && file.trim()) return path.dirname(path.resolve(file));
  const home = process.env.DSH_HOME;
  return typeof home === 'string' && home.trim() ? path.resolve(home) : null;
}

/** 三件套只在配对加密回包里给；落本机凭据区，既不回面板也不进日志与诊断附件。 */
function storeDirectoryCredentials(directory) {
  if (!directory || typeof directory !== 'object') return false;
  const baseUrl = firstText(directory.baseUrl, directory.url);
  const token = firstText(directory.token, directory.readToken);
  const historyKey = firstText(directory.historyKey);
  const home = credentialsDir();
  if (!baseUrl || !token || !historyKey || !home) return false;
  try {
    fs.mkdirSync(home, { recursive: true });
    const file = path.join(home, DIRECTORY_CREDENTIALS_FILE);
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
    fs.writeFileSync(file, JSON.stringify({ ...saved, baseUrl, token, historyKey }), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function loadDirectoryCredentials() {
  const home = credentialsDir();
  if (!home) return null;
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(home, DIRECTORY_CREDENTIALS_FILE), 'utf8'));
    if (!saved || typeof saved !== 'object') return null;
    return {
      baseUrl: firstText(saved.baseUrl),
      token: firstText(saved.token),
      historyKey: firstText(saved.historyKey),
    };
  } catch {
    return null;
  }
}

/** 老调用方（不带 runtime）用最后一次 loadRuntime 的结果；带 runtime 的显式传参优先。 */
let currentRuntime = null;

function prepareDataDir(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('[dsh-pairing] dataDir 必须是非空目录');
  }
  const home = path.resolve(dataDir);
  fs.mkdirSync(home, { recursive: true });
  process.env.DSH_HOME = home;
  process.env.DEVICE_CREDENTIALS_FILE = path.join(home, CREDENTIALS_FILE);
  return dataDir;
}

function createInvite(state, lanPort, runtime) {
  const pairing = (runtime || currentRuntime || {}).pairingPayload;
  needFn(pairing && pairing.pairingPayload, 'pairingPayload');
  needFn(pairing && pairing.pairingText, 'pairingText');
  needFn(pairing && pairing.pairingHasAddress, 'pairingHasAddress');
  const built = pairing.pairingPayload(state, lanPort);
  const payload = built && built.payload && typeof built.payload === 'object' ? built.payload : built;
  if (built && built.directory) storeDirectoryCredentials(built.directory);
  return {
    payload,
    text: pairing.pairingText(payload),
    hasAddress: Boolean(pairing.pairingHasAddress(payload)),
  };
}

/** 一次调用同时换 pairingCode 与 pairingTicket 并落盘；不要再自己改其中一格。 */
function rotatePairingFor(state, runtime) {
  const core = (runtime || currentRuntime || {}).core;
  needFn(core && core.rotatePairing, 'core.rotatePairing');
  return core.rotatePairing(state);
}

function getHistoryKeyFor(state, runtime) {
  const core = (runtime || currentRuntime || {}).core;
  needFn(core && core.ensureHistoryKey, 'core.ensureHistoryKey');
  return core.ensureHistoryKey(state);
}

/** 给 createGuarded 的钩子：密钥只按 keyId 查凭据库，请求体只读原始字节。 */
function guardedExtras(runtime, state) {
  const r = runtime || {};
  const credentials = r.credentials;
  const e2eeRequest = r.e2eeRequest;
  const permissions = r.permissions;
  needFn(credentials && credentials.findByKeyId, 'credentials.findByKeyId');
  needFn(e2eeRequest && e2eeRequest.readRawBody, 'e2eeRequest.readRawBody');
  needFn(permissions && permissions.resolvePermission, 'permissions.resolvePermission');
  needFn(permissions && permissions.hasPermission, 'permissions.hasPermission');
  const instanceId = state && state.instanceId;
  return {
    envelope: {
      keyFor: (keyId) => credentials.findByKeyId(instanceId, keyId),
      readBody: e2eeRequest.readRawBody,
    },
    permission: {
      resolve: permissions.resolvePermission,
      has: permissions.hasPermission,
    },
  };
}

function loadRuntime({ dir, connect = null, directoryCooldownMs } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('[dsh-pairing] loadRuntime 需要 { dir }');

  const core = requireModule(dir, MODULES.core);
  const pairingPayload = requireModule(dir, MODULES.pairingPayload);
  const pairingApproval = requireModule(dir, MODULES.pairingApproval);
  const credentials = requireModule(dir, MODULES.credentials);
  const e2eeRequest = requireModule(dir, MODULES.e2eeRequest);
  const permissions = requireModule(dir, MODULES.permissions);
  const lanNetwork = requireModule(dir, MODULES.lanNetwork);

  // 实例身份、配对码与票据只能生成一份。插件宿主与分代适配会各自 loadState，首次启动时
  // relay.json 若只有「开关 + 端口」的半份内容（ensurePluginHostDefaults 先写的那份），
  // 两边会各自生成一个 instanceId：后写者覆盖文件，先加载的那份内存状态却再也对不上，
  // 配对请求于是必报 401。在返回给任何加载者之前先把完整状态落盘，后来者读到的就是同一份。
  try {
    if (typeof core.loadState === 'function' && typeof core.saveState === 'function') {
      let raw = null;
      try { raw = JSON.parse(fs.readFileSync(core.STATE_FILE, 'utf8')); } catch { /* 缺文件或坏文件 */ }
      const complete = raw && typeof raw.instanceId === 'string' && raw.instanceId
        && typeof raw.pairingTicket === 'string' && raw.pairingTicket;
      // 只在身份不完整时补写，避免每次换代都覆盖插件宿主刚刚落盘的新状态。
      if (!complete) core.saveState(core.loadState());
    }
  } catch { /* 状态写不了时仍按原路径继续，具体故障由后续读取给出 */ }

  needFn(core.rotatePairing, 'core.rotatePairing');
  needFn(core.ensureHistoryKey, 'core.ensureHistoryKey');
  needFn(pairingPayload.pairingPayload, 'pairingPayload');
  needFn(pairingPayload.pairingText, 'pairingText');
  needFn(pairingPayload.pairingHasAddress, 'pairingHasAddress');
  needFn(pairingApproval.evaluate, 'pairingApproval.evaluate');
  needFn(pairingApproval.hostPlatform, 'pairingApproval.hostPlatform');
  needFn(credentials.findByKeyId, 'credentials.findByKeyId');
  needFn(e2eeRequest.readRawBody, 'e2eeRequest.readRawBody');
  needFn(permissions.resolvePermission, 'permissions.resolvePermission');
  needFn(permissions.hasPermission, 'permissions.hasPermission');
  needFn(lanNetwork.lanCandidates, 'lanCandidates');
  needFn(lanNetwork.ipv6Candidates, 'ipv6Candidates');

  const runtime = {
    core,
    credentials,
    pairingApproval,
    lanCandidates: lanNetwork.lanCandidates,
    ipv6Candidates: lanNetwork.ipv6Candidates,
    createInvite: (state, lanPort) => createInvite(state, lanPort, runtime),
    rotatePairingFor: (state) => rotatePairingFor(state, runtime),
    getHistoryKeyFor: (state) => getHistoryKeyFor(state, runtime),
    // 集成方既可能只传 state，也可能按 createGuarded 那边的形状把 runtime/state 一起传来。
    guardedExtras: (a, b) => (a && a.credentials ? guardedExtras(a, b) : guardedExtras(runtime, a)),
    buildMobileDeps: (deps, r, state) => buildMobileDeps(deps, r || runtime, state || runtime.state),
  };
  // 内部钩子不进公开形状，但 guardedExtras(runtime, state) 仍能取到同一批模块实例。
  Object.defineProperty(runtime, 'pairingPayload', { value: pairingPayload });
  Object.defineProperty(runtime, 'e2eeRequest', { value: e2eeRequest });
  Object.defineProperty(runtime, 'permissions', { value: permissions });
  Object.defineProperty(runtime, DIRECTORY_SUBSCRIPTION, {
    value: { key: '', subscription: null, connect, cooldownMs: directoryCooldownMs }, writable: true,
  });
  currentRuntime = runtime;
  return runtime;
}

/**
 * 部署前提：总控地址与读令牌由远端在配对加密回包的 `directory` 里给出，落本机凭据区
 *（`~/.dsh-desktop/directory-credentials.json`，`DSH_DESKTOP_HOME` 可改），HK 走插件取值器。
 * 三样缺一、或总控里没有这台设备，就静默退回局域网机制：不拨号、不写日志与诊断附件。
 */
function directoryFor(runtime, state) {
  if (!runtime || !runtime[DIRECTORY_SUBSCRIPTION]) return null;
  const saved = loadDirectoryCredentials() || {};
  const nested = state && state.directory && typeof state.directory === 'object' ? state.directory : {};
  const instanceId = firstText(state && state.instanceId, nested.instanceId);
  const baseUrl = firstText(nested.baseUrl, nested.url, saved.baseUrl, state && state.directoryBaseUrl);
  const token = firstText(nested.token, nested.readToken, saved.token, state && state.directoryToken, state && state.readToken);
  if (!instanceId || !baseUrl || !token) return null;
  let historyKey = firstText(nested.historyKey, saved.historyKey, state && state.historyKey);
  if (!historyKey && typeof runtime.getHistoryKeyFor === 'function') {
    try { historyKey = firstText(runtime.getHistoryKeyFor(state)); } catch {}
  }
  if (!historyKey) return null;
  const cache = runtime[DIRECTORY_SUBSCRIPTION];
  const key = [instanceId, baseUrl, token, historyKey].join('\u0000');
  if (cache.key !== key || !cache.subscription) {
    try { cache.subscription?.close?.(); } catch {}
    cache.subscription = createDirectorySubscription({
      instanceId, baseUrl, token, historyKey, connect: cache.connect, cooldownMs: cache.cooldownMs,
    });
    cache.key = key;
  }
  return cache.subscription;
}

function directoryStatus(runtime, state) {
  const subscription = directoryFor(runtime, state);
  return subscription ? subscription.status() : {
    configured: false, online: null, offline: false, reason: 'unconfigured',
    at: 0, health: null, routes: { relay: 0, lan: 0, ipv6: 0, tcp: 0, direct: 0, cf: 0, custom: 0, other: 0 },
  };
}

function refreshDirectory(runtime, state, reason) {
  const subscription = directoryFor(runtime, state);
  return subscription ? subscription.refresh(reason) : Promise.resolve(false);
}

function mergeCandidates(primary, extra) {
  const out = [];
  const seen = new Set();
  for (const row of [...primary, ...extra]) {
    const url = row && typeof row === 'object' ? row.url : row;
    if (typeof url !== 'string' || !url || seen.has(url)) continue;
    seen.add(url);
    out.push(row && typeof row === 'object' ? row : { url });
  }
  return out;
}

/** 路由装配：已有 registerRoute / registerUpgradeRoute / guarded 原样保留，配对依赖补进去。 */
function buildMobileDeps(baseDeps, runtime, state) {
  if (!runtime) throw new Error('[dsh-pairing] buildMobileDeps 需要 runtime');
  const base = baseDeps && typeof baseDeps === 'object' ? baseDeps : {};
  const subscription = directoryFor(runtime, state);
  if (subscription) {
    runtime.directoryStatus = () => directoryStatus(runtime, state);
    runtime.refreshDirectoryCandidates = (reason) => refreshDirectory(runtime, state, reason);
    // 启动那一下只问一次；换网 / 现有线路全失败由调用方调 refreshDirectoryCandidates。
    void subscription.refresh('startup').catch(() => {});
  }
  const wrapped = (fn, kind) => (port) => {
    const primary = Array.isArray(fn) ? fn : (typeof fn === 'function' ? fn(port) : []);
    const extra = subscription ? subscription.candidates()[kind] : [];
    if (Array.isArray(primary) && primary.length === 0 && subscription) {
      void subscription.refresh('routes-exhausted').catch(() => {});
    }
    return mergeCandidates(Array.isArray(primary) ? primary : [], extra || []);
  };
  const lanCandidates = wrapped(runtime.lanCandidates, 'lan');
  const ipv6Candidates = wrapped(runtime.ipv6Candidates, 'ipv6');
  const additions = {
    state,
    core: runtime.core,
    pairingApproval: runtime.pairingApproval,
    credentials: runtime.credentials,
    rotatePairing: () => runtime.rotatePairingFor(state),
    getHistoryKey: () => runtime.getHistoryKeyFor(state),
    lanCandidates,
    ipv6Candidates,
    safeLanCandidates: lanCandidates,
    safeIpv6Candidates: ipv6Candidates,
    lanPortInUse: () => (state && Number(state.lanPort)) || 0,
    directoryStatus: () => directoryStatus(runtime, state),
    refreshDirectoryCandidates: (reason) => refreshDirectory(runtime, state, reason),
  };
  // additions 不含 registerRoute / registerUpgradeRoute / guarded，这几个从 base 原样带过去。
  return { ...base, ...additions };
}

/**
 * 局域网桥：只放行手机路径，控制面一个字都不往局域网露。
 * 端口交给系统分配（port=0），真实端口必须从 address().port 取。
 */
function createLanBridge({ handler, port = 0, host = '0.0.0.0' } = {}) {
  needFn(handler, 'createLanBridge.handler');
  const server = http.createServer((req, res) => {
    const pathname = String((req && req.url) || '').split('?')[0];
    const mobile = pathname === '/api/mobile/v1' || pathname.startsWith('/api/mobile/v1/');
    if (!mobile && pathname !== '/__lan_pair') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    handler(req, res);
  });
  return {
    server,
    get port() {
      const address = server.address();
      return address && typeof address === 'object' ? address.port : 0;
    },
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const address = server.address();
          resolve(address && typeof address === 'object' ? address.port : 0);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((err) => (err ? reject(err) : resolve()));
        // 手机长连接会拦住 close，退出时直接断掉。
        try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* 已关闭 */ }
      });
    },
  };
}

module.exports = {
  prepareDataDir,
  loadRuntime,
  createInvite,
  rotatePairingFor,
  getHistoryKeyFor,
  guardedExtras,
  buildMobileDeps,
  createLanBridge,
};
