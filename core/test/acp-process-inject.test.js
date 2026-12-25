'use strict';

// 2026-12-13：connect 的可选 createProcess 注入点。只验证工厂是否被调用、命令与参数
// 是否原样传入；不进入完整 ACP 握手（握手会按版本重试、拖满超时，与本测试无关）。
// 方式是让工厂返回的进程立刻以非 0 退出，connect 在 spawnFailed 判定后快速失败收尾。

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { AcpClient } = require('../src/acp-client.js');

function fakeProcess() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(_chunk, _enc, cb) { cb(); } });
  child.kill = () => true;
  return child;
}

test('connect 传入 createProcess 时用工厂返回的进程，命令与参数原样传入', async () => {
  const client = new AcpClient();
  const seen = [];
  // 让工厂返回的进程立刻退出：connect 的握手循环会因进程不在而快速失败，不必等满超时。
  const createProcess = (spec) => {
    seen.push(spec);
    const child = fakeProcess();
    // 收到 initialize 就回一条匹配的握手结果，让 connect 一次成功、不必按版本重试。
    child.stdin = new Writable({
      write(chunk, _enc, cb) {
        let message;
        try { message = JSON.parse(String(chunk).trim()); } catch { cb(); return; }
        if (message.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: 1, agentInfo: { name: 'fake' }, agentCapabilities: {} },
          })}\n`);
        }
        cb();
      },
    });
    return child;
  };

  await client.connect({
    command: 'claude',
    args: ['-p', '--output-format', 'stream-json'],
    cwd: '/tmp/agent-home',
    env: { FOO: 'bar' },
    createProcess,
  });
  client.close();

  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, 'claude');
  assert.deepEqual(seen[0].args, ['-p', '--output-format', 'stream-json']);
  assert.equal(seen[0].cwd, '/tmp/agent-home');
  assert.equal(seen[0].env.FOO, 'bar');
  assert.equal(seen[0].stdio[0], 'pipe');
});

test('不传 createProcess 时保持原有 spawn 分支，不依赖工厂', async () => {
  const client = new AcpClient();
  await assert.rejects(client.connect({ command: '', args: [] }));
});
