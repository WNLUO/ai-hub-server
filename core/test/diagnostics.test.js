'use strict';

// 2026-12-13：诊断模块的定向测试。临时目录每次独立创建，t.after 只删本轮那一处；
// 另有一组注入的 fs 假体，用来证明只建设备自己这一层、不删任何文件。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redact, safeLogId, createDiagnostics, health } = require('../src/diagnostics.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-diagnostics-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function greenSnapshot() {
  return {
    mode: 'device',
    devices: [
      { id: 'd1', name: '我的手机', status: 'running', desired: 'running', error: '', startedAt: 1 },
    ],
    generation: { loaded: true, version: '0.5.182' },
    agent: { connected: true, agentId: 'agent-a' },
    lan: { port: 37811, hasAddress: true },
    pairing: { instanceId: 'i-1', paired: false, devices: [] },
  };
}

test('redact 隐藏 token、密钥、Authorization、Bearer、dshpair ticket 与长随机串', () => {
  assert.equal(redact('token=abc123'), 'token=[已隐藏]');
  assert.equal(redact('"secret":"s3cr3t"'), '"secret":"[已隐藏]"');
  assert.equal(redact('api_key: "k-98765"'), 'api_key: "[已隐藏]"');
  assert.equal(redact('Authorization: Bearer abc.def-123'), 'Authorization: [已隐藏]');
  assert.equal(redact('Bearer sk-live-1234567890'), 'Bearer [已隐藏]');

  const link = 'dshpair://v1?data=' + encodeURIComponent(JSON.stringify({ ticket: 'abc123', code: '654321' }));
  const maskedLink = redact(`扫描 ${link} 配对`);
  assert.match(maskedLink, /dshpair:\/\/v1\?data=\[已隐藏\]/);
  assert.doesNotMatch(maskedLink, /abc123|654321|%7B/);

  assert.equal(redact('abcdef0123456789'.repeat(4)), '[已隐藏]');
});

test('redact 不误伤普通中文与正常 URL，结果限长 2000', () => {
  const plain = '设备「我的手机」已连接：https://example.com/api/health?x=1';
  assert.equal(redact(plain), plain);
  assert.equal(redact('中文没有密钥，一切正常。'), '中文没有密钥，一切正常。');
  assert.equal(redact('中文'.repeat(1200)).length, 2000);
  assert.equal(redact(null), '');
});

test('safeLogId 稳定、纯十六进制，拒绝穿越与非法输入', () => {
  assert.match(safeLogId('我的手机'), /^[0-9a-f]{64}$/);
  assert.equal(safeLogId(' 我的手机 '), safeLogId('我的手机'));
  assert.notEqual(safeLogId('手机A'), safeLogId('手机B'));

  for (const bad of ['', '  ', null, undefined, 42, '../etc/passwd', 'a/b', 'a\\b', '..', 'a\nb', 'x'.repeat(201)]) {
    assert.equal(safeLogId(bad), null, `应当拒绝 ${String(bad)}`);
  }
});

test('日志按设备隔离、脱敏后单行追加、只建自己这一层且不删文件', (t) => {
  const slots = path.join(tempDir(t, 'isolate'), 'slots');
  fs.mkdirSync(slots);
  const calls = [];
  const fake = {
    mkdirSync(target, options) { calls.push(['mkdir', target, options]); },
    appendFileSync(target, text, encoding) { calls.push(['append', target, text, encoding]); },
    readFileSync(target, encoding) { calls.push(['read', target, encoding]); return 'a\nb\nc\n'; },
  };
  const diag = createDiagnostics({ slotsDir: slots, fs: fake, now: () => 1700000000000 });

  diag.writeLog('dev-1', '你好 token=abc123');
  assert.deepEqual(calls.filter((call) => call[0] === 'mkdir'), [
    ['mkdir', path.join(slots, safeLogId('dev-1')), undefined],
  ]);
  assert.deepEqual(calls.filter((call) => call[0] === 'unlink' || call[0] === 'rmSync'), []);
  const appended = calls.find((call) => call[0] === 'append');
  assert.match(appended[2], /^1700000000000\t你好 token=\[已隐藏\]\n$/);
  assert.deepEqual(diag.readLog('dev-1', { lines: 2 }), ['b', 'c']);
});

test('真实 fs 下两台设备各写各的文件，内容脱敏、换行压成一行', (t) => {
  const slots = path.join(tempDir(t, 'real'), 'slots');
  fs.mkdirSync(slots);
  const diag = createDiagnostics({ slotsDir: slots, now: () => 7 });

  diag.writeLog('手机A', '第一行 token=secretA');
  diag.writeLog('手机B', '第二行');
  diag.writeLog('手机A', '第三行\n第四行 Bearer abcdef');

  assert.equal(fs.readdirSync(slots).length, 2);
  const fileA = path.join(slots, safeLogId('手机A'), 'diagnostics.log');
  const fileB = path.join(slots, safeLogId('手机B'), 'diagnostics.log');
  const linesA = fs.readFileSync(fileA, 'utf8').split('\n').filter(Boolean);
  assert.equal(linesA.length, 2);
  assert.match(linesA[0], /^7\t第一行 token=\[已隐藏\]$/);
  assert.match(linesA[1], /^7\t第三行 第四行 Bearer \[已隐藏\]$/);
  assert.equal(fs.readFileSync(fileB, 'utf8'), '7\t第二行\n');
  assert.doesNotMatch(fs.readFileSync(fileA, 'utf8'), /secretA|abcdef/);
});

test('路径穿越被 writeLog 拒绝、readLog 返回空，不落任何越界目录', (t) => {
  const dir = tempDir(t, 'escape');
  const slots = path.join(dir, 'slots');
  fs.mkdirSync(slots);
  const diag = createDiagnostics({ slotsDir: slots });

  assert.throws(() => diag.writeLog('../etc/passwd', '不能写'), /deviceId/);
  assert.throws(() => diag.writeLog('a\\b', '不能写'), /deviceId/);
  assert.deepEqual(diag.readLog('../etc/passwd'), []);
  assert.deepEqual(fs.readdirSync(slots), []);
  assert.deepEqual(fs.readdirSync(dir), ['slots']);
});

test('readLog 只读末尾若干行，读不到返回空数组', (t) => {
  const slots = path.join(tempDir(t, 'tail'), 'slots');
  fs.mkdirSync(slots);
  const diag = createDiagnostics({ slotsDir: slots, now: () => 1 });
  for (let i = 1; i <= 5; i += 1) diag.writeLog('tail', `第${i}条`);

  const last = diag.readLog('tail', { lines: 2 });
  assert.deepEqual(last.map((line) => line.split('\t')[1]), ['第4条', '第5条']);
  assert.deepEqual(diag.readLog('never'), []);
});

test('health 全绿时给出通过结论，各服务都健康', () => {
  const result = health(greenSnapshot());
  assert.equal(result.ok, true);
  assert.equal(result.healthy, true);
  assert.equal(result.devices[0].healthy, true);
  assert.equal(result.devices[0].reason, undefined);
  for (const service of Object.values(result.services)) assert.equal(service.healthy, true);
  assert.match(result.summary, /全部检查通过/);
});

test('health 中某设备 Agent 断连给出中文原因，且不泄露凭据', () => {
  const snapshot = greenSnapshot();
  snapshot.devices[0] = {
    id: 'd1', name: '手机', status: 'failed', desired: 'running',
    error: 'Agent 断连 token=sk-abcdefghijk',
  };
  const result = health(snapshot);
  assert.equal(result.healthy, false);
  assert.equal(result.services.device.healthy, false);
  assert.equal(result.devices[0].healthy, false);
  assert.match(result.devices[0].reason, /Agent 断连/);
  assert.match(result.devices[0].reason, /\[已隐藏\]/);
  assert.doesNotMatch(result.summary, /sk-abcdefghijk/);
});

test('health 中适配层未装载、配对无地址各自给出具体原因', () => {
  const noGeneration = health({ ...greenSnapshot(), generation: { loaded: false, version: '' } });
  assert.equal(noGeneration.services.generation.healthy, false);
  assert.match(noGeneration.summary, /适配层未装载/);

  const noAddress = health({ ...greenSnapshot(), lan: { port: 0, hasAddress: false } });
  assert.equal(noAddress.healthy, false);
  assert.equal(noAddress.services.lan.healthy, false);
  assert.equal(noAddress.services.pairing.healthy, false);
  assert.match(noAddress.summary, /局域网无可用地址/);
});

test('health 在总控模式不因缺少全局 Agent、局域网与插件代而误报不健康', () => {
  const result = health({
    ...greenSnapshot(),
    mode: 'supervisor',
    agent: { connected: false, agentId: '' },
    lan: { port: 0, hasAddress: false },
    generation: { loaded: false, version: '' },
  });
  assert.equal(result.healthy, true);
  assert.equal(result.services.generation.healthy, true);
});
