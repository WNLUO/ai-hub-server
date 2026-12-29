'use strict';

// SendMessage 已写出时保留原 HTTP/2 流，等待超时或断流只表示回执未确认。
// 2026-12-29：会话清单和定向停止只接受完整的成功回包，保留 protobuf 的合法空对象。
// 2026-12-24：Cursor / Grok Build 本机共享守护进程的 ConnectRPC 客户端。
// 守护进程监听 unix 套接字，走 h2c（明文 HTTP/2）上的 Connect 协议：
// 普通调用是 application/json 的单次 POST，流式调用是 application/connect+json 的
// 5 字节长度前缀帧。只用 Node 内建 http2/net，不新增依赖。
// 2026-12-26：流式订阅认 end-stream 帧并在断流后按退避重连；会话关闭/出错时清掉旧
// session，避免后续请求一直挂在已死的连接上。

const http2 = require('node:http2');
const net = require('node:net');

const SERVICE = 'agent.v1.AgentHostService';

function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

/**
 * Connect 流式帧：flags bit 0x02 是 end-stream，载荷是 {error?, metadata?}；
 * 普通消息 flags=0。旧调用方只传 onEvent 时保持原行为。
 */
function createFrameDecoder(onEvent, { onEnd } = {}) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5) {
      const flags = buffer[0];
      const size = buffer.readUInt32BE(1);
      if (buffer.length < 5 + size) break;
      const payload = buffer.slice(5, 5 + size).toString('utf8');
      buffer = buffer.slice(5 + size);
      if (!payload) continue;
      let value;
      try { value = JSON.parse(payload); } catch { continue; /* 不把坏帧当业务事件 */ }
      if (flags & 0x02) {
        if (typeof onEnd === 'function') onEnd(value);
        continue;
      }
      if (flags !== 0) continue; // 不支持压缩帧，别把压缩字节当 JSON
      onEvent(value);
    }
  };
}

function parseResult(raw, status, method) {
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { /* 非 JSON 响应下面按错误报 */ }
  if (method === 'SendMessage') {
    // 网关超时和装载失败没有说明厂商拒绝本发，不能借它们给本地用户事件补失败结局。
    if (status === 408 || status >= 500 || data?.code === 'deadline_exceeded' || data?.code === 'unavailable') {
      throw Object.assign(new Error('Agent Host 投递结果暂不可读'), { code: 'prompt-receipt-unknown' });
    }
    if (data?.ok === false || data?.accepted === false) throw new Error(data.message || 'Agent Host 未接受投递');
  }
  if (data && typeof data === 'object' && typeof data.code === 'string' && typeof data.message === 'string') {
    const error = new Error(data.message);
    error.code = data.code;
    throw error;
  }
  if (status >= 400) {
    const error = new Error(data?.message || `Agent Host 调用失败（HTTP ${status}）`);
    error.code = `http_${status}`;
    throw error;
  }
  if (method === 'SendMessage' && (status !== 200 || !data || typeof data !== 'object' || Array.isArray(data))) {
    throw Object.assign(new Error('Agent Host 投递回执不完整'), { code: 'prompt-receipt-unknown' });
  }
  if (method === 'ListSessions' || method === 'InterruptTurn') {
    if (status !== 200 || !data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(method === 'ListSessions' ? 'Agent Host 会话清单响应不完整' : 'Agent Host 停止响应不完整');
    }
    if (method === 'InterruptTurn' && (data.accepted === false || data.ok === false)) {
      throw new Error('Agent Host 未接受本轮停止请求');
    }
  }
  return data || {};
}

function streamError(end) {
  const error = new Error(
    end && end.error && typeof end.error.message === 'string' && end.error.message
      ? end.error.message
      : 'Agent Host 流已结束',
  );
  if (end && end.error && end.error.code) error.code = end.error.code;
  return error;
}

function createAgentHostRpc({
  socketPath,
  connect = http2.connect,
  createConnection = (path) => net.connect(path),
  timeoutMs = 15000,
  reconnectDelayMs = 400,
  maxReconnectDelayMs = 8000,
} = {}) {
  let session = null;
  let closed = false;
  const handles = new Set();

  function open() {
    if (closed) throw new Error('Agent Host 连接已关闭');
    if (session && !session.destroyed && !session.closed) return session;
    const next = connect('http://localhost', {
      createConnection: () => createConnection(socketPath),
    });
    session = next;
    const clear = () => { if (session === next) session = null; };
    next.on('error', clear);
    next.on('close', clear);
    next.on('goaway', clear);
    return next;
  }

  function headers(streaming, method, extra = {}) {
    return {
      ':method': 'POST',
      ':path': `/${SERVICE}/${method}`,
      'content-type': streaming ? 'application/connect+json' : 'application/json',
      'connect-protocol-version': '1',
      ...extra,
    };
  }

  function call(method, params = {}, onReceiptPending) {
    return new Promise((resolve, reject) => {
      let current;
      try { current = open(); } catch (error) { reject(error); return; }
      let req;
      try { req = current.request(headers(false, method)); } catch (error) { reject(error); return; }
      const chunks = [];
      let status = 0;
      let settled = false;
      let written = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        if (onReceiptPending && written) {
          onReceiptPending();
          return;
        }
        try { req.close(http2.constants.NGHTTP2_CANCEL); } catch { /* 已经结束 */ }
        const error = new Error(`Agent Host ${method} 超时`);
        error.code = 'timeout';
        finish(reject, error);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      req.on('response', (h) => { status = Number(h[':status'] || 0); });
      req.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      const lost = (error) => {
        if (written && onReceiptPending) {
          finish(reject, Object.assign(new Error('Agent Host 投递回执未收到'), { code: 'prompt-receipt-unknown' }));
        } else finish(reject, error);
      };
      req.on('error', lost);
      if (onReceiptPending) req.on('close', () => lost(new Error('Agent Host 请求已关闭')));
      req.on('end', () => {
        try {
          finish(resolve, parseResult(Buffer.concat(chunks).toString('utf8'), status, method));
        } catch (error) {
          finish(reject, error);
        }
      });
      try {
        req.end(JSON.stringify(params));
        written = true;
      } catch (error) { finish(reject, error); }
    });
  }

  /**
   * 长连接订阅。失败/流结束/end-stream 带 error 都会按退避重新发同一个请求，
   * 直到调用方 close；`onReconnect` 在重连开始时通知上层补一次状态。
   */
  function watch(method, params = {}, onEvent = () => {}, options = {}) {
    const handle = { closed: false, timer: null, req: null, attempts: 0 };
    const scheduleRetry = (reason) => {
      if (handle.closed || closed || handle.timer) return;
      const delay = Math.min(reconnectDelayMs * 2 ** Math.min(handle.attempts, 5), maxReconnectDelayMs);
      handle.attempts += 1;
      if (typeof options.onError === 'function') {
        try { options.onError(reason); } catch { /* 通知失败不影响重连 */ }
      }
      handle.timer = setTimeout(() => {
        handle.timer = null;
        start();
      }, delay);
      if (typeof handle.timer.unref === 'function') handle.timer.unref();
    };

    const start = () => {
      if (handle.closed || closed) return;
      let current;
      try { current = open(); } catch (error) { scheduleRetry(error); return; }
      let req;
      try { req = current.request(headers(true, method)); } catch (error) { scheduleRetry(error); return; }
      handle.req = req;
      let ended = false;
      const decode = createFrameDecoder((event) => {
        handle.attempts = 0;
        onEvent(event);
      }, {
        onEnd: (end) => {
          ended = true;
          scheduleRetry(streamError(end));
        },
      });
      req.on('data', decode);
      req.on('error', (error) => {
        if (handle.req === req) handle.req = null;
        scheduleRetry(error);
      });
      req.on('end', () => {
        if (handle.req === req) handle.req = null;
        if (!ended) scheduleRetry(new Error('Agent Host 流已结束'));
      });
      req.on('close', () => {
        if (handle.req === req) handle.req = null;
        if (!ended) scheduleRetry(new Error('Agent Host 流已关闭'));
      });
      try { req.end(encodeFrame(params)); } catch (error) { scheduleRetry(error); }
      if (typeof options.onReconnect === 'function' && handle.attempts > 0) {
        try { options.onReconnect(); } catch { /* 重连后的补状态失败不影响订阅 */ }
      }
    };

    const close = () => {
      if (handle.closed) return;
      handle.closed = true;
      if (handle.timer) clearTimeout(handle.timer);
      handle.timer = null;
      if (handle.req) {
        try { handle.req.close(); } catch { /* 已经结束 */ }
      }
      handle.req = null;
      handles.delete(handle);
    };

    handle.close = close;
    handles.add(handle);
    start();
    return { close };
  }

  function close() {
    closed = true;
    for (const handle of [...handles]) handle.close();
    handles.clear();
    const current = session;
    session = null;
    if (current) {
      try { current.close(); } catch { /* 已关闭 */ }
      try { current.destroy(); } catch { /* 已销毁 */ }
    }
  }

  return { call, watch, close, get socketPath() { return socketPath; } };
}

module.exports = { createAgentHostRpc, encodeFrame, createFrameDecoder, SERVICE };
