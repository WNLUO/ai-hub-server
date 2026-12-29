'use strict';

// 2026-12-29：模拟已见过会话后整个 Claude 登记目录掉线，再恢复成可读的空目录。
// 2026-12-29：登记目录读取失败与真正没有在线会话从实际移动会话镜像走不同回执。
// 2026-12-26：Claude 桌面端适配器的真实链路测试。经过 AcpClient 的版本协商与能力门控、
// 经过 createSessionMirror 的历史/实时归约，不再只对着适配器发原始 JSON-RPC。
// 2026-12-26：上一轮的 turn_duration 标记不污染下一轮。
// 2026-12-27：镜像收尾词汇跟插件契约（completed / aborted），断言随之改。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { AcpClient } = require('../src/acp-client.js');
const { createSessionMirror } = require('../src/dsh-generation.js');
const {
  createClaudeDesktopAdapter,
  discoverClaudeSessions,
  readPeerToken,
  sendPeerMessage,
  peerMessage,
  parseClaudeTranscriptLine,
  transcriptPath,
  isCrossSessionMessage,
} = require('../src/vendor-adapters/claude-desktop.js');

const HOME = '/home/u';
const SOCK = '/tmp/cc-socks/4321.sock';
const SESSION = {
  pid: 4321, sessionId: 'sess-1', cwd: '/repo', name: 'claude-peer',
  messagingSocketPath: SOCK, status: 'idle',
};
const SESSION_FILE = `${HOME}/.claude/sessions/4321.json`;
const SESSIONS_DIR = `${HOME}/.claude/sessions`;
const TRANSCRIPT = `${HOME}/.claude/projects/-repo/sess-1.jsonl`;
const KEY_HASH = crypto.createHash('sha256').update(SOCK).digest('hex');
const KEY_FILE = `${SESSIONS_DIR}/4321.${KEY_HASH}.key`;

function line(value) {
  return `${JSON.stringify(value)}\n`;
}

function userRow(uuid, text) {
  return { type: 'user', uuid, message: { role: 'user', content: text } };
}

function assistantRow(uuid, messageId, text) {
  return {
    type: 'assistant',
    uuid,
    message: {
      id: messageId, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn',
    },
  };
}

function turnEnd() {
  return { type: 'system', subtype: 'turn_duration', uuid: 'turn-end', sessionId: 'sess-1' };
}

function makeFs(files) {
  const store = new Map(Object.entries(files).map(([file, content]) => [file, Buffer.from(content)]));
  const mtimes = new Map([...store.keys()].map((file) => [file, 1000]));
  const missing = (file) => Object.assign(new Error(`ENOENT ${file}`), { code: 'ENOENT' });
  const namesIn = (dir) => {
    const prefix = dir.endsWith('/') ? dir : `${dir}/`;
    const names = new Set();
    for (const file of store.keys()) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      if (rest && !rest.includes('/')) names.add(rest);
    }
    return [...names];
  };
  return {
    store,
    readdirSync(dir) {
      if (dir === SESSIONS_DIR) return ['4321.json'];
      return namesIn(dir);
    },
    readFileSync(file) {
      if (!store.has(file)) throw missing(file);
      return store.get(file).toString('utf8');
    },
    statSync(file) {
      if (!store.has(file)) throw missing(file);
      return { size: store.get(file).length, mtimeMs: mtimes.get(file) || 1000, isDirectory: () => false };
    },
    openSync(file) {
      if (!store.has(file)) throw missing(file);
      return { file };
    },
    readSync(fd, buffer, offset, length, position) {
      const data = store.get(fd.file);
      const count = Math.max(0, Math.min(length, data.length - position));
      data.copy(buffer, offset, position, position + count);
      return count;
    },
    closeSync() {},
    realpathSync(value) { return value; },
    append(file, text) {
      const old = store.get(file) || Buffer.alloc(0);
      store.set(file, Buffer.concat([old, Buffer.from(text)]));
      mtimes.set(file, (mtimes.get(file) || 1000) + 1);
    },
    set(file, text) {
      store.set(file, Buffer.from(text));
      mtimes.set(file, (mtimes.get(file) || 1000) + 1);
    },
  };
}

function makeEnv({ transcript = '', receipt = 'delivered', onUser = null } = {}) {
  const fsys = makeFs({
    [SESSION_FILE]: JSON.stringify(SESSION),
    [KEY_FILE]: JSON.stringify({ peerToken: 'peer-secret', procStart: 123, pidDomain: 'x' }),
    [TRANSCRIPT]: transcript,
  });
  const frames = [];
  let socket = null;
  const netConnect = () => {
    socket = new EventEmitter();
    socket.write = (raw) => {
      const message = JSON.parse(raw);
      frames.push(message);
      if (message.type !== 'user') return;
      if (typeof onUser === 'function') onUser(message, fsys, socket);
      if (receipt === 'delivered') {
        setImmediate(() => socket.emit('data', line({
          type: 'control', action: 'peer_message_status', status: 'delivered', orig_msg_id: message.msg_id,
        })));
      } else if (receipt === 'denied') {
        setImmediate(() => socket.emit('data', line({
          type: 'control', action: 'peer_message_status', status: 'denied', orig_msg_id: message.msg_id,
        })));
      } else if (receipt === 'close') {
        setImmediate(() => socket.emit('close'));
      }
    };
    socket.end = () => socket.emit('close');
    socket.destroy = () => socket.emit('close');
    setImmediate(() => socket.emit('connect'));
    return socket;
  };
  return { fsys, frames, netConnect, get socket() { return socket; } };
}

async function connectAdapter(env, options = {}) {
  const adapter = createClaudeDesktopAdapter({
    homeDir: HOME,
    fs: env.fsys,
    discover: options => discoverClaudeSessions({ ...options, fs: env.fsys, homeDir: HOME, pidAlive: () => true }),
    netConnect: env.netConnect,
    pollMs: 10,
    quietMs: 5000,
    turnTimeoutMs: 5000,
    ...options,
  });
  const client = new AcpClient();
  await client.connect({ command: 'claude-desktop', createProcess: () => adapter });
  return { adapter, client };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function textsOf(events, type) {
  return events.filter((entry) => entry.type === type)
    .flatMap((entry) => {
      const data = entry.data || {};
      const content = type === 'user/message'
        ? data.content
        : (data.message?.content || data.content || []);
      return Array.isArray(content) ? content : [];
    })
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text);
}

test('跨会话消息帧、记录行解析与 peerToken（JSON 与旧纯文本）', () => {
  const frame = peerMessage('sess-1', '你好', { fromName: 'dsh' });
  assert.equal(frame.type, 'user');
  assert.match(frame.message.content, /from-name="dsh"/);
  assert.match(frame.message.content, /from-mode="prompting"/);
  assert.match(frame.message.content, /你好/);
  assert.equal(isCrossSessionMessage(frame.message.content), true);
  assert.equal(isCrossSessionMessage('普通用户输入'), false);
  assert.deepEqual(parseClaudeTranscriptLine(line(assistantRow('a1', 'msg_1', '收到'))), {
    role: 'assistant', text: '收到', messageId: 'msg_1', uuid: 'a1', stopReason: 'end_turn',
  });
  assert.deepEqual(parseClaudeTranscriptLine(line(turnEnd())), { turnEnd: true });
  assert.equal(parseClaudeTranscriptLine('{"foo":1}'), null);

  const env = makeEnv();
  const rows = discoverClaudeSessions({ fs: env.fsys, homeDir: HOME, pidAlive: () => true });
  const { name: _name, ...expected } = SESSION;
  assert.deepEqual(rows, [{ ...expected, title: 'claude-peer' }]);
  assert.deepEqual(discoverClaudeSessions({ fs: env.fsys, homeDir: HOME, pidAlive: () => false }), []);
  assert.equal(readPeerToken(SESSION, { fs: env.fsys, sessionsDir: SESSIONS_DIR }), 'peer-secret');
  env.fsys.set(KEY_FILE, 'legacy-plain-token\n');
  assert.equal(readPeerToken(SESSION, { fs: env.fsys, sessionsDir: SESSIONS_DIR }), 'legacy-plain-token');
  env.fsys.set(KEY_FILE, '{"procStart":1}');
  assert.equal(readPeerToken(SESSION, { fs: env.fsys, sessionsDir: SESSIONS_DIR }), '');
  assert.equal(readPeerToken({ ...SESSION, messagingSocketPath: '' }), '');
  assert.equal(transcriptPath(SESSION, { homeDir: HOME }), TRANSCRIPT);
});

test('收件箱投递：回执成功、拒绝报错、连接关闭不能当成功', async () => {
  const env = makeEnv();
  const result = await sendPeerMessage(SESSION, '通道打通', {
    fs: env.fsys,
    sessionsDir: SESSIONS_DIR,
    netConnect: env.netConnect,
    receiptTimeoutMs: 50,
  });
  assert.match(result.msgId, /^dsh-/);
  assert.equal(result.acknowledged, true);
  assert.equal(env.frames[0].token, 'peer-secret');
  assert.match(env.frames[1].message.content, /通道打通/);

  const denied = makeEnv({ receipt: 'denied' });
  await assert.rejects(sendPeerMessage(SESSION, '不行', {
    fs: denied.fsys, sessionsDir: SESSIONS_DIR, netConnect: denied.netConnect, receiptTimeoutMs: 50,
  }), /拒收/);

  const closed = makeEnv({ receipt: 'close' });
  await assert.rejects(sendPeerMessage(SESSION, '断线', {
    fs: closed.fsys, sessionsDir: SESSIONS_DIR, netConnect: closed.netConnect, receiptTimeoutMs: 50,
  }), /连接已关闭/);

  const silent = makeEnv({ receipt: 'silent' });
  const unacknowledged = await sendPeerMessage(SESSION, '旧版本', {
    fs: silent.fsys, sessionsDir: SESSIONS_DIR, netConnect: silent.netConnect, receiptTimeoutMs: 30,
  });
  assert.equal(unacknowledged.acknowledged, false);
});

test('目录或单份登记不可读时清单报错，空目录仍是合法空', async (t) => {
  const env = makeEnv();
  const { client } = await connectAdapter(env);
  const mirror = createSessionMirror(client);
  t.after(() => { mirror.dispose(); client.close(); });
  assert.deepEqual((await mirror.list()).result.value.items.map(row => row.sessionId), ['sess-1']);
  env.fsys.set(SESSION_FILE, '{');
  assert.equal((await mirror.list()).result.ok, false);
  for (const code of ['EACCES', 'ENOENT']) {
    env.fsys.readdirSync = () => { throw Object.assign(new Error('登记目录不可用'), { code }); };
    const unavailable = (await mirror.list()).result;
    assert.equal(unavailable.ok, false, code);
    assert.equal(unavailable.error.code, 'host-session-list-degraded');
    assert.deepEqual(discoverClaudeSessions({ homeDir: HOME, fs: env.fsys }), [], '候选助手探测仍可继续');
  }
  env.fsys.readdirSync = () => [];
  assert.equal((await mirror.list()).result.value.emptyConfirmed, true);
});

test('ACP v2：AcpClient 能列会话、恢复历史，App 发的消息能收到回复', async () => {
  const initial = [
    line(userRow('u1', '你好')),
    line(assistantRow('a1', 'msg_1', '收到')),
  ].join('');
  const env = makeEnv({
    transcript: initial,
    onUser: (frame, fsys) => {
      fsys.append(TRANSCRIPT, [
        line(userRow('u2', frame.message.content)),
        line(assistantRow('a2', 'msg_2', '继续的回答')),
        line(turnEnd()),
      ].join(''));
    },
  });
  const { client } = await connectAdapter(env);
  assert.equal(client.protocolVersion, 2);
  assert.equal(client.can('session/list'), true);
  assert.equal(client.can('session/load'), true);
  assert.equal(client.can('session/fork'), false);

  const listed = await client.listSessions();
  assert.deepEqual(listed.sessions, [{ sessionId: 'sess-1', title: 'claude-peer', cwd: '/repo' }]);

  const mirror = createSessionMirror(client);
  await mirror.load({ sessionId: 'sess-1' });
  await sleep(50);
  const history = await mirror.history({ sessionId: 'sess-1' });
  assert.deepEqual(textsOf(history.result.value.events, 'user/message'), ['你好']);
  assert.deepEqual(textsOf(history.result.value.events, 'assistant/message'), ['收到']);

  await mirror.prompt({ sessionId: 'sess-1', content: [{ type: 'text', text: '继续' }] });
  await sleep(20);
  const after = await mirror.history({ sessionId: 'sess-1' });
  assert.deepEqual(textsOf(after.result.value.events, 'user/message'), ['你好', '继续']);
  assert.deepEqual(textsOf(after.result.value.events, 'assistant/message'), ['收到', '继续的回答']);
  mirror.dispose();
  client.close();
});

test('半行和跨块 UTF-8 不丢；turn_duration 之前不提前收尾', async () => {
  let env;
  let assistantLine = line(assistantRow('a2', 'msg_2', '半行之后的回答'));
  env = makeEnv({
    transcript: [line(userRow('u1', '你好')), line(assistantRow('a1', 'msg_1', '收到')), line(turnEnd())].join(''),
    onUser: (frame, fsys) => {
      fsys.append(TRANSCRIPT, line(userRow('u2', frame.message.content)));
      // 先写半行（不含换行），等轮询读到并挂在 pending 里；再补完。
      fsys.append(TRANSCRIPT, assistantLine.slice(0, 12));
      setTimeout(() => {
        fsys.append(TRANSCRIPT, assistantLine.slice(12));
        setTimeout(() => fsys.append(TRANSCRIPT, line(turnEnd())), 120);
      }, 60);
    },
  });
  const { client } = await connectAdapter(env);
  const mirror = createSessionMirror(client);
  await mirror.load({ sessionId: 'sess-1' });
  await sleep(50);
  let settled = false;
  const prompt = mirror.prompt({ sessionId: 'sess-1', content: [{ type: 'text', text: '继续' }] })
    .then((value) => { settled = true; return value; });
  await sleep(40);
  assert.equal(settled, false, '只来半行/只有增长时不能收尾');
  await prompt;
  await sleep(20);
  const history = await mirror.history({ sessionId: 'sess-1' });
  assert.deepEqual(textsOf(history.result.value.events, 'assistant/message'), ['收到', '半行之后的回答']);
  mirror.dispose();
  client.close();
});

test('上一轮的 turn_duration 不污染下一轮：没有 turnEnd 时仍能按静默收尾', async () => {
  const env = makeEnv({
    transcript: [line(userRow('u1', '你好')), line(assistantRow('a1', 'msg_1', '收到')), line(turnEnd())].join(''),
    onUser: (frame, fsys) => {
      fsys.append(TRANSCRIPT, [
        line(userRow('u2', frame.message.content)),
        line(assistantRow('a2', 'msg_2', '第二轮回答')),
      ].join(''));
    },
  });
  const { client } = await connectAdapter(env, { quietMs: 40, turnTimeoutMs: 1000 });
  const mirror = createSessionMirror(client);
  await mirror.load({ sessionId: 'sess-1' });
  await sleep(30);
  const started = Date.now();
  const result = await mirror.prompt({ sessionId: 'sess-1', content: [{ type: 'text', text: '继续' }] });
  const elapsed = Date.now() - started;
  assert.equal(result.result.ok, true);
  assert.ok(elapsed < 700, `应按静默收尾，不能等到超时 (${elapsed}ms)`);
  const after = await mirror.history({ sessionId: 'sess-1' });
  const ended = after.result.value.events.filter((entry) => entry.type === 'turn/end').at(-1);
  // 2026-12-27：镜像对外统一成插件/App 认的结局词（completed / aborted / error / max-tokens）；
  // ACP 原词 end_turn 只留在适配器与客户端之间。
  assert.equal(ended.data.reason.kind, 'completed');
  assert.ok(textsOf(after.result.value.events, 'assistant/message').includes('第二轮回答'));
  mirror.dispose();
  client.close();
});

test('非文本块明确报错；cancel 结束等待；session/new 不假装支持', async () => {
  const env = makeEnv({
    transcript: [line(userRow('u1', '你好')), line(assistantRow('a1', 'msg_1', '收到')), line(turnEnd())].join(''),
  });
  const { client } = await connectAdapter(env);
  await assert.rejects(client.prompt('sess-1', [{ type: 'image', data: 'AAAA' }]));
  await assert.rejects(client.newSession({ cwd: '/repo' }));

  const mirror = createSessionMirror(client);
  await mirror.load({ sessionId: 'sess-1' });
  await sleep(50);
  const pending = mirror.prompt({ sessionId: 'sess-1', content: [{ type: 'text', text: '长任务' }] });
  await sleep(30);
  await client.cancel('sess-1');
  const result = await pending;
  assert.equal(result.result.ok, true);
  await tick();
  const history = await mirror.history({ sessionId: 'sess-1' });
  assert.ok(history.result.value.events.some((entry) => entry.type === 'turn/end' && entry.data?.reason?.kind === 'aborted'));
  mirror.dispose();
  client.close();
});
