// 2026-12-13：桌面端定时任务宿主服务——目录与写操作都落本机 JSON，只操作已登记的会话目标。
// 目录侧保持 catalog/list/view/create/edit/delete 与 CAS；另有一个最小本地执行器：只按
// after/at/every 的到点调用注入的 prompt，new_once 先经注入的 newSession({cwd}) 建会话且
// cwd 必须落在注入的已登记工作区根内。daily/weekly/cron/rrule 照常登记但如实标记 unsupported，
// 不执行。不碰 shell、脚本、系统设置与任意路径写入；时钟、定时器与投递入口全由注入决定。
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const KINDS = new Set(['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule']);
/** 本机真正会到点触发的三种；其余只登记，不假装有执行能力。 */
const EXECUTABLE_KINDS = new Set(['after', 'at', 'every']);
const MAX_HISTORY = 40;
const MAX_HISTORY_LIMIT = 100;
const DEFAULT_TICK_MS = 1000;
const MAX_ENTRIES = 500;
const MAX_TITLE = 120;
const MAX_PROMPT = 4000;
const MAX_ID = 200;
const MAX_TIME = 40;
const MAX_ZONE = 64;
const MAX_RRULE = 1000;
const MAX_EXPRESSION = 200;

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max, field) {
  if (typeof value !== 'string') throw invalid('schedule/input-invalid', `${field} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) throw invalid('schedule/input-invalid', `${field} 不能为空`);
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function optionalText(value, max, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalid('schedule/input-invalid', `${field} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function invalid(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function positiveSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function weekdays(value) {
  if (!Array.isArray(value) || value.length === 0) throw invalid('schedule/input-invalid', 'weekdays 至少一天');
  const days = new Set();
  for (const day of value) {
    if (!Number.isInteger(day) || day < 1 || day > 7) throw invalid('schedule/input-invalid', 'weekdays 必须是 1-7');
    days.add(day);
  }
  return [...days].sort((a, b) => a - b);
}

/** 时间规则收成插件认的扁平宿主字段；不合法直接抛，绝不落一条跑不起来的任务。 */
function normalizeTiming(value) {
  if (!plain(value) || typeof value.kind !== 'string' || !KINDS.has(value.kind)) {
    throw invalid('schedule/input-invalid', '时间规则不合法');
  }
  const kind = value.kind;
  if (kind === 'after' || kind === 'every') {
    const field = kind === 'after' ? 'after_seconds' : 'every_seconds';
    const seconds = positiveSeconds(value[field]);
    if (seconds === null) throw invalid('schedule/input-invalid', `${field} 必须是正数`);
    return kind === 'after' ? { kind, afterSeconds: seconds } : { kind, everySeconds: seconds };
  }
  if (kind === 'at') {
    const at = value.at;
    let scheduledAt;
    if (typeof at === 'string') scheduledAt = text(at, MAX_TIME, 'at');
    else if (plain(at)) scheduledAt = `${text(at.date, 32, 'date')}T${text(at.time, 32, 'time')}`.slice(0, MAX_TIME);
    else throw invalid('schedule/input-invalid', 'at 必须是时间字符串或对象');
    return { kind, scheduledAt };
  }
  if (kind === 'rrule') return { kind, rrule: text(value.rrule, MAX_RRULE, 'rrule') };
  const nested = plain(value[kind]) ? value[kind] : value;
  const time = text(nested.time, MAX_TIME, 'time');
  const zone = text(nested.time_zone, MAX_ZONE, 'time_zone');
  if (kind === 'daily') return { kind, time, timeZone: zone };
  if (kind === 'weekly') return { kind, time, timeZone: zone, weekdays: weekdays(nested.weekdays) };
  return { kind, expression: text(nested.expression, MAX_EXPRESSION, 'expression'), timeZone: zone };
}

/** 目标只描述「投给哪个会话」，cwd / agentPreset 仅作为元数据保存，本机绝不据此起进程。 */
function normalizeTarget(value, fallbackSessionId) {
  if (value === undefined || value === null) {
    return fallbackSessionId ? { kind: 'session', sessionId: fallbackSessionId } : { kind: 'new_once' };
  }
  if (!plain(value) || typeof value.kind !== 'string') throw invalid('schedule/input-invalid', '投递目标不合法');
  if (value.kind === 'session') return { kind: 'session', sessionId: text(value.sessionId, MAX_ID, 'target.sessionId') };
  if (value.kind === 'new_once' || value.kind === 'new') {
    const create = value.create;
    if (create === undefined || create === null) return { kind: value.kind };
    if (!plain(create)) throw invalid('schedule/input-invalid', 'target.create 不合法');
    const spec = {};
    const cwd = optionalText(create.cwd, 4096, 'target.create.cwd');
    const preset = optionalText(create.agentPreset ?? create.agent_preset, MAX_ID, 'target.create.agentPreset');
    if (cwd !== undefined) spec.cwd = cwd;
    if (preset !== undefined) spec.agentPreset = preset;
    return Object.keys(spec).length ? { kind: value.kind, create: spec } : { kind: value.kind };
  }
  throw invalid('schedule/input-invalid', '投递目标不合法');
}

/** CAS 基线必须在每次编辑后严格前进；同一时刻内的两次写也算不同的修订。 */
function advanceStamp(previous, nowFn = Date.now) {
  const now = nowFn();
  const prev = typeof previous === 'string' ? Date.parse(previous) : Number.NaN;
  return new Date(Number.isFinite(prev) ? Math.max(now, prev + 1) : now).toISOString();
}

function sessionIdsOf(record) {
  const out = [];
  const push = (value) => {
    if (typeof value === 'string' && value && !out.includes(value)) out.push(value);
  };
  push(record.sessionId);
  if (plain(record.target)) push(record.target.sessionId);
  if (Array.isArray(record.involvedSessionIds)) for (const id of record.involvedSessionIds) push(id);
  return out;
}

function readStore(configPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return { records: [], history: {} };
  }
  if (!plain(parsed) || !Array.isArray(parsed.records)) return { records: [], history: {} };
  const records = parsed.records.filter((item) => plain(item) && typeof item.id === 'string' && item.id).slice(0, MAX_ENTRIES);
  const history = {};
  if (plain(parsed.history)) {
    for (const [id, list] of Object.entries(parsed.history)) {
      if (typeof id !== 'string' || !id || !Array.isArray(list)) continue;
      history[id] = list
        .filter((item) => plain(item) && typeof item.messageId === 'string' && item.messageId)
        .slice(-MAX_HISTORY);
    }
  }
  return { records, history };
}

function writeAtomic(configPath, store) {
  const tmp = `${configPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, configPath);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能还没生成 */ }
    throw new Error('写入定时任务目录失败');
  }
}

/**
 * 本机定时任务目录。configPath 只从工厂注入，调用方无法把写操作引到别处。
 * 记录是「要做什么」的清单；执行器只按可执行 kind 到点投递，其余如实标记 unsupported。
 */
function createDesktopScheduleService({
  configPath,
  prompt = null,
  newSession = null,
  roots = null,
  now = Date.now,
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (handle) => clearInterval(handle),
  tickMs = DEFAULT_TICK_MS,
} = {}) {
  if (typeof configPath !== 'string' || configPath === '') {
    throw invalid('schedule/input-invalid', '定时任务目录缺少 configPath');
  }

  // 换代只刷新这几个依赖，不重建服务实例；没有客户端时定时器不装，tick 也不做事。
  const deps = { prompt, newSession, roots, now };
  const inFlight = new Set();
  let timer = null;
  let lastTickAt = null;

  function records() {
    return readStore(configPath).records;
  }

  function byId(id) {
    return records().find((item) => item.id === id) || null;
  }

  function rootsOf() {
    const value = typeof deps.roots === 'function' ? deps.roots() : deps.roots;
    if (!Array.isArray(value)) return [];
    return value.filter((item) => typeof item === 'string' && path.isAbsolute(item)).map((item) => path.resolve(item));
  }

  /** new_once 的 cwd 必须落在已登记根内；只算路径字符串，不建目录、不写文件。 */
  function workspaceCwd(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    const raw = cwd.trim();
    const registered = rootsOf();
    const candidates = path.isAbsolute(raw) ? [path.resolve(raw)] : registered.map((root) => path.resolve(root, raw));
    for (const candidate of candidates) {
      for (const root of registered) {
        if (candidate === root || candidate.startsWith(`${root}${path.sep}`)) return candidate;
      }
    }
    return null;
  }

  function dueAt(record) {
    if (record.kind === 'after') {
      const base = Date.parse(record.createdAt);
      return Number.isFinite(base) ? base + Number(record.afterSeconds) * 1000 : Number.NaN;
    }
    if (record.kind === 'at') return Date.parse(record.scheduledAt);
    if (record.kind === 'every') {
      const base = Date.parse(record.lastFiredAt || record.createdAt);
      return Number.isFinite(base) ? base + Number(record.everySeconds) * 1000 : Number.NaN;
    }
    return Number.NaN;
  }

  function isDue(record, at) {
    if (!EXECUTABLE_KINDS.has(record.kind) || record.status !== 'active') return false;
    if (record.kind !== 'every' && record.fired === true) return false;
    const due = dueAt(record);
    return Number.isFinite(due) && at >= due;
  }

  /** 一次投递同时落记录状态与有界历史，只读同一份注入路径，不碰别的目录。 */
  function commitFire(id, entry, { fired = false } = {}) {
    const store = readStore(configPath);
    const index = store.records.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const at = new Date(deps.now()).toISOString();
    store.records[index] = {
      ...store.records[index],
      ...(fired ? { fired: true } : {}),
      lastFiredAt: at,
    };
    const list = store.history[id] || [];
    list.push({ ...entry, deliveredAt: at });
    store.history[id] = list.slice(-MAX_HISTORY);
    writeAtomic(configPath, store);
    return store.records[index];
  }

  async function fire(record, at) {
    if (inFlight.has(record.id)) return { code: 'schedule_execution_pending', id: record.id };
    inFlight.add(record.id);
    const scheduledAt = new Date(at).toISOString();
    try {
      const current = byId(record.id);
      if (!current) return { code: 'schedule_not_found', id: record.id };
      if (!EXECUTABLE_KINDS.has(current.kind)) {
        return { code: 'schedule_kind_unsupported', id: current.id, message: '这类时间规则本机不执行' };
      }
      let sessionId = '';
      let reason = null;
      const target = plain(current.target) ? current.target : { kind: 'session', sessionId: current.sessionId };
      if (target.kind === 'new_once' || target.kind === 'new') {
        const cwd = workspaceCwd(target.create && target.create.cwd);
        if (!cwd) reason = 'cwd-outside-workspace';
        else if (typeof deps.newSession !== 'function') reason = 'new-session-unavailable';
        else {
          try {
            const created = await deps.newSession({ cwd });
            sessionId = String((created && created.sessionId) || '');
            if (!sessionId) reason = 'new-session-no-id';
          } catch {
            reason = 'new-session-failed';
          }
        }
      } else {
        sessionId = String(target.sessionId || current.sessionId || '');
        if (!sessionId) reason = 'session-missing';
      }
      if (!reason && typeof deps.prompt !== 'function') reason = 'client-unavailable';
      if (!reason) {
        try {
          await deps.prompt(sessionId, current.prompt);
        } catch {
          reason = 'prompt-failed';
        }
      }
      const entry = {
        messageId: `del-${current.id}-${at}-${crypto.randomBytes(4).toString('hex')}`.slice(0, MAX_ID),
        scheduledAt,
        prompt: current.prompt,
        ...(sessionId ? { targetSessionId: sessionId } : {}),
        ...(reason ? { reason } : {}),
      };
      return commitFire(current.id, entry, { fired: current.kind === 'after' || current.kind === 'at' })
        || { code: 'schedule_not_found', id: current.id };
    } finally {
      inFlight.delete(record.id);
    }
  }

  function create(request, actorSessionId) {
    if (!plain(request)) throw invalid('schedule/input-invalid', '创建参数不合法');
    const sessionId = typeof actorSessionId === 'string' ? actorSessionId.trim() : '';
    const title = text(request.title, MAX_TITLE, 'title');
    const prompt = text(request.prompt, MAX_PROMPT, 'prompt');
    const timing = normalizeTiming(request.timing);
    const target = normalizeTarget(request.target, sessionId);
    const stamp = new Date(now()).toISOString();
    const supported = EXECUTABLE_KINDS.has(timing.kind);
    const record = {
      id: `sch-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`.slice(0, MAX_ID),
      sessionId: target.kind === 'session' ? target.sessionId : sessionId,
      kind: timing.kind,
      title,
      prompt,
      target,
      involvedSessionIds: sessionIdsOf({ sessionId, target }),
      status: 'active',
      executable: supported,
      executionStatus: supported ? 'ready' : 'unsupported',
      ...(supported ? {} : { unsupportedReason: 'kind-unsupported' }),
      ...(supported && timing.kind !== 'every' ? { fired: false } : {}),
      lastFiredAt: null,
      ...timing,
      createdAt: stamp,
      updatedAt: stamp,
    };
    const store = readStore(configPath);
    if (store.records.length >= MAX_ENTRIES) throw invalid('schedule/input-invalid', '任务数已达上限');
    store.records.push(record);
    writeAtomic(configPath, store);
    return record;
  }

  function edit(request) {
    if (!plain(request) || typeof request.id !== 'string') throw invalid('schedule/input-invalid', '编辑参数不合法');
    const store = readStore(configPath);
    const index = store.records.findIndex((item) => item.id === request.id);
    if (index < 0) return { code: 'schedule_not_found', id: request.id };

    const current = store.records[index];
    if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== current.updatedAt) {
      return {
        code: 'schedule_conflict',
        id: request.id,
        message: '这条任务刚被改过，刷新后再试',
        details: { expectedUpdatedAt: request.expectedUpdatedAt, actualUpdatedAt: current.updatedAt },
      };
    }
    if (request.action === 'delete') {
      store.records.splice(index, 1);
      if (store.history[request.id]) delete store.history[request.id];
      writeAtomic(configPath, store);
      return { id: request.id, deleted: true };
    }
    if (request.action !== 'update' || !plain(request.patch)) {
      throw invalid('schedule/input-invalid', '编辑动作或 patch 不合法');
    }
    const patch = request.patch;
    const next = { ...current };
    if ('title' in patch) next.title = text(patch.title, MAX_TITLE, 'title');
    if ('prompt' in patch) next.prompt = text(patch.prompt, MAX_PROMPT, 'prompt');
    if ('timing' in patch) {
      const timing = normalizeTiming(patch.timing);
      for (const key of ['afterSeconds', 'everySeconds', 'rrule', 'time', 'timeZone', 'weekdays', 'expression', 'scheduledAt']) delete next[key];
      next.kind = timing.kind;
      Object.assign(next, timing);
      const supported = EXECUTABLE_KINDS.has(timing.kind);
      next.executable = supported;
      next.executionStatus = supported ? 'ready' : 'unsupported';
      if (supported) delete next.unsupportedReason;
      else next.unsupportedReason = 'kind-unsupported';
      next.fired = false;
      next.lastFiredAt = null;
    }
    if ('target' in patch) {
      const target = normalizeTarget(patch.target, current.sessionId);
      next.target = target;
      next.involvedSessionIds = sessionIdsOf({ sessionId: current.sessionId, target });
    }
    if ('active' in patch) {
      if (typeof patch.active !== 'boolean') throw invalid('schedule/input-invalid', 'active 必须是布尔值');
      next.status = patch.active ? 'active' : 'paused';
      // 手动恢复等于重新武装一次性任务；否则 status 说 active 却永远不会再触发。
      if (patch.active === true) next.fired = false;
    }
    next.updatedAt = advanceStamp(current.updatedAt, now);
    store.records[index] = next;
    writeAtomic(configPath, store);
    return next;
  }

  const service = {
    catalog: () => records(),
    list({ sessionId } = {}) {
      const id = typeof sessionId === 'string' ? sessionId : '';
      if (!id) return [];
      return records().filter((item) => sessionIdsOf(item).includes(id));
    },
    view({ id } = {}) {
      const record = typeof id === 'string' ? byId(id) : null;
      return record || { code: 'schedule_not_found' };
    },
    create,
    remoteCreate: (request) => create(request),
    edit,
    remoteEdit: (request) => edit(request),
    /** 立即执行一次；不支持的 kind 只回原因，绝不投递。 */
    async run({ id } = {}) {
      if (typeof id !== 'string' || !id) throw invalid('schedule/input-invalid', '立即执行需要 id');
      if (typeof deps.prompt !== 'function') return { code: 'schedule-unavailable', id, message: '客户端不可用' };
      const record = byId(id);
      if (!record) return { code: 'schedule_not_found', id };
      if (!EXECUTABLE_KINDS.has(record.kind)) {
        return { code: 'schedule_kind_unsupported', id, message: '这类时间规则本机不执行' };
      }
      if (record.fired === true && record.kind !== 'every') return { code: 'schedule_already_fired', id };
      return fire(record, deps.now());
    },
    /** 真实投递记录，按 id 取；没有记录回空表，不造假的游标。 */
    history({ id, limit = 20, before } = {}) {
      if (typeof id !== 'string' || !id) throw invalid('schedule/input-invalid', '查询历史需要 id');
      if (!byId(id)) return { code: 'schedule_not_found', id };
      const all = readStore(configPath).history[id] || [];
      const size = Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), MAX_HISTORY_LIMIT) : 20;
      const cursor = typeof before === 'string' ? all.findIndex((item) => item.messageId === before) : -1;
      const candidates = cursor >= 0 ? all.slice(0, cursor) : all;
      const window = candidates.slice(-size);
      return {
        id,
        records: window,
        ...(window.length && candidates.length > window.length ? { nextBefore: window[0].messageId } : {}),
      };
    },
    /** 换代只刷新注入依赖；已有定时器不动，没有客户端时不装定时器。 */
    start(next = {}) {
      if (next && typeof next === 'object') Object.assign(deps, next);
      if (timer !== null) return true;
      if (typeof deps.prompt !== 'function' || typeof setIntervalFn !== 'function') return false;
      timer = setIntervalFn(() => { void service.tick(); }, Math.max(1, tickMs));
      return true;
    },
    stop() {
      if (timer === null) return false;
      clearIntervalFn(timer);
      timer = null;
      return true;
    },
    /** 到点扫描；时钟与定时器都可注入，测试直接驱动它不必真等。 */
    async tick(nowMs) {
      if (typeof deps.prompt !== 'function') return [];
      const at = Number.isFinite(nowMs) ? nowMs : deps.now();
      lastTickAt = new Date(at).toISOString();
      const fired = [];
      for (const record of records()) {
        if (inFlight.has(record.id) || !isDue(record, at)) continue;
        // eslint-disable-next-line no-await-in-loop
        fired.push(await fire(record, at));
      }
      return fired;
    },
    executionStatus() {
      return {
        running: timer !== null,
        lastTickAt,
        supportedKinds: [...EXECUTABLE_KINDS],
        unsupportedKinds: [...KINDS].filter((kind) => !EXECUTABLE_KINDS.has(kind)),
      };
    },
    delete({ sessionId, id } = {}) {
      if (typeof id !== 'string' || !id) throw invalid('schedule/input-invalid', '删除需要 id');
      const record = byId(id);
      if (!record) return { code: 'schedule_not_found', id };
      return edit({ id, action: 'delete' });
    },
  };
  return service;
}

module.exports = { createDesktopScheduleService };
