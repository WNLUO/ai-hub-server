'use strict';

// 2026-12-13：启动前校验层测试。只用本测试自建的临时目录，fs 与 PATH 都注入假体，
// probe 用假 spawn 与假定时器，不联网、不执行真命令、不碰项目里的其它路径。
// 收尾只删本测试自己 mkdtemp 出来的那个目录。
// 2026-12-26：补 allowShellScript 显式放行 .cmd 的用例。

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentLauncher, describeLaunch } = require('../src/agent-launcher.js');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-launcher-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const binDir = path.join(dir, 'bin');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const executable = new Set();
  const nonExecutable = new Set();
  const accessCalls = [];
  const fakeFs = {
    constants: fs.constants,
    accessSync(candidate, mode) {
      accessCalls.push(candidate);
      if (mode !== (fs.constants && fs.constants.X_OK)) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      if (nonExecutable.has(candidate)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (!executable.has(candidate)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    existsSync: (candidate) => fs.existsSync(candidate),
    statSync: (candidate) => fs.statSync(candidate),
  };
  const launcher = createAgentLauncher({
    fs: fakeFs,
    pathEnv: [binDir, path.join(dir, 'empty-bin')].join(path.delimiter),
  });
  const available = (name) => executable.add(path.join(binDir, name));
  return { dir, binDir, workDir, executable, nonExecutable, accessCalls, fakeFs, launcher, available };
}

function fakeChild(behavior) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.killed = false;
    child.spawnCall = { command, args, options };
    child.kill = () => { child.killed = true; };
    process.nextTick(() => behavior(child));
    return child;
  };
}

test('绝对路径：存在且可执行才通过，缺失与无执行位分别报错', (t) => {
  const { launcher, binDir, available, nonExecutable } = setup(t);
  const exe = path.join(binDir, 'my-agent');
  fs.writeFileSync(exe, '#!/bin/sh\n');
  available('my-agent');

  const ok = launcher.resolve({ id: 'a', name: 'A', command: exe, args: ['--acp'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.launch.command, exe);
  assert.deepEqual(ok.launch.args, ['--acp']);
  assert.equal(Object.prototype.hasOwnProperty.call(ok.launch, 'cwd'), false);

  const missing = launcher.resolve({ id: 'a', name: 'A', command: path.join(binDir, 'missing') });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'command-not-found');
  assert.match(missing.error.message, /PATH|不存在/);

  const noExec = path.join(binDir, 'no-exec');
  fs.writeFileSync(noExec, 'x');
  nonExecutable.add(noExec);
  const denied = launcher.resolve({ id: 'a', name: 'A', command: noExec });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'command-not-executable');
  assert.match(denied.error.message, /不可执行/);
});

test('非绝对路径：只在注入的 PATH 目录里找可执行文件，不执行命令', (t) => {
  const { launcher, binDir, accessCalls, available } = setup(t);
  available('tool');

  const ok = launcher.resolve({ id: 'b', name: 'B', command: 'tool' });
  assert.equal(ok.ok, true);
  assert.equal(ok.launch.command, 'tool');
  assert.ok(accessCalls.includes(path.join(binDir, 'tool')));
  assert.ok(accessCalls.every((candidate) => typeof candidate === 'string'));

  const missing = launcher.resolve({ id: 'b', name: 'B', command: 'absent-tool' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'command-not-found');

  const noCommand = launcher.resolve({ id: 'b', name: 'B' });
  assert.equal(noCommand.error.code, 'command-required');
  assert.match(noCommand.error.message, /command/);
});

test('binary 分发：没有可执行本地命令时明确拒绝，装上后又可放行', (t) => {
  const { launcher, binDir, available } = setup(t);
  const spec = {
    id: 'gemini', name: 'Gemini', command: 'gemini-mac', args: ['--acp'],
    distribution: { type: 'binary', platform: { 'darwin-aarch64': { cmd: 'gemini-mac' } } },
  };

  const rejected = launcher.resolve(spec);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'binary-not-installed');
  assert.match(rejected.error.message, /本轮不代为下载/);
  assert.match(rejected.error.message, /PATH|绝对路径/);

  const noCommand = launcher.resolve({ id: 'g', name: 'G', distribution: { binary: true } });
  assert.equal(noCommand.error.code, 'binary-not-installed');

  available('gemini-mac');
  const installed = launcher.resolve(spec);
  assert.equal(installed.ok, true);
  assert.deepEqual(installed.launch.args, ['--acp']);
  assert.equal(path.basename(path.join(binDir, 'gemini-mac')), 'gemini-mac');
});

test('npx / uvx 只校验启动器在 PATH，不把包名当命令、不拉首包', (t) => {
  const { launcher, accessCalls, available } = setup(t);
  available('npx');
  const spec = {
    id: 'claude', name: 'Claude', command: 'npx',
    args: ['-y', '@anthropic-ai/claude-code', '--acp'],
    distribution: { type: 'npx', package: '@anthropic-ai/claude-code' },
  };

  const ok = launcher.resolve(spec);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.launch.args, ['-y', '@anthropic-ai/claude-code', '--acp']);
  assert.ok(!accessCalls.some((candidate) => candidate.includes('@anthropic-ai')));

  const missingUvx = launcher.resolve({ id: 'codex', name: 'Codex', command: 'uvx', args: ['codex-acp'] });
  assert.equal(missingUvx.ok, false);
  assert.equal(missingUvx.error.code, 'command-not-found');

  available('uvx');
  assert.equal(launcher.resolve({ id: 'codex', name: 'Codex', command: 'uvx', args: ['codex-acp'] }).ok, true);
});

test('不支持的发布方式与非法参数形状都给明确错误', (t) => {
  const { launcher, available } = setup(t);
  available('tool');

  const unsupported = launcher.resolve({ id: 'x', name: 'X', command: 'tool', distribution: { type: 'wasm' } });
  assert.equal(unsupported.error.code, 'unsupported-distribution');
  assert.match(unsupported.error.message, /wasm/);

  assert.equal(launcher.resolve({ id: 'x', name: 'X', command: 'tool', args: '--acp' }).error.code, 'invalid-args');
  assert.equal(launcher.resolve({ id: 'x', name: 'X', command: 'tool', cwd: 123 }).error.code, 'invalid-cwd');
  assert.equal(launcher.resolve(null).error.code, 'invalid-spec');
});

test('cwd 给了必须存在', (t) => {
  const { launcher, workDir, available } = setup(t);
  available('tool');

  const bad = launcher.resolve({ id: 'c', name: 'C', command: 'tool', cwd: path.join(workDir, 'nope') });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'cwd-not-found');
  assert.match(bad.error.message, /工作目录不存在/);

  const good = launcher.resolve({ id: 'c', name: 'C', command: 'tool', cwd: workDir });
  assert.equal(good.ok, true);
  assert.equal(good.launch.cwd, workDir);
});

test('参数只做字符串化，不展开 shell', (t) => {
  const { launcher, available } = setup(t);
  available('tool');

  const result = launcher.resolve({
    id: 's', name: 'S', command: 'tool',
    args: ['--flag', 42, true, null, '$HOME', 'two words', { a: 1 }],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.launch.args, ['--flag', '42', 'true', 'null', '$HOME', 'two words', '[object Object]']);
  assert.deepEqual(launcher.resolve({ id: 's', name: 'S', command: 'tool' }).launch.args, []);
});

test('probe 不注入 spawn 就跳过；注入后先过 resolve 再只跑 --version', async (t) => {
  const { launcher, available } = setup(t);
  available('tool');
  const spec = { id: 'p', name: 'P', command: 'tool', args: ['serve'] };

  assert.deepEqual(launcher.probe(spec), { ok: true, skipped: true });

  let spawnCalls = 0;
  const spawn = fakeChild((child) => { child.emit('close', 0); });
  const result = await launcher.probe(spec, { spawn: (...args) => { spawnCalls += 1; return spawn(...args); } });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, '');
  assert.equal(spawnCalls, 1);

  const invalid = await launcher.probe({ id: 'p', name: 'P', command: '' }, { spawn });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'command-required');
  assert.equal(spawnCalls, 1);
});

test('probe 成功收集 stdout，非零退出明确报错', async (t) => {
  const { launcher, available } = setup(t);
  available('tool');
  const spec = { id: 'p', name: 'P', command: 'tool' };

  const ok = await launcher.probe(spec, {
    spawn: fakeChild((child) => {
      child.stdout.emit('data', 'tool ');
      child.stdout.emit('data', '1.2.3\n');
      child.emit('exit', 0);
      child.emit('close', 0);
    }),
  });
  assert.deepEqual(ok, { ok: true, stdout: 'tool 1.2.3\n' });

  const bad = await launcher.probe(spec, {
    spawn: fakeChild((child) => {
      child.stdout.emit('data', 'boom\n');
      child.emit('close', 2);
    }),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'probe-nonzero');
  assert.equal(bad.error.exitCode, 2);
  assert.match(bad.error.message, /退出码 2/);
});

test('probe 超时用假定时器触发，且会尝试结束子进程', async (t) => {
  const { launcher, available } = setup(t);
  available('tool');
  let child = null;
  let pending = null;
  let cancelled = 0;

  const spawn = () => {
    child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    return child;
  };
  const promise = launcher.probe({ id: 'p', name: 'P', command: 'tool' }, {
    spawn,
    timeoutMs: 1234,
    setTimeout: (fn, ms) => { pending = { fn, ms }; return 7; },
    clearTimeout: () => { cancelled += 1; },
  });

  assert.equal(pending.ms, 1234);
  pending.fn();
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'probe-timeout');
  assert.match(result.error.message, /1234ms/);
  assert.equal(child.killed, true);
  assert.equal(cancelled, 1);

  // 超时后迟到的 close 不该改写结果。
  child.emit('close', 0);
});

test('describeLaunch 不泄露 env 里的密钥值，也不改入参', (t) => {
  const secret = 'sk-live-9f3a-very-secret-token';
  const other = 'another-private-key';
  const launch = {
    command: 'npx', args: ['-y', 'pkg'], cwd: '/tmp/work',
    env: { PATH: '/usr/bin', API_TOKEN: secret, OPENAI_API_KEY: other },
  };

  const desc = describeLaunch(launch);
  const serialized = JSON.stringify(desc);
  assert.ok(!serialized.includes(secret));
  assert.ok(!serialized.includes(other));
  assert.equal(desc.command, 'npx');
  assert.deepEqual(desc.args, ['-y', 'pkg']);
  assert.equal(desc.cwd, '/tmp/work');
  assert.deepEqual(desc.envKeys, ['API_TOKEN', 'OPENAI_API_KEY', 'PATH']);
  assert.equal(launch.env.API_TOKEN, secret);

  assert.deepEqual(describeLaunch({ command: 'tool', args: [1, true] }), {
    command: 'tool', args: ['1', 'true'], envKeys: [],
  });
});

test('Windows：PATH 里的裸命令补 .exe；只有 .cmd 时给明确错误而不是静默 spawn', (t) => {
  const { dir, binDir, fakeFs, executable, available } = setup(t);
  const launcher = createAgentLauncher({
    fs: fakeFs,
    pathEnv: [binDir, path.join(dir, 'empty-bin')].join(path.delimiter),
    platform: 'win32',
  });
  available('tool.exe');
  const exe = launcher.resolve({ id: 'w', name: 'W', command: 'tool' });
  assert.equal(exe.ok, true);
  assert.equal(exe.launch.command, path.join(binDir, 'tool.exe'));

  available('legacy.cmd');
  const command = launcher.resolve({ id: 'w', name: 'W', command: 'legacy' });
  assert.equal(command.ok, false);
  assert.equal(command.error.code, 'command-needs-shell');
  assert.match(command.error.message, /cmd\.exe/);

  const absolute = launcher.resolve({ id: 'w', name: 'W', command: path.join(binDir, 'legacy.cmd') });
  assert.equal(absolute.ok, false);
  assert.equal(absolute.error.code, 'command-needs-shell');

  // 厂商适配器 / 通用 ACP 会自己包 cmd.exe，调用方显式放行时返回原始命令。
  const allowed = launcher.resolve(
    { id: 'w', name: 'W', command: path.join(binDir, 'legacy.cmd') },
    { allowShellScript: true },
  );
  assert.equal(allowed.ok, true);
  assert.equal(allowed.launch.command, path.join(binDir, 'legacy.cmd'));
});

test('describeLaunch 对 --api-key / --token 的值脱敏，原始入参不变', () => {
  const args = ['--api-key', 'sk-live-secret', '--token=abc123', '--verbose', '-y', 'pkg'];
  const before = [...args];
  const desc = describeLaunch({ command: 'tool', args });
  assert.deepEqual(desc.args, ['--api-key', '***', '--token=***', '--verbose', '-y', 'pkg']);
  assert.deepEqual(args, before);
  assert.ok(!JSON.stringify(desc).includes('sk-live-secret'));
  assert.ok(!JSON.stringify(desc).includes('abc123'));
});
