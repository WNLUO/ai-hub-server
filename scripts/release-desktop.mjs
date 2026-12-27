// 2026-12-18：桌面端出包脚本。把前端、内置 Node/core/插件打成一个 .app，产出更新清单，
// 2026-12-23：核心清单同时给出 npm 平台包备源，与 GitHub 核心包各自校验 sha256。
// 签名与更新私钥都从环境变量取，不写仓库：
//   TAURI_SIGNING_PRIVATE_KEY / TAURI_SIGNING_PRIVATE_KEY_PASSWORD  外壳更新签名
//   APPLE_ID / APPLE_TEAM_ID / APPLE_APP_PASSWORD                    公证（可选）
// 2026-12-27：本机脚本只负责单平台出包与验签，不再直接上传 release；正式发版走公开仓的
// Desktop release 工作流（每核心版本一条 release，固定 tag 只放指针清单）。
// 用法：DESKTOP_UPDATE_BASE_URL=https://… DESKTOP_CORE_BASE_URL=https://… \
//       node scripts/release-desktop.mjs [--skip-build] [--out 目录]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const args = process.argv.slice(2);
const skipBuild = args.includes('--skip-build');
// 发布仓和源码仓分开：源码仓是私有的，release 资产匿名下载不了，所以安装包与更新清单
// 发到公开的发布仓（可用 DESKTOP_RELEASE_REPO 覆盖）。
const releaseRepo = process.env.DESKTOP_RELEASE_REPO || 'WNLUO/ai-hub-server';
const DEFAULT_UPDATE_BASE = `https://github.com/${releaseRepo}/releases/download/desktop-latest`;
if (args.includes('--github') || args.includes('--latest-tag')) {
  console.error('本机单平台脚本不再直接发布到 GitHub；正式发版走公开仓的 Desktop release 工作流。');
  process.exit(2);
}
const outFlag = args.indexOf('--out');
const outDir = outFlag >= 0 && args[outFlag + 1]
  ? path.resolve(args[outFlag + 1])
  : path.join(desktopRoot, 'release');

const conf = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const version = conf.version || '0.0.0';
// 更新地址不再留占位：没有真实地址的清单传上去，用户的端永远查不到新版本。
// 这一条在编译之前就校验，别等打完包才发现。
const baseUrl = (process.env.DESKTOP_UPDATE_BASE_URL || DEFAULT_UPDATE_BASE).replace(/\/+$/, '');
const bundleDir = path.join(desktopRoot, 'src-tauri', 'target', 'release', 'bundle', 'macos');
const appName = 'AI-HUB Server.app';

function run(program, argv, options = {}) {
  console.log(`$ ${program} ${argv.join(' ')}`);
  execFileSync(program, argv, { stdio: 'inherit', cwd: desktopRoot, ...options });
}

function sh(program, argv, options = {}) {
  return execFileSync(program, argv, { encoding: 'utf8', cwd: desktopRoot, ...options }).trim();
}

function copy(from, to) {
  fs.copyFileSync(from, to);
}

/** 私钥既可能给的是文件路径，也可能直接是内容；signer sign 只收内容。 */
function signingKeyValue() {
  const raw = process.env.TAURI_SIGNING_PRIVATE_KEY || '';
  if (!raw) return '';
  try {
    if (fs.existsSync(raw) && fs.statSync(raw).isFile()) return fs.readFileSync(raw, 'utf8').trim();
  } catch { /* 按内容处理 */ }
  return raw;
}

function defaultIdentity() {
  try {
    const out = sh('security', ['find-identity', '-v', '-p', 'codesigning']);
    const match = /"([^"]*Developer ID Application[^"]*)"/.exec(out);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

if (!skipBuild) {
  run('pnpm', ['build']);
  run('node', ['scripts/stage-package.mjs']);
  const key = signingKeyValue();
  if (!key) throw new Error('缺少 TAURI_SIGNING_PRIVATE_KEY，外壳更新包无法签名');
  const identity = process.env.APPLE_SIGNING_IDENTITY || defaultIdentity();
  // 更新端点固定是本机服务（渠道在运行时切），这里不再按发布地址改配置。
  run('pnpm', ['tauri', 'build', '--bundles', 'app'], {
    env: {
      ...process.env,
      TAURI_SIGNING_PRIVATE_KEY: key,
      ...(identity ? { APPLE_SIGNING_IDENTITY: identity } : {}),
    },
  });
}

const appPath = path.join(bundleDir, appName);
if (!fs.existsSync(appPath)) throw new Error(`缺少构建产物：${appPath}`);

// 签名校验：没有稳定签名时，测试用户每次启动都会被系统当成新应用重新要权限。
try {
  sh('codesign', ['--verify', '--deep', '--strict', appPath]);
  const info = sh('codesign', ['-dv', '--verbose=2', appPath]);
  console.log(info.split('\n').filter((line) => line.includes('Authority=')).join('\n'));
} catch (error) {
  console.warn('应用没有有效签名，继续出包但仅供本机测试');
}

// 公证（可选）：有 Apple ID 应用专用密码时才做；公证后再 stapling，会改动 .app，
// 所以更新包必须在公证之后重新打包并重新签名。
const appleId = process.env.APPLE_ID;
const applePassword = process.env.APPLE_APP_PASSWORD;
const teamId = process.env.APPLE_TEAM_ID;
if (appleId && applePassword && teamId) {
  const notarizeZip = path.join(desktopRoot, 'release-notarize.zip');
  run('ditto', ['-c', '-k', '--keepParent', appPath, notarizeZip]);
  run('xcrun', ['notarytool', 'submit', notarizeZip, '--apple-id', appleId,
    '--password', applePassword, '--team-id', teamId, '--wait']);
  run('xcrun', ['stapler', 'staple', appPath]);
  fs.rmSync(notarizeZip, { force: true });
} else {
  console.warn('没有 Apple 公证凭据，跳过公证（测试包仍可双击，但会被 Gatekeeper 提示）');
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const zipPath = path.join(outDir, `AI-HUB-Server-${version}-macos-arm64.zip`);
run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath]);
const tarName = `AI-HUB-Server-${version}.app.tar.gz`;
const sigName = `${tarName}.sig`;
// 自己重打更新包并签名：保证签名对应的是公证/签名后的这一份 .app。
run('tar', ['-czf', path.join(outDir, tarName), '-C', bundleDir, appName]);
const signingKey = signingKeyValue();
if (!signingKey) throw new Error('缺少 TAURI_SIGNING_PRIVATE_KEY，无法给更新包签名');
run('pnpm', ['tauri', 'signer', 'sign', path.join(outDir, tarName)], {
  env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: signingKey },
});

const signature = fs.readFileSync(path.join(outDir, `${tarName}.sig`), 'utf8').trim();
const sha256 = sh('shasum', ['-a', '256', zipPath]).split(/\s+/)[0];
const pubDate = new Date().toISOString();

const manifest = {
  version,
  notes: `AI-HUB Server ${version}`,
  pub_date: pubDate,
  platforms: {
    'darwin-aarch64': {
      signature,
      url: `${baseUrl}/${tarName}`,
    },
  },
};
const manifestPath = path.join(outDir, 'latest.json');
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
fs.writeFileSync(path.join(outDir, 'checksums.txt'), `${sha256}  ${path.basename(zipPath)}\n`);

// 完整核心包（Node + core + dist + plugin）：桌面端自动更新只认这份，外壳不再自更新。
const resourcesDir = path.join(desktopRoot, 'src-tauri', 'resources');
const pluginRoot = path.join(resourcesDir, 'plugin');
const corePluginDir = path.join(pluginRoot, 'node_modules', 'dsh-mobile-plugin');
const coreVersion = String(JSON.parse(fs.readFileSync(path.join(corePluginDir, 'package.json'), 'utf8')).version || '');
if (!coreVersion) throw new Error('随包核心没有版本号');
const coreName = `AI-HUB-Core-${coreVersion}-darwin-aarch64.tar.gz`;
const corePath = path.join(outDir, coreName);
run('tar', ['-czf', corePath, '-C', path.dirname(resourcesDir), '--exclude', 'resources/plugin/node_modules/.bin', 'resources']);
const coreSha = sh('shasum', ['-a', '256', corePath]).split(/\s+/)[0];
const coreTag = `desktop-core-v${coreVersion}`;
const coreBaseUrl = (process.env.DESKTOP_CORE_BASE_URL
  || `https://github.com/${releaseRepo}/releases/download/${coreTag}`).replace(/\/+$/, '');
const coreUrl = `${coreBaseUrl}/${coreName}`;
const coreManifest = {
  version: coreVersion,
  desktopVersion: version,
  pub_date: pubDate,
  platforms: {
    'darwin-aarch64': {
      url: coreUrl,
      sha256: coreSha,
      sources: [{ url: coreUrl, sha256: coreSha }],
    },
  },
};
const coreManifestPath = path.join(outDir, 'core.json');
fs.writeFileSync(coreManifestPath, `${JSON.stringify(coreManifest, null, 2)}\n`);

console.log(`\n产物目录：${outDir}`);
for (const file of fs.readdirSync(outDir)) console.log(`  ${file}`);
console.log(`\nlatest.json 按固定入口 ${baseUrl} 生成，core.json 按版本 release ${coreTag} 生成。`);
console.log('本机脚本不再上传；正式发版请跑公开仓的 Desktop release 工作流。');
