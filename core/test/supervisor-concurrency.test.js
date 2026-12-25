'use strict';

// 2026-12-13：多设备并发与重启恢复的定向守卫。只注入 EventEmitter 假子进程与假端口探测，
// 不真起核心进程、不碰用户目录；退避等待一律注入可控 sleep。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createServer } = require('../src/server.js');
const { createDeviceSupervisor } = require('../src/device-supervisor.js');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-concurrency-'));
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
    child.pid = 5100 + records.length;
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

async function listeningServer(t, deps) {
  const server = createServer({ mode: 'supervisor', deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return server;
}

test('desired 随清单持久化：总控重启只自启 desired=running 的设备', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const firstRecords = [];
  const first = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(firstRecords), basePort: 39600,
    probePort: freePort, sleep: fastSleep,
  });
  const keep = (await first.add({ name: '保留机', agentId: 'a' })).device;
  const off = (await first.add({ name: '关停机', agentId: 'b' })).device;
  await first.start(keep.id);
  assert.equal(first.setEnabled(off.id, false).ok, true);

  const manifest = JSON.parse(fs.readFileSync(path.join(homeDir, 'devices.json'), 'utf8'));
  assert.deepEqual(manifest.devices.map((device) => [device.id, device.desired]), [
    [keep.id, 'running'], [off.id, 'stopped'],
  ]);

  const records = [];
  const reloaded = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39600,
    probePort: freePort, sleep: fastSleep,
  });
  assert.deepEqual(reloaded.list().devices.map((device) => [device.id, device.status, device.desired]), [
    [keep.id, 'stopped', 'running'], [off.id, 'stopped', 'stopped'],
  ]);

  const server = await listeningServer(t, { deviceSupervisor: reloaded });
  server.bootstrapSupervisor();
  await flush();
  await flush();
  assert.equal(records.length, 1);
  assert.equal(records[0].options.env.DSH_DESKTOP_PORT, String(keep.port));
  assert.equal(reloaded.status(keep.id), 'running');
  assert.equal(reloaded.status(off.id), 'stopped');

  server.shutdown();
  assert.equal(records[0].child.killCalls.length, 1);
});

test('setEnabled(true) 只落 desired，下一次总控重启才自启', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const first = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 39620,
    probePort: freePort, sleep: fastSleep,
  });
  const device = (await first.add({ name: '再开机', agentId: 'a' })).device;
  first.setEnabled(device.id, false);
  first.setEnabled(device.id, true);

  const records = [];
  const reloaded = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39620,
    probePort: freePort, sleep: fastSleep,
  });
  const server = await listeningServer(t, { deviceSupervisor: reloaded });
  server.bootstrapSupervisor();
  await flush();
  await flush();
  assert.equal(records.length, 1);
  assert.equal(records[0].options.env.DSH_DESKTOP_PORT, String(device.port));
  assert.equal(reloaded.status(device.id), 'running');
  server.shutdown();
});

test('多设备并发 start / stop 各自独立，端口与数据目录不串', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39640,
    probePort: freePort, sleep: fastSleep,
  });
  const a = (await supervisor.add({ name: '并发甲', agentId: 'a' })).device;
  const b = (await supervisor.add({ name: '并发乙', agentId: 'b' })).device;
  const c = (await supervisor.add({ name: '并发丙', agentId: 'c' })).device;

  const started = await Promise.all([a, b, c].map((device) => supervisor.start(device.id)));
  assert.deepEqual(started.map((result) => result.ok), [true, true, true]);
  assert.equal(records.length, 3);
  assert.deepEqual(records.map((record) => record.options.env.DSH_DESKTOP_PORT), [String(a.port), String(b.port), String(c.port)]);
  assert.deepEqual(records.map((record) => record.options.env.DSH_DESKTOP_HOME), [a, b, c].map((device) => path.join(homeDir, 'slots', device.id)));
  assert.equal(new Set(records.map((record) => record.child)).size, 3);

  const stopped = await Promise.all([a, b].map((device) => supervisor.stop(device.id)));
  assert.deepEqual(stopped.map((result) => result.ok), [true, true]);
  assert.deepEqual(records.slice(0, 2).map((record) => record.child.killCalls.length), [1, 1]);
  assert.equal(records[2].child.killCalls.length, 0);
  assert.deepEqual([a, b, c].map((device) => supervisor.status(device.id)), ['stopped', 'stopped', 'running']);
});

test('并发 add 不撞端口：异步探测逐台分配', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const probes = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn([]), basePort: 39710,
    probePort: () => new Promise((resolve) => probes.push(resolve)), sleep: fastSleep,
  });
  const pending = [
    supervisor.add({ name: '并发新增甲', agentId: 'a' }),
    supervisor.add({ name: '并发新增乙', agentId: 'b' }),
    supervisor.add({ name: '并发新增丙', agentId: 'c' }),
  ];
  for (let i = 0; i < 3; i += 1) {
    let waited = 0;
    while (probes.length <= i && waited < 100) { await flush(); waited += 1; }
    assert.ok(probes.length > i, `第 ${i + 1} 台设备的端口探测应发生`);
    probes[i](false);
  }
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((result) => result.ok), [true, true, true]);
  assert.deepEqual(results.map((result) => result.device.port), [39710, 39711, 39712]);
  assert.equal(supervisor.list().devices.length, 3);
});

test('同一设备并发 start 合流：只拉起一个子进程，两次调用都拿到 running', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  let deferred = false;
  const probes = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39660,
    probePort: (port) => {
      if (!deferred) return freePort(port);
      return new Promise((resolve) => probes.push(resolve));
    },
    sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '合流机', agentId: 'a' })).device;
  deferred = true;

  const first = supervisor.start(device.id);
  const second = supervisor.start(device.id);
  assert.equal(probes.length, 1, '并发 start 合流，只探测一次端口');
  probes.forEach((resolve) => resolve(false));
  const [one, two] = await Promise.all([first, second]);

  assert.equal(records.length, 1, '并发 start 只能拉起一个子进程');
  assert.equal(one.ok, true);
  assert.equal(two.ok, true);
  assert.equal(one.device.status, 'running');
  assert.equal(two.device.status, 'running');
  assert.equal(supervisor.status(device.id), 'running');
});

test('并发 start 后紧接 stop 不残留孤儿：后续 start 能重新拉起', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  let deferred = false;
  const probes = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39680,
    probePort: (port) => {
      if (!deferred) return freePort(port);
      return new Promise((resolve) => probes.push(resolve));
    },
    sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '抢停机场', agentId: 'a' })).device;
  deferred = true;

  const pending = supervisor.start(device.id);
  assert.equal(probes.length, 1);
  assert.equal(supervisor.stop(device.id).ok, true);
  probes[0](false);
  assert.equal((await pending).ok, false);
  assert.equal(records.length, 0, 'stop 已挡住进行中的启动，不得补 spawn');

  deferred = false;
  const again = await supervisor.start(device.id);
  assert.equal(again.ok, true);
  assert.equal(records.length, 1);
  assert.equal(supervisor.status(device.id), 'running');
});

test('停掉进行中启动后立即再 start，新启动不被旧代次的合流标记挡住', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  let deferred = false;
  const probes = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39690,
    probePort: (port) => {
      if (!deferred) return freePort(port);
      return new Promise((resolve) => probes.push(resolve));
    },
    sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '连停再开机', agentId: 'a' })).device;
  deferred = true;

  const stale = supervisor.start(device.id);
  assert.equal(probes.length, 1);
  supervisor.stop(device.id);
  const fresh = supervisor.start(device.id);
  assert.equal(probes.length, 2, 'stop 后新一轮 start 必须重新探测端口，不能复用旧启动');
  probes.forEach((resolve) => resolve(false));

  const [staleResult, freshResult] = await Promise.all([stale, fresh]);
  assert.equal(staleResult.ok, false);
  assert.equal(freshResult.ok, true);
  assert.equal(freshResult.device.status, 'running');
  assert.equal(records.length, 1);
  assert.equal(supervisor.status(device.id), 'running');
});

test('多设备并发 start：占口设备明确失败，其它设备照常 running', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  let busyPort = null;
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39700,
    probePort: async (port) => port === busyPort, sleep: fastSleep,
  });
  const blocked = (await supervisor.add({ name: '占口机', agentId: 'a' })).device;
  const healthy = (await supervisor.add({ name: '顺风机', agentId: 'b' })).device;
  assert.equal(blocked.port, 39700);
  assert.equal(healthy.port, 39701);
  busyPort = blocked.port;

  const results = await Promise.all([
    supervisor.start(blocked.id),
    supervisor.start(healthy.id),
  ]);
  assert.equal(results[0].ok, false);
  assert.match(results[0].error, /端口 39700 已被占用/);
  assert.equal(supervisor.status(blocked.id), 'failed');
  assert.equal(results[1].ok, true);
  assert.equal(supervisor.status(healthy.id), 'running');
  assert.equal(records.length, 1);
  assert.equal(records[0].options.env.DSH_DESKTOP_PORT, String(healthy.port));
});

test('start 阶段端口探测抛错按占用处理，不 spawn', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  let throwOnProbe = false;
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39720,
    probePort: () => { if (throwOnProbe) throw new Error('探测失败'); return false; },
    sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '探测错机', agentId: 'a' })).device;
  throwOnProbe = true;

  const started = await supervisor.start(device.id);
  assert.equal(started.ok, false);
  assert.match(started.error, /端口 .* 已被占用/);
  assert.equal(supervisor.status(device.id), 'failed');
  assert.equal(records.length, 0);
});

test('多设备退避互不影响：崩溃机到 maxAttempts 停手，旁边设备照常运行', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const sleeps = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39740,
    probePort: freePort,
    sleep: async (ms) => { sleeps.push(ms); },
    restartPolicy: { enabled: true, maxAttempts: 2, delaysMs: [1, 2] },
  });
  const crasher = (await supervisor.add({ name: '崩溃甲', agentId: 'a' })).device;
  const stable = (await supervisor.add({ name: '稳定乙', agentId: 'b' })).device;
  await Promise.all([supervisor.start(crasher.id), supervisor.start(stable.id)]);
  assert.equal(records.length, 2);

  const crashChildren = () => records.filter((record) => record.options.env.DSH_DESKTOP_PORT === String(crasher.port));
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    crashChildren().at(-1).child.emit('exit', 1);
    await flush();
    assert.equal(crashChildren().length, attempt + 1);
    assert.equal(supervisor.status(crasher.id), 'running');
  }
  crashChildren().at(-1).child.emit('exit', 1);
  await flush();
  assert.equal(crashChildren().length, 3);
  assert.equal(supervisor.status(crasher.id), 'failed');
  assert.match(supervisor.get(crasher.id).device.error, /已重试 2 次/);
  assert.deepEqual(sleeps, [1, 2]);
  assert.equal(supervisor.status(stable.id), 'running');
  assert.equal(records.filter((record) => record.options.env.DSH_DESKTOP_PORT === String(stable.port)).length, 1);
});

test('maxAttempts=0 时崩溃不再重试但保留 failed 错误', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const sleeps = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39760,
    probePort: freePort, sleep: async (ms) => { sleeps.push(ms); },
    restartPolicy: { enabled: true, maxAttempts: 0, delaysMs: [1] },
  });
  const device = (await supervisor.add({ name: '不重试机', agentId: 'a' })).device;
  await supervisor.start(device.id);
  records[0].child.emit('exit', 1);
  await flush();
  assert.equal(records.length, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(supervisor.status(device.id), 'failed');
  assert.match(supervisor.get(device.id).device.error, /退出码 1/);
});

test('多设备下 stop / remove / shutdown 都挡住待执行的退避重启', async (t) => {
  for (const action of ['stop', 'remove', 'shutdown']) {
    const { rootDir, homeDir } = setup(t);
    const records = [];
    const releases = [];
    const supervisor = createDeviceSupervisor({
      rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39780,
      probePort: freePort,
      sleep: () => new Promise((resolve) => releases.push(resolve)),
      restartPolicy: { enabled: true, maxAttempts: 3, delaysMs: [10] },
    });
    const victim = (await supervisor.add({ name: `退役${action}`, agentId: 'a' })).device;
    const neighbor = (await supervisor.add({ name: `邻居${action}`, agentId: 'b' })).device;
    await supervisor.start(victim.id);
    await supervisor.start(neighbor.id);
    records[0].child.emit('exit', 1);
    await flush();
    assert.equal(records.length, 2);
    assert.equal(releases.length, 1);

    if (action === 'stop') supervisor.stop(victim.id);
    if (action === 'remove') supervisor.remove(victim.id);
    if (action === 'shutdown') supervisor.shutdown();
    releases[0]();
    await flush();

    assert.equal(records.length, 2, `${action} 后不得复活`);
    if (action === 'shutdown') {
      assert.equal(records[0].child.killCalls.length, 0, '崩溃退场时子进程已自行退出');
      assert.equal(records[1].child.killCalls.length, 1, 'shutdown 必须回收还在跑的邻居');
      assert.equal(supervisor.status(victim.id), 'stopped');
      assert.equal(supervisor.status(neighbor.id), 'stopped');
    } else {
      assert.equal(records[0].child.killCalls.length, 0, '崩溃退场时子进程已自行退出');
      assert.equal(records[1].child.killCalls.length, 0, '手动停一台不能动另一台');
      assert.equal(supervisor.status(neighbor.id), 'running');
      if (action === 'stop') assert.equal(supervisor.status(victim.id), 'stopped');
      if (action === 'remove') assert.equal(supervisor.get(victim.id), null);
    }
  }
});

test('remove 后按同名再加回，slot 里凭据与历史原样保留', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39800,
    probePort: freePort, sleep: fastSleep,
  });
  const device = (await supervisor.add({ name: '留数据机', agentId: 'a' })).device;
  await supervisor.start(device.id);
  const slot = path.join(homeDir, 'slots', device.id);
  fs.writeFileSync(path.join(slot, 'credentials.json'), '{"token":"keep"}');
  fs.mkdirSync(path.join(slot, 'history'), { recursive: true });
  fs.writeFileSync(path.join(slot, 'history', 'sessions.json'), '[{"id":"s1"}]');

  assert.equal(supervisor.remove(device.id).ok, true);
  assert.equal(records[0].child.killCalls.length, 1);
  const again = (await supervisor.add({ name: '留数据机', agentId: 'a' })).device;
  assert.equal(again.id, device.id);
  assert.equal(again.status, 'stopped');
  assert.equal(again.desired, 'running');
  assert.equal(fs.readFileSync(path.join(slot, 'credentials.json'), 'utf8'), '{"token":"keep"}');
  assert.equal(fs.readFileSync(path.join(slot, 'history', 'sessions.json'), 'utf8'), '[{"id":"s1"}]');
});

test('server.shutdown 通过 supervisor.shutdown 回收全部子进程并挡住退避重启', async (t) => {
  const { rootDir, homeDir } = setup(t);
  const records = [];
  const releases = [];
  const supervisor = createDeviceSupervisor({
    rootDir, homeDir, spawn: fakeSpawn(records), basePort: 39820,
    probePort: freePort,
    sleep: () => new Promise((resolve) => releases.push(resolve)),
    restartPolicy: { enabled: true, maxAttempts: 3, delaysMs: [10] },
  });
  const a = (await supervisor.add({ name: '退出甲', agentId: 'a' })).device;
  const b = (await supervisor.add({ name: '退出乙', agentId: 'b' })).device;
  const c = (await supervisor.add({ name: '退出丙', agentId: 'c' })).device;
  await Promise.all([a, b, c].map((device) => supervisor.start(device.id)));
  records[0].child.emit('exit', 1);
  await flush();
  assert.equal(releases.length, 1);

  const server = await listeningServer(t, { deviceSupervisor: supervisor });
  server.shutdown();
  assert.equal(records[0].child.killCalls.length, 0, '崩溃退场时子进程已自行退出');
  assert.deepEqual(records.slice(1).map((record) => record.child.killCalls.length), [1, 1]);
  assert.deepEqual([a, b, c].map((device) => supervisor.status(device.id)), ['stopped', 'stopped', 'stopped']);

  releases[0]();
  await flush();
  await flush();
  assert.equal(records.length, 3, '总控退出后残留退避不得复活子进程');
});
