'use strict';

const { EventEmitter } = require('node:events');

/**
 * ACP 走 stdio 上的 JSON-RPC 2.0：一行一条消息，双方都能发请求。
 *
 * 这里只做传输与关联，不解释任何 ACP 方法。 Agent 主动发来的请求以
 * `request` 事件交出去，由调用方决定同意还是拒绝；未知请求一律给 -32601，
 * 不替业务层假装支持某种能力。
 */
class JsonRpcPeer extends EventEmitter {
  constructor(child, { onLog = () => {}, requestTimeoutMs = 30000 } = {}) {
    super();
    this.child = child;
    this.pending = new Map();
    this.seq = 0;
    this.buffer = '';
    this.onLog = onLog;
    this.requestTimeoutMs = requestTimeoutMs;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => this.onLog(String(chunk)));
    child.on('exit', (code, signal) => this.#onExit(code, signal));
  }

  #onData(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) {
        try {
          this.#dispatch(JSON.parse(line));
        } catch (error) {
          this.emit('parse-error', { line, error });
        }
      }
      index = this.buffer.indexOf('\n');
    }
  }

  #dispatch(message) {
    if (!message || typeof message !== 'object') return;
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method === 'string') {
      const id = message.id;
      this.emit('request', {
        id,
        method: message.method,
        params: message.params,
        respond: (result, error) => this.#write({
          jsonrpc: '2.0',
          id,
          ...(error ? { error } : { result: result ?? null }),
        }),
      });
      return;
    }
    if (hasId) {
      const entry = this.pending.get(String(message.id));
      if (!entry) return;
      this.pending.delete(String(message.id));
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error) entry.reject(Object.assign(new Error(message.error.message || 'ACP error'), { code: message.error.code }));
      else entry.resolve(message.result);
      return;
    }
    if (typeof message.method === 'string') {
      this.emit('notification', message);
      this.emit(message.method, message.params);
    }
  }

  #onExit(code, signal) {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(`ACP 进程退出: ${code ?? signal}`));
    }
    this.pending.clear();
    this.emit('exit', { code, signal });
  }

  #write(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  send(method, params, { notification = false, timeoutMs = this.requestTimeoutMs } = {}) {
    if (notification) {
      this.#write({ jsonrpc: '2.0', method, params });
      return Promise.resolve();
    }
    const id = `c${++this.seq}`;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} 超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        if (entry.timer.unref) entry.timer.unref();
      }
      this.pending.set(id, entry);
      try {
        this.#write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(error);
      }
    });
  }

  notify(method, params) {
    return this.send(method, params, { notification: true });
  }
}

module.exports = { JsonRpcPeer };
