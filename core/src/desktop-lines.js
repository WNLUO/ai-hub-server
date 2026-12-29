/**
 * 2026-12-23：桌面端共用的下载线路清单读取与验签。
 * 与手机 App 的线路清单同一份签名文件、同一把公钥；多线路只多在这里派生基址，
 * 不把签名和下载地址绑死，外壳与核心各自按清单顺序回退。
 * 2026-12-29：清单源本就并发，超时收紧到 4 秒，避免一条慢源拖住整个更新检查。
 */
'use strict';

const crypto = require('node:crypto');

const LINES_PUBLIC_KEY = 'AePLlleE3RPPbOUqjDj6627h/60ezWyLZsK3K3cT1JQ=';
const LINES_SOURCES = Object.freeze([
  'https://app.wnluo.com/api/public/download-lines-manifest',
  'https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/releases/download/lines/lines.json',
  'https://ai-hub.wnluo.com/download-lines.json',
  'https://ai-hub-app-download-de-cdn.uxu.me/lines.json',
  'https://ai-hub-app-download-us-1.uxu.me/lines.json',
  'https://ai-hub-app-download-jp-1.uxu.me/lines.json',
]);
const DEFAULT_TIMEOUT_MS = 4000;
const SPKI_PEM = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAePLlleE3RPPbOUqjDj6627h/60ezWyLZsK3K3cT1JQ=\n-----END PUBLIC KEY-----\n';

function canonical(raw) {
  return JSON.stringify({ lines: raw.lines, updated_at: raw.updated_at, version: raw.version });
}

function verifyLinesSignature(raw, publicKey = SPKI_PEM) {
  if (!raw || typeof raw.signature !== 'string' || !Array.isArray(raw.lines)) return false;
  try {
    return crypto.verify(null, Buffer.from(canonical(raw)), crypto.createPublicKey(publicKey), Buffer.from(raw.signature.trim(), 'base64'));
  } catch {
    return false;
  }
}

/** 从验过的清单里取桌面端各产品的基址，按清单顺序去重；忽略没有桌面产物的线路。 */
function lineBases(raw, publicKey = SPKI_PEM) {
  const result = { server: [], launcher: [] };
  if (!raw || !Array.isArray(raw.lines) || !verifyLinesSignature(raw, publicKey)) return result;
  for (const line of raw.lines) {
    if (!line || line.enabled === false || !line.artifacts || !line.artifacts.desktop) continue;
    const desktop = line.artifacts.desktop;
    for (const product of ['server', 'launcher']) {
      const template = desktop[product];
      if (typeof template !== 'string') continue;
      const at = template.indexOf('{asset}');
      if (at < 0) continue;
      const base = template.slice(0, at).replace(/\/+$/, '');
      if (/^https:\/\//.test(base) && !result[product].includes(base)) result[product].push(base);
    }
  }
  return result;
}

let cached = null;

async function fetchDesktopLines({ fetchImpl = globalThis.fetch, sources = LINES_SOURCES, timeoutMs = DEFAULT_TIMEOUT_MS, publicKey = SPKI_PEM } = {}) {
  const results = await Promise.all(sources.map(async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { redirect: 'follow', cache: 'no-store', signal: controller.signal });
      if (!res || !res.ok) return null;
      const raw = await res.json();
      return verifyLinesSignature(raw, publicKey) ? raw : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }));
  // 取 updated_at 最新的一份；CDN 缓存落后不会让桌面端拿到旧线路。
  const fresh = results.filter(Boolean).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0] || null;
  if (fresh) cached = fresh;
  return fresh || cached;
}

function cachedLineBases() {
  return lineBases(cached);
}

module.exports = {
  LINES_PUBLIC_KEY,
  LINES_SOURCES,
  canonical,
  verifyLinesSignature,
  lineBases,
  fetchDesktopLines,
  cachedLineBases,
};
