'use strict';

// 2026-12-23：无头服务器（systemd + AppImage 解包）的 core/内置 Node 自更新。
// 桌面外壳的 Tauri updater 不会在无头模式运行，核心服务自动更新原本只换插件包；
// 这里让同一条检查链路也能换掉 resources 指向的版本目录，core 与内置 Node 一起换代。
// 2026-12-24：慢线下载改用最近窗口判停滞、支持 Range 断点续传与跨线路复用已下字节。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { targetKey } = require('./package-manager.js');

const PROBE_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 8000;
const MANIFEST_TIMEOUT_MS = 8000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;
const MIN_STEADY_BPS = 15 * 1024;
const SLOW_LINK_GRACE_MS = 30 * 1000;

function versionCompare(a, b) {
  const left = String(a || '').split('.').map((n) => Number(n) || 0);
  const right = String(b || '').split('.').map((n) => Number(n) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function currentVersionOf(resourcesDir, versionFile) {
  try {
    const state = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
    if (typeof state.version === 'string' && state.version) return state.version;
  } catch {
    // 老安装没有版本文件，按软链名认。
  }
  try {
    const link = fs.readlinkSync(resourcesDir);
    const match = /ai-hub-server@([^/\\]+)$/.exec(link);
    if (match) return match[1];
  } catch {
    // 老安装 resources 是普通目录。
  }
  return '0.0.0';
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
    const currentVersion = currentVersionOf(resourcesDir, versionFile);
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
    found.sort((a, b) => a.elapsedMs - b.elapsedMs);
    const latestVersion = found.reduce((best, item) => (versionCompare(item.version, best) > 0 ? item.version : best), '0.0.0');
    const candidates = found.filter((item) => versionCompare(item.version, currentVersion) > 0);
    return candidates.length
      ? { available: true, currentVersion, latestVersion, ...candidates[0], alternatives: candidates.slice(1) }
      : { available: false, currentVersion, latestVersion };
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
      try {
        if (fs.lstatSync(resourcesDir).isDirectory() && !fs.lstatSync(resourcesDir).isSymbolicLink()) {
          fs.renameSync(resourcesDir, path.join(packagesDir, 'ai-hub-server@legacy'));
        }
      } catch {
        // 目录不存在时直接建软链。
      }
      const linkTmp = `${resourcesDir}.next-${process.pid}`;
      fs.rmSync(linkTmp, { force: true });
      fs.symlinkSync(versionDir, linkTmp, 'dir');
      fs.renameSync(linkTmp, resourcesDir);
      fs.writeFileSync(versionFile, `${JSON.stringify({ version: plan.version, target }, null, 2)}\n`, 'utf8');
      logger(`无头核心已换代到 ${plan.version}，准备重启 ${serviceName}`);
      const child = spawnImpl('/bin/systemctl', ['restart', serviceName], { detached: true, stdio: 'ignore' });
      if (child && typeof child.unref === 'function') child.unref();
      return { ok: true, version: plan.version, restarting: true };
    } catch (error) {
      return { ok: false, error: `无头核心更新失败：${error.message}` };
    }
  }

  return { check, install, currentVersion: () => currentVersionOf(resourcesDir, versionFile) };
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
