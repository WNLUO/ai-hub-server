'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createCursorDesktopAdapter, mapSession, mapInteraction } = require('../src/vendor-adapters/cursor-desktop.js');
const { parseTranscriptLine, transcriptFile } = require('../src/vendor-adapters/cursor-transcript.js');
const { encodeFrame, createFrameDecoder } = require('../src/vendor-adapters/agent-host-rpc.js');

function createPeer(child) {
  let buffer = '';
  const queue = [];
  const waiters = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try { queue.push(JSON.parse(line)); } catch { /* 忽略坏行 */ }
      }
      index = buffer.indexOf('\n');
    }
    flush();
  });
  function flush() {
    for (let i = 0; i < waiters.length;) {
      const waiter = waiters[i];
      const found = queue.findIndex(waiter.predicate);
      if (found < 0) { i += 1; continue; }
      const [message] = queue.splice(found, 1);
      waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }
  function wait(predicate, timeoutMs = 2000) {
    const existing = queue.findIndex(predicate);
    if (existing >= 0) return Promise.resolve(queue.splice(existing, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        reject(new Error('等待适配器输出超时'));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }
  return { wait, send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`) };
}

function createFakeRpc() {
  const calls = [];
  const streams = [];
  const emitter = new EventEmitter();
  const rpc = {
    calls,
    streams,
    emitter,
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === 'ListSessions') return { sessions: [{ sessionId: 's1', title: '会话一', workspace: { workspacePaths: ['/repo'] } }] };
      if (method === 'SendMessage') return { turnId: 't1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' };
      return {};
    },
    watch: (method, params, onEvent) => {
      const entry = { method, params, onEvent, closed: false };
      streams.push(entry);
      emitter.on(method, onEvent);
      return { close: () => { entry.closed = true; emitter.off(method, onEvent); } };
    },
    close: () => {},
  };
  return rpc;
}

function fixtureTranscript(sessionId, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-adapter-'));
  const sessionDir = path.join(dir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  return { dir, file };
}

test('connect RPC 的帧编解码与单帧解析', () => {
  const encoded = encodeFrame({ ready: {} });
  assert.equal(encoded.readUInt32BE(1), Buffer.byteLength('{"ready":{}}'));
  assert.equal(encoded[0], 0);
  const events = [];
  const decode = createFrameDecoder((event) => events.push(event));
  decode(encoded.slice(0, 3));
  assert.equal(events.length, 0);
  decode(encoded.slice(3));
  assert.deepEqual(events, [{ ready: {} }]);
});

test('会话行、交互行与记录行的映射', () => {
  assert.deepEqual(mapSession({ sessionId: 's1', title: '标题', workspace: { workspacePaths: ['/a'] } }), {
    sessionId: 's1', title: '标题', cwd: '/a',
  });
  assert.equal(mapSession({}), null);
  assert.deepEqual(mapInteraction({ interaction: { interactionId: 'i1', sessionId: 's1', execApproval: { command: 'ls' } } }), {
    interactionId: 'i1', sessionId: 's1', title: 'ls', command: 'ls', reason: '',
  });
  assert.deepEqual(parseTranscriptLine('{"role":"assistant","message":{"content":[{"type":"text","text":"收到"}]}}'), {
    role: 'assistant', text: '收到',
  });
  assert.equal(parseTranscriptLine('not json'), null);
});

test('ACP 会话列表、历史回放与发消息闭环走共享守护进程', async () => {
  const transcript = fixtureTranscript('s1', [
    { role: 'user', message: { content: [{ type: 'text', text: '你好' }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: '收到' }] } },
  ]);
  try {
    const rpc = createFakeRpc();
    const detected = {
      found: true, cliPath: '/bin/grok', appPath: '', socketPath: '/tmp/daemon.sock',
      leaderPath: '/tmp/daemon', desktopSocketPath: '/tmp/daemon.sock',
    };
    const adapter = createCursorDesktopAdapter({
      detector: () => detected,
      rpcFactory: () => rpc,
      transcriptDirs: [transcript.dir],
    });
    const peer = createPeer(adapter);
    if (process.env.DEBUG_ADAPTER) adapter.stdout.on('data', (c) => process.stderr.write('OUT ' + c.toString()));

    peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    const init = await peer.wait((m) => m.id === 1);
    assert.equal(init.result.protocolVersion, 1);
    assert.equal(init.result.agentCapabilities.loadSession, true);

    peer.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
    const list = await peer.wait((m) => m.id === 2);
    assert.deepEqual(list.result.sessions, [{ sessionId: 's1', title: '会话一', cwd: '/repo' }]);

    peer.send({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId: 's1' } });
    const load = await peer.wait((m) => m.id === 3 && m.result?.sessionId === 's1');
    assert.equal(load.result.sessionId, 's1');
    assert.ok(rpc.streams.some((s) => s.method === 'WatchSessionTurnLifecycle' && s.params.sessionId === 's1'));
    const history = await peer.wait((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message');
    assert.equal(history.params.update.content[0].text, '收到');

    fs.appendFileSync(transcript.file, JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '新回复' }] } }) + '\n');
    peer.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: '继续' }] } });
    await peer.wait((m) => m.method === 'session/update' && m.params.update.state === 'running');
    assert.ok(rpc.calls.some((c) => c.method === 'SendMessage' && c.params.text === '继续'));
    rpc.emitter.emit('WatchSessionTurnLifecycle', { lifecycle: { turnId: 't1', finished: {} } });
    const answered = await peer.wait((m) => m.id === 4);
    assert.equal(answered.result.messageId, 't1');
    const updated = await peer.wait((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message' && m.params.update.content[0].text === '新回复');
    assert.equal(updated.params.sessionId, 's1');
    const idle = await peer.wait((m) => m.method === 'session/update' && m.params.update.state === 'idle');
    assert.equal(idle.params.update.stopReason, 'end_turn');

    adapter.kill();
  } finally {
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test('审批请求转发到 ACP 并按答复回写守护进程', async () => {
  const rpc = createFakeRpc();
  const detected = { found: true, cliPath: '/bin/grok', socketPath: '/tmp/daemon.sock', leaderPath: '/tmp/daemon', desktopSocketPath: '/tmp/daemon.sock' };
  const adapter = createCursorDesktopAdapter({ detector: () => detected, rpcFactory: () => rpc, transcriptDirs: [] });
  const peer = createPeer(adapter);
  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  await peer.wait((m) => m.id === 1);
  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 's1' } });
  await peer.wait((m) => m.id === 2);
  rpc.emitter.emit('WatchSessionInteractions', { interaction: { interactionId: 'i1', sessionId: 's1', execApproval: { command: 'npm test' } } });
  const request = await peer.wait((m) => m.method === 'session/request_permission');
  assert.equal(request.params.command, 'npm test');
  peer.send({ jsonrpc: '2.0', id: request.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
  for (let i = 0; i < 30 && !rpc.calls.some((c) => c.method === 'RespondToInteraction'); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const response = rpc.calls.find((c) => c.method === 'RespondToInteraction');
  assert.equal(response.params.answer.value.approved, true);
  adapter.kill();
});

test('记录文件按会话 id 定位', () => {
  const { dir, file } = fixtureTranscript('s9', []);
  try {
    assert.equal(transcriptFile('s9', { transcriptDirs: [dir] }), file);
    assert.equal(transcriptFile('missing', { transcriptDirs: [dir] }), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
