'use strict';

// 2026-12-12：桌面端图片暂存。文件只写本模块自己的目录，id 只认本模块签发的哈希串；
// 超总量淘汰最旧的条目，过期条目在访问时清掉。零新增依赖。
// 2026-12-13：目录旁的 .dsh-img-index.json 存元数据；新建 store 读它重建，扫描只读不删。
// 2026-12-13：内联 data 优先于 uploadId；mediaType/mimeType 双键兼容；默认上限对齐 App。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const DEFAULT_TTL_MS = 24 * 3600 * 1000;

const ALLOWED_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MEDIA_TYPE_SET = new Set(ALLOWED_MEDIA_TYPES);

// 与移动端附件的编号形状一致，方便镜像把 id 当 attachmentId 下发。
const ID_RE = /^sha256:[0-9a-f]{64}$/;
const FILE_PREFIX = 'dsh-img-';
const FILE_SUFFIX = '.bin';
const FILE_NAME_RE = /^dsh-img-[0-9a-f]{64}\.bin$/;
const INDEX_SUFFIX = '.dsh-img-index.json';

const fail = (code, message) => ({ ok: false, error: { code, message } });

/** 从常见图片头量出宽高；认不出来就不带宽高，不猜、不读外部文件。 */
function parseDimensions(buffer) {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      && buffer.toString('ascii', 12, 16) === 'IHDR') {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 10 && (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')) {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let at = 2;
    while (at + 2 <= buffer.length) {
      if (buffer[at] !== 0xff) { at += 1; continue; }
      const marker = buffer[at + 1];
      at += 2;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (at + 2 > buffer.length) break;
      const size = buffer.readUInt16BE(at);
      const sof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (sof && at + 7 <= buffer.length) {
        return { height: buffer.readUInt16BE(at + 3), width: buffer.readUInt16BE(at + 5) };
      }
      if (size < 2) break;
      at += size;
    }
  }
  if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buffer.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
    if (kind === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/** 只认常见图片头，用来确认重建的文件确实是本模块写过的那种图片。 */
function inferMediaType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 6 && (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function createDesktopImageStore({
  dir,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('图片暂存目录不能为空');
  const root = path.resolve(dir);
  const indexFile = `${root}${INDEX_SUFFIX}`;
  fs.mkdirSync(root, { recursive: true });

  const entries = new Map();
  let totalBytes = 0;
  let closed = false;

  const fileFor = (hex) => path.join(root, `${FILE_PREFIX}${hex}${FILE_SUFFIX}`);
  const hexOf = (id) => (ID_RE.test(id) ? id.slice('sha256:'.length) : null);
  const expired = (entry) => Date.now() - entry.createdAt >= ttlMs;

  function readIndex() {
    let text;
    try {
      text = fs.readFileSync(indexFile, 'utf8');
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.entries)) return null;
    return parsed.entries;
  }

  function writeIndex() {
    const payload = JSON.stringify({
      version: 1,
      entries: [...entries.values()].map((entry) => ({
        id: entry.id,
        mediaType: entry.mediaType,
        bytes: entry.bytes,
        createdAt: entry.createdAt,
        refs: [...entry.refs],
        ...(entry.width !== undefined ? { width: entry.width } : {}),
        ...(entry.height !== undefined ? { height: entry.height } : {}),
      })),
    });
    const tmp = `${indexFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, payload);
    try {
      fs.renameSync(tmp, indexFile);
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // 临时文件已经不在，保留原始错误。
      }
      throw error;
    }
  }

  function persistIndex() {
    if (entries.size > 0) {
      writeIndex();
      return;
    }
    try {
      fs.unlinkSync(indexFile);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  function remove(id) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    totalBytes = Math.max(0, totalBytes - entry.bytes);
    const name = path.basename(entry.file);
    if (path.dirname(entry.file) === root && name.startsWith(FILE_PREFIX) && name.endsWith(FILE_SUFFIX)) {
      try {
        fs.unlinkSync(entry.file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    persistIndex();
  }

  function sweep() {
    for (const [id, entry] of [...entries]) if (expired(entry)) remove(id);
  }

  function evictOne() {
    let chosen = null;
    for (const entry of entries.values()) {
      if (entry.refs.size === 0 && (!chosen || entry.createdAt < chosen.createdAt)) chosen = entry;
    }
    if (!chosen) {
      for (const entry of entries.values()) {
        if (!chosen || entry.createdAt < chosen.createdAt) chosen = entry;
      }
    }
    if (!chosen) return false;
    remove(chosen.id);
    return true;
  }

  function put(buffer, mediaType) {
    if (closed) return fail('store-closed', '图片暂存已关闭');
    if (!Buffer.isBuffer(buffer)) return fail('invalid-image', '图片数据必须是 Buffer');
    if (!MEDIA_TYPE_SET.has(mediaType)) return fail('unsupported-media-type', `不支持的图片类型: ${String(mediaType)}`);
    if (buffer.length === 0 || buffer.length > maxImageBytes) {
      return fail('image-too-large', `单张图片超过 ${maxImageBytes} 字节上限`);
    }
    if (buffer.length > maxTotalBytes) return fail('total-limit', '图片超过暂存总上限');

    sweep();
    while (totalBytes + buffer.length > maxTotalBytes && entries.size > 0) {
      if (!evictOne()) break;
    }
    if (totalBytes + buffer.length > maxTotalBytes) return fail('total-limit', '图片超过暂存总上限');

    const id = `sha256:${crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex')}`;
    const file = fileFor(hexOf(id));
    fs.writeFileSync(file, buffer, { flag: 'wx' });
    const dims = parseDimensions(buffer);
    const entry = {
      id,
      mediaType,
      bytes: buffer.length,
      createdAt: Date.now(),
      refs: new Set(),
      file,
      ...(dims ? dims : {}),
    };
    entries.set(id, entry);
    totalBytes += buffer.length;
    writeIndex();
    const result = { ok: true, id, mediaType, bytes: entry.bytes };
    if (dims) {
      result.width = dims.width;
      result.height = dims.height;
    }
    return result;
  }

  /** 从目录旁的索引重建本模块自己的条目；只读不删，坏 JSON 与外来文件一律跳过。 */
  function open() {
    const raw = readIndex();
    if (!raw) return;
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = item.id;
      const hex = typeof id === 'string' ? hexOf(id) : null;
      if (!hex || entries.has(id)) continue;
      if (!MEDIA_TYPE_SET.has(item.mediaType)) continue;
      if (!Number.isFinite(item.bytes) || item.bytes <= 0) continue;
      if (!Number.isFinite(item.createdAt)) continue;
      const name = `${FILE_PREFIX}${hex}${FILE_SUFFIX}`;
      if (!FILE_NAME_RE.test(name)) continue;
      const file = path.join(root, name);
      if (path.dirname(file) !== root) continue;
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size !== item.bytes) continue;
      let data;
      try {
        data = fs.readFileSync(file);
      } catch {
        continue;
      }
      if (data.length !== item.bytes || inferMediaType(data) !== item.mediaType) continue;

      const dims = parseDimensions(data);
      const width = Number.isInteger(item.width) && item.width > 0 ? item.width : dims?.width;
      const height = Number.isInteger(item.height) && item.height > 0 ? item.height : dims?.height;
      entries.set(id, {
        id,
        mediaType: item.mediaType,
        bytes: item.bytes,
        createdAt: item.createdAt,
        refs: new Set(Array.isArray(item.refs) ? item.refs.filter((value) => typeof value === 'string') : []),
        file,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      });
      totalBytes += item.bytes;
    }
  }

  function get(id) {
    const hex = typeof id === 'string' ? hexOf(id) : null;
    if (!hex) return null;
    const entry = entries.get(id);
    if (!entry) return null;
    if (expired(entry)) {
      remove(id);
      return null;
    }
    let data;
    try {
      data = fs.readFileSync(entry.file);
    } catch {
      remove(id);
      return null;
    }
    const result = { ok: true, mediaType: entry.mediaType, data };
    if (entry.width !== undefined) result.width = entry.width;
    if (entry.height !== undefined) result.height = entry.height;
    return result;
  }

  function dims(id) {
    const hex = typeof id === 'string' ? hexOf(id) : null;
    if (!hex) return null;
    const entry = entries.get(id);
    if (!entry || expired(entry) || entry.width === undefined) return null;
    return { width: entry.width, height: entry.height };
  }

  /** 记下这张图被哪条会话引用过：总量淘汰优先挑没被引用的旧图。 */
  function ref(id, sessionId) {
    const hex = typeof id === 'string' ? hexOf(id) : null;
    if (!hex) return false;
    const entry = entries.get(id);
    if (!entry || expired(entry)) return false;
    entry.refs.add(sessionId === undefined || sessionId === null ? '*' : String(sessionId));
    return true;
  }

  function close() {
    closed = true;
  }

  open();

  return { dir: root, maxImageBytes, maxTotalBytes, ttlMs, put, get, ref, dims, close, open };
}

/**
 * 插件 /session/send 的块数组 → ACP prompt 块数组。
 * 文本原样保留；图片的 base64 或 uploadId 都解析成 ACP 图片块，两者都在时以内联 data 为准。
 * 校验不过直接抛错，绝不静默丢块；类型键认 mediaType 与 mimeType，输出同时带两把键。
 */
function normalizeImageBlocks(content, store) {
  if (!Array.isArray(content)) throw new Error('消息块必须是数组');
  const maxImageBytes = store && Number.isFinite(store.maxImageBytes) ? store.maxImageBytes : DEFAULT_MAX_IMAGE_BYTES;
  const maxTotalBytes = store && Number.isFinite(store.maxTotalBytes) ? store.maxTotalBytes : DEFAULT_MAX_TOTAL_BYTES;
  const blocks = [];
  let total = 0;

  for (const block of content) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw new Error('消息块必须是对象');
    if (block.type === 'text') {
      blocks.push({ ...block });
      continue;
    }
    if (block.type !== 'image') throw new Error(`不支持的消息块类型: ${String(block.type)}`);

    let buffer;
    let resolvedMediaType;
    if (typeof block.data === 'string' && block.data !== '') {
      // 插件可能已把 uploadId 换成内联 data 却没清掉旧 id：data 优先，别拿旧 id 去查。
      const base64 = block.data.replace(/^data:[^,]*base64,/, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new Error('图片数据不是合法的 base64');
      buffer = Buffer.from(base64, 'base64');
    } else {
      if (block.uploadId === undefined || block.uploadId === null || block.uploadId === '') {
        throw new Error('图片块缺少 data 或 uploadId');
      }
      if (!store || typeof store.get !== 'function') {
        throw new Error(`没有 uploadId 解析器，无法读取图片块: ${String(block.uploadId)}`);
      }
      const resolved = store.get(String(block.uploadId));
      if (!resolved || !Buffer.isBuffer(resolved.data)) {
        throw new Error(`图片 uploadId 无效或已过期: ${String(block.uploadId)}`);
      }
      buffer = resolved.data;
      resolvedMediaType = resolved.mediaType;
    }

    const mediaType = block.mediaType ?? block.mimeType ?? resolvedMediaType;
    if (!MEDIA_TYPE_SET.has(mediaType)) throw new Error(`不支持的图片类型: ${String(mediaType)}`);

    if (buffer.length === 0 || buffer.length > maxImageBytes) {
      throw new Error(`单张图片超过 ${maxImageBytes} 字节上限`);
    }
    total += buffer.length;
    if (total > maxTotalBytes) throw new Error(`整条消息图片超过 ${maxTotalBytes} 字节上限`);

    blocks.push({ type: 'image', data: buffer.toString('base64'), mediaType, mimeType: mediaType });
  }
  return blocks;
}

module.exports = {
  createDesktopImageStore,
  normalizeImageBlocks,
  ALLOWED_MEDIA_TYPES,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_TTL_MS,
};
