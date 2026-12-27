'use strict';

// 2026-12-12：总控模式的接口只管设备槽位与 Agent 清单，不暴露设备自己的配置面。
// 2026-12-23：/api/mode 只报设备/总控模式，不再带桌面身份模式字段。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server.js');

async function startServer(t, deps) {
  const server = createServer({ mode: 'supervisor', deps });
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
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function makeDeps() {
  const calls = [];
  const deviceSupervisor = {
    list: async () => {
      calls.push(['list']);
      return { ok: true, devices: [{ id: 'd1', name: 'Cloud', agentId: 'mock', port: 37900, enabled: true, status: 'running' }] };
    },
    add: async (spec) => {
      calls.push(['add', spec]);
      return { ok: true, device: { id: 'd2', ...spec } };
    },
    start: async (id) => { calls.push(['start', id]); return { ok: true, id }; },
    stop: async (id) => { calls.push(['stop', id]); return { ok: true, id }; },
    remove: async (id) => { calls.push(['remove', id]); return { ok: true }; },
  };
  const agentCatalog = {
    get: async (id) => {
      calls.push(['catalog.get', id]);
      return { ok: true, agent: { id, name: 'Codex', command: 'codex', args: ['--acp'] } };
    },
    list: async () => {
      calls.push(['catalog.list']);
      return { ok: true, agents: [{ id: 'mock', name: '内置模拟 Agent', installed: true }] };
    },
    refresh: async () => {
      calls.push(['catalog.refresh']);
      return { ok: true, agents: [{ id: 'mock', name: '内置模拟 Agent', installed: true }] };
    },
  };
  return { calls, deps: { deviceSupervisor, agentCatalog } };
}

test('总控模式用 /api/mode 区分设备面板', async (t) => {
  // 指到临时数据目录，断言不随本机状态变。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-mode-'));
  const previousHome = process.env.DSH_DESKTOP_HOME;
  process.env.DSH_DESKTOP_HOME = dir;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.DSH_DESKTOP_HOME;
    else process.env.DSH_DESKTOP_HOME = previousHome;
  });
  const { deps } = makeDeps();
  const base = await startServer(t, deps);
  const res = await call(base, 'GET', '/api/mode');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, mode: 'supervisor', deviceName: '' });
});

test('总控模式列设备与 Agent 清单', async (t) => {
  const { deps, calls } = makeDeps();
  const base = await startServer(t, deps);
  const devices = await call(base, 'GET', '/api/devices');
  assert.equal(devices.status, 200);
  assert.equal(devices.json.devices[0].name, 'Cloud');
  const agents = await call(base, 'GET', '/api/agent-catalog');
  assert.equal(agents.status, 200);
  assert.equal(agents.json.agents[0].id, 'mock');
  assert.equal(agents.json.agents[0].connectedToApp, true);
  assert.ok(calls.some(([name]) => name === 'list'));
  assert.ok(calls.some(([name]) => name === 'catalog.list'));
});

test('添加设备、启停与移除都把参数原样交给槽位管理', async (t) => {
  const { deps, calls } = makeDeps();
  const base = await startServer(t, deps);
  const added = await call(base, 'POST', '/api/devices', { name: 'Codex', agentId: 'codex', args: ['--x'], cwd: '/tmp' });
  assert.equal(added.status, 200);
  assert.deepEqual(calls.find(([name]) => name === 'add')[1], { name: 'Codex', agentId: 'codex', command: 'codex', args: ['--acp'] });
  for (const action of ['start', 'stop', 'remove']) {
    const res = await call(base, 'POST', `/api/devices/d2/${action}`, {});
    assert.equal(res.status, 200);
    assert.deepEqual(calls.find(([name]) => name === action), [action, 'd2']);
  }
});

test('刷新 Agent 清单走目录模块，未知接口不落到设备配置面', async (t) => {
  const { deps, calls } = makeDeps();
  const base = await startServer(t, deps);
  const refreshed = await call(base, 'POST', '/api/agent-catalog/refresh', {});
  assert.equal(refreshed.status, 200);
  assert.ok(calls.some(([name]) => name === 'catalog.refresh'));
  const missing = await call(base, 'GET', '/api/pairing/status');
  assert.equal(missing.status, 404);
});
