'use strict';

// 2026-12-13：本机定时任务宿主服务守卫。目录写在临时目录；执行器的时钟与定时器全用
// 注入假体驱动，只测到点投递、幂等与越界拒绝，不起 Agent、不碰 shell 与设备。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDesktopScheduleService } = require('../src/host-services/desktop-schedule-service.js');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-schedule-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, configPath: path.join(dir, 'schedule.json') };
}

function create(service, extra = {}) {
  return service.create({
    title: '每天提醒',
    prompt: '读一下今天的待办',
    timing: { kind: 'daily', time: '09:00', time_zone: 'Asia/Shanghai' },
    target: { kind: 'session', sessionId: 's1' },
    ...extra,
  });
}

const START = Date.parse('2026-12-13T10:00:00Z');

function executor(t, extra = {}) {
  const base = setup(t);
  let clock = START;
  const prompts = [];
  const sessions = [];
  const service = createDesktopScheduleService({
    configPath: base.configPath,
    now: () => clock,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    prompt: async (sessionId, text) => { prompts.push([sessionId, text]); },
    newSession: async (spec) => { sessions.push(spec); return { sessionId: `new-${sessions.length}` }; },
    roots: () => ['/work/root'],
    ...extra,
  });
  return { ...base, service, prompts, sessions, advance: (ms) => { clock += ms; } };
}

test('空目录：catalog/list 为空，view 回 not_found；没有注入路径直接拒绝', (t) => {
  const { configPath } = setup(t);
  const service = createDesktopScheduleService({ configPath });
  assert.deepEqual(service.catalog(), []);
  assert.deepEqual(service.list({ sessionId: 's1' }), []);
  assert.deepEqual(service.view({ id: 'none' }), { code: 'schedule_not_found' });
  assert.throws(() => createDesktopScheduleService({}), (error) => error.code === 'schedule/input-invalid');
});

test('create 落盘一条合法任务，catalog/view/list 都按会话归属读回', (t) => {
  const { configPath } = setup(t);
  const service = createDesktopScheduleService({ configPath });
  const record = create(service);

  assert.equal(record.kind, 'daily');
  assert.equal(record.status, 'active');
  assert.equal(record.time, '09:00');
  assert.equal(record.timeZone, 'Asia/Shanghai');
  assert.deepEqual(record.target, { kind: 'session', sessionId: 's1' });
  assert.deepEqual(record.involvedSessionIds, ['s1']);
  assert.ok(record.updatedAt);

  assert.equal(service.catalog().length, 1);
  assert.deepEqual(service.view({ id: record.id }), record);
  assert.deepEqual(service.list({ sessionId: 's1' }).map((item) => item.id), [record.id]);
  assert.deepEqual(service.list({ sessionId: 'other' }), []);

  const reopened = createDesktopScheduleService({ configPath });
  assert.deepEqual(reopened.catalog(), [record], '新实例从磁盘读到同一份');
});

test('edit update 只认白名单 patch，CAS 冲突时不覆盖', (t) => {
  const { configPath } = setup(t);
  const service = createDesktopScheduleService({ configPath });
  const record = create(service);

  const conflict = service.edit({ id: record.id, action: 'update', patch: { title: '改了' }, expectedUpdatedAt: 'stale' });
  assert.equal(conflict.code, 'schedule_conflict');
  assert.equal(service.view({ id: record.id }).title, '每天提醒');

  const updated = service.edit({
    id: record.id,
    action: 'update',
    patch: { title: '改标题', active: false, timing: { kind: 'after', after_seconds: 30 } },
    expectedUpdatedAt: record.updatedAt,
  });
  assert.equal(updated.title, '改标题');
  assert.equal(updated.status, 'paused');
  assert.equal(updated.kind, 'after');
  assert.equal(updated.afterSeconds, 30);
  assert.equal(updated.time, undefined, '换 timing 后旧字段不能残留');
  assert.notEqual(updated.updatedAt, record.updatedAt);
  const again = service.edit({ id: record.id, action: 'update', patch: { title: '再改一次' } });
  assert.ok(again.updatedAt > updated.updatedAt, '每次编辑都必须推进 CAS 基线，哪怕发生在同一毫秒');
  assert.equal(service.view({ id: record.id }).title, '再改一次');
});

test('pause/resume 共用 edit 的 active 开关，delete 走同一张表', (t) => {
  const { configPath } = setup(t);
  const service = createDesktopScheduleService({ configPath });
  const first = create(service);
  const second = create(service, { title: '第二条', target: { kind: 'session', sessionId: 's2' } });

  assert.equal(service.edit({ id: first.id, action: 'update', patch: { active: false } }).status, 'paused');
  assert.equal(service.view({ id: first.id }).status, 'paused');
  assert.equal(service.edit({ id: first.id, action: 'update', patch: { active: true } }).status, 'active');

  assert.deepEqual(service.edit({ id: second.id, action: 'delete' }), { id: second.id, deleted: true });
  assert.deepEqual(service.view({ id: second.id }), { code: 'schedule_not_found' });
  assert.deepEqual(service.edit({ id: second.id, action: 'delete' }), { code: 'schedule_not_found', id: second.id });
  assert.deepEqual(service.delete({ sessionId: 's1', id: first.id }), { id: first.id, deleted: true });
  assert.deepEqual(service.catalog(), []);
});

test('时间规则与目标非法时拒绝，不落一条跑不起来的任务', (t) => {
  const { configPath } = setup(t);
  const service = createDesktopScheduleService({ configPath });
  const bad = [
    { timing: { kind: 'cron', expression: '* * * * *' } },
    { timing: { kind: 'after', after_seconds: -1 } },
    { timing: { kind: 'daily', time: '09:00' } },
    { target: { kind: 'mystery' } },
    { target: { kind: 'session' } },
  ];
  for (const extra of bad) {
    assert.throws(() => create(service, extra), (error) => error.code === 'schedule/input-invalid');
  }
  assert.deepEqual(service.catalog(), []);
  // 需求变更：本机执行器已经落地，run/history 现在是真投递与真历史；旧断言「不存在」
  // 描述的是上一版需求，改的是断言而不是放宽实现，remoteHistory 等其余服务仍保持拒绝。
  assert.equal(typeof service.run, 'function');
  assert.equal(typeof service.history, 'function');
  assert.ok(!('remoteHistory' in service));
});

test('无会话目标默认 new_once，不凭空认领某个会话', (t) => {
  const { configPath } = setup(t);
  const service = createDesktopScheduleService({ configPath });
  const record = create(service, { target: undefined });
  assert.deepEqual(record.target, { kind: 'new_once' });
  assert.deepEqual(service.list({ sessionId: 's1' }), []);
  assert.deepEqual(service.catalog().map((item) => item.id), [record.id]);
});

test('到期只调用注入的 prompt 一次，并写 lastFiredAt 与真实历史', async (t) => {
  const { service, prompts, advance } = executor(t);
  const record = create(service, {
    title: '到期提醒',
    prompt: '看看待办',
    timing: { kind: 'after', after_seconds: 30 },
  });
  advance(31_000);
  const fired = await service.tick();

  assert.equal(fired.length, 1);
  assert.deepEqual(prompts, [['s1', '看看待办']]);
  const after = service.view({ id: record.id });
  assert.equal(after.fired, true);
  assert.ok(after.lastFiredAt);
  const history = service.history({ id: record.id });
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].targetSessionId, 's1');
  assert.equal(history.records[0].scheduledAt, new Date(START + 31_000).toISOString());
});

test('after 与 at 都只触发一次，重复 tick 不重复投递', async (t) => {
  const { service, prompts, advance } = executor(t);
  const after = create(service, { timing: { kind: 'after', after_seconds: 10 } });
  const at = create(service, { timing: { kind: 'at', at: new Date(START + 20_000).toISOString() } });
  advance(21_000);

  await service.tick();
  await service.tick();
  assert.equal(prompts.length, 2);
  assert.equal(service.history({ id: after.id }).records.length, 1);
  assert.equal(service.history({ id: at.id }).records.length, 1);
});

test('every 按间隔重复触发，每轮各留一条记录', async (t) => {
  const { service, prompts, advance } = executor(t);
  const record = create(service, { timing: { kind: 'every', every_seconds: 10 } });
  advance(11_000);
  await service.tick();
  advance(10_000);
  await service.tick();
  advance(5_000);
  await service.tick();

  assert.equal(prompts.length, 2);
  assert.equal(service.history({ id: record.id }).records.length, 2);
  assert.equal(service.view({ id: record.id }).lastFiredAt, new Date(START + 21_000).toISOString());
});

test('new_once 经注入 newSession 建会话；cwd 越界则跳过并记原因', async (t) => {
  const { service, prompts, sessions, advance } = executor(t);
  const inside = create(service, {
    title: '登记根内',
    timing: { kind: 'after', after_seconds: 5 },
    target: { kind: 'new_once', create: { cwd: '/work/root/sub' } },
  });
  const outside = create(service, {
    title: '登记根外',
    timing: { kind: 'after', after_seconds: 5 },
    target: { kind: 'new_once', create: { cwd: '/etc' } },
  });
  advance(6_000);
  await service.tick();

  assert.deepEqual(sessions, [{ cwd: '/work/root/sub' }]);
  assert.deepEqual(prompts, [['new-1', '读一下今天的待办']]);
  assert.equal(service.history({ id: outside.id }).records[0].reason, 'cwd-outside-workspace');
  assert.equal(service.history({ id: inside.id }).records[0].targetSessionId, 'new-1');
});

test('没有注入 prompt 时到点也不触发，不写历史也不报错', async (t) => {
  const { configPath } = setup(t);
  let clock = START;
  const service = createDesktopScheduleService({
    configPath, now: () => clock, prompt: null,
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  const record = create(service, { timing: { kind: 'after', after_seconds: 1 } });
  clock += 5_000;

  assert.deepEqual(await service.tick(), []);
  assert.equal(service.history({ id: record.id }).records.length, 0);
  assert.equal(service.view({ id: record.id }).fired, false);
  assert.equal((await service.run({ id: record.id })).code, 'schedule-unavailable');
});

test('daily/cron/rrule 只登记不执行，状态如实写 unsupported', async (t) => {
  const { service, prompts, advance } = executor(t);
  const record = create(service);
  advance(86_400_000);
  await service.tick();

  assert.deepEqual(prompts, []);
  assert.equal(service.history({ id: record.id }).records.length, 0);
  assert.equal(record.executable, false);
  assert.equal(record.executionStatus, 'unsupported');
  assert.equal((await service.run({ id: record.id })).code, 'schedule_kind_unsupported');
  assert.deepEqual(service.executionStatus().unsupportedKinds, ['daily', 'weekly', 'cron', 'rrule']);
});
