'use strict';

// 桌面 speechToText 单测：临时目录 + 假 provider 模块，覆盖配置、密钥不外泄、坏模块/坏 JSON 与原子写。
// 不发任何真实网络请求；临时目录只清本文件创建的这一处。
// 另覆盖换代重绑包目录、getter 目录、目录未变不重载与抛错 getter 按不可用处理。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSpeechToText } = require('../src/speech-to-text.js');

const GLOBAL_PREFIX = 'dshSpeechToTextTest:';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-speech-to-text-'));

test.after(() => {
  for (const key of Object.keys(globalThis)) if (key.startsWith(GLOBAL_PREFIX)) delete globalThis[key];
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function fakePackage(files) {
  const dir = path.join(tmpRoot, `pkg-${Math.random()}`);
  for (const [relative, source] of Object.entries(files)) {
    const target = path.join(dir, 'lib', 'mobile', 'voice', 'providers', relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source, 'utf8');
  }
  return dir;
}

function configFile() {
  return path.join(tmpRoot, `voice-${Math.random()}.json`);
}

function probeKey() {
  return `${GLOBAL_PREFIX}${Math.random()}`;
}

function moduleSource(key, body) {
  const ref = JSON.stringify(key);
  return `'use strict';\nconst probe = globalThis[${ref}] || (globalThis[${ref}] = { calls: [] });\n${body}\n`;
}

function makeLogger() {
  const lines = [];
  return { lines, info: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) };
}

function normalModule(key) {
  return moduleSource(key, `module.exports = {
  id: 'aliyun',
  name: '测试云识别',
  transcribe: async ({ config, audio, hints, signal }) => {
    probe.calls.push({ config, audio: audio.toString('utf8'), hints, hasSignal: Boolean(signal) });
    return { text: '你好世界', lang: 'zh' };
  },
};`);
}

function countedFactory(key, label, withClose) {
  return moduleSource(key, `module.exports.createProvider = () => {
  probe.created = (probe.created || 0) + 1;
  return {
    id: ${JSON.stringify(label)},
    name: ${JSON.stringify(label)},
    transcribe: async () => ({ text: ${JSON.stringify(label)} }),
    ${withClose ? 'close: () => { probe.closed = (probe.closed || 0) + 1; },' : ''}
  };
};`);
}

test('没有配置时不可用，resolve 不发网络也不加载 provider 模块', () => {
  const key = probeKey();
  const dir = fakePackage({ 'cn/aliyun.js': normalModule(key) });
  const logger = makeLogger();
  const service = createSpeechToText({ packageDir: dir, configPath: configFile(), logger });

  assert.deepEqual(service.resolve(), { ok: false, reason: 'voice-provider-missing' });
  assert.equal(globalThis[key], undefined, 'resolve 只读配置，不加载 provider 模块');
  assert.deepEqual(service.providers(), [{ id: 'aliyun', name: '测试云识别', status: 'unconfigured' }]);
  assert.equal(globalThis[key].calls.length, 0, '列 provider 只认名字与状态，不发识别请求');
  assert.equal(logger.lines.length, 0);
  service.close();
});

test('配置后 resolve 可用，transcribe 走插件 provider 并返回文本与语种', async () => {
  const key = probeKey();
  const dir = fakePackage({ 'cn/aliyun.js': normalModule(key) });
  const service = createSpeechToText({ packageDir: dir, configPath: configFile() });

  assert.deepEqual(service.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-ABC', region: 'cn-shanghai' } }),
    { provider: 'aliyun', configured: true });
  assert.deepEqual(service.resolve(), { ok: true, provider: { id: 'aliyun', name: '测试云识别', status: 'available' } });

  const controller = new AbortController();
  const result = await service.transcribe({
    audio: Buffer.from('pcm-bytes'),
    format: { rate: 16000, bits: 16, channels: 1 },
    lang: 'zh',
  }, controller.signal);
  assert.deepEqual(result, { text: '你好世界', lang: 'zh' });

  const call = globalThis[key].calls[0];
  assert.deepEqual(call.config, { apiKey: 'SECRET-ABC', region: 'cn-shanghai' });
  assert.equal(call.audio, 'pcm-bytes');
  assert.deepEqual(call.hints, { sampleRate: 16000, bits: 16, channels: 1, lang: 'zh' });
  assert.equal(call.hasSignal, true);

  const base64 = await service.transcribe({ audio: Buffer.from('pcm-bytes').toString('base64'), format: {} });
  assert.equal(base64.text, '你好世界');
  assert.equal(globalThis[key].calls[1].audio, 'pcm-bytes');
  service.close();
});

test('兼容插件 host 桥的 resolve({audio})→transcribe(spec) 与 transcribe(audio,{signal}) 退路', async () => {
  const key = probeKey();
  const dir = fakePackage({ 'cn/aliyun.js': normalModule(key) });
  const service = createSpeechToText({ packageDir: dir, configPath: configFile() });
  service.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-BRIDGE' } });

  const audio = Buffer.from('wav-bytes');
  const spec = service.resolve({ audio });
  assert.equal(spec.provider.status, 'available');
  assert.equal(spec.audio, audio);
  assert.deepEqual(await service.transcribe(spec), { text: '你好世界', lang: 'zh' });

  const controller = new AbortController();
  assert.deepEqual(await service.transcribe(audio, { signal: controller.signal }), { text: '你好世界', lang: 'zh' });
  assert.equal(globalThis[key].calls[1].hasSignal, true);
  service.close();
});

test('工厂式 createProvider 也能用，close 会释放 provider', async () => {
  const key = probeKey();
  const dir = fakePackage({
    'intl/openai.js': moduleSource(key, `module.exports.createProvider = (opts) => {
  probe.factoryOpts = opts;
  return {
    id: 'openai',
    name: '工厂语音',
    transcribe: async () => ({ text: '工厂结果' }),
    close: () => { probe.closed = true; },
  };
};`),
  });
  const service = createSpeechToText({ packageDir: dir, configPath: configFile() });
  service.configure({ provider: 'openai', credentials: { apiKey: 'SECRET-FACTORY' } });

  assert.deepEqual(service.resolve(), { ok: true, provider: { id: 'openai', name: '工厂语音', status: 'available' } });
  assert.deepEqual(await service.transcribe({ audio: Buffer.from('pcm'), format: {} }), { text: '工厂结果' });
  assert.equal(globalThis[key].factoryOpts.config.apiKey, 'SECRET-FACTORY');
  service.close();
  assert.equal(globalThis[key].closed, true);
});

test('provider 把密钥拼进错误时不回显：抛错与日志都看不到密钥', async () => {
  const key = probeKey();
  const secret = 'SECRET-DO-NOT-LEAK';
  const dir = fakePackage({
    'cn/aliyun.js': moduleSource(key, `module.exports = {
  id: 'aliyun',
  name: '坏脾气的 provider',
  transcribe: async ({ config }) => { throw new Error('鉴权失败 key=' + config.apiKey); },
};`),
  });
  const logger = makeLogger();
  const service = createSpeechToText({ packageDir: dir, configPath: configFile(), logger });
  service.configure({ provider: 'aliyun', credentials: { apiKey: secret } });

  await assert.rejects(() => service.transcribe({ audio: Buffer.from('pcm'), format: {} }), (error) => {
    assert.equal(error.code, 'voice-failed');
    assert.match(error.message, /语音识别失败/);
    assert.equal(error.message.includes(secret), false);
    return true;
  });
  assert.equal(logger.lines.join('\n').includes(secret), false);
  assert.equal(JSON.stringify(service.providers()).includes(secret), false);
  assert.equal(JSON.stringify(service.resolve()).includes(secret), false);
  service.close();
});

test('坏模块、缺 transcribe、坏配置都按不可用处理，不崩', async () => {
  const brokenKey = probeKey();
  const missingKey = probeKey();
  const dir = fakePackage({
    'cn/aliyun.js': moduleSource(brokenKey, `module.exports = { id: 'aliyun', name: '坏模块', transcribe() {} };\n@@@ 这不是合法 JS`),
    'intl/deepgram.js': moduleSource(missingKey, `module.exports = { id: 'deepgram', name: '没有 transcribe' };`),
  });
  const logger = makeLogger();
  const file = configFile();
  fs.writeFileSync(file, '{ "provider": "aliyun", "credentials": { "apiKey": "SECRET-BROKEN" }', 'utf8');
  const badJsonService = createSpeechToText({ packageDir: dir, configPath: file, logger });
  assert.deepEqual(badJsonService.resolve(), { ok: false, reason: 'voice-provider-missing' });
  assert.equal(logger.lines.join('\n').includes('SECRET-BROKEN'), false);

  for (const id of ['aliyun', 'deepgram']) {
    const service = createSpeechToText({ packageDir: dir, configPath: configFile() });
    service.configure({ provider: id, credentials: { apiKey: 'SECRET-BROKEN' } });
    assert.deepEqual(service.resolve(), { ok: false, reason: 'voice-provider-missing' });
    assert.doesNotThrow(() => service.providers());
    await assert.rejects(() => service.transcribe({ audio: Buffer.from('pcm'), format: {} }), (error) => {
      assert.equal(error.code, 'voice-provider-unavailable');
      assert.match(error.message, /语音/);
      return true;
    });
    service.close();
  }

  const noPackage = createSpeechToText({ packageDir: path.join(tmpRoot, 'no-such-package'), configPath: configFile() });
  noPackage.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-BROKEN' } });
  assert.deepEqual(noPackage.resolve(), { ok: false, reason: 'voice-provider-missing' });
  assert.deepEqual(noPackage.providers(), []);
  noPackage.close();
});

test('providers 列表不含密钥值，并标出选中的那一家', () => {
  const aliyunKey = probeKey();
  const openaiKey = probeKey();
  const dir = fakePackage({
    'cn/aliyun.js': normalModule(aliyunKey),
    'intl/openai.js': moduleSource(openaiKey, `module.exports = { id: 'openai', name: 'OpenAI 识别', transcribe: async () => ({ text: '' }) };`),
  });
  const service = createSpeechToText({ packageDir: dir, configPath: configFile() });
  service.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-LIST', token: 'SECRET-LIST-2' } });

  const list = service.providers();
  assert.deepEqual(list, [
    { id: 'aliyun', name: '测试云识别', status: 'available' },
    { id: 'openai', name: 'OpenAI 识别', status: 'unconfigured' },
  ]);
  const text = JSON.stringify(list);
  assert.equal(text.includes('SECRET-LIST'), false);
  assert.equal(text.includes('SECRET-LIST-2'), false);
  service.close();
});

test('配置原子写 0600，不留临时文件；坏 JSON 被当成未配置且可重写修好', () => {
  const key = probeKey();
  const dir = fakePackage({ 'cn/aliyun.js': normalModule(key) });
  const file = configFile();
  const service = createSpeechToText({ packageDir: dir, configPath: file });

  service.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-WRITE' }, injected: 'ignored' });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    provider: 'aliyun',
    credentials: { apiKey: 'SECRET-WRITE' },
  });
  assert.equal(fs.readdirSync(tmpRoot).some((name) => name.endsWith('.tmp')), false);

  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
  const afterBad = createSpeechToText({ packageDir: dir, configPath: file });
  assert.deepEqual(afterBad.resolve(), { ok: false, reason: 'voice-provider-missing' });
  afterBad.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-NEW' } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).credentials, { apiKey: 'SECRET-NEW' });
  service.close();
  afterBad.close();
});

test('换代：setPackageDir 到新包后 provider 从新包加载，旧 provider 不被关闭，服务照常可用', async () => {
  const oldKey = probeKey();
  const newKey = probeKey();
  const oldDir = fakePackage({ 'cn/aliyun.js': countedFactory(oldKey, 'old', true) });
  const newDir = fakePackage({ 'cn/aliyun.js': countedFactory(newKey, 'new', true) });
  const service = createSpeechToText({ packageDir: oldDir, configPath: configFile() });
  service.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-SWITCH' } });

  assert.equal(service.resolve().provider.name, 'old');
  assert.deepEqual(await service.transcribe({ audio: Buffer.from('pcm') }), { text: 'old' });
  assert.equal(globalThis[oldKey].created, 1);

  assert.deepEqual(service.setPackageDir(newDir), { ok: true, changed: true });
  assert.equal(globalThis[oldKey].closed, undefined, '换代只清缓存，不关闭旧 provider');
  assert.equal(service.resolve().provider.name, 'new');
  assert.deepEqual(await service.transcribe({ audio: Buffer.from('pcm') }), { text: 'new' });
  assert.equal(globalThis[newKey].created, 1);

  service.close();
  assert.equal(globalThis[newKey].closed, 1);
});

test('packageDir 传 getter 时每次 provider 解析取当前目录，不在创建时固定', async () => {
  const key = probeKey();
  const dir = fakePackage({ 'cn/aliyun.js': countedFactory(key, 'getter') });
  let current = path.join(tmpRoot, 'missing-at-first');
  const service = createSpeechToText({ packageDir: () => current, configPath: configFile() });
  service.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-GETTER' } });

  assert.deepEqual(service.resolve(), { ok: false, reason: 'voice-provider-missing' });
  assert.deepEqual(service.providers(), []);
  current = dir;
  assert.equal(service.resolve().provider.name, 'getter');
  assert.deepEqual(await service.transcribe({ audio: Buffer.from('pcm') }), { text: 'getter' });
  assert.equal(globalThis[key].created, 1);
  service.close();
});

test('setPackageDir 目录没变（含路径归一化后相同）不重载 provider', async () => {
  const key = probeKey();
  const dir = fakePackage({ 'cn/aliyun.js': countedFactory(key, 'same') });
  const service = createSpeechToText({ packageDir: dir, configPath: configFile() });
  service.configure({ provider: 'aliyun', credentials: { apiKey: 'SECRET-SAME' } });

  assert.equal(service.resolve().provider.name, 'same');
  assert.equal(globalThis[key].created, 1);
  assert.deepEqual(service.setPackageDir(dir), { ok: true, changed: false });
  assert.deepEqual(service.setPackageDir(path.join(dir, 'nested', '..')), { ok: true, changed: false });
  assert.equal(service.resolve().provider.name, 'same');
  assert.equal(globalThis[key].created, 1, '目录未变时缓存保留，不重新创建 provider');
  assert.deepEqual(await service.transcribe({ audio: Buffer.from('pcm') }), { text: 'same' });
  service.close();
});

test('getter 抛错按不可用处理且不泄露密钥，之后可用 setPackageDir 恢复', () => {
  const secret = 'SECRET-GETTER-THROW';
  const recoveredKey = probeKey();
  const recovered = fakePackage({ 'cn/aliyun.js': countedFactory(recoveredKey, 'recovered') });
  const logger = makeLogger();
  const service = createSpeechToText({
    packageDir: () => { throw new Error(`目录坏了 key=${secret}`); },
    configPath: configFile(),
    logger,
  });
  service.configure({ provider: 'aliyun', credentials: { apiKey: secret } });

  assert.deepEqual(service.resolve(), { ok: false, reason: 'voice-provider-missing' });
  assert.deepEqual(service.providers(), []);
  assert.deepEqual(service.setPackageDir(() => { throw new Error(`again ${secret}`); }), { ok: true, changed: false });
  assert.equal(logger.lines.join('\n').includes(secret), false);

  assert.deepEqual(service.setPackageDir(recovered), { ok: true, changed: true });
  assert.equal(service.resolve().provider.name, 'recovered');
  assert.equal(globalThis[recoveredKey].created, 1);
  service.close();
});
