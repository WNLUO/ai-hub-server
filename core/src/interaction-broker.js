'use strict';

// 2026-12-16：厂商无关的用户交互中间层。适配器只把“要用户回答什么”交到这里，
// 这里负责挂起、推卡、校验、幂等、取消/超时和断线补卡；对手机仍然只发
// question/requested 与 question/resolved，沿用现有提问卡和答题接口。

const { randomUUID } = require('node:crypto');

// 手机当前一张会话只稳拿一张待答卡（/monitor 与原生缓存都是单卡）；并发第二张宁可直接
// 拒绝，也不要出现「服务端挂着、手机上永远看不到」的死卡。
const MAX_PENDING_PER_SESSION = 1;
const ANSWER_LEDGER_LIMIT = 200;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 只把 App 认识的字段带上线路；厂商内部字段不进卡。 */
function sanitizeQuestion(question, index) {
  if (!isObject(question)) return null;
  const id = text(question.id) || `q${index + 1}`;
  const prompt = text(question.question ?? question.title ?? question.label);
  if (!id || !prompt) return null;
  const options = (Array.isArray(question.options) ? question.options : [])
    .map((option) => {
      if (!isObject(option)) return null;
      const label = text(option.label ?? option.name ?? option.value);
      if (!label) return null;
      const description = text(option.description);
      return { label, ...(description ? { description } : {}) };
    })
    .filter(Boolean);
  const links = (Array.isArray(question.links) ? question.links : [])
    .map((link) => {
      if (!isObject(link)) return null;
      const url = text(link.url);
      if (!/^https?:\/\//i.test(url)) return null;
      return { label: text(link.label) || '打开链接', url };
    })
    .filter(Boolean);
  const detailFormat = text(question.detailFormat);
  const detail = typeof question.detail === 'string' ? question.detail : '';
  return {
    id,
    question: prompt,
    ...(text(question.header) ? { header: text(question.header) } : {}),
    ...(detail ? { detail } : {}),
    ...(detailFormat === 'code' || detailFormat === 'diff' ? { detailFormat } : {}),
    ...(options.length ? { options } : {}),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
    ...(links.length ? { links } : {}),
    ...(isObject(question.intent) ? { intent: question.intent } : {}),
  };
}

/**
 * 把 App 交回的答案对齐到出题时的形状。字符串选项只认 label：App 的答案模型就是
 * selected: string[] + custom，不另造 value 字段。
 */
function normalizeAnswers(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return null;
  const byId = new Map();
  for (const answer of answers) {
    if (!isObject(answer) || typeof answer.id !== 'string' || byId.has(answer.id)) return null;
    if (!Array.isArray(answer.selected) || !answer.selected.every((label) => typeof label === 'string')) return null;
    if (answer.custom !== undefined && typeof answer.custom !== 'string') return null;
    const question = questions.find((item) => item.id === answer.id);
    if (!question) return null;
    if (!question.multiSelect && answer.selected.length > 1) return null;
    const labels = new Set((question.options || []).map((option) => option.label));
    if (!answer.selected.every((label) => labels.has(label))) return null;
    if (!question.options && answer.selected.length > 0) return null;
    if (answer.selected.length === 0 && !text(answer.custom)) return null;
    byId.set(answer.id, {
      id: answer.id,
      selected: [...answer.selected],
      ...(answer.custom === undefined ? {} : { custom: answer.custom }),
    });
  }
  return questions.map((question) => byId.get(question.id));
}

function createInteractionBroker({ logger = null } = {}) {
  const pending = new Map();
  const ledger = new Map();
  let publisher = null;
  let changeListener = null;

  function publish(sessionId, frame) {
    if (typeof publisher !== 'function') return;
    try { publisher(sessionId, frame); } catch { /* 单条推送失败不影响挂起 */ }
  }

  function changed(sessionId) {
    if (typeof changeListener !== 'function') return;
    try { changeListener(sessionId); } catch { /* 摘要刷新失败不影响答题 */ }
  }

  function resolvedFrame(entry) {
    return { type: 'question/resolved', sessionId: entry.sessionId, questionRpcId: entry.rpcId };
  }

  function settle(entry, outcome, answers = null) {
    if (!entry || entry.settled) return false;
    entry.settled = true;
    pending.delete(entry.rpcId);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.detachSignal) entry.detachSignal();
    if (outcome === 'answered' && answers) {
      ledger.set(entry.rpcId, {
        sessionId: entry.sessionId,
        questions: entry.questions,
        answers,
      });
      if (ledger.size > ANSWER_LEDGER_LIMIT) ledger.delete(ledger.keys().next().value);
    }
    publish(entry.sessionId, resolvedFrame(entry));
    changed(entry.sessionId);
    entry.resolve({ outcome, ...(answers ? { answers } : {}) });
    return true;
  }

  function cancel(rpcId, reason = 'cancelled') {
    const entry = pending.get(String(rpcId));
    if (!entry) return false;
    return settle(entry, reason === 'timed_out' ? 'timed_out' : 'cancelled');
  }

  function cancelSession(sessionId, reason = 'cancelled') {
    for (const entry of [...pending.values()]) {
      if (entry.sessionId === sessionId) cancel(entry.rpcId, reason);
    }
  }

  function cancelAll(reason = 'cancelled') {
    for (const entry of [...pending.values()]) cancel(entry.rpcId, reason);
  }

  function ask({ sessionId, questions, timeoutMs = 0, signal = null } = {}) {
    const id = text(sessionId);
    const list = (Array.isArray(questions) ? questions : [])
      .map((question, index) => sanitizeQuestion(question, index))
      .filter(Boolean);
    if (!id || !list.length) {
      return Promise.resolve({ outcome: 'declined', reason: 'bad-request' });
    }
    let count = 0;
    for (const entry of pending.values()) if (entry.sessionId === id) count += 1;
    if (count >= MAX_PENDING_PER_SESSION) {
      return Promise.resolve({ outcome: 'declined', reason: 'queue-full' });
    }
    const rpcId = `q-${randomUUID()}`;
    const promise = new Promise((resolve) => {
      const entry = {
        rpcId,
        sessionId: id,
        questions: list,
        frame: { type: 'question/requested', sessionId: id, rpcId, questions: list },
        resolve,
        settled: false,
        timer: null,
        detachSignal: null,
      };
      pending.set(rpcId, entry);
      const timeout = Number(timeoutMs);
      if (Number.isFinite(timeout) && timeout > 0) {
        entry.timer = setTimeout(() => settle(entry, 'timed_out'), Math.min(timeout, 30 * 60 * 1000));
        if (typeof entry.timer.unref === 'function') entry.timer.unref();
      }
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          const reason = signal.reason && signal.reason.code === 'timed_out' ? 'timed_out' : 'cancelled';
          settle(entry, reason);
        };
        if (signal.aborted) onAbort();
        else {
          signal.addEventListener('abort', onAbort, { once: true });
          entry.detachSignal = () => signal.removeEventListener('abort', onAbort);
        }
      }
      publish(id, entry.frame);
      changed(id);
    });
    promise.rpcId = rpcId;
    return promise;
  }

  function answer({ rpcId, sessionId, answers } = {}) {
    const id = text(rpcId);
    const sid = text(sessionId);
    if (!id || !sid) return { accepted: false, reason: 'bad-request' };
    const entry = pending.get(id);
    if (!entry) {
      const replay = ledger.get(id);
      if (!replay || replay.sessionId !== sid) return { accepted: false, reason: 'not-pending' };
      const normalized = normalizeAnswers(replay.questions, answers);
      if (!normalized) return { accepted: false, reason: 'bad-answer' };
      return JSON.stringify(normalized) === JSON.stringify(replay.answers)
        ? { accepted: true, replayed: true }
        : { accepted: false, reason: 'already-answered' };
    }
    if (entry.sessionId !== sid) return { accepted: false, reason: 'session-mismatch' };
    const normalized = normalizeAnswers(entry.questions, answers);
    if (!normalized) return { accepted: false, reason: 'bad-answer' };
    settle(entry, 'answered', normalized);
    return { accepted: true };
  }

  function pendingFor(sessionId) {
    const sid = text(sessionId);
    if (!sid) return [];
    return [...pending.values()].filter((entry) => entry.sessionId === sid);
  }

  function pendingFrames(sessionId) {
    return pendingFor(sessionId).map((entry) => entry.frame);
  }

  function pendingCard(sessionId) {
    const first = pendingFor(sessionId)[0];
    return first ? first.frame : null;
  }

  function pendingInteraction(sessionId) {
    return pendingFor(sessionId).length ? 'question' : '';
  }

  return {
    ask,
    answer,
    cancel,
    cancelSession,
    cancelAll,
    pendingFor,
    pendingFrames,
    pendingCard,
    pendingInteraction,
    setPublisher(fn) { publisher = typeof fn === 'function' ? fn : null; },
    setChangeListener(fn) { changeListener = typeof fn === 'function' ? fn : null; },
    get size() { return pending.size; },
    log(message) {
      if (logger && typeof logger.warn === 'function') logger.warn(message);
    },
  };
}

module.exports = { createInteractionBroker, normalizeAnswers, sanitizeQuestion };
