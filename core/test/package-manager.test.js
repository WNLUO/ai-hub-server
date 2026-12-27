/**
 * 2026-12-22：桌面核心服务更新管理的定向测试。
 *
 * 核心包只从我们自己的桌面发布源（core.json + 平台核心包）取，不再经过 npm；
 * 清单、下载、解包命令全部走假体，不联网、不写仓库。
 * 2026-12-26：补版本比较的预发布与构建元数据语义。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createPackageManager,
  chooseStartupPackage,
  compareVersions,
  targetKey,
  PACKAGE_NAME,
  POINTER_SOURCE,
} = require('../src/package-manager.js');

function tempRoot(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-pm-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePkg(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-mobile-plugin', version }));
  fs.writeFileSync(path.join(dir, 'generation.cjs'), 'module.exports.create = () => ({})');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fakeRelease({
  version = '0.5.300',
  body = Buffer.from('core-archive-v1'),
  target = 'darwin-aarch64',
  downloadUrl = 'https://example.test/ai-hub-core.tar.gz',
} = {}) {
  const state = {
    version,
    body,
    target,
    manifestCalls: 0,
    downloadCalls: 0,
    manifestFail: null,
  };
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/core.json')) {
      state.manifestCalls += 1;
      if (state.manifestFail) throw new Error(state.manifestFail);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: state.version,
          desktopVersion: '0.1.2',
          pub_date: new Date().toISOString(),
          platforms: {
            [state.target]: {
              url: downloadUrl,
              sha256: sha256(state.body),
            },
          },
        }),
      };
    }
    state.downloadCalls += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => state.body.buffer.slice(state.body.byteOffset, state.body.byteOffset + state.body.byteLength),
    };
  };
  const tarCalls = [];
  const runCommand = (program, args) => {
    tarCalls.push({ program, args });
    if (program !== 'tar' || args[0] !== '-xzf') throw new Error(`意外的命令: ${program} ${args.join(' ')}`);
    const root = args[args.indexOf('-C') + 1];
    writePkg(path.join(root, 'node_modules', 'dsh-mobile-plugin'), state.version);
    return '';
  };
  return { state, fetchImpl, runCommand, tarCalls };
}

function makeManager(t, release, extra = {}) {
  const root = tempRoot(t, 'root');
  const stateDir = path.join(root, 'state');
  const bundled = path.join(root, 'bundled');
  writePkg(bundled, '0.5.209');
  const manager = createPackageManager({
    rootDir: root,
    stateDir,
    manifestUrl: 'https://example.test/core.json',
    bundledDir: bundled,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: release.fetchImpl,
    runCommand: release.runCommand,
    mirrorPrefixes: [],
    ...extra,
  });
  return { manager, root, stateDir, bundled };
}

test('平台键与桌面发布产物的 target 一致', () => {
  assert.equal(targetKey('darwin', 'arm64'), 'darwin-aarch64');
  assert.equal(targetKey('darwin', 'x64'), 'darwin-x86_64');
  assert.equal(targetKey('win32', 'x64'), 'windows-x86_64');
  assert.equal(targetKey('win32', 'arm64'), 'windows-aarch64');
  assert.equal(targetKey('linux', 'x64'), 'linux-x86_64');
  assert.equal(targetKey('linux', 'arm64'), 'linux-aarch64');
  assert.equal(targetKey('freebsd', 'x64'), '');
});

test('版本比较：数字段按数值，正式版高于同号预发布，构建元数据不参与', () => {
  assert.ok(compareVersions('0.1.10', '0.1.9') > 0);
  assert.ok(compareVersions('0.1.13', '0.1.13-beta.1') > 0);
  assert.ok(compareVersions('0.1.13-beta.2', '0.1.13-beta.1') > 0);
  assert.ok(compareVersions('0.1.13-1', '0.1.13-alpha') < 0);
  assert.equal(compareVersions('0.1.13+sha.2', '0.1.13'), 0);
});

test('check 读自己发布源的清单，只比较随包与已装版本，不写盘', async (t) => {
  const release = fakeRelease({ version: '0.5.300' });
  const { manager, root } = makeManager(t, release);
  const result = await manager.check();

  assert.equal(result.ok, true);
  assert.equal(result.latestVersion, '0.5.300');
  assert.equal(result.currentVersion, '0.5.209');
  assert.equal(result.available, true);
  assert.equal(result.target, 'darwin-aarch64');
  assert.equal(release.state.manifestCalls, 1);
  assert.equal(release.state.downloadCalls, 0);
  assert.equal(manager.status().update.state, 'done');
  assert.equal(fs.existsSync(path.join(root, 'state')), false);
});

test('直连 GitHub 不通时清单与核心包都按顺序回退镜像', async (t) => {
  const github = 'https://github.com/OWNER/REPO/releases/download/tag';
  const release = fakeRelease({ version: '0.5.300', downloadUrl: `${github}/ai-hub-core.tar.gz` });
  const direct = release.fetchImpl;
  const calls = [];
  const mirror = 'https://mirror.test/';
  const fetchImpl = async (url) => {
    const text = String(url);
    calls.push(text);
    if (text.startsWith(mirror)) return direct(text.slice(mirror.length));
    throw new Error('直连不通');
  };
  const { manager } = makeManager(t, release, {
    fetchImpl,
    mirrorPrefixes: [mirror],
    manifestUrl: `${github}/core.json`,
  });
  assert.equal((await manager.check()).ok, true);
  const installed = await manager.install();
  assert.equal(installed.ok, true);
  assert.equal(calls[0], `${github}/core.json`);
  assert.equal(calls[1], `${mirror}${github}/core.json`);
  assert.ok(calls.includes(`${mirror}${github}/ai-hub-core.tar.gz`));
});

test('GitHub 主源挂了自动切到 npm 备源，按各自 sha256 校验并兼容 package/ 布局', async (t) => {
  const githubUrl = 'https://github.com/OWNER/REPO/releases/download/desktop-latest/AI-HUB-Core-0.5.300-darwin-aarch64.tar.gz';
  const npmUrl = 'https://registry.npmjs.org/dsh-mobile-core-darwin_aarch64/-/dsh-mobile-core-darwin_aarch64-0.5.300.tgz';
  const githubBody = Buffer.from('github-core-archive');
  const npmBody = Buffer.from('npm-core-archive');
  const calls = [];
  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.endsWith('/core.json')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          version: '0.5.300',
          platforms: {
            'darwin-aarch64': {
              url: githubUrl,
              sha256: sha256(githubBody),
              sources: [
                { url: githubUrl, sha256: sha256(githubBody) },
                { url: npmUrl, sha256: sha256(npmBody) },
              ],
            },
          },
        }),
      };
    }
    calls.push(text);
    if (text === githubUrl) throw new Error('GitHub 直连不通');
    if (text === npmUrl) return { ok: true, status: 200, arrayBuffer: async () => npmBody.buffer.slice(npmBody.byteOffset, npmBody.byteOffset + npmBody.byteLength) };
    throw new Error(`意外的地址 ${text}`);
  };
  const runCommand = (program, args) => {
    assert.equal(program, 'tar');
    const root = args[args.indexOf('-C') + 1];
    writePkg(path.join(root, 'package', 'node_modules', PACKAGE_NAME), '0.5.300');
    return '';
  };
  const { manager } = makeManager(t, { fetchImpl, runCommand }, { mirrorPrefixes: [], npmMirrorPrefixes: [] });
  const result = await manager.install();
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.5.300');
  assert.deepEqual(calls, [githubUrl, npmUrl], '主源失败才试 npm 备源，不绕道 GitHub 镜像');
  assert.match(result.packageDir, /package[/\\]node_modules[/\\]dsh-mobile-plugin$/);
});

test('备源条目残缺：只丢掉坏的那条，可用的主源照常安装', async (t) => {
  const body = Buffer.from('core-archive-ok');
  const downloadUrl = 'https://example.test/ai-hub-core.tar.gz';
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/core.json')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          version: '0.5.300',
          platforms: {
            'darwin-aarch64': {
              url: downloadUrl,
              sha256: sha256(body),
              sources: [
                { url: downloadUrl, sha256: sha256(body) },
                { url: 'https://registry.npmjs.org/dsh-mobile-core-darwin_aarch64/-/bad.tgz', sha256: 'not-a-sha' },
              ],
            },
          },
        }),
      };
    }
    return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) };
  };
  const runCommand = (program, args) => {
    const root = args[args.indexOf('-C') + 1];
    writePkg(path.join(root, 'node_modules', PACKAGE_NAME), '0.5.300');
    return '';
  };
  const { manager } = makeManager(t, { fetchImpl, runCommand }, { mirrorPrefixes: [], npmMirrorPrefixes: [] });
  const result = await manager.install();
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.5.300');
});

test('GitHub 清单整体不可用时从 npm 清单元数据继续更新', async (t) => {
  const body = Buffer.from('core-from-npm-manifest');
  const npmUrl = 'https://registry.npmjs.org/dsh-mobile-core-darwin_aarch64/-/dsh-mobile-core-darwin_aarch64-0.5.300.tgz';
  const coreManifest = {
    version: '0.5.300',
    platforms: {
      'darwin-aarch64': { url: npmUrl, sha256: sha256(body) },
    },
  };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('registry.npmjs.org/dsh-mobile-core-manifest/latest')) {
      return { ok: true, status: 200, json: async () => ({ name: 'dsh-mobile-core-manifest', version: '0.5.300', coreManifest }) };
    }
    if (String(url) === npmUrl) {
      return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) };
    }
    throw new Error('GitHub 不可达');
  };
  const runCommand = (program, args) => {
    const root = args[args.indexOf('-C') + 1];
    writePkg(path.join(root, 'package', 'node_modules', PACKAGE_NAME), '0.5.300');
    return '';
  };
  const { manager } = makeManager(t, { fetchImpl, runCommand }, {
    manifestUrls: ['https://github.com/OWNER/REPO/releases/download/desktop-latest/core.json', 'https://registry.npmjs.org/dsh-mobile-core-manifest/latest'],
    mirrorPrefixes: [],
    npmMirrorPrefixes: [],
  });
  const checked = await manager.check();
  assert.equal(checked.ok, true);
  assert.equal(checked.latestVersion, '0.5.300');
  const result = await manager.install();
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.5.300');
  assert.ok(calls.includes('https://registry.npmjs.org/dsh-mobile-core-manifest/latest'));
});

test('install 下载核心包、校验、解到版本目录并换指针', async (t) => {
  const release = fakeRelease({ version: '0.5.300' });
  const { manager, stateDir } = makeManager(t, release);
  const checked = await manager.check();
  const result = await manager.install({ version: checked.latestVersion });

  assert.equal(result.ok, true);
  assert.equal(result.version, '0.5.300');
  assert.equal(result.entry, 'generation.cjs');
  assert.ok(result.packageDir.endsWith(path.join('node_modules', 'dsh-mobile-plugin')));
  const installRoot = result.packageDir.split(`${path.sep}node_modules${path.sep}`)[0];
  assert.match(path.basename(installRoot), /^dsh-mobile-plugin@0\.5\.300-[a-z0-9-]+$/);
  assert.equal(release.state.downloadCalls, 1);
  assert.deepEqual(release.tarCalls[0].args.slice(0, 2), ['-xzf', `${installRoot}.tar.gz`]);
  assert.equal(fs.existsSync(`${installRoot}.tar.gz`), false);

  const pointer = JSON.parse(fs.readFileSync(path.join(stateDir, 'current-pointer.json'), 'utf8'));
  assert.equal(pointer.source, POINTER_SOURCE);
  assert.equal(pointer.version, '0.5.300');
  assert.equal(pointer.dir, result.packageDir);

  const status = manager.status();
  assert.equal(status.current.version, '0.5.300');
  assert.equal(status.current.loaded, true);
  assert.equal(status.history.length, 1);

  const again = await manager.check();
  assert.equal(again.available, false);
  assert.equal(again.currentVersion, '0.5.300');
});

test('随包比已装版本新时，以随包为准判断要不要更新', async (t) => {
  const release = fakeRelease({ version: '0.5.208' });
  const { manager } = makeManager(t, release);
  const result = await manager.check();
  assert.equal(result.available, false);
  assert.equal(result.currentVersion, '0.5.209');
});

test('下载内容与清单 sha256 对不上：不换指针、清理半成品', async (t) => {
  const release = fakeRelease({ version: '0.5.300' });
  const { manager, root, stateDir, bundled } = makeManager(t, release);
  const ok = await manager.install();
  assert.equal(ok.ok, true);
  const pointerPath = path.join(stateDir, 'current-pointer.json');
  const before = fs.readFileSync(pointerPath, 'utf8');

  release.state.version = '0.5.301';
  release.state.body = Buffer.from('core-archive-v2');
  const tampered = async (url) => {
    if (String(url).endsWith('/core.json')) return release.fetchImpl(url);
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('other-bytes').buffer };
  };
  const bad = createPackageManager({
    rootDir: root,
    stateDir,
    manifestUrl: 'https://example.test/core.json',
    bundledDir: bundled,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: tampered,
    runCommand: release.runCommand,
    mirrorPrefixes: [],
  });
  const failed = await bad.install();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /校验不通过/);
  assert.equal(fs.readFileSync(pointerPath, 'utf8'), before);
  const packages = fs.readdirSync(path.join(stateDir, 'packages'));
  assert.equal(packages.some((name) => name.includes('0.5.301')), false);
  assert.equal(fs.readdirSync(path.join(stateDir, 'packages')).some((name) => name.endsWith('.tar.gz')), false);
});

test('旧版 npm 指针不再参与启动择新，随包那份继续用', async (t) => {
  const root = tempRoot(t, 'legacy');
  const stateDir = path.join(root, 'state');
  const bundled = path.join(root, 'bundled');
  writePkg(bundled, '0.5.209');
  const legacyDir = path.join(stateDir, 'packages', 'dsh-mobile-plugin@0.5.399-old', 'node_modules', 'dsh-mobile-plugin');
  writePkg(legacyDir, '0.5.399');
  fs.writeFileSync(path.join(stateDir, 'current-pointer.json'), JSON.stringify({
    id: 'dsh-mobile-plugin@0.5.399',
    name: 'dsh-mobile-plugin',
    version: '0.5.399',
    dir: legacyDir,
    at: new Date().toISOString(),
  }));

  const release = fakeRelease({ version: '0.5.209' });
  const manager = createPackageManager({
    rootDir: root,
    stateDir,
    manifestUrl: 'https://example.test/core.json',
    bundledDir: bundled,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: release.fetchImpl,
    runCommand: release.runCommand,
    mirrorPrefixes: [],
  });
  assert.equal(manager.status().current.id, null);
  const chosen = chooseStartupPackage({ bundledDir: bundled, current: manager.status().current });
  assert.equal(chosen.dir, bundled);
  assert.equal(chosen.source, 'bundled');
});

test('清单取不到：check 可重试并记下原因', async (t) => {
  const release = fakeRelease();
  release.state.manifestFail = '网络不可用';
  const logs = [];
  const { manager } = makeManager(t, release, { logger: (message) => logs.push(message) });
  const result = await manager.check();
  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  assert.match(result.error, /网络不可用/);
  assert.equal(manager.status().update.state, 'failed');
  assert.equal(manager.status().update.retryable, true);
  assert.match(logs.join('\n'), /网络不可用/);
});

test('清单里没有当前平台的包：拒绝安装', async (t) => {
  const release = fakeRelease({ target: 'windows-x86_64' });
  const { manager } = makeManager(t, release);
  const checked = await manager.check();
  assert.equal(checked.ok, false);
  const installed = await manager.install();
  assert.equal(installed.ok, false);
  assert.equal(installed.retryable, true);
});

test('rollback 切回历史版本，未知 id 不动指针', async (t) => {
  const release = fakeRelease({ version: '0.5.300' });
  const { manager } = makeManager(t, release);
  const v1 = await manager.install();
  assert.equal(v1.ok, true);
  release.state.version = '0.5.301';
  release.state.body = Buffer.from('core-archive-v2');
  const v2 = await manager.install();
  assert.equal(v2.ok, true);
  assert.equal(manager.status().current.version, '0.5.301');

  const back = await manager.rollback({ id: 'dsh-mobile-plugin@0.5.300' });
  assert.equal(back.ok, true);
  assert.equal(back.packageDir, v1.packageDir);
  assert.equal(manager.status().current.version, '0.5.300');
  const missing = await manager.rollback({ id: 'dsh-mobile-plugin@9.9.9' });
  assert.equal(missing.ok, false);
  assert.equal(manager.status().current.version, '0.5.300');
});

test('核心包装到一半失败：不留下版本目录、指针不变', async (t) => {
  const release = fakeRelease({ version: '0.5.300' });
  const { manager, root, stateDir, bundled } = makeManager(t, release);
  const ok = await manager.install();
  assert.equal(ok.ok, true);
  const pointerPath = path.join(stateDir, 'current-pointer.json');
  const before = fs.readFileSync(pointerPath, 'utf8');

  release.state.version = '0.5.301';
  release.state.body = Buffer.from('core-archive-v2');
  const failingTar = () => { throw new Error('模拟解包失败'); };
  const restarted = createPackageManager({
    rootDir: root,
    stateDir,
    manifestUrl: 'https://example.test/core.json',
    bundledDir: bundled,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: release.fetchImpl,
    runCommand: failingTar,
    mirrorPrefixes: [],
  });
  const failed = await restarted.install();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /模拟解包失败/);
  assert.equal(fs.readFileSync(pointerPath, 'utf8'), before);
  assert.equal(fs.readdirSync(path.join(stateDir, 'packages')).some((name) => name.includes('0.5.301')), false);
});

// 2026-12-20：启动时装载哪一份核心包 —— 装过的更新版必须跨重启生效，随包那份是基线。
{
  const fakeFs = (versions) => ({
    readFileSync(file) {
      const key = String(file);
      if (!(key in versions)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return JSON.stringify({ name: 'dsh-mobile-plugin', version: versions[key] });
    },
  });

  test('只有随包那份：用它', () => {
    const chosen = chooseStartupPackage({
      bundledDir: '/app/resources/plugin',
      current: null,
      fs: fakeFs({ '/app/resources/plugin/package.json': '0.5.206' }),
    });
    assert.deepEqual(chosen, { dir: '/app/resources/plugin', source: 'bundled', version: '0.5.206' });
  });

  test('装过的版本更新：用装的那份（重启不再退回随包）', () => {
    const chosen = chooseStartupPackage({
      bundledDir: '/app/resources/plugin',
      current: { dir: '/home/.dsh-desktop/packages/dsh-mobile-plugin@0.5.210-abc' },
      fs: fakeFs({
        '/app/resources/plugin/package.json': '0.5.206',
        '/home/.dsh-desktop/packages/dsh-mobile-plugin@0.5.210-abc/package.json': '0.5.210',
      }),
    });
    assert.equal(chosen.dir, '/home/.dsh-desktop/packages/dsh-mobile-plugin@0.5.210-abc');
    assert.equal(chosen.source, 'installed');
  });

  test('应用整体升级后随包那份更新：指针旧了也不退回旧版', () => {
    const chosen = chooseStartupPackage({
      bundledDir: '/app/resources/plugin',
      current: { dir: '/home/.dsh-desktop/packages/dsh-mobile-plugin@0.5.210-abc' },
      fs: fakeFs({
        '/app/resources/plugin/package.json': '0.5.212',
        '/home/.dsh-desktop/packages/dsh-mobile-plugin@0.5.210-abc/package.json': '0.5.210',
      }),
    });
    assert.equal(chosen.dir, '/app/resources/plugin');
    assert.equal(chosen.source, 'bundled');
  });

  test('版本一样时用随包的：同号以应用内那份为准', () => {
    const chosen = chooseStartupPackage({
      bundledDir: '/app/resources/plugin',
      current: { dir: '/home/.dsh-desktop/packages/same' },
      fs: fakeFs({
        '/app/resources/plugin/package.json': '0.5.206',
        '/home/.dsh-desktop/packages/same/package.json': '0.5.206',
      }),
    });
    assert.equal(chosen.source, 'bundled');
  });

  test('指针目录坏掉时退回随包的，不把启动拖挂', () => {
    const chosen = chooseStartupPackage({
      bundledDir: '/app/resources/plugin',
      current: { dir: '/home/.dsh-desktop/packages/broken' },
      fs: fakeFs({ '/app/resources/plugin/package.json': '0.5.206' }),
    });
    assert.equal(chosen.dir, '/app/resources/plugin');
  });

  test('没有随包目录（开发期）但有装的：用装的', () => {
    const chosen = chooseStartupPackage({
      bundledDir: null,
      current: { dir: '/home/.dsh-desktop/packages/dev' },
      fs: fakeFs({ '/home/.dsh-desktop/packages/dev/package.json': '0.5.210' }),
    });
    assert.equal(chosen.dir, '/home/.dsh-desktop/packages/dev');
  });

  test('两份都没有：回 null，交给调用方报错', () => {
    assert.equal(chooseStartupPackage({ bundledDir: null, current: null, fs: fakeFs({}) }), null);
  });
}
