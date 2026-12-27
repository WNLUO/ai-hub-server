'use strict';

// 2026-12-26：Windows .cmd/.bat 包装测试。只测拼命令行，不启动 cmd.exe、不碰真实进程。

const test = require('node:test');
const assert = require('node:assert/strict');
const { isShellScript, quoteCmdArg, wrapShellCommand } = require('../src/windows-shell.js');

test('只有 win32 的 .cmd/.bat 算 shell 脚本', () => {
  assert.equal(isShellScript('C:\\tools\\claude.cmd', 'win32'), true);
  assert.equal(isShellScript('C:\\tools\\claude.BAT', 'win32'), true);
  assert.equal(isShellScript('C:\\tools\\claude.exe', 'win32'), false);
  assert.equal(isShellScript('/usr/bin/claude', 'darwin'), false);
});

test('参数引用保留引号与末尾反斜杠', () => {
  assert.equal(quoteCmdArg(''), '""');
  assert.equal(quoteCmdArg('a b'), '"a b"');
  assert.equal(quoteCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteCmdArg('C:\\dir\\'), '"C:\\dir\\\\"');
});

test('wrapShellCommand 返回 cmd.exe /c 与逐字参数标记；非 shell 脚本返回 null', () => {
  const wrapped = wrapShellCommand('C:\\Tools\\claude.cmd', ['--acp', 'a b'], {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  });
  assert.deepEqual(wrapped, {
    command: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', '""C:\\Tools\\claude.cmd" "--acp" "a b""'],
    windowsVerbatimArguments: true,
  });
  assert.equal(wrapShellCommand('C:\\Tools\\claude.exe', [], { platform: 'win32' }), null);
  assert.equal(wrapShellCommand('/usr/bin/claude', [], { platform: 'darwin' }), null);
});
