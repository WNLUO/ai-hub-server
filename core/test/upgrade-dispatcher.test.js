'use strict';

// 升级分发器单测：假 req/socket 验证精确匹配、第四参、异常兜底与原始 HTTP 响应。

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createUpgradeDispatcher, notImplementedHandler } = require('../src/upgrade-dispatcher.js');

function fakeSocket() {
  const socket = new EventEmitter();
  socket.writes = [];
  socket.destroyed = false;
  socket.write = (chunk) => {
    socket.writes.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    return true;
  };
  socket.destroy = () => { socket.destroyed = true; };
  return socket;
}

const req = (url) => ({ url });
const text = (socket) => socket.writes.join('');
const statusLines = (socket) => (text(socket).match(/HTTP\/1\.1 /g) || []).length;
const routeMap = (path, handler) => new Map([[path, { id: 'plug', route: { path, handler } }]]);

test('命中路由：req/socket/head 与当下取到的 ctx 作为第四参交给 handler', async () => {
  const calls = [];
  const ctx = { generation: 1 };
  const handler = (...args) => { calls.push(args); };
  const dispatcher = createUpgradeDispatcher({
    routes: routeMap('/api/mobile/v1/voice/stream', handler),
    contextProvider: () => ctx,
  });
  const socket = fakeSocket();
  const request = req('/api/mobile/v1/voice/stream');
  const head = Buffer.from('head');

  await dispatcher.handleUpgrade(request, socket, head);

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], request);
  assert.equal(calls[0][1], socket);
  assert.equal(calls[0][2], head);
  assert.equal(calls[0][3], ctx);
  assert.equal(socket.destroyed, false);
  assert.equal(socket.writes.length, 0);
});

test('ctx 在升级那一刻才取，换代后拿到的是新宿主', async () => {
  const state = { ctx: { gen: 'old' } };
  let received;
  const dispatcher = createUpgradeDispatcher({
    routes: routeMap('/api/mobile/v1/preview', (r, s, h, ctx) => { received = ctx; }),
    contextProvider: () => state.ctx,
  });
  state.ctx = { gen: 'new' };

  await dispatcher.handleUpgrade(req('/api/mobile/v1/preview'), fakeSocket(), Buffer.alloc(0));
  assert.deepEqual(received, { gen: 'new' });
});

test('未命中路由：回 404 并 destroy', async () => {
  const dispatcher = createUpgradeDispatcher({ routes: routeMap('/api/mobile/v1/preview', () => {}) });
  const socket = fakeSocket();

  await dispatcher.handleUpgrade(req('/api/mobile/v1/unknown'), socket, Buffer.alloc(0));

  assert.match(text(socket), /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.equal(statusLines(socket), 1);
  assert.equal(socket.destroyed, true);
});

test('路由存在但 handler 不是函数：回 501 并 destroy', async () => {
  const path = '/api/mobile/v1/preview';
  const routes = new Map([[path, { id: 'plug', route: { path } }]]);
  const dispatcher = createUpgradeDispatcher({ routes });
  const socket = fakeSocket();

  await dispatcher.handleUpgrade(req(path), socket, Buffer.alloc(0));

  assert.match(text(socket), /^HTTP\/1\.1 501 Not Implemented\r\n/);
  assert.equal(statusLines(socket), 1);
  assert.equal(socket.destroyed, true);
});

test('handler 同步抛错：回 500，不崩，也不写第二次响应', async () => {
  const warnings = [];
  const dispatcher = createUpgradeDispatcher({
    routes: routeMap('/x', () => { throw new Error('boom'); }),
    logger: { warn: (line) => warnings.push(line) },
  });
  const socket = fakeSocket();

  await assert.doesNotReject(dispatcher.handleUpgrade(req('/x'), socket, Buffer.alloc(0)));

  assert.match(text(socket), /^HTTP\/1\.1 500 Internal Server Error\r\n/);
  assert.equal(statusLines(socket), 1);
  assert.equal(socket.destroyed, true);
  assert.equal(warnings.length, 1);
});

test('handler 异步拒绝：回 500，不崩，也不写第二次响应', async () => {
  const dispatcher = createUpgradeDispatcher({
    routes: routeMap('/x', async () => { throw new Error('async boom'); }),
  });
  const socket = fakeSocket();

  await assert.doesNotReject(dispatcher.handleUpgrade(req('/x'), socket, Buffer.alloc(0)));

  assert.match(text(socket), /^HTTP\/1\.1 500 Internal Server Error\r\n/);
  assert.equal(statusLines(socket), 1);
  assert.equal(socket.destroyed, true);
});

test('查询串不参与匹配', async () => {
  let called = false;
  const dispatcher = createUpgradeDispatcher({
    routes: routeMap('/api/mobile/v1/preview', () => { called = true; }),
  });
  const socket = fakeSocket();

  await dispatcher.handleUpgrade(req('/api/mobile/v1/preview?port=3001&t=1'), socket, Buffer.alloc(0));

  assert.equal(called, true);
  assert.equal(socket.writes.length, 0);
});

test('routes 可以是带 get 的对象', async () => {
  let called = false;
  const routes = {
    get: (pathname) => (pathname === '/x'
      ? { id: 'plug', route: { path: '/x', handler: () => { called = true; } } }
      : null),
  };
  await createUpgradeDispatcher({ routes }).handleUpgrade(req('/x'), fakeSocket(), Buffer.alloc(0));
  assert.equal(called, true);
});

test('notImplementedHandler 输出带中文说明的 501', () => {
  const socket = fakeSocket();

  notImplementedHandler('语音流')(req('/api/mobile/v1/voice/stream'), socket);

  assert.match(text(socket), /^HTTP\/1\.1 501 Not Implemented\r\n/);
  assert.match(text(socket), /语音流尚未接入/);
  assert.equal(statusLines(socket), 1);
  assert.equal(socket.destroyed, true);
});
