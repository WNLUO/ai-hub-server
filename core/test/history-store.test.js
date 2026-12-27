'use strict';

// 2026-12-12：会话历史落盘的测试，只用临时目录，t.after 只删自己建的目录。
// 2026-12-26：守默认不裁剪、seq 水位跨实例保留与 append 不再每条整文件回读。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHistoryStore, encodeSessionFile } = require('../src/history-store.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-history-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function event(seq, type, data) {
  return { seq, time: 1000 + seq, type, data };
}

test('换一个实例重新打开同一目录，历史还在', (t) => {
  const dir = tempDir(t, 'reopen');
  const first = createHistoryStore({ dir });
  first.append('s1', event(1, 'user/message', { id: 'u-1' }));
  first.append('s1', event(2, 'assistant/message', { message: { id: 'a-1' } }));
  first.close();

  const second = createHistoryStore({ dir });
  const got = second.read('s1');
  assert.equal(got.ok, true);
  assert.equal(got.sessionId, 's1');
  assert.equal(got.hasMore, false);
  assert.deepEqual(got.events.map((item) => item.seq), [1, 2]);
});

test('坏行与空行跳过，不影响后续读取', (t) => {
  const dir = tempDir(t, 'broken');
  const store = createHistoryStore({ dir });
  store.append('s1', event(1, 'turn/start', { turn: 1 }));
  store.append('s1', event(2, 'turn/end', { turn: 1 }));

  const file = path.join(dir, encodeSessionFile('s1'));
  fs.appendFileSync(file, 'this is not json\n');
  fs.appendFileSync(file, '{"seq": "oops"}\n');
  fs.appendFileSync(file, '\n');

  store.append('s1', event(3, 'turn/start', { turn: 2 }));
  const got = store.read('s1');
  assert.deepEqual(got.events.map((item) => item.seq), [1, 2, 3]);
  assert.deepEqual(got.events[2].data, { turn: 2 });
});

test('翻页：取最后若干条，beforeSeq 向前翻，hasMore 表示还有更旧的', (t) => {
  const dir = tempDir(t, 'page');
  const store = createHistoryStore({ dir });
  for (let i = 1; i <= 5; i += 1) store.append('s1', event(i, 'x', { i }));

  const last = store.read('s1', { maxMessages: 2 });
  assert.deepEqual(last.events.map((item) => item.seq), [4, 5]);
  assert.equal(last.hasMore, true);

  const older = store.read('s1', { maxMessages: 2, beforeSeq: last.events[0].seq });
  assert.deepEqual(older.events.map((item) => item.seq), [2, 3]);
  assert.equal(older.hasMore, true);

  const oldest = store.read('s1', { maxMessages: 2, beforeSeq: older.events[0].seq });
  assert.deepEqual(oldest.events.map((item) => item.seq), [1]);
  assert.equal(oldest.hasMore, false);
});

test('maxEvents 超限时只留最新的事件', (t) => {
  const dir = tempDir(t, 'cap');
  const store = createHistoryStore({ dir, maxEvents: 3 });
  for (let i = 1; i <= 5; i += 1) store.append('s1', event(i, 'x', { i }));

  const got = store.read('s1', { maxMessages: 10 });
  assert.deepEqual(got.events.map((item) => item.seq), [3, 4, 5]);
  assert.equal(got.hasMore, false);
});

test('默认不裁剪：超过 5000 条事件也完整保留', (t) => {
  const dir = tempDir(t, 'nocap');
  const store = createHistoryStore({ dir });
  for (let i = 1; i <= 5200; i += 1) store.append('s1', event(i, 'x', { i }));
  const got = store.read('s1', { maxMessages: 6000 });
  assert.equal(got.events.length, 5200);
  assert.equal(got.events[0].seq, 1);
  assert.equal(got.hasMore, false);
});

test('maxSeq/bumpSeq 跨实例保留不落盘帧占用的水位', (t) => {
  const dir = tempDir(t, 'seq');
  const first = createHistoryStore({ dir });
  assert.equal(first.maxSeq(), 0);
  first.bumpSeq(41);
  first.close();
  const second = createHistoryStore({ dir });
  assert.equal(second.maxSeq(), 41);
  second.bumpSeq(40);
  assert.equal(second.maxSeq(), 41);
});

test('超长、带斜杠的 sessionId 不会越出目录', (t) => {
  const dir = tempDir(t, 'nasty');
  const nasty = `../escape/${'x'.repeat(4000)}/../../etc/passwd`;
  const store = createHistoryStore({ dir });
  store.append(nasty, event(1, 'user/message', { ok: true }));

  const file = path.join(dir, encodeSessionFile(nasty));
  assert.equal(path.dirname(file), dir);
  assert.equal(path.basename(encodeSessionFile(nasty)), encodeSessionFile(nasty));
  assert.ok(fs.existsSync(file));
  assert.deepEqual(store.read(nasty).events.map((item) => item.seq), [1]);
  assert.deepEqual(store.list(), [nasty]);

  store.clear(nasty);
  assert.equal(fs.existsSync(file), false);
});

test('encodeSessionFile 是纯函数，同一 id 稳定、不同 id 不同', (t) => {
  assert.equal(encodeSessionFile('abc'), encodeSessionFile('abc'));
  assert.notEqual(encodeSessionFile('abc'), encodeSessionFile('abd'));
  assert.match(encodeSessionFile('a/b\\c'), /^[0-9a-f]+\.jsonl$/);
});

test('clear 只删自己的文件', (t) => {
  const dir = tempDir(t, 'clear');
  const store = createHistoryStore({ dir });
  store.append('one', event(1, 'x', { who: 'one' }));
  store.append('two', event(1, 'x', { who: 'two' }));

  store.clear('one');
  assert.equal(store.read('one').events.length, 0);
  assert.equal(store.read('two').events.length, 1);
  assert.deepEqual(store.list(), ['two']);
  assert.ok(fs.existsSync(path.join(dir, encodeSessionFile('two'))));
});

test('data 层级原样保存，用户消息不被误包一层 message', (t) => {
  const dir = tempDir(t, 'shape');
  const store = createHistoryStore({ dir });
  const message = {
    id: 'u-1',
    role: 'user',
    content: [{ type: 'text', text: '你好' }],
    source: { kind: 'user' },
  };
  const original = { seq: 1, time: 12, type: 'user/message', data: message };
  store.append('s1', original);

  const stored = store.read('s1').events[0];
  assert.deepEqual(stored, original);
  assert.deepEqual(stored.data, message);
  assert.equal(stored.data.message, undefined);
});

test('v2 整消息替换原地改写同一 seq，不新增事件且不丢失持久化', (t) => {
  const dir = tempDir(t, 'replace');
  const first = createHistoryStore({ dir });
  first.append('s1', event(1, 'user/message', { id: 'u-1' }));
  const original = event(2, 'assistant/message', { message: { id: 'a-1', content: [{ type: 'text', text: '旧' }] } });
  first.append('s1', original);

  assert.equal(first.replace('s1', 2, event(2, 'assistant/message', {
    message: { id: 'a-1', content: [{ type: 'text', text: '新' }] },
  })), true);
  assert.equal(first.replace('s1', 99, event(99, 'assistant/message', {})), false);
  assert.equal(first.read('s1').events.length, 2);
  first.close();

  const second = createHistoryStore({ dir });
  assert.equal(second.read('s1').events[1].data.message.content[0].text, '新');
});
