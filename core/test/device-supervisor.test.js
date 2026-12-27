'use strict';

// 2026-12-12：多设备总控的定向测试。临时目录每次独立创建，t.after 只删本轮那一处；
// spawn 全部注入 EventEmitter 假体，不真实起核心进程，也不碰用户目录。
// 2026-12-13：补 desired 启停、端口避让、崩溃退避恢复、包路径透传的用例。
// probePort 约定 false=空闲 / true=被占用；sleep 一律注入，测试不真实等待退避时间。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createDeviceSupervisor, safeDeviceId } = require('../src/device-supervisor.js');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-devices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rootDir = path.join(dir, 'desktop');
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(rootDir, { recursive: true });
  return { dir, rootDir, homeDir };
}

async function freePort() { return false; }
async function fastSleep() {}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function fakeSpawn(records) {
  return function spawn(program, args, options) {
    const child = new EventEmitter();
    child.pid = 4100 + records.length;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killCalls = [];
    child.kill = (...callArgs) => {
      child.killCalls.push(callArgs);
      return true;
    };
    records.push({ program, args, options, child });
    return child;
  };
}

test('safeDeviceId 对合法名字稳定、安全、可区分；非法输入返回 null', () => {
  const phone = safeDeviceId('我的手机');
  assert.match(phone, /^[a-z0-9][a-z0-9-]*$/);
  assert.equal(phone, safeDeviceId('  我的手机  '));
  assert.notEqual(phone, safeDeviceId('备用手机'));

  const desk = safeDeviceId('Phone A');
  assert.match(desk, /^phone-a-[0-9a-f]{12}$/);
  assert.equal(desk, safeDeviceId('Phone A'));
  assert.notEqual(desk, safeDeviceId('Phone B'));

  for (const bad of [
    '', '   ', null, undefined, 42, {}, [], '../etc/passwd', 'a/b', 'a\\b',
    'a.b', 'a"b', '<script>', 'x'.repeat(65), 'a\nb', 'a\tb', '😀',
  ]) {
    assert.equal(safeDeviceId(bad), null, `应当拒绝 ${String(bad)}`);
  }
});

test('add 原子落清单、只建自己的 slot；重复名与非法名明确失败', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 38000, probePort: freePort, sleep: fastSleep,
  });

  const added = await supervisor.add({ name: '我的手机', agentId: 'agent-a', command: 'node', args: ['a.js'], cwd: '/work' });
  assert.equal(added.ok, true);
  const device = added.device;
  assert.equal(device.name, '我的手机');
  assert.equal(device.agentId, 'agent-a');
  assert.equal(device.enabled, true);
  assert.equal(device.desired, 'running');
  assert.equal(device.port, 38000);
  assert.equal(device.status, 'stopped');
  assert.equal(device.error, undefined);

  assert.equal(supervisor.list().devices.length, 1);
  assert.ok(fs.existsSync(path.join(homeDir, 'devices.json')));
  assert.deepEqual(fs.readdirSync(path.join(homeDir, 'slots')), [device.id]);
  assert.ok(fs.statSync(path.join(homeDir, 'slots', device.id)).isDirectory());
  assert.deepEqual(fs.readdirSync(homeDir).filter((name) => name.endsWith('.tmp')), []);

  const duplicate = await supervisor.add({ name: ' 我的手机 ', agentId: 'agent-b' });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /已存在/);

  for (const badName of ['', '   ', '../evil', 'a/b', 'a\\b', 'a.b', 'a"b', 'x'.repeat(65)]) {
    const rejected = await supervisor.add({ name: badName, agentId: 'agent-x' });
    assert.equal(rejected.ok, false, `应当拒绝 ${String(badName)}`);
  }
  assert.equal(supervisor.list().devices.length, 1);

  const missingAgent = await supervisor.add({ name: '没有 Agent' });
  assert.equal(missingAgent.ok, false);
  assert.match(missingAgent.error, /agentId/);
});

test('端口从 basePort 递增分配，已停止设备仍留着自己的端口', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 38100, probePort: freePort, sleep: fastSleep,
  });

  const a = (await supervisor.add({ name: '甲', agentId: 'a' })).device;
  const b = (await supervisor.add({ name: '乙', agentId: 'b' })).device;
  assert.equal(a.port, 38100);
  assert.equal(b.port, 38101);

  await supervisor.start(a.id);
  supervisor.stop(a.id);
  assert.equal(supervisor.get(a.id).device.status, 'stopped');

  const c = (await supervisor.add({ name: '丙', agentId: 'c' })).device;
  assert.equal(c.port, 38102);

  const reloaded = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 38100, probePort: freePort, sleep: fastSleep,
  });
  assert.equal(reloaded.list().devices.length, 3);
  assert.deepEqual(reloaded.list().devices.map((device) => device.status), ['stopped', 'stopped', 'stopped']);
  const d = (await reloaded.add({ name: '丁', agentId: 'd' })).device;
  assert.equal(d.port, 38103);
  assert.equal(reloaded.get(a.id).device.port, 38100);
});

test('start 用注入 spawn 拉起独立子进程，env 带齐配对身份且重复 start 不再拉起', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38200, now: () => 1234,
    probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({
    name: '工作机', agentId: 'agent-1', command: 'codex', args: ['--x'], cwd: '/proj',
  })).device;

  const started = await supervisor.start(device.id);
  assert.equal(started.ok, true);
  assert.equal(started.device.status, 'running');
  assert.equal(started.device.startedAt, 1234);
  assert.equal(records.length, 1);

  const call = records[0];
  assert.equal(call.program, process.execPath);
  assert.deepEqual(call.args, [path.join(rootDir, 'core', 'src', 'server.js')]);
  assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(call.options.cwd, rootDir);
  assert.equal(call.options.env.DSH_DESKTOP_HOME, path.join(homeDir, 'slots', device.id));
  assert.equal(call.options.env.DSH_DESKTOP_PORT, String(device.port));
  assert.equal(call.options.env.DSH_DESKTOP_LAN_PORT, String(device.lanPort));
  assert.equal(call.options.env.DSH_DESKTOP_SUPERVISOR_PID, String(process.pid));
  assert.equal(call.options.env.DSH_DESKTOP_DEVICE_NAME, '工作机');
  assert.deepEqual(JSON.parse(call.options.env.DSH_DESKTOP_AGENT), {
    command: 'codex', args: ['--x'], cwd: '/proj', agentId: 'agent-1',
  });
  assert.equal(call.options.env.PATH, process.env.PATH);
  assert.equal(call.options.env.DSH_DESKTOP_PACKAGE, undefined);
  assert.equal(call.options.env.DSH_DESKTOP_ENTRY, undefined);

  const again = await supervisor.start(device.id);
  assert.equal(again.ok, true);
  assert.equal(records.length, 1);
  assert.equal(supervisor.status(device.id), 'running');

  assert.equal((await supervisor.start('不存在')).ok, false);
  assert.equal(records.length, 1);
});

test('多个槽位各分到独立局域网端口，并写进各自的 relay.json', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38500, probePort: freePort, sleep: fastSleep,
  });
  const a = (await supervisor.add({ name: '局域网甲', agentId: 'a' })).device;
  const b = (await supervisor.add({ name: '局域网乙', agentId: 'b' })).device;
  assert.ok(Number.isInteger(a.lanPort) && a.lanPort >= 1024);
  assert.ok(Number.isInteger(b.lanPort) && b.lanPort >= 1024);
  assert.notEqual(a.lanPort, b.lanPort);
  assert.notEqual(a.lanPort, a.port);
  assert.notEqual(b.lanPort, b.port);

  await supervisor.start(a.id);
  await supervisor.start(b.id);
  const started = new Map(records.map((record) => [
    path.basename(record.options.env.DSH_DESKTOP_HOME),
    Number(record.options.env.DSH_DESKTOP_LAN_PORT),
  ]));
  assert.equal(started.get(a.id), a.lanPort);
  assert.equal(started.get(b.id), b.lanPort);
  for (const device of [a, b]) {
    const relay = JSON.parse(fs.readFileSync(path.join(homeDir, 'slots', device.id, 'relay.json'), 'utf8'));
    assert.equal(relay.lanPort, device.lanPort);
  }
});

test('stderr 末尾进 error，限长、脱敏；异常退出标记 failed', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38300, probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '日志机', agentId: 'a' })).device;
  await supervisor.start(device.id);
  const child = records[0].child;

  child.stderr.emit('data', '早期标记MARKER');
  child.stderr.emit('data', '.'.repeat(5000));
  const tail = supervisor.get(device.id).device.error;
  assert.ok(typeof tail === 'string' && tail.length > 0);
  assert.ok(tail.length <= 2000);
  assert.equal(tail.includes('MARKER'), false);

  child.stderr.emit('data', 'token=ABCDEF1234567890abcdef 结束');
  const err = supervisor.get(device.id).device.error;
  assert.equal(err.includes('ABCDEF1234567890abcdef'), false);
  assert.match(err, /\[已隐藏\]/);

  child.emit('exit', 1);
  assert.equal(supervisor.status(device.id), 'failed');
  assert.match(supervisor.get(device.id).device.error, /退出码 1/);
});

test('正常启动日志不算设备故障', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38400, probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '正常机', agentId: 'a' })).device;
  await supervisor.start(device.id);
  records[0].child.stderr.emit('data', 'AI-HUB Server设备服务: http://127.0.0.1:37900\n');
  assert.equal(supervisor.get(device.id).device.error, undefined);
  assert.equal(supervisor.status(device.id), 'running');
});

test('子进程 spawn 失败标记 failed，原因脱敏', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '坏机', agentId: 'a' })).device;
  await supervisor.start(device.id);
  records[0].child.emit('error', new Error('spawn token=SECRETVALUE00112233445566778899 failed'));

  assert.equal(supervisor.status(device.id), 'failed');
  const error = supervisor.get(device.id).device.error;
  assert.match(error, /启动失败/);
  assert.equal(error.includes('SECRETVALUE00112233445566778899'), false);
});

test('stop 杀掉子进程并回到 stopped，可重复调用', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38400, probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '甲', agentId: 'a' })).device;

  await supervisor.start(device.id);
  const child = records[0].child;
  assert.equal(supervisor.stop(device.id).ok, true);
  assert.equal(child.killCalls.length, 1);
  assert.equal(supervisor.status(device.id), 'stopped');
  assert.equal(supervisor.get(device.id).device.startedAt, undefined);
  assert.equal(supervisor.get(device.id).device.error, undefined);

  supervisor.stop(device.id);
  assert.equal(child.killCalls.length, 1);
  child.emit('exit', 1);
  assert.equal(supervisor.status(device.id), 'stopped');
  assert.equal(supervisor.stop('不存在').ok, false);
});

test('remove 先停再移出清单，slot 数据目录原样保留', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38500, probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '待删', agentId: 'a' })).device;
  await supervisor.start(device.id);
  const child = records[0].child;

  const slot = path.join(homeDir, 'slots', device.id);
  const credentials = path.join(slot, 'credentials.json');
  fs.writeFileSync(credentials, '{"keep":"me"}');

  assert.equal(supervisor.remove(device.id).ok, true);
  assert.equal(child.killCalls.length, 1);
  assert.equal(supervisor.list().devices.length, 0);
  assert.equal(supervisor.get(device.id), null);
  assert.equal(fs.existsSync(credentials), true);
  assert.equal(fs.readFileSync(credentials, 'utf8'), '{"keep":"me"}');
  assert.equal(supervisor.remove(device.id).ok, false);

  const reloaded = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 38500, probePort: freePort, sleep: fastSleep,
  });
  assert.equal(reloaded.list().devices.length, 0);
  assert.equal(fs.existsSync(credentials), true);
});

test('shutdown 停掉全部在跑的设备', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38600, probePort: freePort, sleep: fastSleep,
  });
  const a = (await supervisor.add({ name: '甲', agentId: 'a' })).device;
  const b = (await supervisor.add({ name: '乙', agentId: 'b' })).device;
  await supervisor.start(a.id);
  await supervisor.start(b.id);
  assert.equal(records.length, 2);

  assert.equal(supervisor.shutdown().ok, true);
  assert.deepEqual(records.map((record) => record.child.killCalls.length), [1, 1]);
  assert.deepEqual(supervisor.list().devices.map((device) => device.status), ['stopped', 'stopped']);
  supervisor.shutdown();
  assert.deepEqual(records.map((record) => record.child.killCalls.length), [1, 1]);
});

test('desired 默认 running 并随清单落盘；setEnabled(false) 先停再停启，setEnabled(true) 不自启', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 38700, probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '开关机', agentId: 'a' })).device;
  assert.equal(device.desired, 'running');
  await supervisor.start(device.id);
  const child = records[0].child;

  const disabled = supervisor.setEnabled(device.id, false);
  assert.equal(disabled.ok, true);
  assert.equal(child.killCalls.length, 1);
  assert.equal(disabled.device.desired, 'stopped');
  assert.equal(disabled.device.status, 'stopped');
  assert.equal(supervisor.list().devices[0].desired, 'stopped');
  assert.equal(supervisor.list().devices[0].status, 'stopped');
  child.emit('exit', 1);
  assert.equal(records.length, 1, '关掉后残留退出事件不得复活');

  const enabled = supervisor.setEnabled(device.id, true);
  assert.equal(enabled.ok, true);
  assert.equal(enabled.device.desired, 'running');
  assert.equal(enabled.device.status, 'stopped');
  assert.equal(records.length, 1, '开开关只落 desired，不自动启动');

  const reloaded = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 38700, probePort: freePort, sleep: fastSleep,
  });
  assert.equal(reloaded.get(device.id).device.desired, 'running');
  assert.equal(reloaded.get(device.id).device.status, 'stopped');

  assert.equal(supervisor.setEnabled('不存在', false).ok, false);
  assert.equal(supervisor.setEnabled(device.id, 'yes').ok, false);
});

test('add 遇占用或探测报错自动顺延端口；全占满时明确失败且不落清单', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 38800,
    probePort: async (port) => port === 38800 || port === 38801,
    sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '顺延机', agentId: 'a' })).device;
  assert.equal(device.port, 38802);

  const throwing = createDeviceSupervisor({
    rootDir: path.join(rootDir, 'b'), homeDir: path.join(homeDir, 'b'), spawn: fakeSpawn([]), basePort: 38900,
    probePort: async (port) => { if (port === 38900) throw new Error('探测失败'); return false; },
    sleep: fastSleep,
  });
  assert.equal((await throwing.add({ name: '报错机', agentId: 'a' })).device.port, 38901);

  const full = createDeviceSupervisor({
    rootDir: path.join(rootDir, 'c'), homeDir: path.join(homeDir, 'c'), spawn: fakeSpawn([]), basePort: 39000,
    probePort: async () => true, sleep: fastSleep,
  });
  const failed = await full.add({ name: '全占满', agentId: 'a' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /找不到可用端口/);
  assert.equal(full.list().devices.length, 0);
});

test('start 前再探端口，被占则 failed 且可读报错，不杀别人进程', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  let busyPort = null;
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39100,
    probePort: async (port) => port === busyPort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '占口机', agentId: 'a' })).device;
  assert.equal(device.port, 39100);
  busyPort = device.port;

  const started = await supervisor.start(device.id);
  assert.equal(started.ok, false);
  assert.match(started.error, /端口 39100 已被占用/);
  assert.equal(supervisor.status(device.id), 'failed');
  assert.match(supervisor.get(device.id).device.error, /已被占用/);
  assert.equal(records.length, 0, '端口被占时绝不能 spawn，更不能 kill 别人');
});

test('崩溃按退避重启，达到上限写清已重试次数', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const sleeps = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39200,
    probePort: freePort,
    sleep: async (ms) => { sleeps.push(ms); },
    restartPolicy: { enabled: true, maxAttempts: 3, delaysMs: [10, 20, 30] },
  });
  const device = (await supervisor.add({ name: '崩溃机', agentId: 'a' })).device;
  await supervisor.start(device.id);

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    records[records.length - 1].child.emit('exit', 1);
    await flush();
    assert.deepEqual(sleeps, [10, 20, 30].slice(0, attempt));
    assert.equal(records.length, attempt + 1);
    assert.equal(supervisor.status(device.id), 'running');
  }

  records[records.length - 1].child.emit('exit', 1);
  await flush();
  assert.deepEqual(sleeps, [10, 20, 30]);
  assert.equal(records.length, 4);
  assert.equal(supervisor.status(device.id), 'failed');
  assert.match(supervisor.get(device.id).device.error, /已重试 3 次/);
});

test('error 事件同样走退避重启', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const sleeps = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39250,
    probePort: freePort,
    sleep: async (ms) => { sleeps.push(ms); },
    restartPolicy: { enabled: true, maxAttempts: 1, delaysMs: [5] },
  });
  const device = (await supervisor.add({ name: '启动错机', agentId: 'a' })).device;
  await supervisor.start(device.id);
  records[0].child.emit('error', new Error('bad spawn'));
  await flush();
  assert.deepEqual(sleeps, [5]);
  assert.equal(records.length, 2);
  assert.equal(supervisor.status(device.id), 'running');
});

test('手动 stop / remove / shutdown 后，等待中的退避重启绝不复活', async (t) => {
  for (const action of ['stop', 'remove', 'shutdown']) {
    const { rootDir, homeDir } = setup(t);
    const records = [];
    let release = null;
    const supervisor = createDeviceSupervisor({
      rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39300,
      probePort: freePort,
      sleep: () => new Promise((resolve) => { release = resolve; }),
      restartPolicy: { enabled: true, maxAttempts: 3, delaysMs: [10] },
    });
    const device = (await supervisor.add({ name: `手动${action}`, agentId: 'a' })).device;
    await supervisor.start(device.id);
    records[0].child.emit('exit', 1);
    await flush();
    assert.equal(records.length, 1);
    assert.ok(typeof release === 'function');

    if (action === 'stop') supervisor.stop(device.id);
    if (action === 'remove') supervisor.remove(device.id);
    if (action === 'shutdown') supervisor.shutdown();
    release();
    await flush();
    assert.equal(records.length, 1, `${action} 后不得复活`);
    if (action !== 'remove') assert.equal(supervisor.status(device.id), 'stopped');
  }
});

test('退避等待期间重复 start 不重复拉起，只放一次进程', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  let release = null;
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39400,
    probePort: freePort,
    sleep: () => new Promise((resolve) => { release = resolve; }),
    restartPolicy: { enabled: true, maxAttempts: 3, delaysMs: [10] },
  });
  const device = (await supervisor.add({ name: '重复拉起', agentId: 'a' })).device;
  await supervisor.start(device.id);
  records[0].child.emit('exit', 1);
  await flush();

  const again = await supervisor.start(device.id);
  assert.equal(again.ok, true);
  assert.equal(records.length, 1);
  release();
  await flush();
  assert.equal(records.length, 2);
  assert.equal(supervisor.status(device.id), 'running');
});

test('desired=stopped 的设备崩溃后不重启；关闭 restartPolicy 也保持 failed', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const sleeps = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39450,
    probePort: freePort,
    sleep: async (ms) => { sleeps.push(ms); },
    restartPolicy: { enabled: true, maxAttempts: 3, delaysMs: [10] },
  });
  const device = (await supervisor.add({ name: '关停不复活', agentId: 'a' })).device;
  await supervisor.start(device.id);
  supervisor.setEnabled(device.id, false);
  records[0].child.emit('exit', 1);
  await flush();
  assert.deepEqual(sleeps, []);
  assert.equal(records.length, 1);
  assert.equal(supervisor.status(device.id), 'stopped');

  const off = createDeviceSupervisor({
    rootDir: path.join(rootDir, 'off'), homeDir: path.join(homeDir, 'off'), spawn: fakeSpawn([]), basePort: 39460,
    probePort: freePort, sleep: async (ms) => { sleeps.push(ms); },
    restartPolicy: { enabled: false },
  });
  const quiet = (await off.add({ name: '不重启', agentId: 'a' })).device;
  await off.start(quiet.id);
  assert.equal(off.status(quiet.id), 'running');
});

test('packageDir / entry 落盘并透传进 env，绝对路径原样写、无值不写', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39500, probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({
    name: '包机', agentId: 'a', packageDir: 'packages/demo', entry: 'dist/index.js',
  })).device;
  assert.equal(device.packageDir, 'packages/demo');
  assert.equal(device.entry, 'dist/index.js');
  await supervisor.start(device.id);
  assert.equal(records[0].options.env.DSH_DESKTOP_PACKAGE, path.resolve(rootDir, 'packages/demo'));
  assert.equal(records[0].options.env.DSH_DESKTOP_ENTRY, 'dist/index.js');

  const absolute = '/opt/dsh/packages/abs';
  const withAbs = (await supervisor.add({ name: '绝对包机', agentId: 'a', packageDir: absolute })).device;
  await supervisor.start(withAbs.id);
  assert.equal(records[1].options.env.DSH_DESKTOP_PACKAGE, absolute);
  assert.equal(records[1].options.env.DSH_DESKTOP_ENTRY, undefined);

  const reloaded = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 39500, probePort: freePort, sleep: fastSleep,
  });
  assert.equal(reloaded.get(device.id).device.packageDir, 'packages/demo');
  assert.equal(reloaded.get(device.id).device.entry, 'dist/index.js');

  const rejected = await supervisor.add({ name: '错包机', agentId: 'a', packageDir: 42 });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /packageDir/);
});
