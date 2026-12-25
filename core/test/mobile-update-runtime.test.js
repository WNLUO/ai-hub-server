'use strict';

// 2026-12-24：手机侧应用更新页在桌面核心里能读到插件宿主的换代运行时，但能力面不放宽。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMobileUpdateRuntime } = require('../src/server.js');
const { createHostCapabilities, REJECTED_SERVICES } = require('../src/host-capabilities.js');
const { createPluginHost } = require('../src/plugin-host.js');

test('移动侧插件更新门面只放行换代方法，且透给插件宿主运行时', async () => {
  const calls = [];
  const inner = {
    status: () => ({ version: '0.5.216', installedVersion: '0.5.216', autoUpdate: true }),
    apply: async (options) => { calls.push(['apply', options]); return { installed: true }; },
    setAutoUpdate: (enabled) => { calls.push(['setAutoUpdate', enabled]); return enabled; },
    deferUpdate: (minutes) => { calls.push(['deferUpdate', minutes]); return { snoozedUntil: 'later' }; },
    consentStatus: () => ({ pendingVersion: null }),
    registerExtension: () => { throw new Error('不该放行'); },
  };
  const facade = createMobileUpdateRuntime(() => inner);
  assert.equal(facade.status().version, '0.5.216');
  assert.deepEqual(await facade.apply({ force: true }), { installed: true });
  assert.equal(facade.setAutoUpdate(false), false);
  assert.deepEqual(facade.deferUpdate(30), { snoozedUntil: 'later' });
  assert.deepEqual(facade.consentStatus(), { pendingVersion: null });
  assert.deepEqual(calls, [
    ['apply', { force: true }],
    ['setAutoUpdate', false],
    ['deferUpdate', 30],
  ]);
  assert.equal(facade.registerExtension, undefined);
  assert.equal(createHostCapabilities().get('dshMobilePluginRuntime'), null);
  assert.match(REJECTED_SERVICES.dshMobilePluginRuntime, /自我更新/);
});

test('插件宿主没起来时门面如实报不可用，不抛', async () => {
  const facade = createMobileUpdateRuntime(() => null);
  assert.equal(facade.status().version, null);
  assert.equal(facade.status().supported ?? false, false);
  assert.equal(facade.setAutoUpdate(true), false);
  assert.equal(facade.deferUpdate(10), null);
  const result = await facade.apply({ force: true });
  assert.equal(result.installed, false);
  assert.equal(result.failure.code, 'plugin_update_unavailable');
});

test('插件宿主只暴露内部取运行时的口子', () => {
  const host = createPluginHost({ packageDir: () => null, server: {} });
  assert.equal(typeof host.getRuntime, 'function');
  assert.equal(host.getRuntime(), null);
});
