'use strict';

// 2026-12-13：可选宿主服务的状态表与网页版入口门面守卫。全是本地假体，不起服务、不碰网络。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHostCapabilities, REJECTED_SERVICES } = require('../src/host-capabilities.js');
const { createHostWebService } = require('../src/host-services/host-web-service.js');

function withEnv(t, values) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function fakeRes() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
}

test('定时任务注入后从 unavailableServices 摘掉，但 get/setService 依旧拒绝这个名', () => {
  const schedule = { catalog() {}, list() {}, create() {}, edit() {} };
  const facade = createHostCapabilities({ schedule });

  assert.equal(facade.get('schedule'), null);
  assert.equal(facade.setService('schedule', schedule), false);
  assert.equal(facade.status().unavailableServices.schedule, undefined);
  assert.match(createHostCapabilities().status().unavailableServices.schedule, /桌面端/);
});

test('语音合成按注入体如实上报，没装或探测为不可用时保留原因', () => {
  const realTts = { resolve() {}, synthesize() {} };
  assert.equal(createHostCapabilities({ textToSpeech: realTts }).status().unavailableServices.textToSpeech, undefined);
  assert.equal(createHostCapabilities({ textToSpeech: { snapshot: () => ({ available: true }) } })
    .status().unavailableServices.textToSpeech, undefined);

  const probe = { snapshot: () => ({ available: false, reason: 'no-provider' }) };
  assert.match(createHostCapabilities({ textToSpeech: probe }).status().unavailableServices.textToSpeech, /桌面端/);
  assert.match(createHostCapabilities().status().unavailableServices.textToSpeech, /桌面端/);
});

test('其余拒绝服务一条不少，目录浏览仍按注入与否如实写原因', () => {
  const status = createHostCapabilities().status();
  for (const name of Object.keys(REJECTED_SERVICES)) {
    assert.match(status.unavailableServices[name], /桌面端/, `${name} 的拒绝理由不该消失`);
  }
  assert.match(status.unavailableServices.directoryPicker, /后端还没接上/);
});

test('网页版入口给出真端口与地址，但令牌如实回空，不冒充实可用', (t) => {
  withEnv(t, { DSH_DESKTOP_PORT: null, DSH_DESKTOP_LAN_PORT: null });
  const service = createHostWebService();
  const info = service.info();

  assert.equal(info.ok, true);
  assert.equal(info.port, 37811, '跟 server.js 的默认监听端口一致');
  assert.equal(info.host, '127.0.0.1');
  assert.equal(info.origin, 'http://127.0.0.1:37811');
  assert.equal(info.available, false);
  assert.equal(info.reason, 'no-launch-token');
  assert.equal(info.launchToken, null);
  assert.equal(info.pluginPages, false);
  assert.equal(service.port(), 37811);
});

test('端口优先取当前值，其次环境变量；地址与端口始终对得上', (t) => {
  withEnv(t, { DSH_DESKTOP_PORT: '41234', DSH_DESKTOP_LAN_PORT: '45100' });
  assert.equal(createHostWebService().info().port, 41234);
  const explicit = createHostWebService({ port: 50001, host: '127.0.0.1', lanPort: 0 });
  assert.equal(explicit.info().port, 50001);
  assert.equal(explicit.info().origin, 'http://127.0.0.1:50001');
  assert.equal(explicit.info().lanPort, 45100);
});

test('网页版路由处理函数真的回包，内容就是这份真信息', (t) => {
  withEnv(t, { DSH_DESKTOP_PORT: null, DSH_DESKTOP_LAN_PORT: null });
  const service = createHostWebService();
  const res = fakeRes();
  service.handle({}, {}, res);

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(JSON.parse(res.body), service.info());
});
