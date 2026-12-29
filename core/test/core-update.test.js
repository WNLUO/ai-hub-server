'use strict';

// 2026-12-25：完整核心静默换代的守卫——版本比较、校验、版本目录与指针、失败不切指针。
// 全程用临时目录与本地 HTTP，不碰用户数据目录、不触发真实进程重启。
// 2026-12-26：补指针写失败清理半成品目录、指针落地后重启失败不回滚新版本。
// 2026-12-28：清单请求带时间戳绕缓存，测试服务按路径而非整条查询串取文件。
// 2026-12-29：补清单并发探测、按版本择优与阶段上报的守卫。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createCoreUpdater } = require('../src/core-update.js');

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeResourceRoot(dir, version) {
  fs.mkdirSync(path.join(dir, 'core', 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'plugin', 'node_modules', 'dsh-mobile-plugin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(dir, 'core', 'src', 'server.js'), '// core\n');
  fs.writeFileSync(path.join(dir, 'dist', 'index.html'), '<html></html>\n');
  writeJson(path.join(dir, 'plugin', 'node_modules', 'dsh-mobile-plugin', 'package.json'), { version });
  return dir;
}

function serveFiles(t, files) {
  const server = http.createServer((req, res) => {
    const body = files[(req.url || '').split('?')[0]];
    if (!body) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200);
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function tarGzOf(srcDir) {
  const out = path.join(os.tmpdir(), `core-update-test-${Date.now()}-${process.pid}.tar.gz`);
  execFileSync('tar', ['-czf', out, '-C', path.dirname(srcDir), path.basename(srcDir)]);
  const buf = fs.readFileSync(out);
  fs.rmSync(out, { force: true });
  return buf;
}

test('桌面核心换代：只切版本目录与指针并重启子进程，不动外壳', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bundled = makeResourceRoot(path.join(tmp, 'bundled'), '0.5.222');
  const next = makeResourceRoot(path.join(tmp, 'stage', 'resources'), '0.5.223');
  const archive = tarGzOf(next);
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
  const files = { '/core.tar.gz': archive };
  const origin = await serveFiles(t, files);
  files['/core.json'] = Buffer.from(JSON.stringify({
    version: '0.5.223',
    platforms: { 'darwin-arm64': { url: `${origin}/core.tar.gz`, sha256 } },
  }));

  let restarts = 0;
  const updater = createCoreUpdater({
    dataHome: path.join(tmp, 'home'),
    resourcesDir: bundled,
    manifestUrls: () => [`${origin}/core.json`],
    target: 'darwin-arm64',
    runCommand: (program, argv) => execFileSync(program, argv),
    restart: () => { restarts += 1; },
  });

  assert.equal(updater.currentVersion(), '0.5.222');
  const plan = await updater.check();
  assert.equal(plan.ok, true);
  assert.equal(plan.available, true);
  assert.equal(plan.latestVersion, '0.5.223');

  const result = await updater.install(plan);
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.5.223');
  assert.equal(restarts, 1);
  const pointer = updater.pointer();
  assert.equal(pointer.version, '0.5.223');
  assert.ok(fs.existsSync(path.join(pointer.dir, 'core', 'src', 'server.js')));
  assert.ok(fs.existsSync(path.join(pointer.dir, 'dist', 'index.html')));
  assert.ok(fs.existsSync(path.join(pointer.dir, 'node')));

  // 换代成功后不留下压缩包和临时解包目录。
  const versionsDir = path.join(tmp, 'home', 'versions');
  const leftovers = fs.readdirSync(versionsDir).filter((name) => !name.includes('-resources-'));
  assert.deepEqual(leftovers, []);

  const again = await updater.check();
  assert.equal(again.ok, true);
  assert.equal(again.available, false);
});

test('核心包校验不通过时不切指针、不重启', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bundled = makeResourceRoot(path.join(tmp, 'bundled'), '0.5.222');
  const files = { '/core.tar.gz': Buffer.from('not-a-valid-archive') };
  const origin = await serveFiles(t, files);
  files['/core.json'] = Buffer.from(JSON.stringify({
    version: '0.5.223',
    platforms: { 'darwin-arm64': { url: `${origin}/core.tar.gz`, sha256: 'b'.repeat(64) } },
  }));

  let restarts = 0;
  const updater = createCoreUpdater({
    dataHome: path.join(tmp, 'home'),
    resourcesDir: bundled,
    manifestUrls: () => [`${origin}/core.json`],
    target: 'darwin-arm64',
    restart: () => { restarts += 1; },
  });
  const plan = await updater.check();
  const result = await updater.install(plan);
  assert.equal(result.ok, false);
  assert.equal(restarts, 0);
  assert.equal(updater.pointer(), null);
});

// 2026-12-26：安装要能自己解包。之前漏传执行器时，下载完会在 tar 这一步报
// 「runCommand is not a function」，换代的错误原因藏在后台没人看见。
test('不传执行器时用内置的 tar 执行器完成换代', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bundled = makeResourceRoot(path.join(tmp, 'bundled'), '0.5.222');
  const next = makeResourceRoot(path.join(tmp, 'stage', 'resources'), '0.5.223');
  const archive = tarGzOf(next);
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
  const files = { '/core.tar.gz': archive };
  const origin = await serveFiles(t, files);
  files['/core.json'] = Buffer.from(JSON.stringify({
    version: '0.5.223',
    platforms: { 'darwin-arm64': { url: `${origin}/core.tar.gz`, sha256 } },
  }));

  let restarts = 0;
  const updater = createCoreUpdater({
    dataHome: path.join(tmp, 'home'),
    resourcesDir: bundled,
    manifestUrls: () => [`${origin}/core.json`],
    target: 'darwin-arm64',
    restart: () => { restarts += 1; },
  });
  const plan = await updater.check();
  const result = await updater.install(plan);
  assert.equal(result.ok, true, result.error || '');
  assert.equal(restarts, 1);
  assert.equal(updater.pointer().version, '0.5.223');
});

test('指针写不进去时清掉已解好的新版本目录，不留下半成品', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bundled = makeResourceRoot(path.join(tmp, 'bundled'), '0.5.222');
  const next = makeResourceRoot(path.join(tmp, 'stage', 'resources'), '0.5.223');
  const archive = tarGzOf(next);
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
  const files = { '/core.tar.gz': archive };
  const origin = await serveFiles(t, files);
  files['/core.json'] = Buffer.from(JSON.stringify({
    version: '0.5.223',
    platforms: { 'darwin-arm64': { url: `${origin}/core.tar.gz`, sha256 } },
  }));
  const dataHome = path.join(tmp, 'home');
  fs.mkdirSync(path.join(dataHome, 'current-resources.json'), { recursive: true });

  let restarts = 0;
  const updater = createCoreUpdater({
    dataHome,
    resourcesDir: bundled,
    manifestUrls: () => [`${origin}/core.json`],
    target: 'darwin-arm64',
    runCommand: (program, argv) => execFileSync(program, argv),
    restart: () => { restarts += 1; },
  });
  const plan = await updater.check();
  assert.equal(plan.available, true);
  const result = await updater.install(plan);
  assert.equal(result.ok, false);
  assert.equal(restarts, 0);
  assert.deepEqual(fs.readdirSync(path.join(dataHome, 'versions')), []);
  assert.deepEqual(fs.readdirSync(dataHome).filter((name) => name.includes('.next-')), []);
});

test('指针已切换后重启失败不回滚新版本', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bundled = makeResourceRoot(path.join(tmp, 'bundled'), '0.5.222');
  const next = makeResourceRoot(path.join(tmp, 'stage', 'resources'), '0.5.223');
  const archive = tarGzOf(next);
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
  const files = { '/core.tar.gz': archive };
  const origin = await serveFiles(t, files);
  files['/core.json'] = Buffer.from(JSON.stringify({
    version: '0.5.223',
    platforms: { 'darwin-arm64': { url: `${origin}/core.tar.gz`, sha256 } },
  }));

  const updater = createCoreUpdater({
    dataHome: path.join(tmp, 'home'),
    resourcesDir: bundled,
    manifestUrls: () => [`${origin}/core.json`],
    target: 'darwin-arm64',
    runCommand: (program, argv) => execFileSync(program, argv),
    restart: () => { throw new Error('模拟重启失败'); },
  });
  const result = await updater.install(await updater.check());
  assert.equal(result.ok, true, result.error || '');
  assert.equal(result.restarting, false);
  assert.equal(updater.pointer().version, '0.5.223');
  assert.ok(fs.existsSync(path.join(updater.pointer().dir, 'core', 'src', 'server.js')));
});

test('清单并发探测并按版本择优，死线路和旧缓存不拖慢也不把用户留旧版', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bundled = makeResourceRoot(path.join(tmp, 'bundled'), '0.5.222');
  const seen = [];
  const manifest = (version) => ({
    ok: true,
    json: async () => ({ version, platforms: { 'darwin-arm64': { url: 'http://unused/core.tar.gz', sha256: 'a'.repeat(64) } } }),
  });
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.includes('/dead/')) throw new Error('连接超时');
    if (url.includes('/old/')) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return manifest('0.5.223');
    }
    return manifest('0.5.225');
  };
  const stages = [];
  const updater = createCoreUpdater({
    dataHome: path.join(tmp, 'home'),
    resourcesDir: bundled,
    manifestUrls: () => ['http://dead/core.json', 'http://new/core.json', 'http://old/core.json'],
    fetchImpl,
    target: 'darwin-arm64',
    onStage: (text) => stages.push(text),
  });

  const started = Date.now();
  const plan = await updater.check();
  const elapsed = Date.now() - started;
  assert.equal(plan.ok, true);
  assert.equal(plan.available, true);
  assert.equal(plan.latestVersion, '0.5.225', '应选中版本更高的清单，而不是先返回的旧缓存');
  assert.equal(seen.length, 3, '所有候选清单都并发发出，不等死线路结束才发下一条');
  assert.ok(elapsed < 1000, `并发探测不应串行累加超时，实际 ${elapsed}ms`);
  assert.deepEqual(stages, ['正在检查核心清单']);
});

test('核心包下载阶段上报给界面', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bundled = makeResourceRoot(path.join(tmp, 'bundled'), '0.5.222');
  const stages = [];
  const updater = createCoreUpdater({
    dataHome: path.join(tmp, 'home'),
    resourcesDir: bundled,
    manifestUrls: () => ['http://unused/core.json'],
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ version: '0.5.223', platforms: { 'darwin-arm64': { url: 'http://unused/core.tar.gz', sha256: 'a'.repeat(64) } } }),
    }),
    target: 'darwin-arm64',
    onStage: (text) => stages.push(text),
  });
  const plan = await updater.check();
  const result = await updater.install(plan);
  assert.equal(result.ok, false);
  assert.deepEqual(stages, ['正在检查核心清单', '正在下载核心包']);
});
