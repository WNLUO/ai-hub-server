'use strict';

// 2026-12-29：项目根消失不能把已列过的会话变成确认空；未落盘的新建行也不能证明读全。
// 2026-12-29：旧派单请求不能杀掉同会话新一轮的厂商进程，匹配原投递时可以停止。
// 2026-12-29：第 101 条会话仍在成员清单；子目录不可读时报失败，恢复后真空可确认。
// 2026-12-13：Claude Code 厂商适配器的无头测试。spawn 是假体，不发网络、不启真 CLI、不上设备；
// 用真实 JsonRpcPeer 串起适配器，验证事件形状、续聊、取消、凭据不落日志与并发保护。
// 2026-12-26：补真实 AcpClient 门控、模型保留、流式标记、磁盘列表/回放、超时、图片、版本与 Windows 启动。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { JsonRpcPeer } = require('../src/jsonrpc.js');
const { AcpClient } = require('../src/acp-client.js');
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

test('定向停止只结束匹配投递的那一个进程', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  const send = (idempotencyKey) => h.send('session/prompt', { sessionId, idempotencyKey, prompt: [{ type: 'text', text: '相同任务' }] });
  const first = send('mobile:A');
  const original = h.spawns[0].vendor;
  original.kill = () => false;
  assert.equal(h.adapter.cancelPromptIfCurrent(sessionId, 'mobile:A'), false);
  original.kill = () => true;
  assert.equal(h.adapter.cancelPromptIfCurrent(sessionId, 'mobile:A'), true);
  assert.equal(h.updates.at(-1).update.state, 'running');
  original.emit('close', null, 'SIGTERM');
  assert.deepEqual(await first, { stopReason: 'cancelled' });
  const second = send('mobile:B');
  const updateCount = h.updates.length;
  h.spawns[0].vendor.emitEvent({ type: 'result', subtype: 'success', result: '原进程的迟到收尾' });
  assert.equal(h.updates.length, updateCount);
  assert.equal(h.adapter.cancelPromptIfCurrent(sessionId, 'mobile:A'), false);
  assert.equal(h.spawns[1].vendor.killed, false);
  assert.equal(h.adapter.cancelPromptIfCurrent(sessionId, 'mobile:B'), true);
  assert.deepEqual(await second, { stopReason: 'cancelled' });
  assert.equal(h.spawns[1].vendor.killed, true);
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

test('模型选择跨轮保留，第二轮仍带 --model', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  await h.send('session/set_config_option', { sessionId, configId: 'model', value: 'sonnet' });
  const first = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '一' }] });
  assert.ok(h.spawns[0].args.includes('--model'));
  h.spawns[0].vendor.emitEvent({ type: 'result', subtype: 'success', result: '一' });
  await first;

  const second = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '二' }] });
  const args = h.spawns[1].args;
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  h.spawns[1].vendor.emitEvent({ type: 'result', subtype: 'success', result: '二' });
  await second;
});

test('同一轮流式消息之后的非流式 assistant 正文不会被吞掉', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  const pending = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '一' }] });
  const vendor = h.spawns[0].vendor;
  vendor.emitEvent({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  vendor.emitEvent({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'A' } } });
  vendor.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'A' }] } });
  vendor.emitEvent({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'B' }] } });
  vendor.emitEvent({ type: 'result', subtype: 'success', result: 'AB' });
  await pending;
  const texts = h.updates.filter((item) => item.update.sessionUpdate === 'agent_message_chunk')
    .map((item) => item.update.content.text);
  assert.deepEqual(texts, ['A', 'B']);
});

test('清单保留超过百条的会话身份，读取一个项目失败不能报告部分成功', async () => {
  const ids = Array.from({ length: 101 }, (_, n) => `11111111-1111-1111-1111-${String(n).padStart(12, '0')}`);
  let files = ids.map(id => `${id}.jsonl`);
  let opened = 0;
  let rootMissing = false;
  const fsys = {
    readdirSync(dir) {
      if (rootMissing) throw Object.assign(new Error('项目根暂失'), { code: 'ENOENT' });
      if (path.basename(dir) === 'projects') return ['repo'];
      if (files instanceof Error) throw files;
      return files;
    },
    statSync: file => ({ isDirectory: () => file.endsWith('repo'), size: 0, mtimeMs: 1 }),
    openSync() { opened += 1; return 1; },
    closeSync() {},
  };
  const h = harness({ homeDir: '/fake', fs: fsys });
  const listed = await h.send('session/list');
  assert.deepEqual(listed.sessions.map(row => row.sessionId), ids);
  assert.equal(opened, 100);
  files = Object.assign(new Error('不可读'), { code: 'EACCES' });
  await assert.rejects(h.send('session/list'), /会话清单/);
  rootMissing = true;
  await assert.rejects(h.send('session/list'), /会话清单/);
  rootMissing = false;
  files = [];
  assert.deepEqual((await h.send('session/list')).sessions, []);
});

test('Claude Code 刚建会话尚未生成项目根时只报告部分清单', async () => {
  const fsys = { readdirSync() { throw Object.assign(new Error('目录尚不存在'), { code: 'ENOENT' }); } };
  const h = harness({ homeDir: '/fake', fs: fsys });
  const created = await h.send('session/new');
  const listed = await h.send('session/list');
  assert.deepEqual(listed.sessions.map(row => row.sessionId), [created.sessionId]);
  assert.equal(listed.partial, true);
});

test('磁盘会话列表带标题与 cwd，load 与 prompt 校验会话存在', async () => {
  const known = '11111111-1111-1111-1111-111111111111';
  const unknown = '22222222-2222-2222-2222-222222222222';
  const base = '/fakehome/.claude/projects';
  const projectDir = `${base}/-repo`;
  const file = `${projectDir}/${known}.jsonl`;
  const content = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '开场' }] }, cwd: '/repo' }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '磁盘会话' }, cwd: '/repo' }),
  ].join('\n') + '\n';
  const fsys = {
    readFileSync(target) {
      if (target === file) return content;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    readdirSync(dir) {
      if (dir === base) return ['-repo'];
      if (dir === projectDir) return [`${known}.jsonl`];
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    statSync(target) {
      if (target === base || target === projectDir) return { size: 0, mtimeMs: 1, isDirectory: () => true };
      if (target === file) return { size: Buffer.byteLength(content), mtimeMs: 100, isDirectory: () => false };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    openSync() { return { file }; },
    readSync(fd, buffer, offset, length, position) {
      const bytes = Buffer.from(content, 'utf8');
      const count = Math.max(0, Math.min(length, bytes.length - position));
      bytes.copy(buffer, offset, position, position + count);
      return count;
    },
    closeSync() {},
  };
  const h = harness({ homeDir: '/fakehome', fs: fsys });
  const listed = await h.send('session/list');
  assert.deepEqual(listed.sessions, [{ sessionId: known, title: '磁盘会话', cwd: '/repo' }]);

  const loaded = await h.send('session/load', { sessionId: known });
  assert.equal(loaded.sessionId, known);
  const replayTexts = (kind) => h.updates.filter((item) => item.update.sessionUpdate === kind)
    .flatMap((item) => item.update.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text);
  assert.deepEqual(replayTexts('user_message'), ['磁盘会话']);
  assert.deepEqual(replayTexts('agent_message'), ['开场']);
  await assert.rejects(h.send('session/load', { sessionId: unknown }), /找不到 Claude Code 会话/);
  await assert.rejects(h.send('session/prompt', {
    sessionId: unknown, prompt: [{ type: 'text', text: '在吗' }],
  }), /找不到 Claude Code 会话/);
});

test('无输出超过空闲上限按 error 收尾；图片块明确报错；权限模式跟 CLI 对齐', async () => {
  const h = harness({ idleTimeoutMs: 30 });
  const { sessionId } = await h.send('session/new');
  const pending = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '不会回来' }] });
  assert.deepEqual(await pending, { stopReason: 'error' });
  assert.equal(h.updates.at(-1).update.state, 'idle');
  assert.equal(h.updates.at(-1).update.stopReason, 'error');

  const imageHarness = harness();
  const created = await imageHarness.send('session/new');
  await assert.rejects(imageHarness.send('session/prompt', {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: '看图' }, { type: 'image', data: 'AAAA' }],
  }), /暂不支持图片/);
  assert.equal(imageHarness.spawns.length, 0);

  assert.throws(() => createClaudeCodeAdapter({
    spawn: () => fakeVendor(), permissionMode: 'default',
  }), /不支持的权限模式/);
});

test('Windows 的 .cmd shim 用 ComSpec 启动并保留参数引用', async () => {
  const h = harness({
    command: 'claude.cmd',
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  });
  const { sessionId } = await h.send('session/new');
  const pending = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '带空格的 参数' }] });
  const call = h.spawns[0];
  assert.equal(call.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(call.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(call.args[3], /claude\.cmd/);
  assert.match(call.args[3], /带空格的 参数/);
  assert.equal(call.options.windowsVerbatimArguments, true);
  call.vendor.emitEvent({ type: 'result', subtype: 'success', result: '好' });
  await pending;
});

test('真实 AcpClient 的 v1 门控认到 Claude Code 的会话能力', async () => {
  const adapter = createClaudeCodeAdapter({ spawn: () => fakeVendor() });
  const client = new AcpClient();
  await client.connect({ command: 'claude', createProcess: () => adapter });
  assert.equal(client.protocolVersion, 1);
  assert.equal(client.can('session/list'), true);
  assert.equal(client.can('session/load'), true);
  assert.equal(client.can('session/set_config_option'), true);
  client.close();
});

test('Claude Code 低于最低版本时按 error 收尾', async () => {
  const h = harness();
  const { sessionId } = await h.send('session/new');
  const pending = h.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: '旧版' }] });
  h.spawns[0].vendor.emitEvent({
    type: 'system', subtype: 'init', session_id: sessionId, claude_code_version: '2.1.200',
  });
  assert.deepEqual(await pending, { stopReason: 'error' });
  assert.equal(h.spawns[0].vendor.killed, true);
});
