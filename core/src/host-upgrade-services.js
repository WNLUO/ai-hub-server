// 2026-12-13：宿主侧升级服务装配——复用装好的插件包里的预览、mux 与语音流。
// 同日补：工厂加载失败、权限钩子缺失与兜底落点写成可诊断日志；QUIC 拨号器保持 null 并注明原因；
// 换代仍用 generations + callAll/sumAll/concatAll 保留旧连接，预览目标安全判据不动。
'use strict';

const path = require('node:path');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '::']);
const RESERVED_SUFFIXES = ['.localhost', '.test', '.local', '.internal', '.lan', '.home.arpa'];
const MUX_PATH = '/api/mobile/v1/mux';

function authAllowed(outcome) {
  if (typeof outcome === 'boolean') return outcome;
  if (outcome && typeof outcome === 'object' && 'ok' in outcome) return Boolean(outcome.ok);
  return false;
}

function numericPorts(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw.forEach === 'function' && typeof raw.has === 'function') {
    const list = [];
    raw.forEach((value) => list.push(value));
    return list;
  }
  return [];
}

function toPortSet(raw) {
  const set = new Set();
  for (const value of numericPorts(raw)) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port <= 65535) set.add(port);
  }
  set.delete(0);
  return set;
}

function parsePreviewTarget(req) {
  let params;
  try {
    params = new URL(String((req && req.url) || '/'), 'http://preview.invalid').searchParams;
  } catch {
    return null;
  }
  const rawPort = params.get('port');
  if (rawPort === null || !/^[0-9]{1,5}$/.test(rawPort)) return null;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const rawHost = params.get('host');
  const host = (rawHost === null ? 'localhost' : String(rawHost).trim().toLowerCase()).replace(/^\[|\]$/g, '');
  if (!host) return null;
  return { port, host, webapp: params.get('mode') === 'webapp' };
}

/** 只认环回 / 私网 / 保留域名；公网目标会把这条管道变成任意目标的中转。 */
function privatePreviewHost(host) {
  if (LOOPBACK_HOSTS.has(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 10
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || a === 127;
  }
  if (host.includes(':')) {
    if (host === '::1') return true;
    const head = parseInt(host.split(':')[0] || '0', 16);
    return !Number.isNaN(head) && ((head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80);
  }
  return RESERVED_SUFFIXES.some((suffix) => host.length > suffix.length && host.endsWith(suffix));
}

/**
 * 握手前的目标边界。与插件包里 preview.js 的判据同一条线：普通预览只拨私网且端口不在
 * protectedPorts；`mode=webapp` 是唯一例外，端口必须恰好是宿主自己的 web 端口、主机必须是
 * 环回或宿主实际绑定地址。放在鉴权钩子里，是为了不依赖底层服务是否自带这道检查。
 */
function safePreviewTarget(req, deps) {
  const target = parsePreviewTarget(req);
  if (!target || !privatePreviewHost(target.host)) return false;
  let protectedList = [];
  try { protectedList = numericPorts(deps.protectedPorts ? deps.protectedPorts() : []); } catch { protectedList = []; }
  if (target.webapp) {
    let ownPort = null;
    let ownHost = '';
    try { ownPort = deps.ownWebPort ? deps.ownWebPort() : null; } catch { ownPort = null; }
    try { ownHost = deps.ownWebHost ? deps.ownWebHost() : ''; } catch { ownHost = ''; }
    const normalized = typeof ownHost === 'string' ? ownHost.trim().toLowerCase().replace(/^\[|\]$/g, '') : '';
    return Number.isInteger(ownPort) && target.port === ownPort
      && (LOOPBACK_HOSTS.has(target.host) || target.host === normalized);
  }
  return !protectedList.some((value) => Number(value) === target.port);
}

function writeRefuse(socket, status, reason, body) {
  if (!socket || socket.destroyed || typeof socket.write !== 'function') return;
  const text = String(body || '');
  const header = `HTTP/1.1 ${status} ${reason}\r\n`
    + 'Content-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(text, 'utf8')}\r\n`
    + 'Connection: close\r\n\r\n';
  try { socket.write(Buffer.concat([Buffer.from(header, 'utf8'), Buffer.from(text, 'utf8')])); } catch { /* 已断 */ }
  try { if (typeof socket.end === 'function') socket.end(); } catch { /* 已断 */ }
  try { if (typeof socket.destroy === 'function') socket.destroy(); } catch { /* 已断 */ }
}

function fallbackPreview() {
  return {
    handleUpgrade: (req, socket) => writeRefuse(socket, 501, 'Not Implemented',
      '预览链路未接入：当前桌面版本没有可用的预览服务，请求不会转发到任何本机端口。\n'),
    reassignInstance: () => {},
    dropDevice: () => 0,
    dropAll: () => 0,
    grants: () => [],
    stats: () => ({ activeStreams: 0, maxStreams: 0 }),
    close: () => {},
  };
}

function fallbackMux() {
  return {
    handleUpgrade: (req, socket) => writeRefuse(socket, 501, 'Not Implemented',
      '对话长连接未接入：当前桌面版本没有可用的 mux 服务。\n'),
    reassignInstance: () => {},
    dropDevice: () => 0,
    dropAll: () => 0,
    connectionCount: () => 0,
    connectedDeviceIds: () => [],
  };
}

function loadFactory(packageDir, relative, exportName, warn) {
  if (typeof packageDir !== 'string' || !packageDir) {
    warn(`未指定插件包目录，无法加载 ${exportName}（${relative}）`);
    return null;
  }
  const file = path.resolve(packageDir, relative);
  let mod = null;
  try {
    mod = require(file);
  } catch (error) {
    warn(`无法加载 ${relative}: ${error && error.message ? error.message : String(error)}`);
    return null;
  }
  const factory = mod && mod[exportName];
  if (typeof factory !== 'function') {
    warn(`${relative} 没有导出 ${exportName}`);
    return null;
  }
  return factory;
}

/**
 * 造出宿主侧三条升级链路。packageDir / deps 可传值或 getter：每次新升级请求都重新解析，
 * 换代时另建实例并保留旧实例——手机上已建立的长连接不摘，新连接落到新代。鉴权、权限与
 * 凭据类回调在调用时读当前 deps；插件工厂必须闭包初始 deps 的那部分，则在新建实例时用
 * 当时代的 deps 创建。
 */
function createHostUpgradeServices({ packageDir, deps, logger } = {}) {
  const EMPTY_DEPS = {};
  const resolvePackageDir = () => (typeof packageDir === 'function' ? packageDir() : packageDir);
  const resolveDeps = () => {
    const value = typeof deps === 'function' ? deps() : deps;
    return value == null ? EMPTY_DEPS : value;
  };

  const debug = (message) => {
    try { if (logger && typeof logger.info === 'function') logger.info(`[host-upgrade] ${message}`); } catch { /* 日志不该影响搬运 */ }
  };
  const warn = (message) => {
    try { if (logger && typeof logger.warn === 'function') logger.warn(`[host-upgrade] ${message}`); } catch { /* 同上 */ }
  };
  const errorText = (error) => (error && error.message ? error.message : String(error));

  function buildInstance(pkg, snapshot) {
    // 回调读当前 deps；getter 出错时退回本代快照，保证老连接仍可判权。
    const depsNow = () => {
      try { return resolveDeps(); } catch { return snapshot; }
    };

    const recordOfRequest = (req, outcome) => {
      const d = depsNow();
      let record = null;
      try { record = typeof d.recordOf === 'function' ? d.recordOf(req) : null; } catch { record = null; }
      if (record == null && outcome && outcome.record) record = outcome.record;
      return record;
    };
    const stamp = (req, record) => {
      const d = depsNow();
      try {
        req.__dshRecord = record || null;
        req.__dshInstanceId = d.instanceId == null ? '' : String(d.instanceId);
      } catch { /* 只读请求也照旧判权 */ }
    };

    const previewAuthorized = (req) => {
      const d = depsNow();
      let outcome = false;
      try { outcome = d.authorized ? d.authorized(req) : false; } catch { outcome = false; }
      if (!authAllowed(outcome)) return false;
      stamp(req, recordOfRequest(req, outcome));
      return safePreviewTarget(req, d);
    };

    // 插件侧 preview.js 的逐路由权限是「不注入就整段跳过」——少钩子不会报错、只会悄悄不校验。
    // 这里在装配时把缺口说清楚，运行时的 safePreviewTarget 闸仍照旧拦公网/非本代 web 端口。
    const missingPreviewHooks = ['resolvePermission', 'hasPermission', 'recordOf']
      .filter((name) => typeof snapshot[name] !== 'function');
    if (missingPreviewHooks.length) {
      warn(`preview 权限钩子缺失（${missingPreviewHooks.join('、')}）：插件侧逐路由权限校验将被跳过`);
    }

    const muxAuthorize = (req) => {
      const d = depsNow();
      let outcome = false;
      try { outcome = d.authorized ? d.authorized(req) : false; } catch { outcome = false; }
      if (!authAllowed(outcome)) return false;
      stamp(req, recordOfRequest(req, outcome));
      let need = null;
      try { need = typeof d.resolvePermission === 'function' ? d.resolvePermission(MUX_PATH, 'GET') : null; } catch { need = 'unknown'; }
      if (need === 'unknown') return false;
      if (need && !(typeof d.hasPermission === 'function' && d.hasPermission(req.__dshRecord, need))) return false;
      return true;
    };
    if (typeof snapshot.resolvePermission !== 'function') {
      warn('mux 权限钩子缺失（resolvePermission）：无法判定所需权限位，升级请求会被拒绝');
    }

    let preview = null;
    const previewFactory = loadFactory(pkg, path.join('lib', 'relay', 'preview.js'), 'createPreviewService', warn);
    if (previewFactory) {
      try {
        preview = previewFactory({
          authorized: previewAuthorized,
          protectedPorts: () => {
            const d = depsNow();
            let raw = [];
            try { raw = d.protectedPorts ? d.protectedPorts() : []; } catch { raw = []; }
            return toPortSet(raw);
          },
          ownWebPort: () => { const d = depsNow(); try { return d.ownWebPort ? d.ownWebPort() : null; } catch { return null; } },
          ownWebHost: () => { const d = depsNow(); try { return d.ownWebHost ? d.ownWebHost() : null; } catch { return null; } },
          // 插件工厂会闭包这组函数引用；换代由新实例用当时代的 deps 重新创建。
          permission: {
            resolve: typeof snapshot.resolvePermission === 'function' ? snapshot.resolvePermission : undefined,
            has: typeof snapshot.hasPermission === 'function' ? snapshot.hasPermission : undefined,
            recordOf: typeof snapshot.recordOf === 'function' ? snapshot.recordOf : undefined,
          },
          onLog: debug,
          // 工厂确实接 quicDialer，但桌面侧没有可用的真实拨号器：现成的实现是插件包里的
          // lib/quic/dialer.js（createQuicPilotDialer），它要中转 UDP 旁挂地址、registerSecret、
          // 插件自己的 quicPilotEnabled 开关和 tailcat 助手二进制才能工作。桌面 upgradeDeps
          // 只带 instanceId，配对身份不含 registerSecret，中转地址与试点开关属于插件配置；
          // 少任一项拼出来的对象只会让每条管道先失败再回落，是骗过类型、不为真的假对象。
          // 保持 null，走工厂原有的 WSS/TCP；要让桌面真用上 QUIC，得先在装配层之外把这几项
          // 作为依赖传进来，再复用插件的工厂而不是另写一个拨号器。
          quicDialer: null,
        });
      } catch (error) {
        warn(`preview 服务创建失败：${errorText(error)}`);
        preview = null;
      }
    }
    if (!preview || typeof preview.handleUpgrade !== 'function') preview = fallbackPreview();

    let mux = null;
    const muxFactory = loadFactory(pkg, path.join('lib', 'mobile', 'mux.js'), 'createMuxService', warn);
    if (muxFactory) {
      try {
        mux = muxFactory({
          upstream: { host: snapshot.upstreamHost, port: snapshot.upstreamPort },
          authorize: muxAuthorize,
          onLog: debug,
        });
      } catch (error) {
        warn(`mux 服务创建失败：${errorText(error)}`);
        mux = null;
      }
    }
    if (!mux || typeof mux.handleUpgrade !== 'function') mux = fallbackMux();

    let voiceStream = null;
    const speech = snapshot.speechToText;
    if (speech && typeof speech.resolve === 'function') {
      try {
        if (speech.resolve().ok) {
          const voiceModule = require(path.join(pkg, 'lib', 'mobile', 'voice', 'stream.js'));
          if (voiceModule && typeof voiceModule.createVoiceStreamService === 'function') {
            voiceStream = voiceModule.createVoiceStreamService({ log: debug });
          } else {
            warn('语音流落到 503 兜底：已配转写服务，但当前包没有导出 createVoiceStreamService');
          }
        }
      } catch (error) {
        warn(`语音流服务创建失败：${errorText(error)}`);
        voiceStream = null;
      }
    }
    const voice = voiceStream
      ? {
        enabled: true,
        handleUpgrade: (req, socket, head, ctx) => {
          const current = depsNow();
          return voiceStream.handleUpgrade(req, socket, head, ctx || {
            get: (name) => (name === 'speechToText' ? current.speechToText : null),
            speechToText: current.speechToText,
          });
        },
        close: () => { if (typeof voiceStream.close === 'function') voiceStream.close(); },
      }
      : {
        enabled: false,
        handleUpgrade: (req, socket) => writeRefuse(socket, 503, 'Service Unavailable',
          '语音流未配置：这台电脑没有语音转写服务；预览与对话长连接不受影响。\n'),
      };

    debug(`服务装载结果：preview=${previewFactory ? 'factory' : 'fallback-501'} `
      + `mux=${muxFactory ? 'factory' : 'fallback-501'} voice=${voice.enabled ? 'enabled' : 'disabled-503'}`);
    if (!previewFactory) warn('preview 落到 501 兜底：当前包没有可用的 createPreviewService');
    if (!muxFactory) warn('mux 落到 501 兜底：当前包没有可用的 createMuxService');

    return { pkg, depsRef: snapshot, preview, mux, voice };
  }

  let current = buildInstance(resolvePackageDir(), resolveDeps());
  const generations = [current];
  let closed = false;

  function refresh() {
    if (closed) return current;
    let pkg;
    let nextDeps;
    try { pkg = resolvePackageDir(); } catch { pkg = current.pkg; }
    try { nextDeps = resolveDeps(); } catch { nextDeps = current.depsRef; }
    if (pkg === current.pkg && nextDeps === current.depsRef) return current;
    current = buildInstance(pkg, nextDeps);
    generations.push(current);
    debug(`检测到换代，已创建新实例（当前共 ${generations.length} 个，旧连接保留）`);
    return current;
  }

  const callAll = (service, name, args) => {
    let count = 0;
    for (const generation of generations) {
      const target = generation[service];
      if (!target || typeof target[name] !== 'function') continue;
      try { target[name](...args); } catch { /* 单个实例出错不影响其余 */ }
      count += 1;
    }
    return count;
  };
  const sumAll = (service, name, args) => {
    let total = 0;
    for (const generation of generations) {
      const target = generation[service];
      if (!target || typeof target[name] !== 'function') continue;
      try {
        const value = target[name](...args);
        if (Number.isFinite(value)) total += value;
      } catch { /* 同上 */ }
    }
    return total;
  };
  const concatAll = (service, name, args) => {
    const result = [];
    for (const generation of generations) {
      const target = generation[service];
      if (!target || typeof target[name] !== 'function') continue;
      try {
        const value = target[name](...args);
        if (Array.isArray(value)) result.push(...value);
      } catch { /* 同上 */ }
    }
    return result;
  };

  const previewFacade = {
    handleUpgrade: (req, socket, head) => refresh().preview.handleUpgrade(req, socket, head),
    reassignInstance: (...args) => callAll('preview', 'reassignInstance', args),
    dropDevice: (...args) => sumAll('preview', 'dropDevice', args),
    dropAll: (...args) => sumAll('preview', 'dropAll', args),
    grants: () => concatAll('preview', 'grants', []),
    stats: () => {
      let activeStreams = 0;
      let maxStreams = 0;
      for (const generation of generations) {
        try {
          const value = generation.preview.stats();
          if (value && typeof value === 'object') {
            if (Number.isFinite(value.activeStreams)) activeStreams += value.activeStreams;
            if (Number.isFinite(value.maxStreams)) maxStreams = Math.max(maxStreams, value.maxStreams);
          }
        } catch { /* 同上 */ }
      }
      return { activeStreams, maxStreams };
    },
    close: () => callAll('preview', 'close', []),
  };

  const muxFacade = {
    handleUpgrade: (req, socket, head) => refresh().mux.handleUpgrade(req, socket, head),
    reassignInstance: (...args) => callAll('mux', 'reassignInstance', args),
    dropDevice: (...args) => sumAll('mux', 'dropDevice', args),
    dropAll: (...args) => sumAll('mux', 'dropAll', args),
    connectionCount: () => sumAll('mux', 'connectionCount', []),
    connectedDeviceIds: () => concatAll('mux', 'connectedDeviceIds', []),
    close: () => callAll('mux', 'close', []),
  };

  const voiceFacade = {
    get enabled() { return refresh().voice.enabled; },
    handleUpgrade: (req, socket, head, ctx) => refresh().voice.handleUpgrade(req, socket, head, ctx),
    close: () => callAll('voice', 'close', []),
  };

  return {
    preview: previewFacade,
    mux: muxFacade,
    voice: voiceFacade,
    close: () => {
      closed = true;
      callAll('preview', 'close', []);
      callAll('mux', 'close', []);
      callAll('voice', 'close', []);
    },
  };
}

module.exports = { createHostUpgradeServices };
