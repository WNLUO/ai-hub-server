// 2026-12-13：桌面端语音转写宿主服务——按本机配置委托已装插件包里的云 provider，密钥只留在配置里。
// 2026-12-13：包目录换代走 setPackageDir 重绑，packageDir 支持 getter 函数，provider 解析时取当前目录。
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const CONFIG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PROVIDER_DIRS = Object.freeze(['cn', 'intl']);
const MISSING = 'voice-provider-missing';
const UNAVAILABLE = 'voice-provider-unavailable';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultConfigPath() {
  const home = process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop');
  return path.join(home, 'voice.json');
}

function makeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function unavailable() {
  return makeError(UNAVAILABLE, '语音识别服务不可用：本机没有配置可用的语音 provider');
}

function makeLogger(logger) {
  const emit = (level, message) => {
    try {
      const line = `[speech-to-text] ${message}`;
      if (logger && typeof logger[level] === 'function') logger[level](line);
      else if (typeof logger === 'function') logger(line);
    } catch { /* 日志不反噬 */ }
  };
  return { info: (message) => emit('info', message), warn: (message) => emit('warn', message) };
}

function normalizeConfig(raw) {
  if (!isPlainObject(raw)) return null;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  if (!PROVIDER_ID_PATTERN.test(provider)) return null;
  const source = isPlainObject(raw.credentials) ? raw.credentials : null;
  if (!source) return null;
  const credentials = {};
  for (const [key, value] of Object.entries(source)) {
    if (!CONFIG_KEY_PATTERN.test(key)) continue;
    if (typeof value === 'string') credentials[key] = value.slice(0, 4096);
    else if (typeof value === 'number' && Number.isFinite(value)) credentials[key] = value;
    else if (typeof value === 'boolean') credentials[key] = value;
  }
  return { provider, credentials };
}

function hasCredentials(credentials) {
  if (!isPlainObject(credentials)) return false;
  return Object.values(credentials).some((value) => (
    (typeof value === 'string' && value.trim() !== '') || typeof value === 'number' || typeof value === 'boolean'
  ));
}

/** 已经进过配置的密钥值，日志与抛错前一律遮掉，避免 provider 把配置拼进自己的 message。 */
function secretsOf(config) {
  const out = [];
  if (config && isPlainObject(config.credentials)) {
    for (const value of Object.values(config.credentials)) {
      const text = value === undefined || value === null ? '' : String(value);
      if (text) out.push(text);
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

function scrub(message, secrets) {
  let text = typeof message === 'string' ? message : (message && message.message ? String(message.message) : '');
  for (const value of secrets) if (value) text = text.split(value).join('***');
  return text.slice(0, 500);
}

function decodeAudio(spec) {
  if (!isPlainObject(spec)) return null;
  if (Buffer.isBuffer(spec.audio)) return spec.audio;
  if (typeof spec.audio === 'string') {
    const base64 = spec.audio.replace(/^data:[^;]+;base64,/, '').trim();
    if (!base64 || !/^[A-Za-z0-9+/=\s]+$/.test(base64)) return null;
    return Buffer.from(base64, 'base64');
  }
  return null;
}

function hintsOf(spec) {
  const format = isPlainObject(spec && spec.format) ? spec.format : {};
  const hints = {};
  if (Number.isFinite(Number(format.rate)) && Number(format.rate) > 0) hints.sampleRate = Number(format.rate);
  if (Number.isFinite(Number(format.bits)) && Number(format.bits) > 0) hints.bits = Number(format.bits);
  if (Number.isFinite(Number(format.channels)) && Number(format.channels) > 0) hints.channels = Number(format.channels);
  if (typeof spec.lang === 'string' && spec.lang) hints.lang = spec.lang;
  return hints;
}

function normalizeResult(result) {
  if (typeof result === 'string') {
    if (!result) throw makeError('voice-failed', '语音识别没有返回文本');
    return { text: result };
  }
  if (!isPlainObject(result)) throw makeError('voice-failed', '语音识别没有返回文本');
  const inner = isPlainObject(result.result) ? result.result : null;
  const text = typeof result.text === 'string' ? result.text : (inner && typeof inner.text === 'string' ? inner.text : '');
  if (!text) throw makeError('voice-failed', '语音识别没有返回文本');
  const lang = typeof result.lang === 'string' && result.lang ? result.lang
    : (inner && typeof inner.lang === 'string' && inner.lang ? inner.lang : undefined);
  return { text, ...(lang ? { lang } : {}) };
}

/**
 * 桌面侧 `speechToText`。配置只在桌面数据目录，provider 只从已装插件包按绝对路径加载；
 * 没有配置、密钥不齐、模块坏掉都按「不可用」返回，不碰网络也不把密钥写进日志 / 错误。
 */
function createSpeechToText({ packageDir, configPath, logger } = {}) {
  const file = typeof configPath === 'string' && configPath ? path.resolve(configPath) : defaultConfigPath();
  let packageDirSource = packageDir;
  const log = makeLogger(logger);
  const cache = new Map();

  // getter 每次解析都取当前值；取值失败（含抛错）一律当作没有包目录，按不可用处理。
  function normalizeDir(value) {
    let dir;
    try { dir = typeof value === 'function' ? value() : value; } catch { return null; }
    return typeof dir === 'string' && dir ? path.resolve(dir) : null;
  }

  function currentRoot() {
    return normalizeDir(packageDirSource);
  }

  function readConfig() {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
    try { return normalizeConfig(JSON.parse(raw)); } catch {
      log.warn('语音配置不是合法 JSON，按未配置处理');
      return null;
    }
  }

  function providersRoot(root) {
    return path.join(root, 'lib', 'mobile', 'voice', 'providers');
  }

  function candidateFiles(id, root) {
    const base = providersRoot(root);
    return [...PROVIDER_DIRS.map((dir) => path.join(base, dir, `${id}.js`)), path.join(base, `${id}.js`)];
  }

  function isFile(target) {
    try { return fs.statSync(target).isFile(); } catch { return false; }
  }

  function loadProvider(id, config) {
    if (cache.has(id)) return cache.get(id);
    const root = currentRoot();
    if (!root || !PROVIDER_ID_PATTERN.test(id)) return null;
    const target = candidateFiles(id, root).find(isFile);
    if (!target) return null;
    let mod;
    try { mod = require(target); } catch { log.warn(`语音 provider ${id} 模块加载失败`); return null; }
    let provider = null;
    try {
      const options = { config: config ? config.credentials : undefined, logger };
      if (mod && typeof mod.createProvider === 'function') provider = mod.createProvider(options);
      else if (typeof mod === 'function') provider = mod(options);
      else provider = mod;
    } catch { log.warn(`语音 provider ${id} 工厂创建失败`); return null; }
    if (!provider || typeof provider !== 'object' || typeof provider.transcribe !== 'function') {
      log.warn(`语音 provider ${id} 缺少 transcribe()`);
      return null;
    }
    const entry = {
      id: PROVIDER_ID_PATTERN.test(provider.id || '') ? provider.id : id,
      name: typeof provider.name === 'string' && provider.name.trim() ? provider.name : id,
      provider,
    };
    cache.set(id, entry);
    return entry;
  }

  function discover() {
    const ids = [];
    const root = currentRoot();
    if (!root) return ids;
    for (const dir of PROVIDER_DIRS) {
      let entries;
      try { entries = fs.readdirSync(path.join(providersRoot(root), dir), { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.js') || entry.name.startsWith('_') || entry.name === 'index.js') continue;
        const id = entry.name.slice(0, -3);
        if (PROVIDER_ID_PATTERN.test(id) && !ids.includes(id)) ids.push(id);
      }
    }
    return ids.sort();
  }

  function resolve(request) {
    const config = readConfig();
    if (!config || !hasCredentials(config.credentials)) return { ok: false, reason: MISSING };
    const entry = loadProvider(config.provider, config);
    if (!entry) return { ok: false, reason: MISSING };
    const result = { ok: true, provider: { id: entry.id, name: entry.name, status: 'available' } };
    // 插件 host 桥会 `resolve({ audio })` 再 `transcribe(spec)`；整段音频原样带进 spec，
    // 无参调用（面板 / 能力探测）仍只回上面那一格。
    if (isPlainObject(request) && request.audio !== undefined) {
      result.audio = request.audio;
      if (isPlainObject(request.format)) result.format = request.format;
      if (typeof request.lang === 'string') result.lang = request.lang;
    }
    return result;
  }

  function providers() {
    const config = readConfig();
    return discover().map((id) => {
      const selected = Boolean(config && config.provider === id);
      const entry = loadProvider(id, selected ? config : null);
      const usable = selected && hasCredentials(config && config.credentials);
      return {
        id: entry ? entry.id : id,
        name: entry ? entry.name : id,
        status: !entry ? 'unavailable' : (usable ? 'available' : 'unconfigured'),
      };
    });
  }

  async function transcribe(spec, signal) {
    const config = readConfig();
    if (!config || !hasCredentials(config.credentials)) throw unavailable();
    const entry = loadProvider(config.provider, config);
    if (!entry) throw unavailable();
    // 插件 host 桥在注册表路径失败后会退到 `transcribe(audio, { signal })`，也收下这种形状。
    if (Buffer.isBuffer(spec) || typeof spec === 'string') spec = { audio: spec };
    const audio = decodeAudio(spec);
    if (!audio || audio.length === 0) throw makeError('voice-invalid-audio', '音频数据为空或不是合法的 base64');
    const secrets = secretsOf(config);
    const forwardedSignal = signal && signal.signal ? signal.signal : signal;
    let result;
    try {
      result = await entry.provider.transcribe({
        config: config.credentials,
        audio,
        hints: hintsOf(spec),
        signal: forwardedSignal,
        log: (message) => log.info(scrub(message, secrets)),
      });
    } catch (error) {
      const code = error && typeof error.code === 'string' && /^voice-/.test(error.code) ? error.code : 'voice-failed';
      throw makeError(code, `语音识别失败：${scrub(error, secrets)}`);
    }
    return normalizeResult(result);
  }

  /** 换代时把语音服务重绑到新包目录：目录真变了才换；只清 provider 缓存，不关闭服务。 */
  function setPackageDir(nextDir) {
    const before = currentRoot();
    const after = normalizeDir(nextDir);
    if (before === after) return { ok: true, changed: false };
    packageDirSource = nextDir;
    cache.clear();
    return { ok: true, changed: true };
  }

  /** 写入本机配置：临时文件同目录 0600 创建，rename 覆盖，只碰自己这一份文件。 */
  function configure(next) {
    const config = normalizeConfig(next);
    if (!config) throw makeError(UNAVAILABLE, '语音配置不合法：需要 provider 与 credentials');
    const data = JSON.stringify({ provider: config.provider, credentials: config.credentials });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* 临时文件可能还没生成 */ }
      throw new Error('写入语音配置失败');
    }
    cache.clear();
    return { provider: config.provider, configured: true };
  }

  function close() {
    for (const entry of cache.values()) {
      try { if (typeof entry.provider.close === 'function') entry.provider.close(); } catch { /* 关闭不反噬 */ }
    }
    cache.clear();
  }

  return { resolve, providers, transcribe, configure, setPackageDir, close };
}

module.exports = { createSpeechToText };
