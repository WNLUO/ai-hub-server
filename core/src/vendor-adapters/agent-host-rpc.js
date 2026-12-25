'use strict';

// 2026-12-24：Cursor / Grok Build 本机共享守护进程的 ConnectRPC 客户端。
// 守护进程监听 unix 套接字，走 h2c（明文 HTTP/2）上的 Connect 协议：
// 普通调用是 application/json 的单次 POST，流式调用是 application/connect+json 的
// 5 字节长度前缀帧。只用 Node 内建 http2/net，不新增依赖。

const http2 = require('node:http2');
const net = require('node:net');

const SERVICE = 'agent.v1.AgentHostService';

function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

function createFrameDecoder(onEvent) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5) {
      const size = buffer.readUInt32BE(1);
      if (buffer.length < 5 + size) break;
      const payload = buffer.slice(5, 5 + size).toString('utf8');
      buffer = buffer.slice(5 + size);
      if (!payload) continue;
      try { onEvent(JSON.parse(payload)); } catch { /* 不把坏帧当业务事件 */ }
    }
  };
}

function parseResult(raw, status) {
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { /* 非 JSON 响应下面按错误报 */ }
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
  return data || {};
}

function createAgentHostRpc({
  socketPath,
  connect = http2.connect,
  createConnection = (path) => net.connect(path),
  timeoutMs = 15000,
} = {}) {
  let session = null;

  function open() {
    if (session && !session.destroyed && !session.closed) return session;
    session = connect('http://localhost', {
      createConnection: () => createConnection(socketPath),
    });
    session.on('error', () => { session = null; });
    session.on('close', () => { if (session && session.closed) session = null; });
    return session;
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

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      let current;
      try { current = open(); } catch (error) { reject(error); return; }
      const req = current.request(headers(false, method));
      let raw = '';
      let status = 0;
      const timer = setTimeout(() => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        const error = new Error(`Agent Host ${method} 超时`);
        error.code = 'timeout';
        reject(error);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      req.on('response', (h) => { status = Number(h[':status'] || 0); });
      req.on('data', (chunk) => { raw += chunk.toString(); });
      req.on('error', (error) => { clearTimeout(timer); reject(error); });
      req.on('end', () => {
        clearTimeout(timer);
        try { resolve(parseResult(raw, status)); } catch (error) { reject(error); }
      });
      req.end(JSON.stringify(params));
    });
  }

  function watch(method, params = {}, onEvent = () => {}) {
    const current = open();
    const req = current.request(headers(true, method));
    const decode = createFrameDecoder(onEvent);
    req.on('data', decode);
    req.on('error', () => {});
    req.end(encodeFrame(params));
    return { close: () => { try { req.close(); } catch { /* 已关闭 */ } } };
  }

  function close() {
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
