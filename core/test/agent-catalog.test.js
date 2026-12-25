'use strict';

// 2026-12-12：桌面端一机多 Agent 目录测试。只用临时目录做存储，注册表经
// 注入的 fetchJson 假体提供，PATH 检测经注入 fs.accessSync 假体判断，不联网、
// 不执行命令、不碰项目里的其它路径。收尾只删本测试自建的临时目录。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentCatalog, BUILTIN_AGENTS, DEFAULT_REGISTRY_URL } = require('../src/agent-catalog.js');

const REGISTRY = {
  version: '2026-12-12',
  agents: [
    {
      id: 'claude', name: 'Claude Code', version: '1.0', description: 'Claude CLI',
      distribution: { npx: { package: '@anthropic-ai/claude-code', args: ['--acp'] } },
    },
    {
      id: 'codex', name: 'Codex', version: '1.0', description: 'Codex CLI',
      distribution: { uvx: { package: 'codex-acp', args: ['serve'] } },
    },
    {
      id: 'gemini', name: 'Gemini CLI', version: '1.0', description: 'Gemini CLI',
      distribution: {
        binary: {
          platform: {
            'darwin-aarch64': { cmd: 'gemini-mac', args: ['--acp'], archive: 'gemini-darwin.tar.gz', sha256: 'abc' },
            'linux-x86_64': { cmd: 'gemini-linux', args: ['--stdio'] },
          },
        },
      },
    },
    {
      id: 'opencode', name: 'OpenCode', version: '1.0', description: 'OpenCode CLI',
      distribution: { type: 'npx', package: 'opencode-ai', args: [] },
    },
  ],
};

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const homeDir = path.join(dir, 'home');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const executable = new Set([path.join(binDir, 'npx'), path.join(binDir, 'uvx')]);
  const fakeFs = {
    readFileSync: fs.readFileSync,
    writeFileSync: fs.writeFileSync,
    mkdirSync: fs.mkdirSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    constants: fs.constants,
    accessSync(candidate, mode) {
      if (mode !== fs.constants.X_OK) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (!executable.has(candidate)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };

  const configPath = path.join(dir, 'config', 'agent-catalog.json');
  const deps = {
    configPath,
    registryUrl: 'https://example.test/registry.json',
    fetchJson: options.fetchJson || (async () => (options.registry === undefined ? REGISTRY : options.registry)),
    fs: fakeFs,
    pathEnv: [binDir, path.join(dir, 'empty-bin')].join(path.delimiter),
    homeDir,
    platform: options.platform || 'darwin',
    arch: options.arch || 'arm64',
    // 测试不碰本机真实的 magpie：走自己的回退检测。
    detectExternal: () => ({ available: false, names: new Set() }),
  };
  return { dir, homeDir, binDir, executable, fakeFs, configPath, deps, catalog: createAgentCatalog(deps) };
}

// 2026-12-17：列表只留本机已装 Agent，内置 mock 不再出现（需求变化，测试跟着改）。
test('list 形状与本机来源：字段、参数类型齐全，内置 mock 不出现', async (t) => {
  const { catalog } = setup(t);
  await catalog.refresh();
  const result = catalog.list();
  assert.equal(result.ok, true);
  assert.ok(Array.isArray(result.agents));

  for (const agent of result.agents) {
    for (const key of ['id', 'name', 'source', 'command', 'args', 'description', 'installed', 'distribution']) {
      assert.ok(Object.prototype.hasOwnProperty.call(agent, key), `${agent.id} 缺少 ${key}`);
    }
    assert.ok(['registry', 'custom', 'builtin', 'installed'].includes(agent.source));
    assert.equal(typeof agent.command, 'string');
    assert.ok(Array.isArray(agent.args) && agent.args.every((arg) => typeof arg === 'string'));
    assert.equal(typeof agent.installed, 'boolean');
  }

  assert.equal(result.agents.some((agent) => agent.id === 'mock'), false);
  assert.ok(BUILTIN_AGENTS.some((agent) => agent.id === 'mock'));
  assert.match(DEFAULT_REGISTRY_URL, /^https:\/\/cdn\.agentclientprotocol\.com\/registry\/v1\//);
});

test('npx / uvx / binary 三种 distribution 解析为 command 与 args', async (t) => {
  const { catalog } = setup(t);
  const refreshed = await catalog.refresh();
  assert.equal(refreshed.ok, true);

  // 列表只留本机已装；注册表条目按 id 取（get 仍能拿到解析结果）。
  const byId = Object.fromEntries(['claude', 'codex', 'gemini', 'opencode'].map((id) => [id, catalog.get(id).agent]));
  assert.equal(byId.claude.source, 'registry');
  assert.equal(byId.claude.command, 'npx');
  assert.deepEqual(byId.claude.args, ['-y', '@anthropic-ai/claude-code', '--acp']);
  assert.equal(byId.claude.distribution.type, 'npx');
  assert.equal(byId.claude.installed, true);

  assert.equal(byId.codex.command, 'uvx');
  assert.deepEqual(byId.codex.args, ['codex-acp', 'serve']);
  assert.equal(byId.codex.distribution.type, 'uvx');

  assert.equal(byId.gemini.command, 'gemini-mac');
  assert.deepEqual(byId.gemini.args, ['--acp']);
  assert.equal(byId.gemini.installed, false);
  assert.equal(byId.gemini.distribution.type, 'binary');
  assert.equal(byId.gemini.distribution.platform, 'darwin-aarch64');
  assert.equal(byId.gemini.distribution.sha256, 'abc');

  assert.equal(byId.opencode.command, 'npx');
  assert.deepEqual(byId.opencode.args, ['-y', 'opencode-ai']);
});

test('binary 按注入的 platform/arch 选键，不编造本地路径', async (t) => {
  const { catalog } = setup(t, { platform: 'linux', arch: 'x64' });
  await catalog.refresh();
  const gemini = catalog.get('gemini').agent;
  assert.equal(gemini.command, 'gemini-linux');
  assert.deepEqual(gemini.args, ['--stdio']);
  assert.equal(gemini.distribution.platform, 'linux-x86_64');
  assert.equal(gemini.installed, false);
});

test('抓取失败回缓存；无缓存时回空清单，都不抛', async (t) => {
  const { dir, deps } = setup(t);
  const first = createAgentCatalog(deps);
  assert.equal((await first.refresh()).ok, true);

  const cachePath = path.join(dir, 'config', 'agent-registry-cache.json');
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.ok(cached.fetchedAt);
  assert.equal(cached.agents.length, REGISTRY.agents.length);

  const offline = createAgentCatalog({
    ...deps,
    fetchJson: async () => { throw new Error('offline'); },
  });
  const failed = await offline.refresh();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /offline/);
  assert.equal(failed.cached, true);
  // 列表只含本机已装，注册表条目改由 get 验证（见下一行）。
  assert.equal(offline.get('claude').ok, true);

  const fresh = createAgentCatalog({
    ...deps,
    configPath: path.join(dir, 'config', 'other', 'agent-catalog.json'),
    fetchJson: async () => { throw new Error('offline'); },
  });
  const empty = await fresh.refresh();
  assert.equal(empty.ok, false);
  assert.equal(empty.cached, false);
  // 没装 Codex 桌面端也不列：空清单就是空。
  assert.deepEqual(empty.agents.map((agent) => agent.id), []);
  assert.equal(empty.agents.some((agent) => agent.id === 'codex-desktop'), false);
});

test('自定义 Agent 增删与持久化，原子写盘不留临时文件', async (t) => {
  const { catalog, deps, dir, configPath } = setup(t);
  await catalog.refresh();

  const added = catalog.addCustom({
    id: 'my_agent-1',
    name: '我的 Agent',
    command: 'claude',
    args: ['--acp'],
    cwd: path.join(dir, 'work'),
    description: '本机脚本',
  });
  assert.equal(added.ok, true);
  assert.equal(added.agent.source, 'custom');
  assert.deepEqual(added.agent.args, ['--acp']);

  const noArgs = catalog.addCustom({ id: 'plain', name: '无参数', command: 'node' });
  assert.equal(noArgs.ok, true);
  assert.deepEqual(noArgs.agent.args, []);

  assert.equal(fs.readdirSync(path.dirname(configPath)).filter((name) => name.endsWith('.tmp')).length, 0);

  const reopened = createAgentCatalog(deps);
  const found = reopened.get('my_agent-1');
  assert.equal(found.ok, true);
  assert.deepEqual(found.agent.args, ['--acp']);
  assert.equal(found.agent.cwd, path.join(dir, 'work'));
  assert.equal(found.agent.description, '本机脚本');

  assert.equal(catalog.removeCustom('my_agent-1').ok, true);
  assert.equal(createAgentCatalog(deps).get('my_agent-1'), null);
  assert.equal(catalog.removeCustom('my_agent-1').ok, false);
});

test('重复 id（内置、注册表、自定义）与非法 id 明确报错', async (t) => {
  const { catalog } = setup(t);
  await catalog.refresh();
  catalog.addCustom({ id: 'mine', name: '自定义', command: 'node' });

  assert.match(catalog.addCustom({ id: 'mock', name: '冒名', command: 'false' }).error, /内置/);
  assert.match(catalog.addCustom({ id: 'claude', name: '冒名', command: 'false' }).error, /注册表/);
  assert.match(catalog.addCustom({ id: 'mine', name: '重复', command: 'false' }).error, /已存在/);
  assert.match(catalog.addCustom({ id: 'bad id/../x', name: '非法', command: 'node' }).error, /id/);
  assert.match(catalog.addCustom({ id: 'no-command', name: '缺命令' }).error, /command/);
  assert.match(catalog.removeCustom('mock').error, /内置/);
});

test('PATH 检测只经注入的 accessSync 判断，不执行命令', async (t) => {
  const { catalog, binDir, executable } = setup(t);
  const customTool = path.join(binDir, 'custom-tool');
  executable.add(customTool);
  catalog.addCustom({ id: 'custom-tool', name: '带路径命令', command: customTool });
  await catalog.refresh();

  const detected = catalog.detectLocal().detected;
  assert.equal(detected.claude.commandFound, true);
  assert.equal(detected.codex.commandFound, true);
  assert.equal(detected.gemini.commandFound, false);
  assert.equal(detected['custom-tool'].commandFound, true);
  assert.equal(detected.mock.commandFound, false);
});

test('配置目录检测按注入的 homeDir 判断', async (t) => {
  const { catalog, homeDir } = setup(t);
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });

  const detected = catalog.detectLocal().detected;
  assert.equal(detected.claude.configFound, true);
  assert.equal(detected.opencode.configFound, true);
  assert.equal(detected.codex.configFound, false);
  assert.equal(detected.gemini.configFound, false);
  assert.equal(catalog.detectLocal().ok, true);
});

test('resolveLaunch 解析内置、注册表与自定义；缺 id 报错', async (t) => {
  const { catalog, dir } = setup(t);
  await catalog.refresh();

  assert.deepEqual(catalog.resolveLaunch('mock'), {
    ok: true, command: 'node', args: ['core/src/mock-agent.js'],
  });
  assert.deepEqual(catalog.resolveLaunch('claude'), {
    ok: true, command: 'npx', args: ['-y', '@anthropic-ai/claude-code', '--acp'],
  });

  catalog.addCustom({
    id: 'with-cwd', name: '带目录', command: 'claude', args: ['--acp'], cwd: path.join(dir, 'work'),
  });
  assert.deepEqual(catalog.resolveLaunch('with-cwd'), {
    ok: true, command: 'claude', args: ['--acp'], cwd: path.join(dir, 'work'),
  });

  const missing = catalog.resolveLaunch('does-not-exist');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /不存在/);
});

test('get 能取内置与注册表 Agent，未知 id 返回 null', async (t) => {
  const { catalog } = setup(t);
  await catalog.refresh();
  assert.equal(catalog.get('mock').ok, true);
  assert.equal(catalog.get('codex').agent.source, 'registry');
  assert.equal(catalog.get('unknown'), null);
});

// 2026-12-18：Codex CLI 与 Codex 桌面端并列（需求变化：以前桌面端在时把 CLI 条目顶掉，
// 用户只看到一条连不上的 Codex）。断言改成两条同时在、各自带 vendor。
test('Codex CLI 与 Codex 桌面端并列出现，不再二选一', async (t) => {
  const { deps, binDir, executable } = setup(t);
  // 装一个真的能跑的 codex 命令：列表按 PATH 判断「装了没有」，不认注册表里的条目。
  const codexBin = path.join(binDir, 'codex');
  fs.writeFileSync(codexBin, '#!/bin/sh\necho 9.9.9\n');
  fs.chmodSync(codexBin, 0o755);
  executable.add(codexBin);
  const desktop = {
    found: true,
    appPath: '/Applications/ChatGPT.app',
    cliPath: '/bin/echo',
    appName: 'ChatGPT',
    platform: 'darwin',
    reason: '',
  };
  const catalog = createAgentCatalog({ ...deps, detectDesktop: () => desktop });
  await catalog.refresh();
  const agents = catalog.list().agents;
  const cli = agents.find((agent) => agent.id === 'codex');
  const app = agents.find((agent) => agent.id === 'codex-desktop');
  assert.ok(cli, 'Codex CLI 条目必须在');
  assert.equal(cli.name, 'Codex CLI');
  assert.equal(cli.vendor, 'codex-cli');
  assert.ok(app, 'Codex 桌面端条目必须在，不能因为 CLI 同名就藏掉');
  assert.equal(app.name, 'Codex 桌面端');
  assert.equal(app.vendor, 'codex-desktop');
  assert.equal(app.command, '/bin/echo');
});

// 2026-12-20：命令名和产品名对不上的 Agent 按探测表认，结论带解析到的绝对路径；
// get(id) 只算这一条，不再为取一个 Agent 扫整张清单。
test('探测表认出 antigravity 的 agy，结论带绝对路径与来源', async (t) => {
  const { deps, binDir, executable } = setup(t);
  executable.add(path.join(binDir, 'agy'));
  const fresh = createAgentCatalog(deps);
  await fresh.refresh();

  const agent = fresh.list().agents.find((item) => item.id === 'antigravity');
  assert.ok(agent, '装了 agy 就应该出现 antigravity');
  assert.equal(agent.command, path.join(binDir, 'agy'));
  assert.deepEqual(agent.args, ['acp']);
  assert.equal(agent.installed, true);
  assert.deepEqual(fresh.resolveLaunch('antigravity').args, ['acp']);
  assert.equal(fresh.detectLocal().detected.antigravity.commandPath, path.join(binDir, 'agy'));
  assert.equal(fresh.detectLocal().detected.antigravity.via, 'override');
});

test('get 取一条已装 Agent 不触发桌面端检测', async (t) => {
  const { deps, binDir, executable } = setup(t);
  executable.add(path.join(binDir, 'agy'));
  const catalog = createAgentCatalog({
    ...deps,
    detectDesktop: () => { throw new Error('取单条不该扫桌面端'); },
  });

  const agent = catalog.get('antigravity');
  assert.equal(agent.ok, true);
  assert.equal(agent.agent.command, path.join(binDir, 'agy'));
});
