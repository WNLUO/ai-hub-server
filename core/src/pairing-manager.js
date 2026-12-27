'use strict';

// 2026-12-12：/api/pairing/* 的本机门面。只做状态投影与依赖转发，
// 业务能力全部注入，便于无设备、无插件包地单测；不回也不记任何凭据与密钥材料。
// 2026-12-26：实例号每次现读 core.loadState()，避免插件身份轮换后还按启动时的旧快照查凭据。

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEVICE_ID_MAX = 128;
const NO_ADDRESS_ERROR = '当前没有可用的局域网地址，请检查网络';
const INVITE_PREFIX = 'dshpair://v1?data=';

function log(logger, level, message) {
  try {
    if (logger && typeof logger[level] === 'function') logger[level](message);
    else if (typeof logger === 'function') logger(message);
  } catch { /* 日志失败不影响业务 */ }
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try { return String(value); } catch { return ''; }
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '' || typeof value === 'boolean') continue;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

/** 一条凭据行 → 面板能画的设备；只抄展示字段，hash / hostToken / deviceKey 一概不带出。 */
function normalizeDevice(record) {
  const empty = {
    deviceId: '', name: '', model: '', platform: '',
    authorizedAt: null, renewedAt: null, expiresAt: null,
  };
  if (!record || typeof record !== 'object') return empty;
  const timing = record.credential && typeof record.credential === 'object' ? record.credential : {};
  return {
    deviceId: textOf(record.deviceId),
    name: textOf(record.name),
    model: textOf(record.model),
    platform: textOf(record.platform),
    authorizedAt: firstNumber(record.authorizedAt, timing.authorizedAt, record.createdAt, record.boundAt),
    renewedAt: firstNumber(record.renewedAt, timing.renewedAt),
    expiresAt: firstNumber(record.expiresAt, timing.expiresAt),
  };
}

function createPairingManager({ runtime = null, state = null, credentials = null, core = null, logger = null } = {}) {
  const snapshot = state && typeof state === 'object' ? state : {};

  function stateOf() {
    try {
      const fresh = typeof core?.loadState === 'function' ? core.loadState() : null;
      return fresh && typeof fresh === 'object' ? fresh : snapshot;
    } catch {
      return snapshot;
    }
  }

  function instanceId() {
    return textOf(stateOf().instanceId);
  }

  function relayAddress() {
    const current = stateOf();
    const primary = current.relayUrl;
    if (typeof primary === 'string' && primary.trim()) return primary.trim();
    if (Array.isArray(current.relayUrls)) {
      const first = current.relayUrls.find((item) => typeof item === 'string' && item.trim());
      if (first) return first.trim();
    }
    return null;
  }

  function deviceRecords() {
    if (!credentials) return [];
    const id = instanceId();
    if (typeof credentials.listDevicesWithHistory === 'function') {
      const result = credentials.listDevicesWithHistory(id);
      if (Array.isArray(result)) return result;
      if (result && Array.isArray(result.devices)) return result.devices;
      return [];
    }
    if (typeof credentials.listDevices === 'function') {
      const result = credentials.listDevices(id);
      return Array.isArray(result) ? result : [];
    }
    return [];
  }

  return {
    status() {
      let devices = [];
      try {
        devices = deviceRecords().map(normalizeDevice);
      } catch {
        log(logger, 'warn', '读取配对设备清单失败');
      }
      return {
        ok: true,
        instanceId: instanceId(),
        paired: devices.length > 0,
        devices,
        relayUrl: relayAddress(),
      };
    },

    async createCode({ ttlMs } = {}) {
      const current = stateOf();
      const supplied = Number(ttlMs);
      const ttl = Number.isFinite(supplied) && supplied > 0 ? supplied : DEFAULT_TTL_MS;
      try {
        const rotate = typeof runtime?.rotatePairingFor === 'function'
          ? () => runtime.rotatePairingFor(current)
          : (typeof core?.rotatePairing === 'function' ? () => core.rotatePairing(current) : null);
        if (!rotate) return { ok: false, error: '配对轮换能力不可用' };
        // 换码与换票据是同一个动作，只做一次；调用方内部落盘。
        await rotate();

        if (typeof runtime?.createInvite !== 'function') return { ok: false, error: '配对邀请生成能力不可用' };
        const lanPort = Number.isInteger(current.lanPort) ? current.lanPort : undefined;
        const invite = await runtime.createInvite(current, lanPort);
        if (invite && invite.hasAddress === false) return { ok: false, error: NO_ADDRESS_ERROR };
        const payload = invite && invite.payload;
        const text = invite && invite.text;
        if (!payload || typeof text !== 'string' || !text.startsWith(INVITE_PREFIX)) {
          return { ok: false, error: '配对邀请生成失败' };
        }
        log(logger, 'info', `已生成配对码 ${textOf(payload.code)}`);
        return {
          ok: true,
          code: textOf(payload.code),
          expiresAt: Date.now() + ttl,
          text,
          hasAddress: invite.hasAddress !== false,
        };
      } catch {
        log(logger, 'warn', '生成配对码失败');
        return { ok: false, error: '生成配对码失败' };
      }
    },

    revoke({ deviceId } = {}) {
      const id = typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!id || id.length > DEVICE_ID_MAX) return { ok: false, error: '需要合法的 deviceId' };
      if (!credentials) return { ok: false, error: '凭据库不可用' };
      const revokeFn = typeof credentials.revokeDevice === 'function'
        ? credentials.revokeDevice
        : (typeof credentials.revoke === 'function' ? credentials.revoke : null);
      if (!revokeFn) return { ok: false, error: '凭据库不支持吊销' };
      try {
        const result = revokeFn.call(credentials, instanceId(), id);
        const count = result && typeof result === 'object' && 'revoked' in result
          ? Number(result.revoked) || 0
          : Number(result) || 0;
        return { ok: true, revoked: count > 0 ? 1 : 0 };
      } catch {
        log(logger, 'warn', '吊销设备失败');
        return { ok: false, error: '吊销设备失败' };
      }
    },
  };
}

module.exports = { createPairingManager, normalizeDevice };
