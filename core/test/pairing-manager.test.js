'use strict';

// 2026-12-12：配对门面的定向测试。runtime / credentials / core / state 全部是假体，
// 不 require 正在并行实现的签发模块，不写盘、不起服务。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPairingManager, normalizeDevice } = require('../src/pairing-manager.js');

const EMPTY_DEVICE = {
  deviceId: '', name: '', model: '', platform: '',
  authorizedAt: null, renewedAt: null, expiresAt: null,
};

const SECRETS = [
  'SECRET-hash', 'SECRET-hostToken', 'SECRET-deviceKey', 'SECRET-credential-string',
  'SECRET-ticket', 'SECRET-pairingTicket', 'SECRET-historyKey', 'SECRET-lanSecret',
  'SECRET-secret', 'SECRET-token', 'SECRET-privateKey', 'SECRET-raw',
];

test('normalizeDevice 只投影展示字段，凭据串一律不带出', () => {
  const device = normalizeDevice({
    deviceId: 'phone-1',
    name: '我的手机',
    model: 'Pixel 9',
    platform: 'android',
    createdAt: 1700000000000,
    expiresAt: 1700000009000,
    renewedAt: 1700000005000,
    hash: SECRETS[0],
    hostToken: SECRETS[1],
    deviceKey: SECRETS[2],
    credential: SECRETS[3],
    ticket: SECRETS[4],
    pairingTicket: SECRETS[5],
    historyKey: SECRETS[6],
    lanSecret: SECRETS[7],
    secret: SECRETS[8],
    token: SECRETS[9],
    privateKey: SECRETS[10],
    raw: SECRETS[11],
  });

  assert.deepEqual(device, {
    deviceId: 'phone-1',
    name: '我的手机',
    model: 'Pixel 9',
    platform: 'android',
    authorizedAt: 1700000000000,
    renewedAt: 1700000005000,
    expiresAt: 1700000009000,
  });
  assert.deepEqual(Object.keys(device).sort(), [
    'authorizedAt', 'deviceId', 'expiresAt', 'model', 'name', 'platform', 'renewedAt',
  ]);
  const json = JSON.stringify(device);
  for (const needle of SECRETS) assert.equal(json.includes(needle), false, `不应带出 ${needle}`);
});

test('normalizeDevice 兼容嵌套 credential 与缺字段', () => {
  assert.deepEqual(normalizeDevice({
    deviceId: 'phone-2',
    credential: { authorizedAt: 100, renewedAt: 200, expiresAt: 300, hash: SECRETS[0] },
  }), {
    deviceId: 'phone-2', name: '', model: '', platform: '',
    authorizedAt: 100, renewedAt: 200, expiresAt: 300,
  });
  for (const bad of [null, undefined, 42, 'x']) assert.deepEqual(normalizeDevice(bad), EMPTY_DEVICE);
  assert.deepEqual(normalizeDevice({}), EMPTY_DEVICE);
});

test('status 空库：字段齐全、不抛异常，relayUrl 可空', () => {
  const state = { instanceId: 'inst-empty', relayUrl: 'https://relay.example.com' };
  const bare = createPairingManager({ state });
  assert.deepEqual(bare.status(), {
    ok: true, instanceId: 'inst-empty', paired: false, devices: [],
    relayUrl: 'https://relay.example.com',
  });

  const empty = createPairingManager({
    state,
    credentials: { listDevicesWithHistory: () => ({ devices: [], history: [] }) },
  });
  assert.equal(empty.status().paired, false);
  assert.deepEqual(empty.status().devices, []);

  const logs = [];
  const broken = createPairingManager({
    state: { instanceId: 'inst-broken' },
    credentials: { listDevices: () => { throw new Error('库坏了'); } },
    logger: (message) => logs.push(String(message)),
  });
  const status = broken.status();
  assert.equal(status.ok, true);
  assert.deepEqual(status.devices, []);
  assert.equal(status.relayUrl, null);
  assert.equal(logs.length, 1);
});

test('status 有库：设备字段映射，instanceId 传对，relayUrl 取主用地址', () => {
  const state = { instanceId: 'inst-1', relayUrls: ['https://primary.example', 'https://second.example'] };
  const calls = [];
  const credentials = {
    listDevicesWithHistory: (id) => {
      calls.push(id);
      return {
        history: [{ deviceId: 'old-phone' }],
        devices: [
          {
            deviceId: 'phone-a', name: '手机A', model: 'Pixel 9', platform: 'android',
            createdAt: 1000, renewedAt: 5000, expiresAt: 9000,
            hash: SECRETS[0], hostToken: SECRETS[1], deviceKey: SECRETS[2],
          },
          { deviceId: 'phone-b' },
        ],
      };
    },
  };
  const status = createPairingManager({ state, credentials }).status();

  assert.equal(status.ok, true);
  assert.equal(status.instanceId, 'inst-1');
  assert.equal(status.paired, true);
  assert.equal(status.relayUrl, 'https://primary.example');
  assert.deepEqual(calls, ['inst-1']);
  assert.deepEqual(status.devices[0], {
    deviceId: 'phone-a', name: '手机A', model: 'Pixel 9', platform: 'android',
    authorizedAt: 1000, renewedAt: 5000, expiresAt: 9000,
  });
  assert.deepEqual(status.devices[1], {
    deviceId: 'phone-b', name: '', model: '', platform: '',
    authorizedAt: null, renewedAt: null, expiresAt: null,
  });
  assert.equal(JSON.stringify(status).includes('SECRET-'), false);
});

test('status 没有 listDevicesWithHistory 时退回 listDevices', () => {
  const calls = [];
  const credentials = {
    listDevices: (id) => {
      calls.push(id);
      return [{ deviceId: 'phone-c', name: '备用机' }];
    },
  };
  const status = createPairingManager({ state: { instanceId: 'inst-2' }, credentials }).status();
  assert.deepEqual(calls, ['inst-2']);
  assert.equal(status.paired, true);
  assert.equal(status.devices[0].deviceId, 'phone-c');
  assert.equal(status.devices[0].name, '备用机');
});

test('createCode 只换一次码，返回有效 text 与 code，日志不带密钥材料', async () => {
  const state = { instanceId: 'inst-1', lanPort: 51887, relayUrl: 'https://relay.example.com' };
  const rotateCalls = [];
  const coreCalls = [];
  const inviteCalls = [];
  const logs = [];
  const runtime = {
    rotatePairingFor: (arg) => {
      rotateCalls.push(arg);
      arg.pairingCode = '123456';
      arg.pairingTicket = 'ticket-abcdef';
      return { pairingCode: '123456', pairingTicket: 'ticket-abcdef' };
    },
    createInvite: (arg, port) => {
      inviteCalls.push({ arg, port });
      const payload = {
        type: 'dsh-pair', version: 1, instanceId: arg.instanceId, code: '123456',
        ticket: 'ticket-abcdef', lanUrls: ['http://192.168.1.9:51887'],
        historyKey: SECRETS[6], lanSecret: SECRETS[7],
      };
      return { payload, text: `dshpair://v1?data=${encodeURIComponent(JSON.stringify(payload))}`, hasAddress: true };
    },
  };
  const core = { rotatePairing: (arg) => coreCalls.push(arg) };
  const manager = createPairingManager({ runtime, state, core, logger: (message) => logs.push(String(message)) });

  const before = Date.now();
  const result = await manager.createCode();
  const after = Date.now();

  assert.equal(result.ok, true);
  assert.equal(result.code, '123456');
  assert.equal(result.hasAddress, true);
  assert.match(result.text, /^dshpair:\/\/v1\?data=/);
  const decoded = JSON.parse(decodeURIComponent(result.text.slice('dshpair://v1?data='.length)));
  assert.equal(decoded.code, '123456');
  assert.ok(result.expiresAt >= before + 10 * 60 * 1000 && result.expiresAt <= after + 10 * 60 * 1000);
  assert.equal(rotateCalls.length, 1);
  assert.equal(coreCalls.length, 0);
  assert.equal(inviteCalls.length, 1);
  assert.equal(inviteCalls[0].arg, state);
  assert.equal(inviteCalls[0].port, 51887);
  const joined = logs.join('\n');
  for (const needle of ['ticket-abcdef', SECRETS[6], SECRETS[7]]) {
    assert.equal(joined.includes(needle), false, `日志不应出现 ${needle}`);
  }
});

test('createCode 没有 rotatePairingFor 时退回 core.rotatePairing，ttlMs 生效', async () => {
  const state = { instanceId: 'inst-2', lanPort: 51888 };
  const coreCalls = [];
  const runtime = {
    createInvite: () => ({ payload: { code: '654321' }, text: 'dshpair://v1?data=%7B%7D', hasAddress: true }),
  };
  const manager = createPairingManager({
    state, runtime, core: { rotatePairing: (arg) => coreCalls.push(arg) },
  });

  const before = Date.now();
  const custom = await manager.createCode({ ttlMs: 1000 });
  const after = Date.now();
  assert.equal(custom.ok, true);
  assert.equal(coreCalls.length, 1);
  assert.ok(custom.expiresAt >= before + 1000 && custom.expiresAt <= after + 1000);

  const beforeDefault = Date.now();
  const fallback = await manager.createCode({ ttlMs: -5 });
  const afterDefault = Date.now();
  assert.equal(coreCalls.length, 2);
  assert.ok(fallback.expiresAt >= beforeDefault + 600000 && fallback.expiresAt <= afterDefault + 600000);
});

test('createCode 没有可用地址时明确失败，不返回假地址文本', async () => {
  const state = { instanceId: 'inst-3', lanPort: 51889 };
  const logs = [];
  const manager = createPairingManager({
    state,
    runtime: {
      rotatePairingFor: () => ({ pairingCode: '000000', pairingTicket: 'ticket-empty' }),
      createInvite: () => ({
        payload: { code: '000000', lanUrls: ['http://127.0.0.1:1'] },
        text: 'dshpair://v1?data=FAKE-ADDRESS',
        hasAddress: false,
      }),
    },
    logger: (message) => logs.push(String(message)),
  });
  const result = await manager.createCode();
  assert.deepEqual(result, { ok: false, error: '当前没有可用的局域网地址，请检查网络' });
  assert.equal(logs.join('').includes('FAKE-ADDRESS'), false);
});

test('revoke 把实例号与清洗后的 deviceId 传给凭据库', () => {
  const calls = [];
  const credentials = {
    revokeDevice: (instanceId, deviceId) => {
      calls.push([instanceId, deviceId]);
      return 1;
    },
  };
  const manager = createPairingManager({ state: { instanceId: 'inst-1' }, credentials });
  assert.deepEqual(manager.revoke({ deviceId: '  phone-1  ' }), { ok: true, revoked: 1 });
  assert.deepEqual(calls, [['inst-1', 'phone-1']]);

  credentials.revokeDevice = () => 0;
  assert.deepEqual(manager.revoke({ deviceId: 'phone-2' }), { ok: true, revoked: 0 });
});

test('revoke 支持等价 API；非法 deviceId 明确拒绝且不碰凭据库', () => {
  const calls = [];
  const credentials = {
    revoke: (instanceId, deviceId) => {
      calls.push([instanceId, deviceId]);
      return 2;
    },
  };
  const manager = createPairingManager({ state: { instanceId: 'inst-4' }, credentials });
  assert.deepEqual(manager.revoke({ deviceId: 'phone-3' }), { ok: true, revoked: 1 });
  assert.deepEqual(calls, [['inst-4', 'phone-3']]);

  for (const bad of ['', '   ', null, undefined, 42, {}, 'x'.repeat(129)]) {
    const result = manager.revoke({ deviceId: bad });
    assert.equal(result.ok, false, `应当拒绝 ${String(bad)}`);
  }
  assert.equal(calls.length, 1);
});

test('身份轮换后按现读实例号查凭据和吊销', () => {
  let current = { instanceId: 'inst-old' };
  const calls = [];
  const credentials = {
    listDevicesWithHistory: (instanceId) => {
      calls.push(['list', instanceId]);
      return instanceId === 'inst-new' ? [{ deviceId: 'phone-1' }] : [];
    },
    revokeDevice: (instanceId, deviceId) => {
      calls.push(['revoke', instanceId, deviceId]);
      return 1;
    },
  };
  const manager = createPairingManager({
    state: current,
    credentials,
    core: { loadState: () => current },
  });
  assert.equal(manager.status().paired, false);
  current = { instanceId: 'inst-new' };
  assert.equal(manager.status().paired, true);
  assert.equal(manager.revoke({ deviceId: 'phone-1' }).ok, true);
  assert.deepEqual(calls, [
    ['list', 'inst-old'],
    ['list', 'inst-new'],
    ['revoke', 'inst-new', 'phone-1'],
  ]);
});
