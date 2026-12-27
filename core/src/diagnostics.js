'use strict';

// 2026-12-13：桌面核心的诊断出口。ACP 日志与设备自启错误先脱敏再按设备落盘，
// health 把设备 / Agent / 适配层 / 局域网 / 配对的状态汇成一句中文结论。设备 id
// 只经 sha256 参与路径，任何目录穿越都被拒绝；凭据一律不进日志文件。
// 2026-12-26：health 的 pairing 允许调用方直接传 deviceCount（总控按设备数组计数）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_LEN = 2000;
const ID_MAX = 200;
const LOG_FILE = 'diagnostics.log';

const AUTH_RE = /(Authorization\s*[:=]\s*)(?:Bearer\s+|Basic\s+)?[^\s,;"']+/gi;
const BEARER_RE = /\bBearer\s+[^\s,;"']+/gi;
const SECRET_RE = /([\w-]*(?:token|secret|password|passwd|credential|authorization|bearer|api[-_]?key|private[-_]?key|access[-_]?key|pairing[-_]?code|ticket|signature|hash|key)[\w-]*)(["']?\s*[:=]\s*)(["']?)([^\s,;"'}&]+)\3/gi;
const DSH_PAIR_RE = /(dshpair:\/\/[^\s]*?(?:[?&](?:data|ticket|token|secret|code|key)=))([^\s#"']+)/gi;
const LONG_BLOB_RE = /(?<![\w/:=?&-])([A-Za-z0-9+/=_-]{40,})(?![\w/:=?&-])/g;

const OK_STATUS = new Set(['running', 'connected', 'healthy', 'ok', 'online', 'active']);
const STOP_STATUS = new Set(['stopped', 'idle', 'off', 'disabled']);
const BAD_STATUS = new Set(['failed', 'error', 'disconnected', 'crashed']);

function safeText(value) {
  return String(value == null ? '' : value).slice(0, 200);
}

function redact(text) {
  const out = String(text == null ? '' : text)
    .replace(DSH_PAIR_RE, (_match, prefix) => `${prefix}[已隐藏]`)
    .replace(AUTH_RE, (_match, prefix) => `${prefix}[已隐藏]`)
    .replace(BEARER_RE, 'Bearer [已隐藏]')
    .replace(SECRET_RE, (_match, key, sep, quote) => `${key}${sep}${quote}[已隐藏]${quote}`)
    .replace(LONG_BLOB_RE, '[已隐藏]');
  return out.length > MAX_LEN ? out.slice(0, MAX_LEN) : out;
}

/** 设备 id 到目录名的唯一映射：只留 sha256，天然不含分隔符，穿越输入直接拒绝。 */
function safeLogId(deviceId) {
  if (typeof deviceId !== 'string') return null;
  const id = deviceId.trim();
  if (!id || id.length > ID_MAX) return null;
  if (/[\x00-\x1f\x7f]/.test(id) || id.includes('/') || id.includes('\\') || id.includes('..')) return null;
  return crypto.createHash('sha256').update(id, 'utf8').digest('hex');
}

function note(reasons, text) {
  const value = redact(text).replace(/\s+/g, ' ').slice(0, 200);
  if (!reasons.includes(value)) reasons.push(value);
  return value;
}

function health(snapshot) {
  const input = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const mode = safeText(input.mode);
  const reasons = [];

  const rawDevices = Array.isArray(input.devices) ? input.devices : [];
  const devices = rawDevices.map((entry, index) => {
    const row = entry && typeof entry === 'object' ? entry : {};
    const name = safeText(row.name || row.id || `设备${index + 1}`);
    const status = safeText(row.status);
    const desired = safeText(row.desired);
    const error = typeof row.error === 'string' && row.error.trim() ? row.error : '';
    let healthy = true;
    let reason = '';
    if (error) {
      healthy = false;
      reason = `设备「${name}」异常：${error}`;
    } else if (BAD_STATUS.has(status)) {
      healthy = false;
      reason = `设备「${name}」当前 ${status}`;
    } else if (desired === 'running' && !OK_STATUS.has(status)) {
      healthy = false;
      reason = `设备「${name}」期望运行，当前 ${status || '无状态'}`;
    } else if (desired === 'stopped' && status && !STOP_STATUS.has(status)) {
      healthy = false;
      reason = `设备「${name}」期望停止，当前 ${status}`;
    }
    if (!healthy) reason = note(reasons, reason);
    return {
      id: safeText(row.id),
      name,
      status,
      desired,
      healthy,
      ...(healthy ? {} : { reason }),
    };
  });

  const agent = input.agent && typeof input.agent === 'object' ? input.agent : {};
  const generation = input.generation && typeof input.generation === 'object' ? input.generation : {};
  const lan = input.lan && typeof input.lan === 'object' ? input.lan : {};
  const pairing = input.pairing && typeof input.pairing === 'object' ? input.pairing : {};

  const agentConnected = agent.connected === true;
  const agentHealthy = mode === 'supervisor' || agentConnected;
  if (!agentHealthy) note(reasons, '本机 Agent 未连接');

  const loaded = generation.loaded === true;
  // 总控本身就是管理进程，不装插件代；只有设备模式才把未装载算故障。
  const generationHealthy = mode === 'supervisor' || loaded;
  if (!generationHealthy) note(reasons, '适配层未装载');

  const hasAddress = lan.hasAddress === true;
  const lanHealthy = mode === 'supervisor' || hasAddress;
  if (!lanHealthy) note(reasons, '局域网无可用地址，手机无法配对');

  const pairingDevices = Array.isArray(pairing.devices) ? pairing.devices : [];
  const pairingCount = Number.isInteger(pairing.deviceCount) && pairing.deviceCount >= 0
    ? pairing.deviceCount
    : pairingDevices.length;
  const badPairing = pairingDevices.some((item) => item && typeof item === 'object'
    && (item.hasAddress === false || (typeof item.error === 'string' && item.error.trim() !== '')));
  if (badPairing) note(reasons, '配对设备无可用地址或状态异常');

  const deviceHealthy = devices.every((item) => item.healthy);
  const pairingHealthy = lanHealthy && !badPairing;
  const healthy = reasons.length === 0;

  return {
    ok: true,
    healthy,
    services: {
      device: {
        healthy: deviceHealthy,
        total: devices.length,
        failed: devices.filter((item) => !item.healthy).length,
      },
      agent: { healthy: agentHealthy, connected: agentConnected, agentId: redact(safeText(agent.agentId)) },
      generation: { healthy: generationHealthy, loaded, version: redact(safeText(generation.version)) },
      lan: { healthy: lanHealthy, port: safeText(lan.port), hasAddress },
      pairing: { healthy: pairingHealthy, paired: pairing.paired === true, deviceCount: pairingCount },
    },
    devices,
    summary: healthy ? `全部检查通过（${devices.length} 台设备）` : reasons.join('；'),
  };
}

function createDiagnostics({ slotsDir, fs: fsys, now } = {}) {
  const home = process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop');
  const root = typeof slotsDir === 'string' && slotsDir ? slotsDir : path.join(home, 'slots');
  const io = fsys || fs;
  const clock = typeof now === 'function' ? now : Date.now;

  function fileOf(deviceId) {
    const id = safeLogId(deviceId);
    return id ? path.join(root, id, LOG_FILE) : null;
  }

  function writeLog(deviceId, text) {
    const file = fileOf(deviceId);
    if (!file) throw new TypeError('deviceId 不是可安全落盘的标识');
    const dir = path.dirname(file);
    try {
      io.mkdirSync(dir);
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
    }
    const stamp = safeText(clock());
    const line = `${stamp}\t${redact(text).replace(/\s*[\r\n]+\s*/g, ' ')}`;
    io.appendFileSync(file, `${line.slice(0, MAX_LEN)}\n`, 'utf8');
  }

  function readLog(deviceId, { lines = 100 } = {}) {
    const file = fileOf(deviceId);
    if (!file) return [];
    let text;
    try {
      text = io.readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const count = Number.isFinite(lines) && lines > 0 ? Math.floor(lines) : 100;
    return String(text).split('\n').filter((line) => line.trim() !== '').slice(-count);
  }

  return { writeLog, readLog, health };
}

module.exports = { redact, safeLogId, createDiagnostics, health };
