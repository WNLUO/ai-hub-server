'use strict';

// 2026-12-20：设备提示的桌面侧：本机界面与手机（插件经网关）读同一份，动作只接受适配器给的 id。
// 2026-12-24：厂商适配器没登记时可由默认提示顶上（未启动的 Agent 等用户点一下）。

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHostNoticeService } = require('../src/host-notice.js');
const { createGatewayShim } = require('../src/desktop-plugin-inventory.js');
const { vendorProcessOf } = require('../src/server.js');

const NOTICE = {
  id: 'codex-desktop-restart',
  tone: 'warning',
  title: 'Codex 桌面端要重启一次才能接入',
  body: '它现在连的是别的服务。',
  action: { id: 'restart-codex-desktop', label: '重启 Codex 桌面端', confirm: null },
};

/** 假适配器：只记「被调了什么」，不碰真实应用。 */
function fakeAdapter(notice = NOTICE) {
  const calls = [];
  let current = notice;
  return {
    calls,
    desktopNotice: async () => current,
    runNoticeAction: async (actionId) => {
      calls.push(actionId);
      current = null;
    },
  };
}

test('没有适配器：没有提示，也不报错', async () => {
  const service = createHostNoticeService({ logger: { warn() {} } });
  assert.equal(await service.current(), null);
});

test('适配器给什么就回什么（文案与按钮名都由适配器决定）', async () => {
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter(fakeAdapter());
  assert.deepEqual(await service.current(), NOTICE);
});

test('适配器读失败：当成没有提示，不把错误冒到界面上', async () => {
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter({
    desktopNotice: async () => { throw new Error('读不到'); },
    runNoticeAction: async () => {},
  });
  assert.equal(await service.current(), null);
});

test('动作执行完重新判断状态：连上了就是 null', async () => {
  const adapter = fakeAdapter();
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter(adapter);
  const next = await service.act('codex-desktop-restart', 'restart-codex-desktop');
  assert.equal(next, null);
  assert.deepEqual(adapter.calls, ['restart-codex-desktop']);
});

test('提示已经换了：拿旧 id 点下去不执行', async () => {
  const adapter = fakeAdapter();
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter(adapter);
  await assert.rejects(
    () => service.act('codex-desktop-launch', 'restart-codex-desktop'),
    (error) => error.code === 'notice-stale',
  );
  assert.deepEqual(adapter.calls, []);
});

test('没有可执行动作的适配器：回 host-unsupported', async () => {
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter({ desktopNotice: async () => null });
  await assert.rejects(
    () => service.act('n1', 'a1'),
    (error) => error.code === 'host-unsupported',
  );
});

test('动作 id 是空串：直接拒，不转给适配器', async () => {
  const adapter = fakeAdapter();
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter(adapter);
  await assert.rejects(
    () => service.act('codex-desktop-restart', '   '),
    (error) => error.code === 'bad-request',
  );
  assert.deepEqual(adapter.calls, []);
});

test('网关命名空间 hostNotice：current / act 都包成插件认识的 wire 值', async () => {
  const adapter = fakeAdapter();
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter(adapter);
  const gateway = createGatewayShim({}, undefined, service);
  const read = await gateway.invoke({ namespace: 'hostNotice', method: 'current', args: {} });
  assert.deepEqual(read, { result: { ok: true, value: { notice: NOTICE } } });
  const acted = await gateway.invoke({
    namespace: 'hostNotice',
    method: 'act',
    args: { noticeId: 'codex-desktop-restart', actionId: 'restart-codex-desktop' },
  });
  assert.deepEqual(acted, { result: { ok: true, value: { notice: null } } });
});

test('网关没有 hostNotice 服务：回空提示，不是故障', async () => {
  const gateway = createGatewayShim({}, undefined, null);
  const result = await gateway.invoke({ namespace: 'hostNotice', method: 'current', args: {} });
  assert.deepEqual(result, { result: { ok: true, value: { notice: null } } });
});

test('网关把适配器的拒绝原样带出去（手机要能说清为什么没执行）', async () => {
  const service = createHostNoticeService({ logger: { warn() {} } });
  service.setAdapter(fakeAdapter());
  const gateway = createGatewayShim({}, undefined, service);
  const result = await gateway.invoke({
    namespace: 'hostNotice',
    method: 'act',
    args: { noticeId: 'codex-desktop-launch', actionId: 'restart-codex-desktop' },
  });
  assert.equal(result.result.ok, false);
  assert.equal(result.result.error.code, 'notice-stale');
});

test('换 Agent 时清空旧提示适配器（包括同族的 Codex CLI）', () => {
  const seen = [];
  const onAdapter = (adapter) => seen.push(adapter);
  const codexDesktop = vendorProcessOf({ vendor: 'codex-desktop' }, onAdapter);
  assert.equal(typeof codexDesktop, 'function');
  const claude = vendorProcessOf({ vendor: 'claude-code' }, onAdapter);
  assert.equal(typeof claude, 'function');
  const codexCli = vendorProcessOf({ vendor: 'codex-cli' }, onAdapter);
  assert.equal(typeof codexCli, 'function');
  assert.equal(vendorProcessOf({}, onAdapter), null);
  assert.deepEqual(seen, [null, null, null, null]);
});

test('厂商适配器没登记时走默认提示，登记后让位给厂商', async () => {
  const fallbackNotice = {
    id: 'agent-start',
    tone: 'warning',
    title: 'Agent 还没启动',
    body: '',
    action: { id: 'start-agent', label: '启动 Agent', confirm: null },
  };
  let fallback = fakeAdapter(fallbackNotice);
  const service = createHostNoticeService({ logger: { warn() {} }, defaultAdapter: () => fallback });
  assert.equal((await service.current()).id, 'agent-start');
  assert.equal((await service.act('agent-start', 'start-agent')), null);
  assert.deepEqual(fallback.calls, ['start-agent']);

  fallback = fakeAdapter(fallbackNotice);
  const vendor = fakeAdapter(null);
  service.setAdapter(vendor);
  assert.equal(await service.current(), null);
  service.setAdapter(null);
  assert.equal((await service.current()).id, 'agent-start');
});
