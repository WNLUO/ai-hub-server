'use strict';

// 2026-12-27：上次选的 Agent 落盘。设备模式重启后靠它自动连回来，手机才不会一开就报连不上。
// 守卫点：能读回写入的 id；坏文件/空 id 一律按「没选过」处理，不能因此起错 Agent。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentChoice, FILE_NAME } = require('../src/agent-choice.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-choice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('记住上次选的 Agent 并读回来', (t) => {
  const dir = tempDir(t);
  const choice = createAgentChoice({ dataDir: dir });
  assert.equal(choice.read(), '');
  assert.equal(choice.remember('codex-desktop'), 'codex-desktop');
  assert.equal(choice.read(), 'codex-desktop');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8'));
  assert.equal(saved.id, 'codex-desktop');
  assert.equal(typeof saved.at, 'number');
});

test('空 id 不写盘，坏文件按没选过处理', (t) => {
  const dir = tempDir(t);
  const choice = createAgentChoice({ dataDir: dir });
  assert.equal(choice.remember('   '), '');
  assert.equal(fs.existsSync(path.join(dir, FILE_NAME)), false);
  fs.writeFileSync(path.join(dir, FILE_NAME), '{ 不是 json', 'utf8');
  assert.equal(choice.read(), '');
  fs.writeFileSync(path.join(dir, FILE_NAME), JSON.stringify({ id: 42 }), 'utf8');
  assert.equal(choice.read(), '');
});
