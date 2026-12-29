'use strict';

// 2026-12-25：桌面端的完整核心静默换代。core.json 指向一份含 Node、core、前端与插件的
// 资源包；下载校验后解到版本目录、原子切换指针，再让核心子进程退出，由常驻外壳按新指针拉起。
// 外壳不更新、不重启，用户从安装那一次之后不再走安装流程。
// 2026-12-26：指针写失败时清掉已解的新版本目录；指针落地后重启失败不再回收新版本。
// 2026-12-28：清单请求带时间戳并禁缓存，签名线路返回的地址也可异步提供。
// 2026-12-29：清单探测改成并发短超时、按版本择优；直连超时缩短以便更快切镜像。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  compareVersions,
  targetKey,
  GITHUB_MIRROR_PREFIXES,
  defaultRunCommand,
} = require('./package-manager.js');

const NODE_BIN = process.platform === 'win32' ? 'node.exe' : 'node';
const MANIFEST_TIMEOUT_MS = 5_000;
const DOWNLOAD_DIRECT_TIMEOUT_MS = 20_000;
const DOWNLOAD_MIRROR_TIMEOUT_MS = 300_000;
const SHA256_RE = /^[0-9a-f]{64}$/i;

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

function readVersion(dir) {
  for (const rel of ['plugin/node_modules/dsh-mobile-plugin/package.json', 'package.json', 'version.json']) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
      if (data && typeof data.version === 'string' && data.version) return data.version;
    } catch { /* 换下一个位置 */ }
  }
  return '0.0.0';
}

function sourcesOf(entry) {
  const raw = Array.isArray(entry && entry.sources) && entry.sources.length
    ? entry.sources
    : [{ url: entry && entry.url, sha256: entry && entry.sha256 }];
  return raw
    .filter((item) => item && /^https?:\/\//.test(String(item.url || '')) && SHA256_RE.test(String(item.sha256 || '')))
    .map((item) => ({ url: String(item.url), sha256: String(item.sha256).toLowerCase() }));
}

function candidatesOf(sources) {
  const list = [];
  for (const source of sources) {
    const prefixes = /^https:\/\/github\.com\//.test(source.url)
      ? ['', ...GITHUB_MIRROR_PREFIXES.map((prefix) => prefix.replace(/\/+$/, '') + '/')]
      : [''];
    prefixes.forEach((prefix, index) => {
      const url = `${prefix}${source.url}`;
      if (!list.some((item) => item.url === url)) {
        list.push({ url, sha256: source.sha256, firstOfSource: index === 0 });
      }
    });
  }
  return list;
}

function resourceRootOf(dir) {
  for (const candidate of [dir, path.join(dir, 'resources'), path.join(dir, 'package')]) {
    if (fs.existsSync(path.join(candidate, 'core', 'src', 'server.js'))
      && fs.existsSync(path.join(candidate, NODE_BIN))) return candidate;
  }
  return '';
}

function createCoreUpdater({
  dataHome,
  resourcesDir,
  manifestUrls,
  fetchImpl = globalThis.fetch,
  runCommand = defaultRunCommand,
  target = targetKey(),
  logger = () => {},
  onStage = null,
  restart = () => { setTimeout(() => process.exit(0), 300); },
} = {}) {
  const home = path.resolve(dataHome);
  const versionsDir = path.join(home, 'versions');
  const pointerFile = path.join(home, 'current-resources.json');
  const log = typeof logger === 'function' ? logger : () => {};
  const stage = typeof onStage === 'function' ? onStage : () => {};
  const urlsOf = typeof manifestUrls === 'function' ? manifestUrls : () => manifestUrls;

  function currentVersion() {
    const current = pointer();
    if (current && current.dir && current.version) {
      return readVersion(path.resolve(current.dir)) || String(current.version);
    }
    return readVersion(path.resolve(resourcesDir));
  }

  function pointer() {
    try {
      return JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    } catch {
      return null;
    }
  }

  async function fetchManifest() {
    const urls = (await urlsOf()) || [];
    const stamp = Date.now();
    const candidates = [];
    for (const raw of urls) {
      const url = String(raw || '');
      if (!url) continue;
      const mirrors = /^https:\/\/github\.com\//.test(url)
        ? ['', ...GITHUB_MIRROR_PREFIXES.map((prefix) => prefix.replace(/\/+$/, '') + '/')]
        : [''];
      for (const prefix of mirrors) {
        const target = `${prefix}${url}${url.includes('?') ? '&' : '?'}t=${stamp}`;
        if (!candidates.includes(target)) candidates.push(target);
      }
    }
    if (!candidates.length) throw new Error('没有可用的核心更新清单地址');
    // 所有候选并发、每条短超时；一轮结束就算完，不再把 15 秒超时逐条累加成几分钟。
    const started = Date.now();
    const settled = await Promise.allSettled(candidates.map(async (target) => {
      const response = await fetchImpl(target, {
        redirect: 'follow',
        cache: 'no-store',
        signal: timeoutSignal(MANIFEST_TIMEOUT_MS),
      });
      if (!response || response.ok !== true) throw new Error(`HTTP ${response ? response.status : 0}`);
      const data = await response.json();
      if (!data || typeof data.version !== 'string' || !data.platforms || typeof data.platforms !== 'object') {
        throw new Error('核心更新清单格式不对');
      }
      return { data, elapsedMs: Date.now() - started };
    }));
    const found = settled
      .filter((entry) => entry.status === 'fulfilled')
      .map((entry) => entry.value);
    if (!found.length) {
      const error = settled.find((entry) => entry.status === 'rejected')?.reason;
      throw new Error(`取不到核心更新清单（${error && error.message ? error.message : '网络不可用'}）`);
    }
    // 镜像可能缓存旧清单：先按版本择优，同版本再取最快的一条，避免先回来的旧缓存把用户留在新版之外。
    found.sort((a, b) => compareVersions(b.data.version, a.data.version) || a.elapsedMs - b.elapsedMs);
    return found[0].data;
  }

  async function check() {
    stage('正在检查核心清单');
    const current = currentVersion();
    if (!target) return { ok: false, error: `不支持的平台: ${process.platform}-${process.arch}` };
    try {
      const manifest = await fetchManifest();
      const entry = manifest.platforms[target];
      const sources = sourcesOf(entry);
      if (!sources.length) throw new Error('核心更新清单里这个平台没有可用的包');
      const available = compareVersions(manifest.version, current) > 0;
      return {
        ok: true,
        available,
        currentVersion: current,
        latestVersion: manifest.version,
        entry,
        sources,
      };
    } catch (error) {
      log(`检查核心更新失败: ${error.message}`);
      return { ok: false, error: error.message };
    }
  }

  async function install(plan) {
    if (!plan || !plan.sources || !plan.sources.length) return { ok: false, error: '没有可下载的核心包' };
    stage('正在下载核心包');
    const version = plan.latestVersion;
    const candidates = candidatesOf(plan.sources);
    const installDir = path.join(versionsDir, `AI-HUB-Server@${version}-${Date.now()}-${process.pid}`);
    const archive = `${installDir}.tar.gz`;
    const pointerTmp = `${pointerFile}.next-${process.pid}`;
    let installedDir = '';
    let committed = false;
    let lastError = null;
    try {
      fs.mkdirSync(versionsDir, { recursive: true });
      let buffer = null;
      for (const candidate of candidates) {
        try {
          const response = await fetchImpl(candidate.url, {
            redirect: 'follow',
            signal: timeoutSignal(candidate.firstOfSource ? DOWNLOAD_DIRECT_TIMEOUT_MS : DOWNLOAD_MIRROR_TIMEOUT_MS),
          });
          if (!response || response.ok !== true) throw new Error(`HTTP ${response ? response.status : 0}`);
          const body = Buffer.from(await response.arrayBuffer());
          const digest = crypto.createHash('sha256').update(body).digest('hex');
          if (digest !== candidate.sha256) throw new Error('核心包校验不通过，可能下载不完整');
          buffer = body;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!buffer) throw new Error(`下载核心包失败（${lastError && lastError.message ? lastError.message : '网络不可用'}）`);
      fs.writeFileSync(archive, buffer);
      fs.mkdirSync(installDir, { recursive: true });
      await runCommand('tar', ['-xzf', archive, '-C', installDir]);
      const root = resourceRootOf(installDir);
      if (!root) throw new Error('核心包内容不完整，缺少内置 Node 或 core');
      const dir = root === installDir ? installDir : path.join(versionsDir, `AI-HUB-Server@${version}-resources-${Date.now()}`);
      if (root !== installDir) fs.renameSync(root, dir);
      installedDir = dir;
      // 压缩包和临时解包目录换完就删，别把它们留在数据目录里占空间。
      // 清理失败不该把已经解好的换代当失败：下一次还能再清，指针必须先保住。
      try { fs.rmSync(archive, { force: true }); } catch { /* 留给下次清理 */ }
      if (root !== installDir) {
        try { fs.rmSync(installDir, { recursive: true, force: true }); } catch { /* 同上 */ }
      }
      fs.writeFileSync(pointerTmp, `${JSON.stringify({ version, dir }, null, 2)}\n`, 'utf8');
      fs.renameSync(pointerTmp, pointerFile);
      committed = true;
      log(`核心已换代到 ${version}，重启核心子进程`);
      try {
        restart();
      } catch (error) {
        log(`核心已换代到 ${version}，但重启失败: ${error.message}`);
        return { ok: true, version, dir, restarting: false };
      }
      return { ok: true, version, dir, restarting: true };
    } catch (error) {
      try { fs.rmSync(pointerTmp, { force: true }); } catch { /* 临时指针清不掉不影响旧指针 */ }
      if (!committed) {
        if (installedDir) {
          try { fs.rmSync(installedDir, { recursive: true, force: true }); } catch { /* 残留留给下次 */ }
        }
        try { fs.rmSync(installDir, { recursive: true, force: true }); } catch { /* 残留留给下次 */ }
        try { fs.rmSync(archive, { force: true }); } catch { /* 残留留给下次 */ }
      }
      return { ok: false, error: error.message };
    }
  }

  return { check, install, currentVersion, pointer };
}

module.exports = { createCoreUpdater, readVersion, sourcesOf, candidatesOf, resourceRootOf };
