'use strict';

// 2026-12-13：本机 Claude Code 会话只读发现的守卫。全部用假 home 与假 fs，
// 不碰真实用户目录；假 fs 记录每次调用，任何写操作都会留下痕迹。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createClaudeSessionHistory } = require('../src/claude-session-history.js');

const HOME = '/fake-home';
const CONFIG = '/fake-data/claude-session-history.json';
const PROJECTS = path.join(HOME, '.claude', 'projects');

function makeFs({ config = null, files = {}, failOpen = [] } = {}) {
  const store = new Map();
  if (config !== null) store.set(CONFIG, { text: config, mtimeMs: 1 });
  for (const [file, value] of Object.entries(files)) {
    const entry = typeof value === 'string' ? { text: value } : value;
    store.set(file, { text: String(entry.text ?? ''), mtimeMs: Number(entry.mtimeMs ?? 1000) });
  }
  const dirs = new Set([path.dirname(CONFIG), HOME, path.join(HOME, '.claude'), PROJECTS]);
  for (const file of store.keys()) {
    let dir = path.dirname(file);
    while (dir && dir !== path.dirname(dir)) {
      dirs.add(dir);
      dir = path.dirname(dir);
    }
  }
  const calls = [];
  const missing = (file) => Object.assign(new Error(`ENOENT ${file}`), { code: 'ENOENT' });
  const fs = {
    calls,
    readFileSync(file) {
      calls.push(['readFileSync', file]);
      if (!store.has(file)) throw missing(file);
      return store.get(file).text;
    },
    readdirSync(dir) {
      calls.push(['readdirSync', dir]);
      if (!dirs.has(dir)) throw missing(dir);
      const prefix = `${dir}${path.sep}`;
      const names = new Set();
      for (const file of store.keys()) {
        if (file.startsWith(prefix)) names.add(file.slice(prefix.length).split(path.sep)[0]);
      }
      return [...names];
    },
    statSync(file) {
      calls.push(['statSync', file]);
      if (store.has(file)) {
        const entry = store.get(file);
        return { size: Buffer.byteLength(entry.text), mtimeMs: entry.mtimeMs, isDirectory: () => false };
      }
      if (dirs.has(file)) return { size: 0, mtimeMs: 0, isDirectory: () => true };
      throw missing(file);
    },
    openSync(file) {
      calls.push(['openSync', file]);
      if (!store.has(file) || failOpen.includes(file)) throw missing(file);
      return { file };
    },
    readSync(fd, buffer, offset, length, position) {
      calls.push(['readSync', fd.file, position, length]);
      const bytes = Buffer.from(store.get(fd.file).text, 'utf8');
      const count = Math.min(length, Math.max(0, bytes.length - position));
      if (count > 0) bytes.copy(buffer, offset, position, position + count);
      return count;
    },
    closeSync(fd) { calls.push(['closeSync', fd.file]); },
    set(file, text, mtimeMs) { store.set(file, { text: String(text), mtimeMs }); },
  };
  for (const name of ['writeFileSync', 'appendFileSync', 'unlinkSync', 'renameSync',
    'mkdirSync', 'rmSync', 'copyFileSync', 'truncateSync']) {
    fs[name] = () => {
      calls.push([name]);
      throw new Error(`不应调用写操作 ${name}`);
    };
  }
  return { fs, calls };
}

function history(fs) {
  return createClaudeSessionHistory({ homeDir: HOME, configPath: CONFIG, fs });
}

test('默认开启：配置缺失、空对象或坏配置都只读元数据；显式 false 才不读用户目录', () => {
  const session = path.join(PROJECTS, 'p', 's.jsonl');
  for (const config of [null, '{}', 'not json']) {
    const { fs } = makeFs({ config, files: { [session]: '{"type":"user","message":{"role":"user","content":"标题"}}\n' } });
    assert.deepEqual(history(fs).list(), [{
      sessionId: 's', title: '标题', cwd: '', mtime: 1000, source: 'claude-code',
    }]);
  }
  const off = makeFs({ config: '{"enabled":false}', files: { [session]: '{"type":"user"}\n' } });
  assert.deepEqual(history(off.fs).list(), []);
  assert.deepEqual(off.calls.filter(([, file]) => typeof file === 'string' && file.startsWith(HOME)), []);
});

test('开启后只返回元数据：跳过 subagents、首条用户消息纯文本、按时间倒序', () => {
  const fileA = path.join(PROJECTS, 'p1', 'aaa.jsonl');
  const fileB = path.join(PROJECTS, 'p2', 'bbb.jsonl');
  const { fs } = makeFs({
    config: '{"enabled":true}',
    files: {
      [fileA]: {
        mtimeMs: 2000,
        text: [
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '开场' }] }, cwd: '/work/p1' }),
          JSON.stringify({
            type: 'user',
            message: { role: 'user', content: [{ type: 'tool_result', content: 'SECRET_TOOL_RESULT' }, { type: 'text', text: '第一条\n用户消息' }] },
            cwd: '/work/p1',
          }),
          JSON.stringify({ type: 'user', message: { role: 'user', content: '第二条用户消息' } }),
        ].join('\n') + '\n',
      },
      [path.join(PROJECTS, 'p1', 'subagents', 'sub.jsonl')]: {
        text: JSON.stringify({ type: 'user', message: { role: 'user', content: 'SUBAGENT_LEAK' } }) + '\n',
        mtimeMs: 9000,
      },
      [fileB]: {
        text: JSON.stringify({ type: 'user', message: { role: 'user', content: 'B 会话' }, cwd: '/work/p2' }) + '\n',
        mtimeMs: 3000,
      },
      [path.join(PROJECTS, 'p2', 'notes.txt')]: 'not a session',
    },
  });

  const list = history(fs).list();
  assert.deepEqual(list.map((item) => item.sessionId), ['bbb', 'aaa']);
  assert.deepEqual(list[0], { sessionId: 'bbb', title: 'B 会话', cwd: '/work/p2', mtime: 3000, source: 'claude-code' });
  assert.equal(list[1].title, '第一条 用户消息');
  assert.equal(list[1].cwd, '/work/p1');
  assert.equal(list[1].mtime, 2000);
  const wire = JSON.stringify(list);
  for (const leak of ['SECRET_TOOL_RESULT', 'SUBAGENT_LEAK', '第二条用户消息', '开场']) {
    assert.equal(wire.includes(leak), false, `${leak} 不应出现在元数据里`);
  }
});

test('标题截断，最多返回 200 条', () => {
  const files = {};
  for (let i = 0; i < 205; i += 1) {
    const id = `s${String(i).padStart(3, '0')}`;
    files[path.join(PROJECTS, 'p', `${id}.jsonl`)] = {
      text: JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(200) }, cwd: '/w' }) + '\n',
      mtimeMs: 1000 + i,
    };
  }
  const { fs } = makeFs({ config: '{"enabled":true}', files });
  const list = history(fs).list();
  assert.equal(list.length, 200);
  assert.equal(list[0].sessionId, 's204');
  assert.equal(list[0].title.length, 120);
  assert.ok(list.every((item) => item.mtime <= list[0].mtime));
});

test('按路径+size+mtime 缓存：未变不读，只增长则续读，改写则整份重读', () => {
  const file = path.join(PROJECTS, 'p', 'grow.jsonl');
  const first = JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: '开场' }] }, cwd: '/w',
  }) + '\n';
  const { fs, calls } = makeFs({ config: '{"enabled":true}', files: { [file]: { text: first, mtimeMs: 1000 } } });
  const instance = history(fs);
  assert.equal(instance.list()[0].title, '');

  calls.length = 0;
  assert.equal(instance.list()[0].title, '');
  assert.deepEqual(calls.filter(([name]) => name === 'openSync' || name === 'readSync'), []);

  const second = JSON.stringify({ type: 'user', message: { role: 'user', content: '续读到的标题' } }) + '\n';
  fs.set(file, first + second, 2000);
  calls.length = 0;
  assert.equal(instance.list()[0].title, '续读到的标题');
  const grown = calls.filter(([name, target]) => name === 'readSync' && target === file);
  assert.deepEqual(grown.map((call) => call.slice(2)), [[Buffer.byteLength(first), Buffer.byteLength(second)]]);

  const rewritten = JSON.stringify({ type: 'user', message: { role: 'user', content: '改写' } }) + '\n';
  fs.set(file, rewritten, 3000);
  calls.length = 0;
  assert.equal(instance.list()[0].title, '改写');
  assert.deepEqual(calls.filter(([name, target]) => name === 'readSync' && target === file)
    .map((call) => call.slice(2)), [[0, Buffer.byteLength(rewritten)]]);
});

test('坏行与坏文件只跳过自己，不让整个列表失败', () => {
  const good = path.join(PROJECTS, 'p', 'good.jsonl');
  const bad = path.join(PROJECTS, 'p', 'bad.jsonl');
  const unreadable = path.join(PROJECTS, 'p', 'unreadable.jsonl');
  const { fs } = makeFs({
    config: '{"enabled":true}',
    failOpen: [unreadable],
    files: {
      [good]: {
        text: ['garbage', JSON.stringify({ type: 'user', message: { content: '好的' } }), '{"type":'].join('\n') + '\n',
        mtimeMs: 1000,
      },
      [bad]: { text: 'not json at all\n', mtimeMs: 5000 },
      [unreadable]: { text: JSON.stringify({ type: 'user', message: { content: '读不到' } }) + '\n', mtimeMs: 6000 },
    },
  });
  const list = history(fs).list();
  assert.deepEqual(list.map((item) => item.sessionId), ['good']);
  assert.equal(list[0].title, '好的');
});

test('全程只读：不写、不删、不改名、不建目录', () => {
  const file = path.join(PROJECTS, 'p', 's.jsonl');
  const { fs, calls } = makeFs({
    config: '{"enabled":true}',
    files: { [file]: JSON.stringify({ type: 'user', message: { content: '早安' } }) + '\n' },
  });
  assert.equal(history(fs).list().length, 1);
  const writes = calls.filter(([name]) => /write|append|unlink|rename|mkdir|rm|copy|truncate/i.test(name));
  assert.deepEqual(writes, []);
});

test('大文件只读取开头一段，不把整份会话吞进内存', () => {
  const file = path.join(PROJECTS, 'p', 'big.jsonl');
  const head = `${JSON.stringify({ type: 'user', message: { role: 'user', content: '开头标题' }, cwd: '/w' })}\n`;
  const { fs, calls } = makeFs({
    config: '{"enabled":true}',
    files: { [file]: head + 'x'.repeat(300 * 1024) },
  });
  const list = history(fs).list();
  assert.equal(list[0].title, '开头标题');
  const ranges = calls.filter(([name, target]) => name === 'readSync' && target === file)
    .map((call) => call.slice(2));
  assert.deepEqual(ranges, [[0, 256 * 1024]]);
});
