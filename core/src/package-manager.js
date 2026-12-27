/**
 * 2026-12-22：桌面端核心服务（移动端插件）的更新管理。
 * 2026-12-23：核心清单的平台项支持多源（GitHub 核心包 + npm 核心平台包），按源顺序回退、各自校验 sha256。
 * 单条源坏掉只跳过那一条，不连累其它源；每条源的首个候选 60 秒、镜像 5 分钟。
 * 2026-12-23：清单本身也做双源——GitHub 固定 tag 与 npm 的 core-manifest 元数据，任一可用即可更新。
 *
 * 核心服务随桌面端安装包带一份出厂版；更新只认我们自己的桌面发布源里的核心清单与
 * 按平台打好的核心包，不再从 npm 查版本、也不再执行 npm 装包。装好的版本落在桌面
 * 数据目录的 packages 下，成功后原子换指针；启动时按版本与随包那份择新（见
 * chooseStartupPackage）。历史里只认本渠道装过的版本，旧版从 npm 装下的指针会被
 * 忽略，不会盖住随包版本。
 * 2026-12-26：版本比较按 semver 处理预发布与构建元数据。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const PACKAGE_NAME = 'dsh-mobile-plugin';
const DEFAULT_ENTRY = 'generation.cjs';
const POINTER_SOURCE = 'core-release';
const DEFAULT_MANIFEST_URL = 'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/core.json';
const DEFAULT_NPM_MANIFEST_URL = 'https://registry.npmjs.org/dsh-mobile-core-manifest/latest';
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
/** 国内直连 GitHub 下载经常超时或被重置；清单与核心包都按这个顺序回退，和插件下载用同一批镜像。 */
const GITHUB_MIRROR_PREFIXES = Object.freeze([
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://ghproxy.net/',
  'https://ghfast.top/',
]);
/** npm 官方源不可用时的国内镜像。 */
const NPM_MIRROR_PREFIXES = Object.freeze([
  'https://registry.npmmirror.com/',
]);
const MANIFEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_DIRECT_TIMEOUT_MS = 60_000;
const DOWNLOAD_MIRROR_TIMEOUT_MS = 300_000;

const TARGET_KEYS = {
  'darwin-arm64': 'darwin-aarch64',
  'darwin-x64': 'darwin-x86_64',
  'win32-x64': 'windows-x86_64',
  'win32-arm64': 'windows-aarch64',
  'linux-x64': 'linux-x86_64',
  'linux-arm64': 'linux-aarch64',
};

function targetKey(platform = process.platform, arch = process.arch) {
  return TARGET_KEYS[`${platform}-${arch}`] || '';
}

function validateVersion(value) {
  const version = String(value || '');
  if (!VERSION_RE.test(version) || version.includes('..')) throw new Error(`非法版本: ${version}`);
  return version;
}

function stdoutOf(result) {
  if (typeof result === 'string') return result.trim();
  if (result && typeof result === 'object' && typeof result.stdout === 'string') return result.stdout.trim();
  return '';
}

function defaultRunCommand(program, args, opts = {}) {
  const child = spawnSync(program, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${program} 执行失败: ${(child.stderr || '').trim() || child.status}`);
  return child.stdout;
}

function compareVersions(a, b) {
  // 2026-12-26：按 semver 的规则比：先比数字段，再比预发布段；正式版高于同号预发布，
  // 构建元数据不参与比较。旧实现把 "0.1.13-beta.1" 拆成 0.1.0，会把预发布当新版。
  const parse = (value) => {
    const raw = String(value || '').trim().split('+')[0];
    const dash = raw.indexOf('-');
    return {
      core: (dash >= 0 ? raw.slice(0, dash) : raw).split('.'),
      pre: dash >= 0 && raw.slice(dash + 1) ? raw.slice(dash + 1).split('.') : [],
    };
  };
  const left = parse(a);
  const right = parse(b);
  const coreLength = Math.max(left.core.length, right.core.length);
  for (let i = 0; i < coreLength; i += 1) {
    const x = left.core[i] === undefined ? '0' : left.core[i];
    const y = right.core[i] === undefined ? '0' : right.core[i];
    if (x === y) continue;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) < Number(y) ? -1 : 1;
    return x < y ? -1 : 1;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function makeStamper() {
  let seq = 0;
  return () => {
    seq += 1;
    return `${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 6)}`;
  };
}

function writePointerAtomic(pointerPath, payload, stamp) {
  const tmp = `${pointerPath}.${stamp}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, pointerPath);
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 临时文件清理失败不影响旧指针 */ }
    throw error;
  }
}

function readVersion(dir) {
  if (!dir) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return raw && typeof raw.version === 'string' ? raw.version : null;
  } catch {
    return null;
  }
}

/** 核心清单只收自家发布源里的形状：版本号、平台表、每个平台的地址与 sha256。 */
function validateManifest(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('核心更新清单格式不对');
  const version = validateVersion(raw.version);
  if (!raw.platforms || typeof raw.platforms !== 'object') throw new Error('核心更新清单缺少平台表');
  return { version, platforms: raw.platforms };
}

/**
 * 平台项可以写 `sources: [{ url, sha256 }]`，也可以只写旧版的 `url` + `sha256`。
 * 每份源各自带自己的 sha256：GitHub 核心包与 npm 平台包是两种打包布局，字节不同。
 */
function validatePlatformEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new Error('核心更新清单里这个平台没有包');
  const rawSources = Array.isArray(entry.sources) && entry.sources.length
    ? entry.sources
    : [{ url: entry.url, sha256: entry.sha256 }];
  // 单条源缺字段或格式不对只丢掉它：备源写错不该让可用的主源也装不上。
  const sources = [];
  for (const item of rawSources) {
    if (!item || typeof item !== 'object') continue;
    const url = String(item.url || '');
    const sha256 = String(item.sha256 || '').toLowerCase();
    if (/^https:\/\//.test(url) && SHA256_RE.test(sha256)) sources.push({ url, sha256 });
  }
  if (!sources.length) throw new Error('核心更新清单里这个平台没有可用的包');
  return { sources };
}

/** 一条地址按所属服务展开镜像前缀。 */
function mirrorUrls(url, prefixes) {
  const text = String(url || '');
  const list = [text];
  for (const raw of prefixes || []) {
    const prefix = String(raw || '').trim();
    if (prefix) list.push(prefix.replace(/\/+$/, '') + '/' + text);
  }
  return [...new Set(list)];
}

/** 逐源展开候选地址：GitHub 源附 GitHub 镜像，npm 源附 npm 镜像，每条都带各自的 sha256。 */
function candidateUrls(sources, { githubMirrors = GITHUB_MIRROR_PREFIXES, npmMirrors = NPM_MIRROR_PREFIXES } = {}) {
  const list = [];
  for (const source of sources || []) {
    const text = String(source.url || '');
    const mirrors = /^https:\/\/github\.com\//.test(text) ? githubMirrors
      : /^https:\/\/registry\.npmjs\.org\//.test(text) ? npmMirrors : [];
    mirrorUrls(text, mirrors).forEach((candidate, index) => {
      if (candidate && !list.some((item) => item.url === candidate)) {
        list.push({ url: candidate, sha256: source.sha256, firstOfSource: index === 0 });
      }
    });
  }
  return list;
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

function createPackageManager({
  rootDir = process.cwd(),
  stateDir: stateDirOption = '',
  manifestUrl,
  manifestUrls,
  bundledDir = '',
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
  runCommand = defaultRunCommand,
  logger = () => {},
  mirrorPrefixes = GITHUB_MIRROR_PREFIXES,
  npmMirrorPrefixes = NPM_MIRROR_PREFIXES,
} = {}) {
  const base = path.resolve(String(rootDir));
  // 装好的核心与指针落在桌面数据目录，不能跟着 .app 走：应用升级会把包内目录整份换掉。
  const stateDir = stateDirOption ? path.resolve(String(stateDirOption)) : path.join(base, '.dsh-desktop');
  const packagesDir = path.join(stateDir, 'packages');
  const pointerPath = path.join(stateDir, 'current-pointer.json');
  const stamp = makeStamper();
  const log = typeof logger === 'function' ? logger : () => {};
  const target = targetKey(platform, arch);
  const resolvedManifestUrls = manifestUrls
    ? (typeof manifestUrls === 'function' ? manifestUrls() : manifestUrls)
    : (manifestUrl ? [manifestUrl] : [DEFAULT_MANIFEST_URL, DEFAULT_NPM_MANIFEST_URL]);
  const history = [];
  const update = { state: 'idle', available: false, latestVersion: null, retryable: false };

  function bundledDirectory() {
    try {
      const raw = typeof bundledDir === 'function' ? bundledDir() : bundledDir;
      return raw ? path.resolve(String(raw)) : '';
    } catch {
      return '';
    }
  }

  function isUsable(dir) {
    if (typeof dir !== 'string') return false;
    const abs = path.resolve(dir);
    if (!abs.startsWith(packagesDir + path.sep)) return false;
    return fs.existsSync(path.join(abs, 'package.json'));
  }

  function loadCurrent() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(pointerPath, 'utf8')); } catch { return null; }
    if (!raw || typeof raw.dir !== 'string' || typeof raw.name !== 'string') return null;
    // 旧版桌面从 npm 装过核心；那条线已经停掉，旧指针不再参与启动择新。
    if (raw.source !== POINTER_SOURCE) return null;
    const dir = path.resolve(raw.dir);
    if (!dir.startsWith(packagesDir + path.sep)) return null;
    return {
      id: String(raw.id || `${raw.name}@${raw.version || ''}`),
      name: raw.name,
      version: String(raw.version || ''),
      dir,
      entry: typeof raw.entry === 'string' && raw.entry ? raw.entry : DEFAULT_ENTRY,
      source: POINTER_SOURCE,
      at: String(raw.at || ''),
    };
  }

  let current = loadCurrent();
  if (current) history.push({ ...current });

  async function run(program, args) {
    return stdoutOf(await runCommand(program, args, { cwd: base }));
  }

  async function fetchManifest() {
    const urls = typeof resolvedManifestUrls === 'function' ? resolvedManifestUrls() : resolvedManifestUrls;
    if (!Array.isArray(urls) || !urls.length) throw new Error('没有配置核心更新清单地址');
    if (typeof fetchImpl !== 'function') throw new Error('当前运行环境没有 fetch');
    let lastError = null;
    for (const entry of urls) {
      const url = typeof entry === 'function' ? entry() : entry;
      if (!url) continue;
      const text = String(url);
      const mirrors = /^https:\/\/github\.com\//.test(text) ? mirrorPrefixes
        : /^https:\/\/registry\.npmjs\.org\//.test(text) ? npmMirrorPrefixes : [];
      for (const candidate of mirrorUrls(text, mirrors)) {
        try {
          const response = await fetchImpl(candidate, {
            redirect: 'follow',
            signal: timeoutSignal(MANIFEST_TIMEOUT_MS),
          });
          if (!response || response.ok !== true) throw new Error(`HTTP ${response ? response.status : 0}`);
          const raw = await response.json();
          // npm 的 core-manifest 是包元数据，清单盖在 coreManifest 字段上。
          return validateManifest(raw && raw.coreManifest ? raw.coreManifest : raw);
        } catch (error) {
          lastError = error;
        }
      }
    }
    throw new Error(`取不到核心更新清单（${lastError && lastError.message ? lastError.message : '网络不可用'}）`);
  }

  function currentVersion() {
    const installed = current && current.version ? current.version : '';
    const bundled = readVersion(bundledDirectory()) || '';
    return compareVersions(bundled, installed) > 0 ? bundled : installed;
  }

  function status() {
    return {
      ok: true,
      current: current
        ? {
          id: current.id,
          name: current.name,
          version: current.version,
          dir: current.dir,
          loaded: isUsable(current.dir),
        }
        : { id: null, name: null, version: null, dir: null, loaded: false },
      update: { ...update },
      history: history.map(({ id, name, version, dir, at }) => ({ id, name, version, dir, at })),
    };
  }

  async function check() {
    update.state = 'checking';
    delete update.failure;
    update.retryable = false;
    try {
      if (!target) throw new Error(`不支持的平台: ${platform}-${arch}`);
      const manifest = await fetchManifest();
      validatePlatformEntry(manifest.platforms[target]);
      const latest = manifest.version;
      const running = currentVersion();
      update.state = 'done';
      update.latestVersion = latest;
      update.available = compareVersions(latest, running) > 0;
      return {
        ok: true,
        name: PACKAGE_NAME,
        target,
        latestVersion: latest,
        currentVersion: running || null,
        available: update.available,
      };
    } catch (error) {
      update.state = 'failed';
      update.retryable = true;
      update.failure = error.message;
      log(`检查核心更新失败: ${error.message}`);
      return { ok: false, error: error.message, retryable: true };
    }
  }

  async function install(options = {}) {
    const token = stamp();
    update.state = 'installing';
    delete update.failure;
    update.retryable = false;
    let installRoot = '';
    let archive = '';
    try {
      if (!target) throw new Error(`不支持的平台: ${platform}-${arch}`);
      const manifest = await fetchManifest();
      const entry = validatePlatformEntry(manifest.platforms[target]);
      const version = validateVersion(manifest.version);
      if (options.version && String(options.version) !== version) {
        throw new Error(`核心更新清单已变成 ${version}，不能装 ${options.version}`);
      }
      const entryName = typeof options.entry === 'string' && options.entry ? options.entry : DEFAULT_ENTRY;
      installRoot = path.join(packagesDir, `${PACKAGE_NAME}@${version}-${token}`);
      archive = `${installRoot}.tar.gz`;
      fs.mkdirSync(packagesDir, { recursive: true });
      const candidates = candidateUrls(entry.sources, { githubMirrors: mirrorPrefixes, npmMirrors: npmMirrorPrefixes });
      let buffer = null;
      let lastError = null;
      for (const candidate of candidates) {
        try {
          const response = await fetchImpl(candidate.url, {
            redirect: 'follow',
            signal: timeoutSignal(candidate.firstOfSource ? DOWNLOAD_DIRECT_TIMEOUT_MS : DOWNLOAD_MIRROR_TIMEOUT_MS),
          });
          if (!response || response.ok !== true) throw new Error(`HTTP ${response ? response.status : 0}`);
          const candidateBuffer = Buffer.from(await response.arrayBuffer());
          const digest = crypto.createHash('sha256').update(candidateBuffer).digest('hex');
          if (digest !== candidate.sha256) throw new Error('核心包校验不通过，可能下载不完整');
          buffer = candidateBuffer;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!buffer) throw new Error(`下载核心包失败（${lastError && lastError.message ? lastError.message : '网络不可用'}）`);
      fs.writeFileSync(archive, buffer);
      fs.mkdirSync(installRoot, { recursive: true });
      await run('tar', ['-xzf', archive, '-C', installRoot]);
      // GitHub 核心包把 node_modules 放在根；npm 平台包按 npm 规范多一层 package/。
      const packageDir = [
        path.join(installRoot, 'node_modules', PACKAGE_NAME),
        path.join(installRoot, 'package', 'node_modules', PACKAGE_NAME),
      ].find((dir) => readVersion(dir)) || path.join(installRoot, 'node_modules', PACKAGE_NAME);
      const installedVersion = readVersion(packageDir);
      if (!installedVersion) throw new Error('核心包里没有插件包');
      if (installedVersion !== version) throw new Error(`核心包版本 ${installedVersion} 与清单 ${version} 不一致`);
      const record = {
        id: `${PACKAGE_NAME}@${version}`,
        name: PACKAGE_NAME,
        version,
        dir: packageDir,
        entry: entryName,
        source: POINTER_SOURCE,
        at: new Date().toISOString(),
      };
      writePointerAtomic(pointerPath, record, token);
      current = { ...record };
      history.push({ ...record });
      update.state = 'done';
      update.latestVersion = version;
      update.available = false;
      try { fs.rmSync(archive, { force: true }); } catch { /* 临时包删不掉不影响已装好的版本 */ }
      return { ok: true, packageDir, entry: entryName, version };
    } catch (error) {
      update.state = 'failed';
      update.retryable = true;
      update.failure = error.message;
      log(`安装核心更新失败: ${error.message}`);
      try { if (archive) fs.rmSync(archive, { force: true }); } catch { /* 忽略临时文件清理失败 */ }
      try { if (installRoot) fs.rmSync(installRoot, { recursive: true, force: true }); } catch { /* 忽略残留目录 */ }
      return { ok: false, error: error.message, retryable: true };
    }
  }

  async function rollback(options = {}) {
    const id = String(options.id || '');
    const found = [...history].reverse().find((item) => item.id === id);
    if (!found) return { ok: false, error: `历史里没有 ${id}`, retryable: false };
    if (!isUsable(found.dir)) return { ok: false, error: `历史版本已不可用: ${found.dir}`, retryable: false };
    try {
      const record = { ...found, at: new Date().toISOString() };
      writePointerAtomic(pointerPath, record, stamp());
      current = { ...record };
      history.push({ ...record });
      delete update.failure;
      update.retryable = false;
      return { ok: true, packageDir: found.dir, entry: found.entry };
    } catch (error) {
      update.failure = error.message;
      update.retryable = true;
      log(`回滚失败: ${error.message}`);
      return { ok: false, error: error.message, retryable: true };
    }
  }

  return { status, check, install, rollback };
}

/**
 * 启动时装载哪一份核心包（2026-12-20）。
 *
 * 外壳每次启动都会把随包核心的路径塞进环境变量；如果直接用它，装好的新版只在本次
 * 进程里生效，重启后又退回随包旧版 —— 手机那边看到的「更新成功」下次开机就没了。
 * 这里按版本择新：指针里的版本比随包高才用装的，否则用随包的（应用整体升级时随包那份
 * 可能已经更新）。两份都不合法就回 null，交给调用方报错。
 */
function chooseStartupPackage({ bundledDir, current, fs: fsys = fs, pathModule = path, compare = compareVersions } = {}) {
  const read = (dir) => {
    if (!dir) return null;
    try {
      const raw = JSON.parse(fsys.readFileSync(pathModule.join(dir, 'package.json'), 'utf8'));
      return raw && typeof raw.version === 'string' ? raw.version : null;
    } catch {
      return null;
    }
  };
  const bundled = bundledDir ? pathModule.resolve(bundledDir) : '';
  const bundledVersion = read(bundled);
  const installed = current && current.dir ? pathModule.resolve(current.dir) : '';
  const installedVersion = read(installed);
  if (installed && installedVersion && (!bundled || !bundledVersion || compare(installedVersion, bundledVersion) > 0)) {
    return { dir: installed, source: 'installed', version: installedVersion };
  }
  if (bundled && bundledVersion) return { dir: bundled, source: 'bundled', version: bundledVersion };
  // 随包那份没写版本（开发期目录）也照用；实在没有就 null。
  if (bundled) return { dir: bundled, source: 'bundled', version: null };
  return null;
}

module.exports = {
  createPackageManager,
  compareVersions,
  chooseStartupPackage,
  targetKey,
  PACKAGE_NAME,
  POINTER_SOURCE,
  DEFAULT_MANIFEST_URL,
  DEFAULT_NPM_MANIFEST_URL,
  GITHUB_MIRROR_PREFIXES,
  NPM_MIRROR_PREFIXES,
  defaultRunCommand,
};
