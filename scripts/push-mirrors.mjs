#!/usr/bin/env node
// 2026-12-25：公开仓 CI 内直接把服务端产物推到镜像线路，不再经过本机下载再上传。
// 2026-12-28：统一用单个 Cloudflare API Token；推送后自动同步 R2 白名单、清掉三条线路缓存再复核。
// 2026-12-28：外壳发版生成的无版本固定别名放进 artifacts/aliases/，随核心包一起推到每条线路。
// 2026-12-29：核心发版清理节点时只删旧核心包，不删外壳发版常驻的安装包与固定别名。
// 用法：node scripts/push-mirrors.mjs --artifacts artifacts --version 0.1.16
// 凭据来自 Actions Secrets：MIRROR_SSH_KEY / MIRROR_KNOWN_HOSTS / CLOUDFLARE_API_TOKEN；
// 账号与区域 ID 默认取项目固定值，也可用 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_ZONE_ID 覆盖。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BUCKET = 'dsh-download';
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || 'd4e5a11b5350adbf467b08edd7bc9db0';
const ZONE = process.env.CLOUDFLARE_ZONE_ID || '7b9d065d01abdfc32a7afa4abbc56450';
const PURGE_BATCH_SIZE = 30;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHELL_ALIASES = Object.freeze([
  'AI-HUB-Server-windows-x86_64.exe',
  'AI-HUB-Server-darwin-aarch64.dmg',
  'AI-HUB-Server-darwin-x86_64.dmg',
  'AI-HUB-Server-linux-x86_64.AppImage',
]);
const TARGETS = [
  { id: 'r2', base: 'https://ai-hub-app-download-r2.uxu.me/d/server', node: null },
  { id: 'us', base: 'https://ai-hub-app-download-us-1.uxu.me/d/server',
    node: { host: '107.175.156.143', user: 'root', port: '', data: '/var/www/dsh-apk' } },
  { id: 'jp', base: 'https://ai-hub-app-download-jp-1.uxu.me/d/server',
    node: { host: '64.118.149.38', user: 'root', port: '22', data: '/var/www/dsh-apk' } },
];

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

/** 节点清理命令：核心发布不能把外壳安装包与固定别名一起删掉。 */
export function pruneExpr(names, shell) {
  const keep = [...new Set(names)].sort().flatMap((name) => ['!', '-name', `'${name}'`]).join(' ');
  const scope = shell
    ? "\\( -name 'AI-HUB-Server-*' -o -name 'AI-HUB-Core-*' \\)"
    : "-name 'AI-HUB-Core-*'";
  return `find . -maxdepth 1 -type f ${scope} ${keep} -delete`;
}

/** 外壳包的校验和必须覆盖四个固定别名，否则官网/安装脚本/镜像无法验真。 */
export function assertShellChecksums(checksumsText, aliases = SHELL_ALIASES) {
  const text = String(checksumsText || '');
  const missing = aliases.filter((name) => !new RegExp(`^[0-9a-f]{64}  ${name.replace(/\./g, '\\.')}$`, 'm').test(text));
  if (missing.length) throw new Error(`checksums.txt 缺少外壳包校验和：${missing.join(', ')}`);
}

function apiToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const file = path.join(os.homedir(), '.dsh', 'secrets', 'cloudflare-migration-token');
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    if (token) return token;
  } catch { /* 下面统一报错 */ }
  throw new Error('需要 CLOUDFLARE_API_TOKEN 或本机 ~/.dsh/secrets/cloudflare-migration-token');
}

/** 清缓存接口每次最多 30 个 URL；拆批后逐批提交，避免整批被拒。 */
export function purgeBatches(urls, size = PURGE_BATCH_SIZE) {
  const batches = [];
  for (let at = 0; at < urls.length; at += size) batches.push(urls.slice(at, at + size));
  return batches;
}

/** 三条线路各自基址下的文件地址；同一对象在不同线路要分别清。 */
export function mirrorUrls(targets, names) {
  const unique = [...new Set(names)];
  return targets.flatMap((target) => unique.map((name) => `${target.base}/${name}`));
}

function collect(artifactsDir, version) {
  const root = path.resolve(artifactsDir);
  const files = new Map();
  const coreManifest = path.join(root, 'core.json');
  if (!fs.existsSync(coreManifest)) throw new Error('缺少 core.json');
  const core = JSON.parse(fs.readFileSync(coreManifest, 'utf8'));
  files.set('core.json', coreManifest);

  const shell = fs.existsSync(path.join(root, 'latest.json'));
  if (shell) {
    files.set('latest.json', path.join(root, 'latest.json'));
    files.set('checksums.txt', path.join(root, 'checksums.txt'));
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const metaFile = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaFile)) continue;
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (meta.version !== version) throw new Error(`${entry.name} 的产物版本 ${meta.version} 与 ${version} 不一致`);
    const add = (name) => {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) files.set(name, file);
    };
    if (meta.core) add(meta.core.name);
    if (shell) {
      for (const bundle of meta.bundles || []) { add(bundle.name); add(`${bundle.name}.sig`); }
      if (meta.installer) { add(meta.installer.name); add(`${meta.installer.name}.sig`); }
    }
  }
  const aliasDir = path.join(root, 'aliases');
  if (fs.existsSync(aliasDir)) {
    for (const entry of fs.readdirSync(aliasDir, { withFileTypes: true })) {
      if (entry.isFile()) files.set(entry.name, path.join(aliasDir, entry.name));
    }
  }
  if (![...files.keys()].some((name) => name.startsWith('AI-HUB-Core-'))) {
    throw new Error('没有找到任何平台的核心包');
  }
  return { files, core, shell };
}

function githubBaseOf(body) {
  const first = Object.values(body && body.platforms ? body.platforms : {})[0];
  if (!first || !/^https:\/\/github\.com\//.test(String(first.url || ''))) return '';
  return String(first.url).replace(/\/[^/]+$/, '');
}

function localized(text, base, originBase) {
  return originBase ? text.split(originBase).join(base) : text;
}

function sshOptions(keyFile, knownFile, node, forScp = false) {
  const args = ['-i', keyFile, '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownFile}`];
  if (node.port) args.push(forScp ? '-P' : '-p', String(node.port));
  return args;
}

function sshArgs(keyFile, knownFile, node, command) {
  const args = [...sshOptions(keyFile, knownFile, node), `${node.user}@${node.host}`];
  if (command) args.push(command);
  return args;
}

async function pool(items, limit, worker) {
  let at = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (at < items.length) await worker(items[at++]);
  }));
}

async function verify(base, coreVersion, shell, latestVersion) {
  const manifests = [
    { name: 'core.json', version: coreVersion },
    ...(shell ? [{ name: 'latest.json', version: latestVersion }] : []),
  ];
  for (const item of manifests) {
    const url = `${base}/${item.name}`;
    const { stdout } = await execFileAsync('curl', ['-fsSL', '--max-time', '20', url], { maxBuffer: 8 * 1024 * 1024 });
    const body = JSON.parse(stdout);
    if (body.version !== item.version) throw new Error(`${url} 版本 ${body.version}，期望 ${item.version}`);
    for (const entry of Object.values(body.platforms || {})) {
      if (!entry.url.startsWith(`${base}/`)) throw new Error(`${url} 下载地址没有指向本线路：${entry.url}`);
    }
  }
  if (shell) {
    const { stdout: checksums } = await execFileAsync('curl', ['-fsSL', '--max-time', '20', `${base}/checksums.txt`], { maxBuffer: 8 * 1024 * 1024 });
    assertShellChecksums(checksums);
    for (const name of SHELL_ALIASES) {
      await execFileAsync('curl', ['-fsS', '-r', '0-0', '--max-time', '20', `${base}/${name}`, '-o', '/dev/null'], { maxBuffer: 8 * 1024 * 1024 });
    }
  }
  console.log(`  ✔ ${base} 核心 ${coreVersion}${shell ? ` / 外壳 ${latestVersion}` : ''}`);
}

async function purgeCache(urls, token) {
  for (const files of purgeBatches(urls)) {
    const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${ZONE}/purge_cache`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      const message = (data.errors || []).map((item) => item.message).join(', ') || `HTTP ${response.status}`;
      throw new Error(`清缓存失败：${message}`);
    }
  }
  console.log(`  ✔ 已清除 ${urls.length} 个地址的 CDN 缓存`);
}

async function verifyWithRetry(base, coreVersion, shell, latestVersion, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await verify(base, coreVersion, shell, latestVersion);
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      console.warn(`  复核未通过（第 ${attempt} 次）：${error.message}，稍后重试`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

async function main() {
  const version = arg('version', '');
  if (!version) throw new Error('缺少 --version');
  const { files, core, shell } = collect(arg('artifacts', 'artifacts'), version);
  const latest = shell ? JSON.parse(fs.readFileSync(files.get('latest.json'), 'utf8')) : null;
  const token = apiToken();
  process.env.CLOUDFLARE_API_TOKEN = token;
  process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-mirrors-'));
  const keyFile = path.join(tmp, 'id_mirror');
  const knownFile = path.join(tmp, 'known_hosts');
  try {
    if (!process.env.MIRROR_SSH_KEY || !process.env.MIRROR_KNOWN_HOSTS) {
      throw new Error('缺少 MIRROR_SSH_KEY 或 MIRROR_KNOWN_HOSTS');
    }
    fs.writeFileSync(keyFile, `${process.env.MIRROR_SSH_KEY.trim()}\n`, { mode: 0o600 });
    fs.writeFileSync(knownFile, `${process.env.MIRROR_KNOWN_HOSTS.trim()}\n`, { mode: 0o600 });

    const plans = [];
    for (const target of TARGETS) {
      const localDir = path.join(tmp, target.id);
      fs.mkdirSync(localDir, { recursive: true });
      const add = (name, file) => {
        const body = fs.readFileSync(file, 'utf8');
        const out = path.join(localDir, name);
        const originBase = githubBaseOf(JSON.parse(body));
        fs.writeFileSync(out, localized(body, target.base, originBase));
        plans.push({ target, name, file: out });
      };
      add('core.json', files.get('core.json'));
      if (shell) add('latest.json', files.get('latest.json'));
      for (const [name, file] of files) {
        if (name === 'core.json' || name === 'latest.json' || name === 'checksums.txt') continue;
        plans.push({ target, name, file });
      }
      if (shell && files.has('checksums.txt')) {
        plans.push({ target, name: 'checksums.txt', file: files.get('checksums.txt') });
      }
    }

    for (const target of TARGETS) {
      if (!target.node) continue;
      await execFileAsync('ssh', sshArgs(keyFile, knownFile, target.node,
        `mkdir -p ${target.node.data}/desktop/server`), { maxBuffer: 8 * 1024 * 1024 });
    }

    // 节点磁盘有限，只留本次清单引用的版本；历史包在 GitHub release 留档。
    // 外壳安装包由外壳发版维护，核心发版（shell=false）不许清掉它们。
    const keep = plans.filter((p) => p.target.node).map((p) => p.name);
    const prune = pruneExpr(keep, Boolean(shell));
    for (const target of TARGETS) {
      if (!target.node) continue;
      await execFileAsync('ssh', sshArgs(keyFile, knownFile, target.node,
        `cd ${target.node.data}/desktop/server && ${prune}`),
      { maxBuffer: 8 * 1024 * 1024 });
    }

    console.log(`推送 ${plans.length} 个文件到 ${TARGETS.map((t) => t.id).join(', ')}`);
    await pool(plans, 4, async ({ target, name, file }) => {
      if (!target.node) {
        await execFileAsync('npx', ['--yes', 'wrangler', 'r2', 'object', 'put',
          `${BUCKET}/d/server/${name}`, '--file', file, '--remote'], { maxBuffer: 8 * 1024 * 1024 });
      } else {
        const args = sshOptions(keyFile, knownFile, target.node, true);
        await execFileAsync('scp', [...args, file,
          `${target.node.user}@${target.node.host}:${target.node.data}/desktop/server/${name}`],
        { maxBuffer: 8 * 1024 * 1024 });
      }
    });
    for (const target of TARGETS) {
      if (!target.node) continue;
      await execFileAsync('ssh', sshArgs(keyFile, knownFile, target.node,
        `chmod -R a+rX ${target.node.data}/desktop`), { maxBuffer: 8 * 1024 * 1024 });
    }

    // 白名单按桶里现有对象反推：必须先传完再同步，否则新版本会被旧的精确白名单挡在边缘。
    console.log('同步 R2 白名单');
    const { stdout: wafOut, stderr: wafErr } = await execFileAsync(process.execPath,
      [path.join(HERE, 'sync-r2-waf.mjs'), '--apply'], { maxBuffer: 8 * 1024 * 1024 });
    if (wafOut.trim()) console.log(wafOut.trim());
    if (wafErr.trim()) console.error(wafErr.trim());

    console.log('清理 CDN 缓存');
    const names = [...files.keys()];
    await purgeCache(mirrorUrls(TARGETS, names), token);

    for (const target of TARGETS) {
      await verifyWithRetry(target.base, core.version, shell, latest ? latest.version : '');
    }
    console.log('镜像同步完成');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(`镜像推送失败：${error.message}`);
    process.exitCode = 1;
  });
}
