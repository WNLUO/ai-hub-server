'use strict';

// 2026-12-23：无头服务器（systemd + AppImage 解包）的 core/内置 Node 自更新。
// 桌面外壳的 Tauri updater 不会在无头模式运行，核心服务自动更新原本只换插件包；
// 这里让同一条检查链路也能换掉 resources 指向的版本目录，core 与内置 Node 一起换代。
// 2026-12-24：慢线下载改用最近窗口判停滞、支持 Range 断点续传与跨线路复用已下字节。
// 2026-12-26：resources 被入口解析成实体目录时按公开软链换代，修 EISDIR、版本择优与失败回滚。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { targetKey, compareVersions } = require('./package-manager.js');

const PROBE_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 8000;
const MANIFEST_TIMEOUT_MS = 8000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;
const MIN_STEADY_BPS = 15 * 1024;
const SLOW_LINK_GRACE_MS = 30 * 1000;

function versionCompare(a, b) {
  return compareVersions(a, b);
}

function currentVersionOf(resourcesDir, versionFile) {
  try {
    const state = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
    if (typeof state.version === 'string' && state.version) return state.version;
  } catch {
    // 老安装没有版本文件，按软链名认。
  }
  try {
    // 2026-12-26：resources 可能是「旧版本名 -> 新版本目录」的两级软链，只看 readlink
    // 会认成上一代的名字；按 realpath 落到真正的版本目录再认。
    const resolved = fs.realpathSync(resourcesDir);
    const match = /ai-hub-server@([^/\\]+)$/.exec(resolved);
    if (match) return match[1];
  } catch {
    // 老安装 resources 是普通目录。
  }
  return '0.0.0';
}

/**
 * 2026-12-26：Node 会把软链入口解析成实体路径，server.js 的 __dirname 因此落在
 * packages/ai-hub-server@x 里，传进来的 resourcesDir 不再是 /opt/.../resources。
 * 升级只能换那根对外可见的软链；否则会把正在用的版本目录改名（legacy 已存在时
 * 改名失败，随后把新软链 rename 到旧目录上，Linux 报 EISDIR）。
 * 公开路径仍留在 process.argv[1]（systemd 的 ExecStart 用的就是它）和
 * DSH_DESKTOP_PACKAGE 里；只有它和 resourcesDir 指向同一真实目录时才采用。
 */
function visibleResourcesDir(resourcesDir, { entryPath = process.argv[1], env = process.env } = {}) {
  const base = path.resolve(String(resourcesDir || ''));
  const same = (candidate) => {
    try { return fs.realpathSync(candidate) === fs.realpathSync(base); } catch { return false; }
  };
  try {
    const entry = String(entryPath || '');
    if (/(^|[\\/])core[\\/]src[\\/]server\.js$/.test(entry)) {
      const candidate = path.resolve(path.dirname(entry), '..', '..');
      if (candidate !== base && same(candidate)) return candidate;
    }
  } catch {
    // 取不到入口路径时仍以传入的 resourcesDir 为准。
  }
  try {
    const pkg = String((env && env.DSH_DESKTOP_PACKAGE) || '');
    const marker = `${path.sep}plugin${path.sep}node_modules${path.sep}dsh-mobile-plugin`;
    if (pkg.endsWith(marker)) {
      const candidate = path.resolve(pkg.slice(0, -marker.length));
      if (candidate !== base && same(candidate)) return candidate;
    }
  } catch {
    // 同上。
  }
  return base;
}

function extractVersion(text) {
  const match = /"version"\s*:\s*"([^"]+)"/.exec(String(text || ''));
  return match ? match[1] : '';
}

function checksumOf(text, image) {
  for (const line of String(text || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1].replace(/^\*/, '') === image) return parts[0];
  }
  return '';
}

function sha256OfFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const input = fs.createReadStream(file);
    input.on('error', reject);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

function downloadToFile(url, file, { fetchImpl, timeoutMs = DOWNLOAD_TIMEOUT_MS, slowGraceMs = SLOW_LINK_GRACE_MS, minSteadyBps = MIN_STEADY_BPS }) {
  return new Promise((resolve, reject) => {
    let stopped = false;
    let received = 0;
    const started = Date.now();
    const resume = fs.existsSync(file) ? fs.statSync(file).size : 0;
    const window = [{ at: started, bytes: 0 }];
    const controller = new AbortController();
    const timer = setTimeout(() => {
      stopped = true;
      controller.abort(new Error('下载安装包超时'));
      reject(new Error('下载安装包超时'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    // 只看最近 30 秒的增量：全程均速会把中途长时间卡住完全掩盖掉。
    const speedTimer = setInterval(() => {
      const now = Date.now();
      window.push({ at: now, bytes: received });
      while (window.length > 2 && now - window[0].at > slowGraceMs) window.shift();
      const span = (now - window[0].at) / 1000;
      if (now - started >= slowGraceMs && span > 0 && (received - window[0].bytes) / span < minSteadyBps) {
        controller.abort(new Error('线路持续速度过慢'));
      }
    }, 1000);
    if (typeof speedTimer.unref === 'function') speedTimer.unref();
    (async () => {
      try {
        const headers = resume > 0 ? { Range: `bytes=${resume}-` } : {};
        const res = await fetchImpl(url, { headers, signal: controller.signal });
        const appending = resume > 0 && res.status === 206;
        if (!res.ok && res.status !== 206) throw new Error(`下载安装包失败：HTTP ${res.status}`);
        if (res.body && typeof res.body.getReader === 'function') {
          const out = fs.createWriteStream(file, { flags: appending ? 'a' : 'w' });
          out.on('error', reject);
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const buf = Buffer.from(value);
            received += buf.length;
            if (!out.write(buf)) await new Promise((ok) => out.once('drain', ok));
          }
          await new Promise((ok) => out.end(ok));
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          received = buf.length;
          fs.writeFileSync(file, buf);
        }
        if (!stopped) resolve({ sha256: await sha256OfFile(file), bytes: fs.statSync(file).size });
      } catch (error) {
        if (!stopped) reject(controller.signal.reason instanceof Error ? controller.signal.reason : error);
      } finally {
        clearTimeout(timer);
        clearInterval(speedTimer);
      }
    })();
  });
}

function createHeadlessCoreUpdater(options = {}) {
  const resourcesDir = options.resourcesDir;
  // 入口经软链启动时 resourcesDir 已被 Node 解析成版本实体目录；对外可见、可替换的是
  // 入口路径还原出的 resources 软链（见 visibleResourcesDir）。
  const visibleDir = visibleResourcesDir(resourcesDir, { entryPath: options.entryPath, env: options.env });
  const dataHome = options.dataHome;
  const versionFile = options.versionFile || path.join(dataHome, 'headless-core.json');
  const packagesDir = path.join(dataHome, 'packages');
  const target = options.target || targetKey(process.platform, process.arch);
  const serviceName = options.serviceName || 'ai-hub-server';
  const manifestUrls = options.manifestUrls || (() => []);
  const fetchImpl = options.fetchImpl || fetch;
  const slowGraceMs = options.slowGraceMs;
  const minSteadyBps = options.minSteadyBps;
  const extractor = options.extractor || ((dir, logger) => extractAppImage(dir, logger));
  const spawnImpl = options.spawnImpl || spawn;
  const logger = options.logger || (() => {});

  /** 把 core.json 地址还原成线路基址，逐条实测 latest.json 与 AppImage 首段。 */
  async function probeBase(base) {
    const started = Date.now();
    const latestRes = await fetchImpl(`${base}latest.json`, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
    if (!latestRes.ok) return null;
    const version = extractVersion(await latestRes.text());
    if (!version) return null;
    const image = `AI-HUB-Server-${version}-${target}.AppImage`;
    const url = `${base}${image}`;
    const probe = await fetchImpl(url, {
      headers: { Range: `bytes=0-${PROBE_BYTES - 1}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!probe.ok && probe.status !== 206) return null;
    const chunk = await probe.arrayBuffer();
    if (!chunk.byteLength) return null;
    let want = '';
    try {
      const sums = await fetchImpl(`${base}checksums.txt`, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
      if (sums.ok) want = checksumOf(await sums.text(), image);
    } catch {
      // 校验和取不到时仍可装，安装脚本同口径。
    }
    return { base, version, image, url, want, elapsedMs: Date.now() - started };
  }

  async function check() {
    const currentVersion = currentVersionOf(visibleDir, versionFile);
    const urls = await manifestUrls();
    const bases = [...new Set(urls.map((url) => `${String(url).replace(/\/+$/, '').replace(/\/core\.json$/, '')}/`))];
    const found = [];
    for (const base of bases) {
      try {
        const item = await probeBase(base);
        if (item) found.push(item);
      } catch {
        // 单条线路不通不影响其它线路。
      }
    }
    if (!found.length) return { available: false, currentVersion, latestVersion: '' };
    // 2026-12-26：先选最高版本，再在同一版本的线路里选实测最快的一条。旧实现按速度排，
    // 最快的线路若还停在旧版本（latest.json 未同步），会装回一个比 latestVersion 更旧的包。
    found.sort((a, b) => versionCompare(b.version, a.version) || a.elapsedMs - b.elapsedMs);
    const latestVersion = found[0].version;
    if (versionCompare(latestVersion, currentVersion) <= 0) {
      return { available: false, currentVersion, latestVersion };
    }
    const candidates = found.filter((item) => versionCompare(item.version, latestVersion) === 0);
    const [best, ...alternatives] = candidates;
    return { available: true, currentVersion, latestVersion, ...best, alternatives };
  }

  async function install(plan) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-core-'));
    const file = path.join(tmp, 'server.AppImage');
    try {
      const failures = [];
      for (const candidate of [plan, ...(plan.alternatives || [])]) {
        const result = await installOne(candidate, file, tmp);
        if (result.ok) return result;
        failures.push(result.error);
        logger(`${candidate.base} 更新失败：${result.error}`);
      }
      return { ok: false, error: failures.join('；') };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async function installOne(plan, file, tmp) {
    let previous = null;
    let switched = false;
    let committed = false;
    try {
      const { sha256 } = await downloadToFile(plan.url, file, { fetchImpl, slowGraceMs, minSteadyBps });
      if (plan.want && sha256 !== plan.want) return { ok: false, error: '安装包校验失败，已放弃换代' };
      fs.chmodSync(file, 0o755);
      const extracted = await extractor(tmp, logger);
      if (!extracted || !fs.existsSync(path.join(extracted, 'core', 'src', 'server.js'))
          || !fs.existsSync(path.join(extracted, 'node'))) {
        return { ok: false, error: '安装包内容不完整，缺少内置 Node 或 core' };
      }
      const versionDir = path.join(packagesDir, `ai-hub-server@${plan.version}`);
      fs.mkdirSync(packagesDir, { recursive: true });
      fs.rmSync(versionDir, { recursive: true, force: true });
      fs.renameSync(extracted, versionDir);

      // 老安装的 resources 是普通目录：先挪走再建软链，systemd 的 ExecStart 路径不用改。
      // 以前这里吞掉改名失败，接着把新软链 rename 到旧目录上，Linux 直接 EISDIR 且没有
      // 任何恢复；现在失败就整体回滚，备份名撞车时换一个不丢旧目录的名字。
      let currentStat = null;
      try {
        currentStat = fs.lstatSync(visibleDir);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (currentStat && currentStat.isSymbolicLink()) {
        previous = { kind: 'symlink', target: fs.readlinkSync(visibleDir) };
      } else if (currentStat && currentStat.isDirectory()) {
        const backup = legacyBackupDir();
        fs.renameSync(visibleDir, backup);
        previous = { kind: 'directory', dir: backup };
      } else if (currentStat) {
        throw new Error('resources 既不是目录也不是软链，拒绝换代');
      } else {
        previous = { kind: 'missing' };
      }

      const linkTmp = `${visibleDir}.next-${process.pid}`;
      try {
        fs.rmSync(linkTmp, { force: true });
        fs.symlinkSync(versionDir, linkTmp, 'dir');
        fs.renameSync(linkTmp, visibleDir);
        switched = true;
      } finally {
        try { fs.rmSync(linkTmp, { force: true }); } catch { /* 已换过去 */ }
      }

      const versionTmp = `${versionFile}.next-${process.pid}`;
      try {
        fs.writeFileSync(versionTmp, `${JSON.stringify({ version: plan.version, target }, null, 2)}\n`, 'utf8');
        fs.renameSync(versionTmp, versionFile);
      } finally {
        try { fs.rmSync(versionTmp, { force: true }); } catch { /* 已换过去 */ }
      }
      committed = true;
      try { cleanupStaleLinks(); } catch { /* 旧临时软链清不掉不挡换代 */ }
      try {
        logger(`无头核心已换代到 ${plan.version}，准备重启 ${serviceName}`);
        const child = spawnImpl('/bin/systemctl', ['restart', serviceName], { detached: true, stdio: 'ignore' });
        if (child && typeof child.on === 'function') {
          child.on('error', (error) => logger(`重启 ${serviceName} 失败：${error.message}`));
        }
        if (child && typeof child.unref === 'function') child.unref();
      } catch (error) {
        logger(`重启 ${serviceName} 失败：${error.message}`);
        return { ok: true, version: plan.version, restarting: false };
      }
      return { ok: true, version: plan.version, restarting: true };
    } catch (error) {
      if (!committed) {
        try {
          restoreResources(previous, switched);
        } catch {
          // 回滚失败保留原始错误，不把它换成回滚时的次生错误。
        }
      }
      return { ok: false, error: `无头核心更新失败：${error.message}` };
    }
  }

  function legacyBackupDir() {
    const base = path.join(packagesDir, 'ai-hub-server@legacy');
    if (!fs.existsSync(base)) return base;
    for (let index = 1; index < 10000; index += 1) {
      const candidate = path.join(packagesDir, `ai-hub-server@legacy-${index}`);
      if (!fs.existsSync(candidate)) return candidate;
    }
    throw new Error('没有可用的旧版备份目录名');
  }

  /** 清掉旧版本换代失败后留下的 .next-<pid> 软链；只动软链，不碰版本目录和 legacy。 */
  function cleanupStaleLinks() {
    const visiblePrefix = `${path.basename(visibleDir)}.next-`;
    for (const [dir, prefix] of [
      [path.dirname(visibleDir), visiblePrefix],
      [packagesDir, 'ai-hub-server@'],
    ]) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        if (!name.startsWith(prefix) || !/\.next-\d+$/.test(name)) continue;
        const full = path.join(dir, name);
        try {
          if (fs.lstatSync(full).isSymbolicLink()) fs.rmSync(full, { force: true });
        } catch { /* 单项清不掉跳过 */ }
      }
    }
  }

  /** 只回滚本次已经做过的事：没换软链时把挪走的目录挪回去，换过则恢复旧软链或删掉新链接。 */
  function restoreResources(previous, switched) {
    if (!previous) return;
    if (!switched) {
      if (previous.kind === 'directory') fs.renameSync(previous.dir, visibleDir);
      return;
    }
    if (previous.kind === 'symlink') {
      const tmp = `${visibleDir}.restore-${process.pid}`;
      try {
        fs.rmSync(tmp, { force: true });
        fs.symlinkSync(previous.target, tmp, 'dir');
        fs.renameSync(tmp, visibleDir);
      } finally {
        try { fs.rmSync(tmp, { force: true }); } catch { /* 已换过去 */ }
      }
      return;
    }
    fs.rmSync(visibleDir, { force: true });
    if (previous.kind === 'directory') fs.renameSync(previous.dir, visibleDir);
  }

  return { check, install, currentVersion: () => currentVersionOf(visibleDir, versionFile) };
}

function extractAppImage(dir, logger = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(dir, 'server.AppImage'), ['--appimage-extract'], { cwd: dir, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`AppImage 解包失败：退出码 ${code}`));
      const root = path.join(dir, 'squashfs-root');
      for (const candidate of [path.join(root, 'resources'), path.join(root, 'usr', 'lib', 'AI-HUB Server', 'resources')]) {
        if (fs.existsSync(path.join(candidate, 'core', 'src', 'server.js'))) return resolve(candidate);
      }
      logger('AppImage 解包后找不到 resources');
      resolve('');
    });
  });
}

module.exports = { createHeadlessCoreUpdater, extractAppImage, versionCompare };
