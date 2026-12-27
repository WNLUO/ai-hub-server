'use strict';

// 2026-12-26：方向改回 ACP v2，测试必须穿过真实 AcpClient 与 dsh-generation 的会话镜像；
// 单独把适配器当 JSON-RPC 对端测（旧测试）会再次绕过协议层真正会断的地方。
// 另补：守护进程套接字的真实候选、半行/重放/缩短的 JSONL、跨会话订阅与 prompt 超时。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AcpClient } = require('../src/acp-client.js');
const { createSessionMirror } = require('../src/dsh-generation.js');
const { createCursorDesktopAdapter, mapSession, mapInteraction } = require('../src/vendor-adapters/cursor-desktop.js');
const { parseTranscriptLine, transcriptFile, createTranscriptReader } = require('../src/vendor-adapters/cursor-transcript.js');
const { encodeFrame, createFrameDecoder, createAgentHostRpc } = require('../src/vendor-adapters/agent-host-rpc.js');
const { socketCandidates } = require('../src/vendor-adapters/cursor-desktop-install.js');

function createFakeRpc({ sessions = [] } = {}) {
  const calls = [];
  const streams = [];
  const emitter = new EventEmitter();
  const rows = sessions.slice();
  let turnSeq = 0;
  const rpc = {
    calls,
    streams,
    emitter,
    turns: [],
    call: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === 'ListSessions') return { sessions: rows };
      if (method === 'RegisterAgentHostClient') return {};
      if (method === 'CreateSession') {
        const sessionId = params.session_id;
        rows.push({ sessionId, title: '', workspace: { workspacePaths: params.session_options.workspace_paths } });
        return {};
      }
      if (method === 'SendMessage') {
        const turnId = `t${++turnSeq}`;
        rpc.turns.push({ sessionId: params.sessionId, text: params.text, turnId });
        return { turnId };
      }
      if (method === 'SetSessionTitle') {
        const row = rows.find((item) => item.sessionId === params.session_id);
        if (row) row.title = params.title;
        return {};
      }
      if (method === 'CloseSession') return {};
      if (method === 'RespondToInteraction') return {};
      if (method === 'InterruptTurn') return {};
      return {};
    },
    watch: (method, params, onEvent) => {
      const entry = { method, params, onEvent, closed: false };
      streams.push(entry);
      emitter.on(method, onEvent);
      return {
        close: () => {
          entry.closed = true;
          emitter.off(method, onEvent);
        },
      };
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
  fs.writeFileSync(file, lines.map((row) => JSON.stringify(row)).join('\n') + (lines.length ? '\n' : ''), 'utf8');
  return { dir, file };
}

async function waitFor(fn, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function textsOf(events) {
  const out = [];
  for (const entry of events) {
    const data = entry?.data || {};
    const content = data.message?.content || data.content || [];
    const text = Array.isArray(content)
      ? content.filter((item) => item && item.type === 'text').map((item) => item.text).join('')
      : '';
    if (text) out.push(text);
  }
  return out;
}

async function connectAdapter({ rpc, transcriptDirs = [], promptTimeoutMs = 5000 }) {
  const detected = {
    found: true,
    product: 'grok',
    socketPath: '/tmp/cursor-adapter-test.sock',
    cliPath: '/usr/bin/grok',
    appPath: '',
    socketCandidates: ['/tmp/cursor-adapter-test.sock'],
  };
  const adapter = createCursorDesktopAdapter({
    command: '/usr/bin/grok',
    detector: () => detected,
    rpcFactory: () => rpc,
    transcriptDirs,
    promptTimeoutMs,
    tailIntervalMs: 20,
  });
  const client = new AcpClient();
  await client.connect({ command: '/usr/bin/grok', args: [], createProcess: () => adapter });
  return { adapter, client };
}

test('connect RPC 的帧编解码、end-stream 与单帧解析', () => {
  const encoded = encodeFrame({ ready: {} });
  assert.equal(encoded.readUInt32BE(1), Buffer.byteLength('{"ready":{}}'));
  assert.equal(encoded[0], 0);
  const events = [];
  const ends = [];
  const decode = createFrameDecoder((event) => events.push(event), { onEnd: (end) => ends.push(end) });
  decode(encoded.slice(0, 3));
  assert.equal(events.length, 0);
  decode(encoded.slice(3));
  assert.deepEqual(events, [{ ready: {} }]);

  const endBody = Buffer.from(JSON.stringify({ error: { code: 'unavailable', message: '断开' } }));
  const endFrame = Buffer.alloc(5 + endBody.length);
  endFrame[0] = 2;
  endFrame.writeUInt32BE(endBody.length, 1);
  endBody.copy(endFrame, 5);
  decode(endFrame);
  assert.deepEqual(ends, [{ error: { code: 'unavailable', message: '断开' } }]);
});

test('会话行、交互行与记录行映射，用户正文剥掉 user_query 外壳', () => {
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
  assert.deepEqual(parseTranscriptLine('{"role":"user","message":{"content":[{"type":"text","text":"<user_query>\\n继续\\n</user_query>"}]}}'), {
    role: 'user', text: '继续',
  });
  assert.equal(parseTranscriptLine('not json'), null);
});

test('daemon 流断开会自动重新订阅', async () => {
  const rpcRequests = [];
  const connect = () => {
    const session = new EventEmitter();
    session.destroyed = false;
    session.closed = false;
    session.request = () => {
      const request = new EventEmitter();
      request.end = () => {};
      request.close = () => { request.closed = true; };
      rpcRequests.push(request);
      return request;
    };
    session.close = () => { session.closed = true; session.emit('close'); };
    session.destroy = () => { session.destroyed = true; };
    return session;
  };
  const rpc = createAgentHostRpc({
    socketPath: '/tmp/cursor-adapter-test.sock',
    connect,
    reconnectDelayMs: 5,
    maxReconnectDelayMs: 10,
  });
  const handle = rpc.watch('WatchTest', {}, () => {});
  try {
    assert.equal(rpcRequests.length, 1);
    rpcRequests[0].emit('error', new Error('断流'));
    await waitFor(() => rpcRequests.length === 2, 500);
  } finally {
    handle.close();
    rpc.close();
  }
});

test('ACP v2 端到端：真实 AcpClient + 会话镜像看得到厂商历史并续聊', async () => {
  const transcript = fixtureTranscript('s1', [
    { role: 'user', message: { content: [{ type: 'text', text: '<user_query>\n你好\n</user_query>' }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: '收到' }] } },
  ]);
  const rpc = createFakeRpc({ sessions: [{ sessionId: 's1', title: '会话一', workspace: { workspacePaths: ['/repo'] } }] });
  const { adapter, client } = await connectAdapter({ rpc, transcriptDirs: [transcript.dir] });
  let mirror = null;
  try {
    assert.equal(client.protocolVersion, 2);
    assert.equal(client.can('session/list'), true);
    assert.equal(client.can('session/resume'), true);
    assert.equal(client.can('session/load'), true);
    assert.deepEqual(client.promptCapabilities(), { image: false, audio: false, embeddedContext: false });

    mirror = createSessionMirror(client);
    const listed = await mirror.list();
    assert.equal(listed.result.ok, true);
    assert.ok(listed.result.value.items.some((row) => row.sessionId === 's1' && row.title === '会话一'));

    // history() 会触发真实 loadSession（v2 → session/resume），适配器从 JSONL 整条回放。
    const history = await mirror.history({ sessionId: 's1' });
    assert.equal(history.result.ok, true);
    const initial = textsOf(history.result.value.events);
    assert.ok(initial.includes('你好'));
    assert.ok(initial.includes('收到'));
    assert.ok(!initial.some((value) => value.includes('<user_query>')));

    const sending = mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '继续' }] });
    await waitFor(() => rpc.turns.length === 1);
    assert.equal(rpc.turns[0].text, '继续');
    fs.appendFileSync(transcript.file, `${JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '新回复' }] } })}\n`);
    rpc.emitter.emit('WatchSessionTurnLifecycle', {
      lifecycle: { turnId: rpc.turns[0].turnId, finished: {} },
    });
    const result = await sending;
    assert.equal(result.result.ok, true);
    const after = await mirror.history({ sessionId: 's1' });
    const finalTexts = textsOf(after.result.value.events);
    assert.ok(finalTexts.includes('继续'));
    assert.ok(finalTexts.includes('新回复'));
  } finally {
    if (mirror) mirror.dispose();
    client.close();
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test('ACP v2 session/new 走 CreateSession，并出现在会话列表里', async () => {
  const rpc = createFakeRpc();
  const { client } = await connectAdapter({ rpc });
  const mirror = createSessionMirror(client);
  try {
    const created = await mirror.create({ cwd: '/tmp/demo' });
    assert.equal(created.result.ok, true);
    const sessionId = created.result.value.sessionId;
    const createCall = rpc.calls.find((call) => call.method === 'CreateSession');
    assert.ok(createCall);
    assert.equal(createCall.params.session_id, sessionId);
    assert.deepEqual(createCall.params.session_options.workspace_paths, ['/tmp/demo']);
    const listed = await mirror.list();
    assert.ok(listed.result.value.items.some((row) => row.sessionId === sessionId));
  } finally {
    mirror.dispose();
    client.close();
  }
});

test('打开另一条会话不会关掉前一条的订阅，发消息不挂死', async () => {
  const one = fixtureTranscript('s1', [{ role: 'assistant', message: { content: [{ type: 'text', text: '一' }] } }]);
  const two = fixtureTranscript('s2', [{ role: 'assistant', message: { content: [{ type: 'text', text: '二' }] } }]);
  const rpc = createFakeRpc({ sessions: [
    { sessionId: 's1', title: '一', workspace: { workspacePaths: ['/a'] } },
    { sessionId: 's2', title: '二', workspace: { workspacePaths: ['/b'] } },
  ] });
  const { client } = await connectAdapter({ rpc, transcriptDirs: [one.dir, two.dir] });
  const mirror = createSessionMirror(client);
  try {
    await mirror.history({ sessionId: 's1' });
    await mirror.history({ sessionId: 's2' });
    const watchOf = (sessionId) => rpc.streams.filter((stream) => stream.method === 'WatchSessionTurnLifecycle' && stream.params.sessionId === sessionId);
    assert.ok(watchOf('s1').length > 0);
    assert.ok(watchOf('s1').every((stream) => stream.closed === false));
    assert.ok(watchOf('s2').length > 0);

    const sending = mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '并发检查' }] });
    await waitFor(() => rpc.turns.length === 1);
    assert.ok(watchOf('s2').every((stream) => stream.closed === false));
    rpc.emitter.emit('WatchSessionTurnLifecycle', {
      lifecycle: { turnId: rpc.turns[0].turnId, finished: {} },
    });
    assert.equal((await sending).result.ok, true);
  } finally {
    mirror.dispose();
    client.close();
    fs.rmSync(one.dir, { recursive: true, force: true });
    fs.rmSync(two.dir, { recursive: true, force: true });
  }
});

test('prompt 等不到生命周期事件时按超时收尾，不会永久挂起', async () => {
  const rpc = createFakeRpc();
  const { client } = await connectAdapter({ rpc, promptTimeoutMs: 80 });
  const mirror = createSessionMirror(client);
  try {
    const created = await mirror.create({ cwd: '/tmp/timeout' });
    const sessionId = created.result.value.sessionId;
    await assert.rejects(
      mirror.prompt({ sessionId, content: [{ type: 'text', text: '等不到完成' }] }),
      /ACP 轮次失败/,
    );
  } finally {
    mirror.dispose();
    client.close();
  }
});

test('图片块明确报不支持而不是被静默丢掉', async () => {
  const transcript = fixtureTranscript('s1', []);
  const rpc = createFakeRpc({ sessions: [{ sessionId: 's1', title: '', workspace: { workspacePaths: ['/repo'] } }] });
  const { client } = await connectAdapter({ rpc, transcriptDirs: [transcript.dir] });
  const mirror = createSessionMirror(client);
  try {
    const result = await mirror.prompt({ sessionId: 's1', content: [{ type: 'text', text: '看图' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }] });
    assert.equal(result.result.ok, false);
    assert.equal(result.result.error.code, 'image-unsupported');
    assert.equal(rpc.turns.length, 0);
  } finally {
    mirror.dispose();
    client.close();
    fs.rmSync(transcript.dir, { recursive: true, force: true });
  }
});

test('JSONL 半行、UTF-8 续读、缩短重读与稳定消息 id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-transcript-'));
  const file = path.join(dir, 's1', 's1.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const reader = createTranscriptReader({ transcriptDirs: [dir] });
    const seen = [];
    const full = `${JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '你好' }] } })}\n`;
    fs.writeFileSync(file, full.slice(0, 12), 'utf8');
    reader.flush('s1', (parsed, meta) => seen.push({ ...parsed, id: meta.messageId }));
    assert.equal(seen.length, 0);
    fs.appendFileSync(file, full.slice(12), 'utf8');
    reader.flush('s1', (parsed, meta) => seen.push({ ...parsed, id: meta.messageId }));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].text, '你好');
    const firstId = seen[0].id;

    fs.appendFileSync(file, `${JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '第二句' }] } })}\n`);
    reader.flush('s1', (parsed, meta) => seen.push({ ...parsed, id: meta.messageId }));
    assert.equal(seen.length, 2);

    const replayed = [];
    reader.replay('s1', (parsed, meta) => replayed.push({ ...parsed, id: meta.messageId }));
    assert.equal(replayed.length, 2);
    assert.equal(replayed[0].id, firstId);
    assert.equal(replayed[0].text, '你好');

    const shorter = `${JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '重写' }] } })}\n`;
    fs.writeFileSync(file, shorter, 'utf8');
    const reset = [];
    reader.flush('s1', (parsed, meta) => reset.push({ ...parsed, id: meta.messageId }));
    assert.deepEqual(reset.map((item) => item.text), ['重写']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('记录文件按会话 id 定位，Grok 与 Cursor 的候选路径都覆盖', () => {
  const { dir, file } = fixtureTranscript('s9', []);
  try {
    assert.equal(transcriptFile('s9', { transcriptDirs: [dir] }), file);
    assert.equal(transcriptFile('missing', { transcriptDirs: [dir] }), '');

    const fakeFs = {
      readdirSync: (root) => (String(root).endsWith('agent-host') ? ['daemon-4321.sock', 'daemon-logs'] : []),
      statSync: () => ({ mtimeMs: 1 }),
    };
    const grok = socketCandidates({
      platform: 'darwin', homeDir: '/Users/u', pathModule: path, env: {}, fs: fakeFs, product: 'grok',
    });
    assert.ok(grok.includes('/Users/u/.grok/agent-host/daemon.sock'));
    assert.ok(grok.includes('/Users/u/.grok/agent-host/daemon-4321.sock'));
    assert.equal(grok[0], '/Users/u/.grok/agent-host/daemon.sock');
    const cursor = socketCandidates({
      platform: 'darwin', homeDir: '/Users/u', pathModule: path, env: {}, fs: fakeFs, product: 'cursor',
    });
    assert.ok(cursor.includes('/Users/u/.cursor-agents/daemon.sock'));
    assert.ok(cursor.includes('/Users/u/.cursor/agent-host/daemon.sock'));
    assert.equal(cursor[0], '/Users/u/.cursor-agents/daemon.sock');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
