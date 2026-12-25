/**
 * 2026-12-23：无头服务器 core/内置 Node 自更新的定向测试。
 *
 * 清单、下载、解包与 systemctl 全部走假体，不联网、不碰系统目录。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHeadlessCoreUpdater, versionCompare } = require('../src/headless-update.js');

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-headless-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => String(body),
    arrayBuffer: async () => Buffer.from(body),
  };
}

function setupFiles(root, version, { legacy = false } = {}) {
  const dataHome = path.join(root, 'data');
  const resourcesDir = path.join(root, 'resources');
  fs.mkdirSync(dataHome, { recursive: true });
  if (legacy) {
    fs.mkdirSync(path.join(resourcesDir, 'core', 'src'), { recursive: true });
    fs.writeFileSync(path.join(resourcesDir, 'core', 'src', 'server.js'), '// old');
  } else {
    const versionDir = path.join(dataHome, 'packages', `ai-hub-server@${version}`);
    fs.mkdirSync(versionDir, { recursive: true });
    fs.symlinkSync(versionDir, resourcesDir, 'dir');
    fs.writeFileSync(path.join(dataHome, 'headless-core.json'), JSON.stringify({ version }));
  }
  return { dataHome, resourcesDir };
}

function fakeExtractor(dir) {
  const root = path.join(dir, 'squashfs-root', 'resources');
  fs.mkdirSync(path.join(root, 'core', 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'core', 'src', 'server.js'), '// new');
  fs.writeFileSync(path.join(root, 'node'), '// node');
  return Promise.resolve(root);
}

test('版本号按数字段比较，不用字典序', () => {
  assert.ok(versionCompare('0.1.9', '0.1.8') > 0);
  assert.ok(versionCompare('0.1.10', '0.1.9') > 0);
  assert.equal(versionCompare('0.1.9', '0.1.9'), 0);
});

test('多条线路按首段实测速度择胜，只在新版本更高时换代并重启服务', async (t) => {
  const root = tempRoot(t);
  const { dataHome, resourcesDir } = setupFiles(root, '0.1.8');
  const image = 'AI-HUB-Server-0.1.9-linux-x86_64.AppImage';
  const bytes = Buffer.from('fake-appimage-bytes');
  const want = crypto.createHash('sha256').update(bytes).digest('hex');
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(url);
    if (url.endsWith('/core.json')) return fakeResponse('{"version":"0.5.215","desktopVersion":"0.1.9"}');
    if (url.endsWith('/latest.json')) return fakeResponse('{"version":"0.1.9"}');
    if (url.endsWith('/checksums.txt')) return fakeResponse(`${want}  ${image}`);
    if (url.endsWith('/' + image)) {
      if (opts.headers && String(opts.headers.Range).startsWith('bytes=')) {
        await new Promise((ok) => setTimeout(ok, 20));
        return fakeResponse(bytes.subarray(0, 16), { status: 206 });
      }
      return fakeResponse(bytes);
    }
    return fakeResponse('', { status: 404 });
  };
  const spawns = [];
  const spawnImpl = (cmd, args) => { spawns.push([cmd, args]); return { unref() {} }; };
  const updater = createHeadlessCoreUpdater({
    resourcesDir, dataHome, target: 'linux-x86_64',
    manifestUrls: async () => [
      'https://slow.example/d/server/core.json',
      'https://fast.example/d/server/core.json',
    ],
    fetchImpl: async (url, opts) => {
      if (url.includes('slow.example') && opts.headers && opts.headers.Range) {
        await new Promise((ok) => setTimeout(ok, 120));
      }
      return fetchImpl(url, opts);
    },
    extractor: fakeExtractor,
    spawnImpl,
  });
  const plan = await updater.check();
  assert.equal(plan.available, true);
  assert.equal(plan.version, '0.1.9');
  assert.match(plan.base, /fast\.example/);
  assert.equal(plan.want, want);
  const result = await updater.install(plan);
  assert.deepEqual(result, { ok: true, version: '0.1.9', restarting: true });
  assert.equal(fs.readlinkSync(resourcesDir), path.join(dataHome, 'packages', 'ai-hub-server@0.1.9'));
  assert.equal(fs.existsSync(path.join(resourcesDir, 'core', 'src', 'server.js')), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataHome, 'headless-core.json'), 'utf8')).version, '0.1.9');
  assert.deepEqual(spawns, [['/bin/systemctl', ['restart', 'ai-hub-server']]]);
});

test('老安装是普通目录时先挪走再换成软链，不丢旧资源', async (t) => {
  const root = tempRoot(t);
  const { dataHome, resourcesDir } = setupFiles(root, '0.1.8', { legacy: true });
  const image = 'AI-HUB-Server-0.1.9-linux-x86_64.AppImage';
  const bytes = Buffer.from('new');
  const want = crypto.createHash('sha256').update(bytes).digest('hex');
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/latest.json')) return fakeResponse('{"version":"0.1.9"}');
    if (url.endsWith('/checksums.txt')) return fakeResponse(`${want}  ${image}`);
    if (opts.headers && opts.headers.Range) return fakeResponse(bytes, { status: 206 });
    if (url.endsWith('/' + image)) return fakeResponse(bytes);
    return fakeResponse('', { status: 404 });
  };
  const updater = createHeadlessCoreUpdater({
    resourcesDir, dataHome, target: 'linux-x86_64',
    manifestUrls: () => ['https://fast.example/d/server/core.json'],
    fetchImpl,
    extractor: fakeExtractor,
    spawnImpl: () => ({ unref() {} }),
  });
  const plan = await updater.check();
  const result = await updater.install(plan);
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(path.join(dataHome, 'packages', 'ai-hub-server@legacy', 'core', 'src', 'server.js')), true);
  assert.equal(fs.lstatSync(resourcesDir).isSymbolicLink(), true);
});

test('校验和不符或已是最新版时不换代', async (t) => {
  const root = tempRoot(t);
  const { dataHome, resourcesDir } = setupFiles(root, '0.1.9');
  const image = 'AI-HUB-Server-0.1.9-linux-x86_64.AppImage';
  const bytes = Buffer.from('tampered');
  let calls = 0;
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/latest.json')) return fakeResponse('{"version":"0.1.9"}');
    if (url.endsWith('/checksums.txt')) return fakeResponse(`${'0'.repeat(64)}  ${image}`);
    if (opts.headers && opts.headers.Range) return fakeResponse(bytes, { status: 206 });
    if (url.endsWith('/' + image)) { calls += 1; return fakeResponse(bytes); }
    return fakeResponse('', { status: 404 });
  };
  const updater = createHeadlessCoreUpdater({
    resourcesDir, dataHome, target: 'linux-x86_64',
    manifestUrls: () => ['https://fast.example/d/server/core.json'],
    fetchImpl,
    extractor: fakeExtractor,
    spawnImpl: () => { throw new Error('不该重启'); },
  });
  assert.equal((await updater.check()).available, false);
  const bad = await updater.install({ version: '0.1.9', url: `https://fast.example/d/server/${image}`, want: '0'.repeat(64) });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /校验失败/);
  assert.equal(calls, 1);
  assert.equal(fs.readlinkSync(resourcesDir), path.join(dataHome, 'packages', 'ai-hub-server@0.1.9'));
});

test('流式下载路径同样能完成校验与换代', async (t) => {
  const root = tempRoot(t);
  const { dataHome, resourcesDir } = setupFiles(root, '0.1.8');
  const image = 'AI-HUB-Server-0.1.9-linux-x86_64.AppImage';
  const bytes = Buffer.from('streamed-appimage');
  const want = crypto.createHash('sha256').update(bytes).digest('hex');
  const streamResponse = (body, status = 200) => ({
    ok: status >= 200 && status < 300, status,
    text: async () => String(body),
    arrayBuffer: async () => Buffer.from(body),
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => (sent ? { done: true } : (sent = true, { done: false, value: body })),
        };
      },
    },
  });
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/latest.json')) return streamResponse('{"version":"0.1.9"}');
    if (url.endsWith('/checksums.txt')) return streamResponse(`${want}  ${image}`);
    if (opts.headers && opts.headers.Range) return streamResponse(bytes, 206);
    if (url.endsWith('/' + image)) return streamResponse(bytes);
    return streamResponse('', 404);
  };
  const updater = createHeadlessCoreUpdater({
    resourcesDir, dataHome, target: 'linux-x86_64',
    manifestUrls: () => ['https://fast.example/d/server/core.json'],
    fetchImpl,
    extractor: fakeExtractor,
    spawnImpl: () => ({ unref() {} }),
  });
  const result = await updater.install(await updater.check());
  assert.equal(result.ok, true);
  assert.equal(fs.readlinkSync(resourcesDir), path.join(dataHome, 'packages', 'ai-hub-server@0.1.9'));
});

test('首段快但持续慢的线路超时后自动换下一条线路', async (t) => {
  const root = tempRoot(t);
  const { dataHome, resourcesDir } = setupFiles(root, '0.1.8');
  const image = 'AI-HUB-Server-0.1.9-linux-x86_64.AppImage';
  const bytes = Buffer.from('fast-enough-image');
  const want = crypto.createHash('sha256').update(bytes).digest('hex');
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/latest.json')) return fakeResponse('{"version":"0.1.9"}');
    if (url.endsWith('/checksums.txt')) return fakeResponse(`${want}  ${image}`);
    if (opts.headers && opts.headers.Range) return fakeResponse(bytes, { status: 206 });
    if (url.endsWith('/' + image)) {
      if (url.includes('slow.example')) {
        return {
          ok: true, status: 200,
          body: { getReader: () => ({ read: () => new Promise((_, fail) => {
            const onAbort = () => { opts.signal.removeEventListener('abort', onAbort); fail(opts.signal.reason || new Error('aborted')); };
            opts.signal.addEventListener('abort', onAbort);
          }) }) },
        };
      }
      return fakeResponse(bytes);
    }
    return fakeResponse('', { status: 404 });
  };
  const logs = [];
  const updater = createHeadlessCoreUpdater({
    resourcesDir, dataHome, target: 'linux-x86_64',
    manifestUrls: () => ['https://slow.example/d/server/core.json', 'https://fast.example/d/server/core.json'],
    fetchImpl,
    extractor: fakeExtractor,
    spawnImpl: () => ({ unref() {} }),
    slowGraceMs: 20,
    minSteadyBps: 100 * 1024,
    logger: (text) => logs.push(text),
  });
  const result = await updater.install(await updater.check());
  assert.equal(result.ok, true);
  assert.match(logs.join('\n'), /slow\.example.*线路持续速度过慢/s);
  assert.equal(fs.readlinkSync(resourcesDir), path.join(dataHome, 'packages', 'ai-hub-server@0.1.9'));
});

test('换线续传已下载部分，校验和覆盖整份安装包', async (t) => {
  const root = tempRoot(t);
  const { dataHome, resourcesDir } = setupFiles(root, '0.1.8');
  const image = 'AI-HUB-Server-0.1.9-linux-x86_64.AppImage';
  const bytes = Buffer.from('prefix-of-image-suffix-of-image');
  const half = bytes.subarray(0, 15);
  const rest = bytes.subarray(15);
  const want = crypto.createHash('sha256').update(bytes).digest('hex');
  const bodyOf = (buf) => ({
    getReader: () => {
      let sent = false;
      return { read: async () => (sent ? { done: true } : (sent = true, { done: false, value: buf })) };
    },
  });
  const ranges = [];
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/latest.json')) return fakeResponse('{"version":"0.1.9"}');
    if (url.endsWith('/checksums.txt')) return fakeResponse(`${want}  ${image}`);
    if (opts.headers && opts.headers.Range && opts.headers.Range !== 'bytes=0-65535') {
      ranges.push(opts.headers.Range);
      return { ok: true, status: 206, body: bodyOf(rest) };
    }
    if (opts.headers && opts.headers.Range === 'bytes=0-65535') return fakeResponse(bytes, { status: 206 });
    if (url.endsWith('/' + image) && url.includes('slow.example')) {
      return {
        ok: true, status: 200,
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: () => {
                if (!sent) { sent = true; return Promise.resolve({ done: false, value: half }); }
                return new Promise((_, fail) => {
                  const onAbort = () => { opts.signal.removeEventListener('abort', onAbort); fail(opts.signal.reason || new Error('aborted')); };
                  opts.signal.addEventListener('abort', onAbort);
                });
              },
            };
          },
        },
      };
    }
    return fakeResponse('', { status: 404 });
  };
  const updater = createHeadlessCoreUpdater({
    resourcesDir, dataHome, target: 'linux-x86_64',
    manifestUrls: () => ['https://slow.example/d/server/core.json', 'https://fast.example/d/server/core.json'],
    fetchImpl, extractor: fakeExtractor,
    spawnImpl: () => ({ unref() {} }),
    slowGraceMs: 20, minSteadyBps: 100 * 1024,
  });
  const result = await updater.install(await updater.check());
  assert.equal(result.ok, true);
  assert.deepEqual(ranges, ['bytes=15-']);
  assert.equal(fs.readlinkSync(resourcesDir), path.join(dataHome, 'packages', 'ai-hub-server@0.1.9'));
});
