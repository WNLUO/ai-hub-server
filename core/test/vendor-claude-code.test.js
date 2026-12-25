'use strict';

// 2026-12-13：Claude Code 厂商适配器的无头测试。spawn 是假体，不发网络、不启真 CLI、不上设备；
// 用真实 JsonRpcPeer 串起适配器，验证事件形状、续聊、取消、凭据不落日志与并发保护。

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { JsonRpcPeer } = require('../src/jsonrpc.js');
const { createClaudeCodeAdapter, describeVendorLaunch } = require('../src/vendor-adapters/claude-code.js');

function fakeVendor() {
  const vendor = new EventEmitter();
  vendor.stdout = new EventEmitter();
  vendor.stdout.setEncoding = () => {};
  vendor.stderr = new EventEmitter();
  vendor.stderr.setEncoding = () => {};
  vendor.killed = false;
  vendor.kill = () => {
    if (vendor.killed) return false;
    vendor.killed = true;
    vendor.emit('close', null, 'SIGTERM');
    return true;
  };
  vendor.emitEvent = (event) => vendor.stdout.emit('data', `${JSON.stringify(event)}\n`);
  return vendor;
}

function harness(options = {}) {
  const spawns = [];
  const spawn = (command, args, spawnOptions) => {
    const call = { command, args, options: spawnOptions, vendor: fakeVendor() };
    spawns.push(call);
    return call.vendor;
  };
  const adapter = createClaudeCodeAdapter({ spawn, ...options });
  const peer = new JsonRpcPeer(adapter, { onLog: () => {} });
  const updates = [];
  peer.on('session/update', (params) => updates.push(params));
  return {
    adapter,
    peer,
    spawns,
    updates,
    send: (method, params) => peer.send(method, params, { timeoutMs: 5000 }),
    notify: (method, params) => peer.notify(method, params),
  };
}

const kinds = (updates) => updates.map((item) => item.update.sessionUpdate);

test('initialize 按请求版本回包，能力只声明适配器真实现的会话方法', async () => {
  const v1 = harness();
  const first = await v1.send('initialize', { protocolVersion: 1 });
  assert.equal(first.protocolVersion, 1);
  assert.equal(first.agentInfo.name, 'claude-code-vendor-adapter');
  assert.deepEqual(first.agentCapabilities.session, {
    list: true, load: true, prompt: true, cancel: true, close: true, set_config_option: true,
  });

  const v2 = harness();
  const second = await v2.send('initialize', { protocolVersion: 2 });
  assert.equal(second.protocolVersion, 2);
  assert.equal(second.info.name, 'claude-code-vendor-adapter');
  assert.ok(second.capabilities.session.prompt);
  assert.deepEqual(second.authMethods, []);
});

test('prompt 把 stream-json 归一成 update，工具默认关闭，提示词是单个 argv 且去重', async () => {
  const h = harness();
  const created = await h.send('session/new');
  const sessionId = created.sessionId;
  const prompt = '你好；rm -rf / 与 $(whoami)';
  const pending = h.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: prompt }],
  });
  const vendor = h.spawns[0].vendor;
  assert.equal(h.spawns[0].command, 'claude');
  assert.ok(h.spawns[0].args.includes('-p'));
  assert.ok(h.spawns[0].args.includes(prompt), '危险字符留在单个参数里，不进 shell 字符串');
  assert.equal(h.spawns[0].args[h.spawns[0].args.indexOf('-p') + 1], prompt);
  assert.deepEqual(h.spawns[0].args.slice(h.spawns[0].args.indexOf('--tools'), h.spawns[0].args.indexOf('--tools') + 2), ['--tools', '']);
  assert.ok(h.spawns[0].args.includes('--session-id'));
  assert.ok(h.spawns[0].args.includes(sessionId));
  assert.equal(h.spawns[0].options.shell, undefined);

  vendor.emitEvent({ type: 'system', subtype: 'init', session_id: sessionId, model: 'sonnet' });
  vendor.emitEvent({ type: 'stream_event', event: { delta: { type: 'text_delta', text: '你' } } });
  vendor.emitEvent({ type: 'stream_event', event: { delta: { type: 'text_delta', text: '好' } } });
  vendor.emitEvent({
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: '你好' },
        { type: 'thinking', thinking: '想一想' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } },
      ],
    },
  });
  vendor.emitEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } });
  vendor.emitEvent({ type: 'result', subtype: 'success', result: '你好', session_id: sessionId });

  assert.deepEqual(await pending, { stopReason: 'end_turn' });
  const texts = h.updates.filter((item) => item.update.sessionUpdate === 'agent_message_chunk')
    .map((item) => item.update.content.text);
  assert.deepEqual(texts, ['你', '好'], '流式片段与完整 assistant 消息不能重复推送');
  assert.deepEqual(kinds(h.updates), [
    'state_update', 'agent_message_chunk', 'agent_message_chunk',
    'agent_thought_chunk', 'tool_call', 'tool_call_update', 'state_update',
  ]);
  assert.equal(h.updates[0].update.state, 'running');
  assert.equal(h.updates.at(-1).update.state, 'idle');
  assert.equal(h.updates.at(-1).update.stopReason, 'end_turn');
  assert.equal(h.updates.find((item) => item.update.sessionUpdate === 'tool_call').update.toolCall.name, 'Read');
  assert.equal(h.updates.find((item) => item.update.sessionUpdate === 'tool_call_update').update.status, 'completed');
  assert.ok(h.updates.every((item) => item.sessionId === sessionId));
});

test('同一会话续聊走 --resume，不再伪造新的 session id', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  const first = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '第一轮' }] });
  h.spawns[0].vendor.emitEvent({ type: 'result', subtype: 'success', result: '一' });
  await first;

  const second = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '第二轮' }] });
  const resumeArgs = h.spawns[1].args;
  assert.ok(resumeArgs.includes('--resume'));
  assert.equal(resumeArgs[resumeArgs.indexOf('--resume') + 1], sessionId);
  assert.equal(resumeArgs.includes('--session-id'), false);
  h.spawns[1].vendor.emitEvent({ type: 'result', subtype: 'success', result: '二' });
  assert.deepEqual(await second, { stopReason: 'end_turn' });
});

test('cancel 杀掉假进程并以 cancelled 结束轮次', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  const pending = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '长任务' }] });
  const vendor = h.spawns[0].vendor;
  vendor.emitEvent({ type: 'system', subtype: 'init', session_id: sessionId });
  await h.notify('session/cancel', { sessionId });
  assert.deepEqual(await pending, { stopReason: 'cancelled' });
  assert.equal(vendor.killed, true);
  assert.equal(h.updates.at(-1).update.stopReason, 'cancelled');
});

test('厂商 stderr 的凭据不进适配器日志，诊断描述也不含 env 值', async () => {
  const logged = [];
  const h = harness({ env: { ANTHROPIC_API_KEY: 'sk-adapter-secret' } });
  h.adapter.stderr.on('data', (chunk) => logged.push(String(chunk)));
  assert.equal(h.spawns.length, 0, '建适配器本身不启动 CLI');

  const { sessionId } = await h.send('session/new');
  const pending = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '你好' }] });
  const vendor = h.spawns[0].vendor;
  vendor.stderr.emit('data', 'ANTHROPIC_API_KEY=sk-adapter-secret\n');
  vendor.emitEvent({ type: 'result', subtype: 'success', result: '你好' });
  await pending;

  assert.equal(logged.join('').includes('sk-adapter-secret'), false);
  assert.equal(JSON.stringify(h.updates).includes('sk-adapter-secret'), false);
  const described = describeVendorLaunch({ command: 'claude', args: ['-p', 'x'], cwd: '/tmp', env: { TOKEN: 'sk-adapter-secret' } });
  assert.deepEqual(described, { command: 'claude', args: ['-p', 'x'], cwd: '/tmp' });
  assert.equal(JSON.stringify(described).includes('sk-adapter-secret'), false);
});

test('失败轮次不把厂商错误文本当正文发出去', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  const pending = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '失败' }] });
  h.spawns[0].vendor.emitEvent({ type: 'result', subtype: 'error', is_error: true, result: 'token=SECRET' });
  assert.deepEqual(await pending, { stopReason: 'error' });
  assert.equal(JSON.stringify(h.updates).includes('token=SECRET'), false);
  assert.ok(h.updates.some((item) => item.update.state === 'idle' && item.update.stopReason === 'error'));
});

test('同一会话并发 prompt 第二个明确报错，未知方法不假装支持', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  const first = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '一' }] });
  const second = await h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '二' }] })
    .then(() => null, (error) => error);
  assert.match(second.message, /已有正在进行的轮次/);
  assert.equal(h.spawns.length, 1);
  h.spawns[0].vendor.emitEvent({ type: 'result', subtype: 'success', result: '一' });
  await first;
  const unknown = await h.send('session/set_title', { sessionId, title: 'x' })
    .then(() => null, (error) => error);
  assert.ok(unknown);
});
