// 2026-12-18：桌面端打包前置：把 Node 运行时、core 源码和一份装好依赖的移动端插件
// 放进 src-tauri/resources，Tauri 打包时作为资源随 .app 一起带上。开发期不跑这一步，
// 外壳仍用系统 node 和仓库里的 core。
//
// 2026-12-20：支持按目标平台/架构取 Node 运行时（macOS / Windows / Linux、x64 / arm64），
// CI 在各自的原生 runner 上跑，内置的 Node 与插件依赖必须和最终系统一致。
// 2026-12-24：随包安装完把 profile 的本地 tgz 声明改回版本号，避免无头部署的插件自更新被来源守卫挡住。
// 2026-12-25：前端 dist 也随包进 resources，完整核心包换代时前端与 core、插件一起静默更换。
// 用法：node scripts/stage-package.mjs [--dest <目录>] [--platform darwin|win32|linux] [--arch arm64|x64]
// 依赖：curl / tar / unzip、npm（用一个自包含的 Node 才不会被 Homebrew 的动态库带走）。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const cacheDir = path.join(os.homedir(), '.dsh-desktop', 'build-cache');

const args = process.argv.slice(2);
function arg(name, fallback) {
  const at = args.indexOf(`--${name}`);
  const value = at >= 0 ? args[at + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}
const dest = path.resolve(arg('dest', path.join(desktopRoot, 'src-tauri', 'resources')));
const targetPlatform = arg('platform', process.env.DSH_DESKTOP_TARGET_PLATFORM || process.platform);
const targetArch = arg('arch', process.env.DSH_DESKTOP_TARGET_ARCH || process.arch);
const TARGETS = {
  darwin: { os: 'darwin', npmOs: 'darwin', bin: 'bin/node', archive: 'tar.gz' },
  linux: { os: 'linux', npmOs: 'linux', bin: 'bin/node', archive: 'tar.gz' },
  win32: { os: 'win', npmOs: 'win32', bin: 'node.exe', archive: 'zip' },
};
const TARGET = TARGETS[targetPlatform];
if (!TARGET) throw new Error(`不支持打包到 ${targetPlatform}（只认 darwin / win32 / linux）`);
if (targetArch !== 'arm64' && targetArch !== 'x64') throw new Error(`不支持的架构 ${targetArch}`);
// 固定运行时版本：CI 的机器 Node 版本各不相同，内置的那份必须是同一条基线。
const NODE_VERSION = process.env.DSH_DESKTOP_NODE_VERSION || '22.15.0';

function run(program, argv, options = {}) {
  // Windows 上 npm 是 npm.cmd，Node 直接 spawn 会 EINVAL；经 shell 启动才认。
  const shell = process.platform === 'win32' && /^npm(\.cmd)?$/.test(program);
  execFileSync(program, argv, { stdio: 'inherit', shell, ...options });
}

function copyDir(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, dereference: true });
}

/** 用官方自包含的 Node：Homebrew 那份链接了一堆 Cellar 里的 dylib，单独拷出来跑不起来。 */
function stageNode() {
  const name = `node-v${NODE_VERSION}-${TARGET.os}-${targetArch}`;
  const archive = path.join(cacheDir, `${name}.${TARGET.archive}`);
  const unpacked = path.join(cacheDir, name);
  fs.mkdirSync(cacheDir, { recursive: true });
  if (!fs.existsSync(path.join(unpacked, TARGET.bin))) {
    if (!fs.existsSync(archive)) {
      run('curl', ['-fsSL', '-o', archive, `https://nodejs.org/dist/v${NODE_VERSION}/${name}.${TARGET.archive}`]);
    }
    fs.rmSync(unpacked, { recursive: true, force: true });
    if (TARGET.archive === 'zip') {
      // Windows 的包是 zip：Windows 与 macOS 自带 bsdtar 都认，Linux 用 unzip。
      if (process.platform === 'linux') run('unzip', ['-q', archive, '-d', cacheDir]);
      else run('tar', ['-xf', archive, '-C', cacheDir]);
    } else {
      run('tar', ['-xzf', archive, '-C', cacheDir]);
    }
  }
  const nodeOut = path.join(dest, path.basename(TARGET.bin));
  fs.copyFileSync(path.join(unpacked, TARGET.bin), nodeOut);
  fs.chmodSync(nodeOut, 0o755);
  console.log(`node: v${NODE_VERSION} ${TARGET.os}-${targetArch}`);
}

function stageCore() {
  const out = path.join(dest, 'core');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  copyDir(path.join(desktopRoot, 'core', 'src'), path.join(out, 'src'));
  // 内置的 Agent 清单等运行期数据在 core/data，不在 src 里。
  copyDir(path.join(desktopRoot, 'core', 'data'), path.join(out, 'data'));
  console.log('core: src + data');
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function stagePlugin() {
  const out = path.join(dest, 'plugin');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const packDir = path.join(dest, 'pack');
  fs.rmSync(packDir, { recursive: true, force: true });
  fs.mkdirSync(packDir, { recursive: true });
  const pinned = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8')).devDependencies['dsh-mobile-plugin'];
  const output = execFileSync(npmCommand(), ['pack', `dsh-mobile-plugin@${pinned}`, '--pack-destination', packDir], {
    encoding: 'utf8',
    cwd: dest,
    shell: process.platform === 'win32',
  });
  const tgz = path.join(packDir, output.trim().split(/\r?\n/).pop());
  if (!fs.existsSync(tgz)) throw new Error('npm pack 没有产出 tgz');
  run(npmCommand(), ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefix', out, tgz], { cwd: out });
  fs.rmSync(packDir, { recursive: true, force: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'node_modules', 'dsh-mobile-plugin', 'package.json'), 'utf8'));
  const profilePkgPath = path.join(out, 'package.json');
  const profilePkg = JSON.parse(fs.readFileSync(profilePkgPath, 'utf8'));
  if (profilePkg.dependencies && profilePkg.dependencies['dsh-mobile-plugin']) {
    profilePkg.dependencies['dsh-mobile-plugin'] = pkg.version;
    fs.writeFileSync(profilePkgPath, `${JSON.stringify(profilePkg, null, 2)}\n`);
  }
  // 锁文件里记的是 file:../pack/...，而 pack 目录已经删掉，留着会绊住后续 npm install。
  fs.rmSync(path.join(out, 'package-lock.json'), { force: true });
  const pluginDir = path.join(out, 'node_modules', 'dsh-mobile-plugin');
  if (!fs.existsSync(path.join(pluginDir, 'package.json'))) throw new Error('插件没有装进 resources/plugin');
  // 交叉编译时 npm 按宿主架构装可选依赖（arm64 包会带 x64 的原生模块），
  // 而 npm 又拒绝用 --cpu/--os 装平台不符的包（EBADPLATFORM）。
  // 这些可选包本身没有依赖、只是二进制，直接取 tarball 解到 node_modules 更干净。
  if (process.platform !== targetPlatform || process.arch !== targetArch) {
    const suffix = `-${TARGET.npmOs}-${targetArch}`;
    const modulesDir = path.join(out, 'node_modules');
    // 先清掉宿主架构的那几个平台包，否则包里会混入对方的原生模块（公证也会盯上它们）。
    for (const name of fs.readdirSync(modulesDir)) {
      if (/^dsh-mobile-(shell|tailcat)-/.test(name) && !name.endsWith(suffix)) {
        fs.rmSync(path.join(modulesDir, name), { recursive: true, force: true });
      }
    }
    const wanted = Object.entries(pkg.optionalDependencies || {}).filter(([name]) => name.endsWith(suffix));
    fs.mkdirSync(packDir, { recursive: true });
    for (const [name, version] of wanted) {
      const output = execFileSync(npmCommand(), ['pack', `${name}@${version}`, '--pack-destination', packDir], {
        encoding: 'utf8', cwd: dest, shell: process.platform === 'win32',
      });
      const tgz = path.join(packDir, output.trim().split(/\r?\n/).pop());
      const target = path.join(modulesDir, name);
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(target, { recursive: true });
      run('tar', ['-xzf', tgz, '-C', target, '--strip-components=1']);
    }
    // 临时 pack 目录在 resources 下面，留着会把原始 tgz 一起打进 .app（公证会拒里面的二进制）。
    fs.rmSync(packDir, { recursive: true, force: true });
    console.log(`plugin: 补装目标架构可选依赖 ${wanted.length} 个`);
  }
  console.log(`plugin: ${path.basename(pluginDir)}（依赖已装）`);
}

function stageDist() {
  const from = path.join(desktopRoot, 'dist');
  if (!fs.existsSync(path.join(from, 'index.html'))) {
    throw new Error('缺少前端构建产物 dist/index.html（先跑 pnpm build）');
  }
  copyDir(from, path.join(dest, 'dist'));
  console.log('dist: 前端界面');
}

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });
stageNode();
stageCore();
stagePlugin();
stageDist();
console.log(`打包资源已就绪：${dest}`);
