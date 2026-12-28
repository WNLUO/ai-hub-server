'use strict';

// 2026-12-12：桌面端一机多 Agent 目录测试。只用临时目录做存储，注册表经
// 注入的 fetchJson 假体提供，PATH 检测经注入 fs.accessSync 假体判断，不联网、
// 不执行命令、不碰项目里的其它路径。收尾只删本测试自建的临时目录。
// 2026-12-26：补 .cmd 厂商识别、注册表别名去重、离线重扫与 Grok Build 产品显示。
// 2026-12-28：补 Windows .cmd 版本探测经 cmd.exe 包装的守卫。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  createAgentCatalog,
  BUILTIN_AGENTS,
  DEFAULT_REGISTRY_URL,
  defaultFetchJson,
} = require('../src/agent-catalog.js');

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
    readdirSync: fs.readdirSync,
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
    // 测试不碰本机真实的桌面应用；需要时由单个用例覆盖。
    detectDesktop: () => ({ found: false, appPath: null, cliPath: null, appName: '', platform: 'darwin', reason: '' }),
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
  // 需求变更（2026-12-26）：注册表 npx/uvx 条目是按需下载的分发规格，不算本机已装，
  // 只在引导页和配对列表里露出真正探测到命令的条目。
  assert.equal(byId.claude.installed, false);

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
// 2026-12-26：agy 与 antigravity 指向同一个命令，列表只留一条；antigravity 仍可按 id 取到。
test('探测表认出 antigravity 的 agy，列表只留一条，结论带绝对路径与来源', async (t) => {
  const { deps, binDir, executable } = setup(t);
  executable.add(path.join(binDir, 'agy'));
  const fresh = createAgentCatalog(deps);
  await fresh.refresh();

  const rows = fresh.list().agents.filter((item) => item.command === path.join(binDir, 'agy'));
  assert.equal(rows.length, 1, '同一命令只能出现一条');
  const agent = rows[0];
  assert.equal(agent.id, 'agy');
  assert.equal(agent.command, path.join(binDir, 'agy'));
  assert.deepEqual(agent.args, ['acp']);
  assert.equal(agent.installed, true);
  assert.equal(fresh.get('antigravity').agent.command, path.join(binDir, 'agy'));
  assert.deepEqual(fresh.resolveLaunch('antigravity').args, ['acp']);
  assert.equal(fresh.detectLocal().detected.antigravity.commandPath, path.join(binDir, 'agy'));
  assert.equal(fresh.detectLocal().detected.antigravity.via, 'path');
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

test('ACP 注册表在 refresh 后进入列表，未安装条目也可见（installed=false）', async (t) => {
  const { catalog } = setup(t);
  const refreshed = await catalog.refresh();
  assert.equal(refreshed.ok, true);
  const agents = catalog.list().agents;
  const gemini = agents.find((agent) => agent.id === 'gemini');
  assert.ok(gemini, '注册表里的 gemini 即使未安装也要列出来');
  assert.equal(gemini.source, 'registry');
  assert.equal(gemini.installed, false);
  assert.equal(gemini.command, 'gemini-mac');
  assert.deepEqual(gemini.args, ['--acp']);

  const claude = agents.find((agent) => agent.id === 'claude');
  assert.ok(claude);
  assert.equal(claude.source, 'registry');
  assert.equal(claude.installed, false, 'npx 在 PATH 不代表这个包已安装在本机（2026-12-26 需求收窄）');
  assert.deepEqual(claude.args, ['-y', '@anthropic-ai/claude-code', '--acp']);
});

test('注册表真实的 binary 平台表（平台键直接铺在下面）也能解析', async (t) => {
  const registry = {
    version: '2026-12-26',
    agents: [{
      id: 'shape-binary',
      name: 'Shape Binary',
      version: '2.3.4',
      distribution: {
        binary: {
          'darwin-aarch64': { cmd: './shape', args: ['--acp'], archive: 'https://example.test/shape.zip', sha256: 'abc' },
        },
      },
    }],
  };
  const { catalog } = setup(t, { registry });
  assert.equal((await catalog.refresh()).ok, true);
  const row = catalog.list().agents.find((agent) => agent.id === 'shape-binary');
  assert.ok(row);
  assert.equal(row.source, 'registry');
  assert.equal(row.version, '2.3.4');
  assert.equal(row.command, './shape');
  assert.deepEqual(row.args, ['--acp']);
  assert.equal(row.installed, false);
  assert.equal(row.distribution.platform, 'darwin-aarch64');
  assert.equal(row.distribution.sha256, 'abc');
});

test('再次 refresh 后列表跟着新注册表更新，已下架的条目消失', async (t) => {
  let registry = {
    agents: [{
      id: 'first-registry', name: 'First', distribution: { npx: { package: '@example/first', args: ['--acp'] } },
    }],
  };
  const { catalog } = setup(t, { fetchJson: async () => registry });
  await catalog.refresh();
  assert.ok(catalog.list().agents.some((agent) => agent.id === 'first-registry'));

  registry = {
    agents: [{
      id: 'second-registry', name: 'Second', distribution: { npx: { package: '@example/second', args: ['--acp'] } },
    }],
  };
  await catalog.refresh();
  const ids = catalog.list().agents.map((agent) => agent.id);
  assert.equal(ids.includes('first-registry'), false);
  assert.equal(ids.includes('second-registry'), true);
});

test('只有能按 ACP 启动的同步清单命令进列表；无适配器的 CLI 不再冒充 ACP Agent', async (t) => {
  const { catalog, binDir, executable } = setup(t);
  executable.add(path.join(binDir, 'gemini'));
  executable.add(path.join(binDir, 'hermes'));
  executable.add(path.join(binDir, 'dsh'));
  await catalog.refresh();
  const agents = catalog.list().agents;
  const gemini = agents.find((agent) => agent.id === 'gemini');
  assert.ok(gemini);
  assert.equal(gemini.source, 'installed');
  assert.deepEqual(gemini.args, ['--acp']);
  assert.equal(agents.some((agent) => agent.id === 'hermes'), false);
  assert.equal(agents.some((agent) => agent.id === 'dsh'), false);
  const unsupported = catalog.resolveLaunch('hermes');
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /还没有接入 ACP 适配器/);
});

test('Windows 上 .cmd 的 Claude / Codex 也按厂商适配器标记', async (t) => {
  const { deps, binDir, executable } = setup(t, { platform: 'win32' });
  executable.add(path.join(binDir, 'claude.cmd'));
  executable.add(path.join(binDir, 'codex.cmd'));
  const catalog = createAgentCatalog(deps);
  await catalog.refresh();
  const agents = catalog.list().agents;
  assert.equal(agents.find((agent) => agent.id === 'claude').vendor, 'claude-code');
  assert.equal(agents.find((agent) => agent.id === 'codex').vendor, 'codex-cli');
});

test('Windows 上 .cmd 的版本探测经 cmd.exe 包装', async (t) => {
  const { deps, binDir, executable } = setup(t, { platform: 'win32' });
  executable.add(path.join(binDir, 'codex.cmd'));
  const calls = [];
  const catalog = createAgentCatalog({
    ...deps,
    execFileSync(command, args, options) {
      calls.push({ command, args, options });
      return 'codex-cli 0.180.0\n';
    },
  });
  await catalog.refresh();
  const codex = catalog.list().agents.find((agent) => agent.id === 'codex');
  assert.equal(codex.version, '0.180.0');
  const call = calls.find((item) => item.args.some((arg) => String(arg).includes('codex.cmd')));
  assert.ok(call, '版本探测必须真的调用包了 cmd.exe 的那条命令');
  assert.equal(call.command, 'cmd.exe');
  assert.ok(call.args.includes('/d'));
  assert.equal(call.options.windowsVerbatimArguments, true);
});

test('本机已有同产品时注册表别名条目不再重复列出', async (t) => {
  const registry = {
    agents: [
      { id: 'claude-acp', name: 'Claude Agent', distribution: { npx: { package: '@example/claude-acp' } } },
      { id: 'antigravity-acp', name: 'Google Antigravity', distribution: { npx: { package: '@example/antigravity' } } },
      { id: 'gemini', name: 'Gemini CLI', distribution: { npx: { package: '@example/gemini' } } },
    ],
  };
  const { deps, binDir, executable } = setup(t, { registry });
  executable.add(path.join(binDir, 'claude'));
  executable.add(path.join(binDir, 'agy'));
  const catalog = createAgentCatalog(deps);
  await catalog.refresh();
  const ids = catalog.list().agents.map((agent) => agent.id);
  assert.equal(ids.includes('claude-acp'), false);
  assert.equal(ids.includes('antigravity-acp'), false);
  assert.ok(ids.includes('claude'));
  assert.ok(ids.includes('agy'));
  assert.equal(ids.includes('antigravity'), false);
  assert.ok(ids.includes('gemini'), '本机没装的产品仍由注册表列出');
});

test('注册表抓取失败也先清缓存重扫本机，新装 Agent 立即出现', async (t) => {
  const { deps, binDir, executable } = setup(t, {
    fetchJson: async () => { throw new Error('offline'); },
  });
  const catalog = createAgentCatalog(deps);
  const first = await catalog.refresh();
  assert.equal(first.ok, false);
  assert.equal(first.agents.some((agent) => agent.id === 'gemini'), false);

  executable.add(path.join(binDir, 'gemini'));
  const second = await catalog.refresh();
  assert.equal(second.ok, false);
  assert.ok(second.agents.some((agent) => agent.id === 'gemini'));
});

test('Grok Build 桌面端按产品显示；只有 CLI 时标未运行', async (t) => {
  const { deps, binDir, executable } = setup(t);
  const cli = path.join(binDir, 'grok');
  fs.writeFileSync(cli, '#!/bin/sh\n');
  executable.add(cli);
  const catalog = createAgentCatalog({
    ...deps,
    env: {
      ...process.env,
      HOME: deps.homeDir,
      CURSOR_DESKTOP_PRODUCT: 'grok',
      CURSOR_DESKTOP_CLI: cli,
    },
  });
  await catalog.refresh();
  const row = catalog.list().agents.find((agent) => agent.id === 'cursor-desktop');
  assert.ok(row);
  assert.equal(row.name, 'Grok Build 桌面端');
  assert.equal(row.icon, 'grok');
  assert.equal(row.running, false);
});

test('只有 .app 名对得上但没命令时不算已安装（DSH Launcher / Orca 不冒充 dsh / orca）', async (t) => {
  const { deps, catalog, fakeFs } = setup(t);
  const realReaddir = fakeFs.readdirSync;
  fakeFs.readdirSync = (dir, ...args) => {
    if (dir === '/Applications' || dir === path.join(deps.homeDir, 'Applications')) {
      return ['DSH Launcher.app', 'Orca.app', 'Claude.app'];
    }
    return realReaddir(dir, ...args);
  };
  await catalog.refresh();
  const ids = catalog.list().agents.map((agent) => agent.id);
  assert.equal(ids.includes('dsh'), false);
  assert.equal(ids.includes('orca'), false);
});

test('有可执行命令的 Claude 桌面端：内置条目唯一、get 单层、resolveLaunch 可被 launcher 接受', async (t) => {
  const { catalog, homeDir, binDir, executable } = setup(t);
  const sessionsDir = path.join(homeDir, '.claude', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, '1.json'), JSON.stringify({
    pid: process.pid,
    sessionId: 'claude-session-1',
    name: 'claude chat',
    cwd: homeDir,
    messagingSocketPath: path.join(homeDir, '.claude', 'sock'),
  }));
  // 模拟同步清单里的同名 claude-desktop 也有一个假的可执行文件，内置条目仍然不能被顶掉。
  executable.add(path.join(binDir, 'claude-desktop'));

  const rows = catalog.list().agents.filter((agent) => agent.id === 'claude-desktop');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'builtin');
  assert.equal(rows[0].vendor, 'claude-desktop');
  assert.equal(rows[0].installed, true);
  assert.equal(rows[0].command, process.execPath);

  const got = catalog.get('claude-desktop');
  assert.equal(got.ok, true);
  assert.equal(got.agent.id, 'claude-desktop');
  assert.equal(got.agent.vendor, 'claude-desktop');
  assert.equal(got.agent.agent, undefined);

  const launch = catalog.resolveLaunch('claude-desktop');
  assert.equal(launch.ok, true);
  assert.equal(launch.vendor, 'claude-desktop');
  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, []);
});

test('自定义 Agent 不能用同步清单的 id（会被静默遮蔽）', async (t) => {
  const { catalog } = setup(t);
  await catalog.refresh();
  const result = catalog.addCustom({ id: 'dsh', name: '冒名', command: 'node' });
  assert.equal(result.ok, false);
  assert.match(result.error, /本机清单/);
});

test('常见安装目录里的自定义命令也算可用，resolveLaunch 给出绝对路径', async (t) => {
  const { catalog, homeDir, executable } = setup(t);
  const bin = path.join(homeDir, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const file = path.join(bin, 'mytool');
  fs.writeFileSync(file, '#!/bin/sh\n');
  executable.add(file);

  const added = catalog.addCustom({ id: 'my-install-dir', name: '安装目录工具', command: 'mytool' });
  assert.equal(added.ok, true);
  assert.equal(added.agent.installed, true);
  assert.equal(catalog.list().agents.find((agent) => agent.id === 'my-install-dir').installed, true);
  const launch = catalog.resolveLaunch('my-install-dir');
  assert.equal(launch.ok, true);
  assert.equal(launch.command, file);
});

test('注册表抓取：跟重定向、限制响应大小、超时返回错误', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/registry' });
      res.end();
      return;
    }
    if (req.url === '/registry') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ agents: [] }));
      return;
    }
    if (req.url === '/large') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ agents: ['x'.repeat(200)] }));
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        if (!res.destroyed) res.end('{}');
      }, 200);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  }));
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.deepEqual(await defaultFetchJson(`${base}/redirect`), { agents: [] });
  await assert.rejects(() => defaultFetchJson(`${base}/large`, { maxBytes: 50 }), /过大/);
  await assert.rejects(() => defaultFetchJson(`${base}/slow`, { timeoutMs: 40 }), /超时/);
  await assert.rejects(() => defaultFetchJson(`${base}/missing`), /HTTP 404/);
});
