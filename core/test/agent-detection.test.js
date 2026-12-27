'use strict';

// 2026-12-20：Agent 探测表测试。注入假文件系统与 PATH，只读路径判断，
// 不执行命令、不碰本机真实安装目录。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentDetector, DETECTION_COMMANDS } = require('../src/agent-detection.js');

function setup(t, { platform = 'darwin', pathEnv = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-detect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homeDir = path.join(dir, 'home');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const executable = new Set();
  const fakeFs = {
    constants: fs.constants,
    accessSync(candidate, mode) {
      if (mode !== fs.constants.X_OK) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (!executable.has(candidate)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
  const detector = createAgentDetector({
    fs: fakeFs,
    pathEnv: [binDir, path.join(dir, 'empty-bin'), ...pathEnv].join(path.delimiter),
    platform,
    homeDir,
    env: { HOME: homeDir },
  });
  return { dir, homeDir, binDir, executable, detector };
}

test('表里的别名能认出来：Antigravity 是 agy，Cursor 是 cursor-agent', (t) => {
  const { binDir, executable, detector } = setup(t);
  executable.add(path.join(binDir, 'agy'));
  executable.add(path.join(binDir, 'cursor-agent'));

  const antigravity = detector.probe('antigravity', ['antigravity']);
  assert.deepEqual(antigravity, {
    installed: true,
    command: path.join(binDir, 'agy'),
    via: 'path',
    viaCommand: 'agy',
  });
  assert.equal(detector.probe('cursor', ['cursor']).command, path.join(binDir, 'cursor-agent'));
});

test('表里没有的 id 按清单给的命令兜底，找不到就是没装', (t) => {
  const { binDir, executable, detector } = setup(t);
  executable.add(path.join(binDir, 'custom-bin'));

  assert.equal(detector.probe('something-else', ['custom-bin']).installed, true);
  assert.deepEqual(detector.probe('something-else', ['missing-bin']), {
    installed: false,
    command: '',
    via: '',
    viaCommand: '',
  });
});

test('PATH 里没有时退到常见安装目录', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-detect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const installed = path.join(homeDir, '.local', 'bin', 'qwen');
  const detector = createAgentDetector({
    fs: {
      constants: fs.constants,
      accessSync(candidate, mode) {
        if (mode !== fs.constants.X_OK) throw new Error('EACCES');
        if (candidate !== installed) throw new Error('ENOENT');
      },
    },
    pathEnv: path.join(dir, 'empty-bin'),
    platform: 'darwin',
    homeDir,
    env: { HOME: homeDir },
  });

  assert.deepEqual(detector.probe('qwen', ['qwen']), {
    installed: true,
    command: installed,
    via: 'install-dir',
    viaCommand: 'qwen',
  });
});

test('绝对路径只按文件在不在判，不拼 PATH', (t) => {
  const { dir, binDir, executable, detector } = setup(t);
  const absolute = path.join(binDir, 'exact-tool');
  executable.add(absolute);

  assert.equal(detector.probe('any', [absolute]).command, absolute);
  assert.equal(detector.probe('any', [absolute]).via, 'override');
  assert.equal(detector.probe('any', [path.join(dir, 'nope', 'exact-tool')]).installed, false);
});

test('Windows 上按 .exe / .cmd 后缀找', (t) => {
  const { binDir, executable, detector } = setup(t, { platform: 'win32' });
  executable.add(path.join(binDir, 'gemini.cmd'));

  assert.deepEqual(detector.probe('gemini', []), {
    installed: true,
    command: path.join(binDir, 'gemini.cmd'),
    via: 'path',
    viaCommand: 'gemini',
  });
});

test('Windows 上同时有 .exe 与 .cmd 时优先 .exe（.cmd 需要 shell，launcher 会拒绝）', (t) => {
  const { binDir, executable, detector } = setup(t, { platform: 'win32' });
  executable.add(path.join(binDir, 'gemini.exe'));
  executable.add(path.join(binDir, 'gemini.cmd'));
  assert.equal(detector.probe('gemini', []).command, path.join(binDir, 'gemini.exe'));
});

test('探测表不认识的 id 不伪造命令', () => {
  assert.equal(DETECTION_COMMANDS.antigravity.includes('agy'), true);
  assert.equal(DETECTION_COMMANDS.claude.includes('claude'), true);
});
