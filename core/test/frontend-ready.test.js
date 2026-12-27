'use strict';

// 2026-12-13：前端开工前的收尾守卫——模型目录写接口确实挂上、且不吞 catalog 的校验错误。
// 用真实 http 打临时端口、deps 注入假体；不启动 Tauri、不碰设备、不写用户目录。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer } = require('../src/server.js');

async function startServer(t, deps) {
  const server = createServer({ deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function call(base, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(`${base}${pathname}`, {
      method,
      headers: {
        ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(method !== 'GET' && method !== 'OPTIONS' ? { origin: 'http://127.0.0.1:5173' } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('POST /api/models/save 把整份目录原样交给 catalog.save', async (t) => {
  const saved = [];
  const catalog = {
    models: async () => ({ ok: true, groups: [] }),
    providers: async () => ({ ok: true, providers: [] }),
    save: async (next) => { saved.push(next); return { ok: true, providers: 1, groups: 2 }; },
  };
  const base = await startServer(t, { modelCatalog: catalog });
  const dir = { providers: [{ id: 'p1' }], models: [{ provider: 'p1', displayName: 'P', models: [{ id: 'm1' }] }] };
  const res = await call(base, 'POST', '/api/models/save', dir);
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.deepEqual(saved, [dir]);
});

test('catalog.save 的校验失败被结构化回传，不被路由吞成 200', async (t) => {
  const catalog = {
    save: async () => ({ ok: false, error: { code: 'model-catalog-invalid', message: '模型 id 缺失' } }),
  };
  const base = await startServer(t, { modelCatalog: catalog });
  const res = await call(base, 'POST', '/api/models/save', { providers: [{ id: '' }] });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, 'model-catalog-invalid');
});
