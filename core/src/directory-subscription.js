'use strict';

// 2026-12-13：桌面端的总控订阅腿。只订阅、不绑定：拿配对回包存下的实例号、读令牌与 HK
// 连总控的应用订阅口，首份快照和之后的变化都解成线路候选；解不开就当没查到，离线就清空。
// 连接/时钟全部注入，模块本身无网络、无文件、无定时器依赖，测试用假连接即可。

const crypto = require('node:crypto');

const ENVELOPE_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const AEAD = 'aes-256-gcm';
const AAD_PREFIX = 'dsh-history-v1';
// 总控那份密文是上报端用历史 blob 同款信封封的；线路那格的 scope 与旧上报口一致。
const CONTROL_SCOPE = 'control';
const WATCH_FRAME = JSON.stringify({ type: 'watch' });
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_COOLDOWN_MS = 1500;
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_ROUTES = 16;

function textOf(value) {
  if (typeof value === 'string') return value.trim();
  return '';
}

function b64urlOf(value) {
  const text = textOf(value);
  if (!text || !/^[A-Za-z0-9_-]*={0,2}$/.test(text)) throw new Error('bad base64url');
  return Buffer.from(text, 'base64url');
}

function keyBytes(hk) {
  const buf = Buffer.isBuffer(hk) ? hk : (typeof hk === 'string' ? b64urlOf(hk) : null);
  if (!buf || buf.length !== KEY_BYTES) throw new Error('history key must be 32 bytes');
  return buf;
}

function hasConfiguredKey(hk) {
  try { keyBytes(hk); return true; } catch { return false; }
}

/** https→wss、http→ws；总控的应用订阅口挂在同一前缀下。 */
function directoryWsUrl(baseUrl) {
  return textOf(baseUrl).replace(/\/+$/, '').replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
}

function emptyRoutes() {
  return { relay: [], lan: [], ipv6: [], tcp: [], direct: [], cf: [], custom: [], other: [] };
}

function hostnameOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

/**
 * 解密后的地址清单按通道分组。custom 先预扫占住地址，免得同址的兼容副本把线路顶掉；
 * 表外的 kind 单独一组，合并候选时排最后。空 URL 只在 tcp 那格有意义（上报端说目标清掉了）。
 */
function mapDirectoryAddresses(addresses) {
  const out = emptyRoutes();
  const list = Array.isArray(addresses) ? addresses : [];
  const customUrls = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object' || item.kind !== 'custom') continue;
    const url = textOf(item.url);
    if (!url || customUrls.has(url) || out.custom.length >= MAX_ROUTES) continue;
    customUrls.add(url);
    out.custom.push({
      url,
      name: textOf(item.name).slice(0, 80),
      transport: item.transport === 'tcp' ? 'tcp' : 'http',
    });
  }
  out.tcpDeclared = false;
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const kind = textOf(item.kind);
    const url = textOf(item.url);
    if (kind === 'tcp') out.tcpDeclared = true;
    if (kind === 'custom') continue;
    if (kind !== 'tcp' && !url) continue;
    if (url && (seen.has(url) || customUrls.has(url))) continue;
    if (url) seen.add(url);
    if (kind === 'relay') out.relay.push(url);
    else if (kind === 'ipv6') out.ipv6.push(url);
    else if (kind === 'tcp') { if (url) out.tcp.push(url); }
    else if (kind === 'direct') out.direct.push(url);
    else if (kind === 'cf') out.cf.push(url);
    else if (kind === 'lan') out.lan.push(url);
    else out.other.push(url);
  }
  return out;
}

/** 信封里那格健康状态：只认形状对的值，坏值当「不知道」，绝不半截采纳。 */
function mapDirectoryHealth(plain) {
  if (!plain || typeof plain !== 'object') return null;
  const meta = plain.meta && typeof plain.meta === 'object' ? plain.meta : {};
  const relay = textOf(meta.connectedRelay).replace(/\/+$/, '');
  return {
    connectedRelay: /^https?:\/\//i.test(relay) ? relay : '',
    relayConnected: meta.relayConnected === true,
    at: Number.isFinite(meta.at) ? meta.at : 0,
  };
}

/**
 * 总控密文 → 线路与健康状态。信封是历史 blob 那套（v/z/n/c，AES-256-GCM，
 * AAD `dsh-history-v1|<scope>|<instanceId>`），scope 取 `control`。
 * 认证不过、版本不对、地址清单不是数组都返回 null，绝不拿半截明文去拨号。
 */
function decodeDirectoryPayload(payload, instanceId, historyKey) {
  if (typeof payload !== 'string' || !payload || payload.length > MAX_PAYLOAD_BYTES * 2) return null;
  let envelope;
  try { envelope = JSON.parse(payload); } catch { return null; }
  if (!envelope || envelope.v !== ENVELOPE_VERSION || envelope.z !== 0
    || typeof envelope.n !== 'string' || typeof envelope.c !== 'string') return null;
  let key;
  let nonce;
  let cipher;
  try {
    key = keyBytes(historyKey);
    nonce = b64urlOf(envelope.n);
    cipher = b64urlOf(envelope.c);
  } catch { return null; }
  if (nonce.length < NONCE_BYTES || cipher.length < TAG_BYTES) return null;
  try {
    const decipher = crypto.createDecipheriv(AEAD, key, nonce.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(`${AAD_PREFIX}|${CONTROL_SCOPE}|${textOf(instanceId)}`));
    decipher.setAuthTag(cipher.subarray(cipher.length - TAG_BYTES));
    const plainBytes = Buffer.concat([
      decipher.update(cipher.subarray(0, cipher.length - TAG_BYTES)),
      decipher.final(),
    ]);
    const plain = JSON.parse(plainBytes.toString('utf8'));
    if (!plain || !Array.isArray(plain.addresses)) return null;
    return { routes: mapDirectoryAddresses(plain.addresses), health: mapDirectoryHealth(plain) };
  } catch {
    return null;
  }
}

function candidateOf(url, extra) {
  const value = textOf(url);
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return {
    url: value,
    address: parsed.hostname,
    ...(extra && typeof extra === 'object' ? extra : {}),
  };
}

function candidateList(rows) {
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const url = row && typeof row === 'object' ? row.url : row;
    const item = candidateOf(url, row && typeof row === 'object' && row.name ? { name: row.name } : null);
    if (!item || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}

function uniqueUrls(rows) {
  const out = [];
  const seen = new Set();
  for (const url of rows) {
    const value = textOf(url);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function messageText(data) {
  if (data && typeof data === 'object' && !Buffer.isBuffer(data) && !ArrayBuffer.isView(data)) return data;
  if (typeof data === 'string') return data;
  try { return Buffer.from(data).toString('utf8'); } catch { return ''; }
}

function listen(target, type, handler) {
  if (!target) return () => {};
  if (typeof target.addEventListener === 'function') {
    target.addEventListener(type, handler);
    return () => { try { target.removeEventListener?.(type, handler); } catch {} };
  }
  if (typeof target.on === 'function') {
    target.on(type, handler);
    return () => { try { target.off?.(type, handler); } catch {} };
  }
  return () => {};
}

/** 缺省连接只在显式 refresh 时创建；令牌只走 Authorization 头，不进 URL。 */
function defaultConnect({ url, token }) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== 'function') return null;
  return new WS(url, { headers: { authorization: `Bearer ${token}` } });
}

/**
 * @param {object} options
 * @param {string} options.instanceId 配对状态里的实例号
 * @param {string} options.baseUrl 总控地址（配对回包里的 directory.baseUrl）
 * @param {string} options.token 总控读令牌（只在加密回包里给）
 * @param {string|Buffer} options.historyKey 实例历史密钥
 * @param {(args: object) => any} [options.connect] 连接假体 / 自定义连接；缺省用全局 WebSocket
 * @param {number} [options.timeoutMs] 首份快照的等待窗口
 * @param {number} [options.cooldownMs] 触发合并窗口，避免换网时反复重连
 * @param {(status: object) => void} [options.onCandidateChange] 线路变化回调
 */
function createDirectorySubscription(options = {}) {
  const instanceId = textOf(options.instanceId);
  const baseUrl = textOf(options.baseUrl);
  const token = textOf(options.token);
  const historyKey = options.historyKey;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const cooldownMs = Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0 ? options.cooldownMs : DEFAULT_COOLDOWN_MS;
  const connect = typeof options.connect === 'function' ? options.connect : defaultConnect;
  const configured = Boolean(instanceId && baseUrl && token && hasConfiguredKey(historyKey));

  let socket = null;
  let detachers = [];
  let generation = 0;
  let closed = false;
  let lastStart = 0;
  let timer = null;
  let watchSent = false;
  let current = {
    online: null, offline: false, reason: 'idle', routes: emptyRoutes(), health: null, at: 0,
  };

  function notify() {
    const callback = options.onCandidateChange;
    if (typeof callback !== 'function') return;
    try { callback(status()); } catch { /* 回调失败不影响订阅 */ }
  }

  function stopSocket() {
    clearTimeout(timer);
    timer = null;
    const old = socket;
    socket = null;
    for (const detach of detachers) { try { detach(); } catch {} }
    detachers = [];
    try { old?.close?.(); } catch { /* 已经断掉的连接不用管 */ }
  }

  function handleFrame(raw) {
    const msg = messageText(raw);
    let data;
    try { data = typeof msg === 'string' ? JSON.parse(msg) : msg; } catch { return; }
    if (!data || typeof data !== 'object') return;
    const owner = textOf(data.instance_id);
    if (owner && owner !== instanceId) return;
    if (data.type === 'offline') {
      current = { online: false, offline: true, reason: 'offline', routes: emptyRoutes(), health: null, at: 0 };
      notify();
      return;
    }
    if (data.type !== 'snapshot' && data.type !== 'update') return;
    if (data.type === 'snapshot' && data.online === false) {
      current = { online: false, offline: true, reason: 'absent', routes: emptyRoutes(), health: null, at: 0 };
      notify();
      return;
    }
    clearTimeout(timer);
    timer = null;
    current.online = true;
    current.offline = false;
    current.reason = data.type === 'snapshot' ? 'snapshot' : 'update';
    const decoded = decodeDirectoryPayload(data.payload, instanceId, historyKey);
    if (!decoded) {
      current.routes = emptyRoutes();
      current.health = null;
      current.at = 0;
    } else {
      current.routes = decoded.routes;
      current.health = decoded.health;
      current.at = Date.now();
    }
    notify();
  }

  function sendWatch(target, mine) {
    if (watchSent || mine !== generation) return;
    watchSent = true;
    try { target?.send?.(WATCH_FRAME); } catch { stopSocket(); }
  }

  /**
   * 只在启动、换网、现有线路都拨不通时由调用方触发；平时没有任何主动请求。
   * 同一窗口内重复触发合并成一次，换令牌/实例号时旧连接先断。
   */
  async function refresh(reason = 'manual', { force = false } = {}) {
    if (closed || !configured) return false;
    const now = Date.now();
    if (!force && now - lastStart < cooldownMs) return false;
    lastStart = now;
    generation += 1;
    const mine = generation;
    stopSocket();
    watchSent = false;
    const url = `${directoryWsUrl(baseUrl)}/ws/app?instanceId=${encodeURIComponent(instanceId)}`;
    try {
      const opened = await Promise.resolve(connect({ url, token, instanceId, timeoutMs }));
      if (!opened || mine !== generation || closed) {
        try { opened?.close?.(); } catch {}
        return false;
      }
      socket = opened;
      current.reason = reason;
      detachers = [
        listen(opened, 'open', () => sendWatch(opened, mine)),
        listen(opened, 'message', (data) => { if (mine === generation) handleFrame(data); }),
        listen(opened, 'error', () => { if (mine === generation) current.reason = 'error'; }),
        listen(opened, 'close', () => {
          if (mine !== generation) return;
          socket = null;
          current.reason = 'closed';
        }),
      ];
      if (opened.readyState === 1 || opened.readyState === 'OPEN') sendWatch(opened, mine);
      timer = setTimeout(() => {
        if (mine === generation && socket === opened && !current.at) stopSocket();
      }, timeoutMs);
      timer.unref?.();
      return true;
    } catch {
      if (mine === generation) current.reason = 'error';
      return false;
    }
  }

  function status() {
    const routes = current.routes;
    return {
      configured,
      online: current.online,
      offline: current.offline,
      reason: current.reason,
      at: current.at,
      health: current.health ? { ...current.health } : null,
      routes: {
        relay: routes.relay.length, lan: routes.lan.length, ipv6: routes.ipv6.length,
        tcp: routes.tcp.length, direct: routes.direct.length, cf: routes.cf.length,
        custom: routes.custom.length, other: routes.other.length,
      },
    };
  }

  /** 只有在线且解开了密文才给候选；表外线路排最后。 */
  function candidates() {
    if (!current.online || current.offline) return { lan: [], ipv6: [], relay: [], tcp: [] };
    const r = current.routes;
    const httpCustom = r.custom.filter((row) => row.transport !== 'tcp');
    return {
      lan: candidateList([...r.lan, ...r.direct, ...r.cf, ...httpCustom, ...r.other]),
      ipv6: candidateList(r.ipv6),
      relay: uniqueUrls(r.relay),
      tcp: r.tcp.slice(),
    };
  }

  function close() {
    closed = true;
    generation += 1;
    stopSocket();
    current = { online: null, offline: false, reason: 'closed', routes: emptyRoutes(), health: null, at: 0 };
  }

  return { configured, refresh, close, status, candidates };
}

module.exports = {
  createDirectorySubscription,
  decodeDirectoryPayload,
  mapDirectoryAddresses,
  directoryWsUrl,
  WATCH_FRAME,
};
