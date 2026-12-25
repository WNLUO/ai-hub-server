'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const {
  createClaudeDesktopAdapter,
  discoverClaudeSessions,
  readPeerToken,
  sendPeerMessage,
  peerMessage,
  parseClaudeTranscriptLine,
  transcriptPath,
} = require('../src/vendor-adapters/claude-desktop.js');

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
        try { queue.push(JSON.parse(line)); } catch { /* 坏行忽略 */ }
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

function fixture() {
  const sock = '/tmp/cc-socks/4321.sock';
  const hash = crypto.createHash('sha256').update(sock).digest('hex');
  const session = {
    pid: 4321, sessionId: 'sess-1', cwd: '/repo', name: 'claude-peer',
    messagingSocketPath: sock, status: 'idle',
  };
  const files = {
    [`${sock}`]: 'socket',
    [`/home/u/.claude/sessions/4321.json`]: JSON.stringify(session),
    [`/home/u/.claude/sessions/4321.${hash}.key`]: 'peer-secret',
    [`/home/u/.claude/projects/-repo/sess-1.jsonl`]: [
      JSON.stringify({ type: 'user', message: { role: 'user', content: '你好' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } }),
    ].join('\n') + '\n',
  };
  const fsys = {
    readdirSync: (dir) => (dir === '/home/u/.claude/sessions' ? ['4321.json'] : []),
    readFileSync: (file) => {
      if (!(file in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[file];
    },
    statSync: (file) => (file in files ? { size: Buffer.byteLength(String(files[file])) } : (() => { throw new Error('ENOENT'); })()),
    openSync: (file) => ({ file, offset: 0 }),
    readSync: (fd, buffer, _off, length, position) => {
      const data = Buffer.from(String(files[fd.file]));
      data.copy(buffer, 0, position, position + length);
      return Math.min(length, data.length - position);
    },
    closeSync: () => {},
    realpathSync: (p) => p,
  };
  return { session, files, fsys, sock };
}

test('跨会话消息帧与记录行解析', () => {
  const frame = peerMessage('sess-1', '你好', { fromName: 'dsh' });
  assert.equal(frame.type, 'user');
  assert.match(frame.message.content, /from-name="dsh"/);
  assert.match(frame.message.content, /from-mode="prompting"/);
  assert.match(frame.message.content, /你好/);
  assert.deepEqual(parseClaudeTranscriptLine(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } })), {
    role: 'assistant', text: '收到',
  });
  assert.equal(parseClaudeTranscriptLine('{"foo":1}'), null);
});

test('发现在线会话并按套接字路径哈希读取 peer token', () => {
  const { fsys, session, sock } = fixture();
  const rows = discoverClaudeSessions({ fs: fsys, homeDir: '/home/u', pidAlive: () => true });
  const { name: _name, ...expected } = session;
  assert.deepEqual(rows, [{ ...expected, title: 'claude-peer' }]);
  assert.deepEqual(discoverClaudeSessions({ fs: fsys, homeDir: '/home/u', pidAlive: () => false }), []);
  assert.equal(readPeerToken(session, { fs: fsys, sessionsDir: '/home/u/.claude/sessions' }), 'peer-secret');
  assert.equal(readPeerToken({ ...session, messagingSocketPath: '' }), '');
  assert.equal(transcriptPath(session, { homeDir: '/home/u' }), '/home/u/.claude/projects/-repo/sess-1.jsonl');
  assert.ok(sock);
});

test('往收件箱套接字发送握手与消息帧', async () => {
  const { fsys, session } = fixture();
  const written = [];
  const fakeClient = new EventEmitter();
  fakeClient.write = (line) => written.push(line);
  fakeClient.end = () => fakeClient.emit('close');
  fakeClient.destroy = () => fakeClient.emit('close');
  const result = await sendPeerMessage(session, '通道打通', {
    fs: fsys,
    sessionsDir: '/home/u/.claude/sessions',
    netConnect: () => { setImmediate(() => fakeClient.emit('connect')); return fakeClient; },
  });
  assert.match(result.msgId, /^dsh-/);
  assert.equal(JSON.parse(written[0]).token, 'peer-secret');
  assert.match(JSON.parse(written[1]).message.content, /通道打通/);
});

test('ACP 会话列表、历史回放与投递闭环', async () => {
  const { fsys, session } = fixture();
  const sent = [];
  const fakeClient = new EventEmitter();
  fakeClient.write = (line) => sent.push(line);
  fakeClient.end = () => fakeClient.emit('close');
  fakeClient.destroy = () => fakeClient.emit('close');
  const adapter = createClaudeDesktopAdapter({
    homeDir: '/home/u',
    fs: fsys,
    discover: () => discoverClaudeSessions({ fs: fsys, homeDir: '/home/u', pidAlive: () => true }),
    netConnect: () => { setImmediate(() => fakeClient.emit('connect')); return fakeClient; },
  });
  const peer = createPeer(adapter);

  peer.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const init = await peer.wait((m) => m.id === 1);
  assert.equal(init.result.agentCapabilities.loadSession, true);

  peer.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
  const list = await peer.wait((m) => m.id === 2);
  assert.deepEqual(list.result.sessions, [{ sessionId: 'sess-1', title: 'claude-peer', cwd: '/repo' }]);

  peer.send({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId: 'sess-1' } });
  await peer.wait((m) => m.id === 3);
  const history = await peer.wait((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message');
  assert.equal(history.params.update.content[0].text, '收到');

  peer.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: '继续' }] } });
  const answered = await peer.wait((m) => m.id === 4);
  assert.match(answered.result.messageId, /^dsh-/);
  assert.equal(JSON.parse(sent[0]).token, 'peer-secret');
  assert.match(JSON.parse(sent[1]).message.content, /继续/);
  adapter.kill();
});
