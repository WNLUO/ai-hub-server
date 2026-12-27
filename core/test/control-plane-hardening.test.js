'use strict';

// 2026-12-13：控制口加固的命中回归：Agent 激活前校验、CORS/跨源写、配置面只读端点、
// 待审批列表、包回滚、总控 404 放宽与设备版本。全部走本机临时端口与注入假体。
// 2026-12-26：插件宿主注册的非移动写也必须过 Origin/控制令牌闸。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createServer, resolveActivation, optionIdForOutcome } = require('../src/server.js');

async function startServer(t, options = {}) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function call(base, method, pathname, body, options = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(`${base}${pathname}`, {
      method,
      headers: {
        ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(method !== 'GET' && method !== 'OPTIONS' && !options.noOrigin
          ? { origin: 'http://127.0.0.1:5173' } : {}),
        ...(options.headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('直启的 agentRegistry.activate 真走启动前校验', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-control-activate-'));
  const previous = process.env.DSH_DESKTOP_HOME;
  process.env.DSH_DESKTOP_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_DESKTOP_HOME;
    else process.env.DSH_DESKTOP_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(home, 'agent-catalog.json'), JSON.stringify({
    customs: [{ id: 'ghost', name: 'Ghost', command: 'dsh-no-such-binary-xyz' }],
  }));
  const { base } = await startServer(t, {});
  const res = await call(base, 'POST', '/api/agent-presets/activate', { id: 'ghost' });
  assert.equal(res.status, 404);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, 'command-not-found');
  assert.equal(res.json.command, undefined);
});

test('activate 前先过启动前校验，未安装的 binary 在 connect 前返回明确错误', () => {
  const launcher = { resolve: () => ({ ok: false, error: { code: 'binary-not-installed', message: '请先安装可执行文件' } }) };
  const catalog = {
    resolveLaunch: () => ({ ok: true, command: 'ghost-agent', args: [] }),
    get: () => ({ ok: true, agent: { distribution: { type: 'binary', binary: true } } }),
  };
  const result = resolveActivation({ launcher, catalog, id: 'ghost' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'binary-not-installed');
  assert.equal(result.command, undefined);
  assert.equal(result.args, undefined);

  const missing = resolveActivation({
    launcher,
    catalog: { resolveLaunch: () => ({ ok: false, error: 'Agent 不存在: ghost' }) },
    id: 'ghost',
  });
  assert.deepEqual(missing, { ok: false, error: 'Agent 不存在: ghost' });
});

test('activate 把目录命令和发布方式交给 launcher，mock 保留工作目录', () => {
  const seen = [];
  const catalog = {
    resolveLaunch: () => ({ ok: true, command: 'node', args: ['core/src/mock-agent.js'] }),
    get: () => ({ ok: true, agent: { distribution: { type: 'npx', package: 'demo' } } }),
  };
  const launcher = {
    resolve: (spec) => {
      seen.push(spec);
      return { ok: true, launch: { command: 'node', args: ['core/src/mock-agent.js'] } };
    },
  };
  const result = resolveActivation({ launcher, catalog, id: 'mock' });
  assert.equal(result.ok, true);
  assert.equal(result.command, 'node');
  assert.deepEqual(result.args, ['core/src/mock-agent.js']);
  assert.deepEqual(seen[0].distribution, { type: 'npx', package: 'demo' });
  // 独立仓根目录不再固定叫 dsh-desktop，断言指向仓库根本身。
  assert.equal(result.cwd, path.resolve(__dirname, '..', '..'));
});

test('Windows .cmd：通用 ACP 经 cmd.exe 包装，厂商适配器保留原始命令', () => {
  const launcher = {
    resolve: (spec) => ({ ok: true, launch: { command: spec.command, args: spec.args } }),
  };
  const generic = resolveActivation({
    launcher,
    catalog: {
      resolveLaunch: () => ({ ok: true, command: 'C:\\tools\\gemini.cmd', args: ['--acp'] }),
      get: () => null,
    },
    id: 'gemini',
    platform: 'win32',
  });
  assert.equal(generic.ok, true);
  assert.equal(generic.command, process.env.ComSpec || 'cmd.exe');
  assert.deepEqual(generic.args, ['/d', '/s', '/c', '""C:\\tools\\gemini.cmd" "--acp""']);
  assert.equal(generic.windowsVerbatimArguments, true);

  const vendor = resolveActivation({
    launcher,
    catalog: {
      resolveLaunch: () => ({ ok: true, command: 'C:\\tools\\claude.cmd', args: [], vendor: 'claude-code' }),
      get: () => null,
    },
    id: 'claude',
    platform: 'win32',
  });
  assert.equal(vendor.command, 'C:\\tools\\claude.cmd');
  assert.equal(vendor.windowsVerbatimArguments, undefined);
});

test('CORS 只回本机界面来源，网页来源拿不到 allow-origin', async (t) => {
  const { base } = await startServer(t, { deps: {} });
  const dev = await call(base, 'GET', '/api/mode', undefined, { headers: { origin: 'http://127.0.0.1:5173' } });
  assert.equal(dev.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');
  const shell = await call(base, 'GET', '/api/mode', undefined, { headers: { origin: 'http://tauri.localhost' } });
  assert.equal(shell.headers['access-control-allow-origin'], 'http://tauri.localhost');
  const web = await call(base, 'GET', '/api/mode', undefined, { headers: { origin: 'https://evil.example' } });
  assert.equal(web.headers['access-control-allow-origin'], undefined);
  const preflight = await call(base, 'OPTIONS', '/api/mode', undefined, { headers: { origin: 'https://evil.example' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  // 没有 Origin 的本机非浏览器调用维持原样。
  const plain = await call(base, 'OPTIONS', '/api/mode');
  assert.equal(plain.headers['access-control-allow-origin'], '*');
});

test('写接口挡跨源页面与无 Origin 的本机直连，放行本机界面与显式令牌', async (t) => {
  const calls = [];
  const deps = {
    pairingManager: {
      createCode: async () => { calls.push('code'); return { ok: true, code: 'PAIR-X' }; },
    },
  };
  const { server, base } = await startServer(t, { deps });
  const web = await call(base, 'POST', '/api/pairing/code', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(web.status, 401);
  assert.equal(web.json.error, 'cross-origin-write-denied');
  assert.equal(calls.length, 0);

  const shell = await call(base, 'POST', '/api/pairing/code', {}, { headers: { origin: 'http://tauri.localhost' } });
  assert.equal(shell.status, 200);
  const withToken = await call(base, 'POST', '/api/pairing/code', {}, {
    headers: { origin: 'https://evil.example', 'x-dsh-control-token': server.controlToken },
  });
  assert.equal(withToken.status, 200);
  const local = await call(base, 'POST', '/api/pairing/code', {}, { noOrigin: true });
  assert.equal(local.status, 401);
  assert.equal(local.json.error, 'cross-origin-write-denied');
  assert.equal(calls.length, 2);
  const script = await call(base, 'POST', '/api/pairing/code', {}, {
    noOrigin: true,
    headers: { 'x-dsh-control-token': server.controlToken },
  });
  assert.equal(script.status, 200);
  assert.equal(calls.length, 3);

  // 手机路径从局域网桥进来，不套控制口令牌闸。
  const mobile = await call(base, 'POST', '/api/mobile/v1/probe', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(mobile.status, 404);
});

test('插件宿主注册的非移动写也过 Origin/令牌闸，移动路径仍豁免', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-write-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-write-home-'));
  const previous = {
    pluginHost: process.env.DSH_DESKTOP_PLUGIN_HOST,
    desktopHome: process.env.DSH_DESKTOP_HOME,
    dshHome: process.env.DSH_HOME,
    packageDir: process.env.DSH_DESKTOP_PACKAGE,
  };
  t.after(() => {
    for (const [key, value] of [
      ['DSH_DESKTOP_PLUGIN_HOST', previous.pluginHost],
      ['DSH_DESKTOP_HOME', previous.desktopHome],
      ['DSH_HOME', previous.dshHome],
      ['DSH_DESKTOP_PACKAGE', previous.packageDir],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-plugin-write-probe',
    version: '0.0.0',
    type: 'module',
  }));
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), [
    'export const name = "dsh-plugin-write-probe";',
    'export function apply(ctx) {',
    '  ctx.webServer.register({',
    '    path: "/api/cloudflare/probe",',
    '    auth: "local",',
    '    handler: (req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, route: "probe" })); },',
    '  });',
    '}',
  ].join('\n'));
  const pluginDir = path.dirname(require.resolve('dsh-mobile-plugin/package.json'));
  const cordisDir = path.dirname(require.resolve('@deepseek-ai/cordis/package.json', { paths: [pluginDir] }));
  fs.mkdirSync(path.join(dir, 'node_modules', '@deepseek-ai'), { recursive: true });
  fs.symlinkSync(cordisDir, path.join(dir, 'node_modules', '@deepseek-ai', 'cordis'), 'dir');

  process.env.DSH_DESKTOP_PLUGIN_HOST = '1';
  process.env.DSH_DESKTOP_HOME = home;
  process.env.DSH_DESKTOP_PACKAGE = dir;
  delete process.env.DSH_HOME;
  const { server, base } = await startServer(t, { deps: { marker: {} } });
  assert.ok(server.pluginHost, '测试需要真实的插件宿主');
  for (let i = 0; i < 300 && server.pluginHost.status().state !== 'ready'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(server.pluginHost.status().state, 'ready', server.pluginHost.status().error || '');

  const denied = await call(base, 'POST', '/api/cloudflare/probe', {}, { noOrigin: true });
  assert.equal(denied.status, 401);
  assert.equal(denied.json.error, 'cross-origin-write-denied');
  const allowed = await call(base, 'POST', '/api/cloudflare/probe', {}, {
    headers: { origin: 'http://tauri.localhost' },
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.json, { ok: true, route: 'probe' });
  const token = await call(base, 'POST', '/api/cloudflare/probe', {}, {
    noOrigin: true,
    headers: { 'x-dsh-control-token': server.controlToken },
  });
  assert.equal(token.status, 200);
  const mobile = await call(base, 'POST', '/api/mobile/v1/probe', {}, { noOrigin: true });
  assert.equal(mobile.status, 404);
});

test('配置面只读端点接真 deps，未接时明确回 backend-unavailable', async (t) => {
  const deps = {
    workspaceRegistry: { list: () => ({ ok: true, workspaces: [{ workspaceId: 'w1' }], revision: 'r1' }) },
    pluginInventory: {
      listBundles: () => ({ ok: true, items: [{ name: 'demo', version: '1.2.3' }] }),
      list: () => ({ ok: true, entries: [{ entryId: 'e1' }] }),
      detail: (name, language) => ({ ok: true, name, language, markdown: '# demo' }),
    },
    modelCatalog: {
      models: () => ({ ok: true, groups: [{ provider: 'p', models: [] }] }),
      providers: () => ({ ok: true, providers: [{ provider: 'p' }] }),
    },
    directoryStatus: { status: () => ({ ok: true, configured: true, online: true, routes: { lan: 1 } }) },
    packageManager: {
      status: () => ({ ok: true, current: { version: '1.2.3' } }),
      rollback: async (spec) => ({ ok: true, id: spec.id }),
    },
  };
  const { base } = await startServer(t, { deps });

  const workspaces = await call(base, 'GET', '/api/workspaces');
  assert.equal(workspaces.json.workspaces[0].workspaceId, 'w1');
  assert.equal(workspaces.json.revision, 'r1');
  const plugins = await call(base, 'GET', '/api/plugins');
  assert.deepEqual(plugins.json.items, [{ name: 'demo', version: '1.2.3' }]);
  const entries = await call(base, 'GET', '/api/plugins/entries');
  assert.deepEqual(entries.json.entries, [{ entryId: 'e1' }]);
  const detail = await call(base, 'GET', '/api/plugins/detail/demo?language=zh');
  assert.equal(detail.json.name, 'demo');
  assert.equal(detail.json.language, 'zh');
  const models = await call(base, 'GET', '/api/models');
  assert.equal(models.json.groups[0].provider, 'p');
  const providers = await call(base, 'GET', '/api/models/providers');
  assert.equal(providers.json.providers[0].provider, 'p');
  const directory = await call(base, 'GET', '/api/directory/status');
  assert.equal(directory.json.online, true);
  assert.equal(directory.json.routes.lan, 1);

  const rollback = await call(base, 'POST', '/api/packages/rollback', { id: 'demo@1.0.0' });
  assert.equal(rollback.status, 200);
  assert.deepEqual(rollback.json, { ok: true, id: 'demo@1.0.0' });

  const { base: empty } = await startServer(t, { deps: { marker: {} } });
  for (const url of ['/api/workspaces', '/api/plugins', '/api/models', '/api/directory/status']) {
    const res = await call(empty, 'GET', url);
    assert.equal(res.status, 200, url);
    assert.deepEqual(res.json, { ok: false, error: 'backend-unavailable' });
  }
});

test('待审批列表只读不泄露回调，审批 POST 仍走原路径', async (t) => {
  const { server, base } = await startServer(t, { deps: {} });
  let answered = null;
  server.client.emit('permission', {
    id: 'perm-1',
    sessionId: 's1',
    options: [{ optionId: 'allow' }],
    respond: (optionId) => { answered = optionId; },
  });
  const pending = await call(base, 'GET', '/api/permissions');
  assert.deepEqual(pending.json.pending, [{
    id: 'perm-1',
    sessionId: 's1',
    options: [{ optionId: 'allow' }],
    toolName: '',
    toolKind: '',
    toolCallId: '',
  }]);
  assert.equal(JSON.stringify(pending.json).includes('respond'), false);

  const answer = await call(base, 'POST', '/api/permissions/perm-1', { optionId: 'allow' });
  assert.equal(answer.status, 200);
  assert.equal(answered, 'allow');
  const again = await call(base, 'POST', '/api/permissions/perm-1', { optionId: 'deny' });
  assert.equal(again.status, 404);
});

test('手机审批结论按 ACP 选项 kind 映射，认不出不猜', () => {
  const options = [
    { optionId: 'allow', kind: 'allow_once', name: '允许' },
    { optionId: 'deny', kind: 'reject_once', name: '拒绝' },
  ];
  assert.equal(optionIdForOutcome(options, 'allowed-once'), 'allow');
  assert.equal(optionIdForOutcome(options, 'rejected'), 'deny');
  assert.equal(optionIdForOutcome(options, 'other'), '');
  assert.equal(optionIdForOutcome([{ id: 'yes', kind: 'allow_always' }], 'allowed-once'), 'yes');
  assert.equal(optionIdForOutcome([{ optionId: 'nope', kind: 'other' }], 'rejected'), '');
});

test('手机审批应答经 apiProxy.respond 回到 server.js 的待审批项', async (t) => {
  const { server, base } = await startServer(t, { deps: {} });
  const answered = [];
  const options = [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'deny', kind: 'reject_once' },
  ];
  server.client.emit('permission', {
    id: 'p-42', sessionId: 's-7', options, respond: (id) => answered.push(id),
  });
  server.client.emit('permission', {
    id: 'p-43', sessionId: 's-8', options, respond: (id) => answered.push(id),
  });
  server.client.emit('permission', {
    id: 'p-44', sessionId: 's-8', options, respond: (id) => answered.push(id),
  });
  server.shell.services.currentContext = {
    apiProxy: { sessions: { list: () => 'original' } },
  };
  // 先走一次请求触发装配；apiProxy 的其它命名空间必须原样保留。
  await call(base, 'GET', '/api/mode');
  const proxy = server.shell.services.currentContext.apiProxy;
  assert.equal(proxy.sessions.list(), 'original');

  const message = (rpcId, sessionId, outcome) => ({
    type: 'client-response',
    rpcId,
    result: { ok: true, value: { sessionId, approvalId: rpcId, outcome } },
  });
  const allowed = proxy.respond(message('p-42', 's-7', 'allowed-once'));
  assert.equal(allowed.accepted, true);
  assert.equal(allowed.result.value.optionId, 'allow');
  assert.deepEqual(answered, ['allow']);

  const denied = proxy.respond(message('p-43', 's-8', 'rejected'));
  assert.equal(denied.accepted, true);
  assert.equal(denied.result.value.optionId, 'deny');
  assert.deepEqual(answered, ['allow', 'deny']);

  // 已答过 / 会话对不上 / 未挂起的都不认，插件据此如实回 409。
  assert.equal(proxy.respond(message('p-42', 's-7', 'allowed-once')), null);
  assert.equal(proxy.respond(message('p-43', 's-9', 'rejected')), null);
  assert.equal(proxy.respond(message('missing', 's-7', 'rejected')), null);
  assert.equal(proxy.respond(message('p-44', 's-8', 'unknown')), null);
  assert.deepEqual(answered, ['allow', 'deny']);
});

test('总控模式放开包与换代读数，设备清单带版本，配对读数仍是 404', async (t) => {
  const deps = {
    deviceSupervisor: { list: () => ({ ok: true, devices: [{ id: 'd1', name: 'A', port: 37900 }] }) },
    packageManager: { status: () => ({ ok: true, current: { version: '2.0.0' } }) },
  };
  const { base } = await startServer(t, { mode: 'supervisor', deps });
  const devices = await call(base, 'GET', '/api/devices');
  assert.equal(devices.status, 200);
  assert.equal(devices.json.devices[0].version, '2.0.0');
  const packages = await call(base, 'GET', '/api/packages/status');
  assert.equal(packages.status, 200);
  assert.equal(packages.json.current.version, '2.0.0');
  const generation = await call(base, 'GET', '/api/generation/status');
  assert.equal(generation.status, 200);
  const pairing = await call(base, 'GET', '/api/pairing/status');
  assert.equal(pairing.status, 404);
});
