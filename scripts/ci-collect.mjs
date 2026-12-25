#!/usr/bin/env node
// 2026-12-20：CI 每个平台跑完之后，把 Tauri 产出的「安装包 + 更新包 + 签名」收成统一形状，
// 后面的清单生成只需要读 meta.json，不必猜各平台产物叫什么。
// 2026-12-22：同时把随包的桌面核心服务（移动端插件）打成本平台的核心包，供桌面端自己的
// 核心更新使用；核心包和安装包走同一个发布 tag，不再从 npm 查版或装包。
// 2026-12-23：另外打一份 npm 平台包 tgz 作为备源，两份各自算 sha256 写进 meta.core.npm。
// 用法：node scripts/ci-collect.mjs --target darwin-aarch64 --version 0.1.0 --out artifacts/darwin-aarch64

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 更新清单里 Tauri 认的平台键，和 matrix 里的 target 一一对应。 */
export const TARGETS = Object.freeze({
  'darwin-aarch64': { platform: 'macos', arch: 'arm64' },
  'darwin-x86_64': { platform: 'macos', arch: 'x64' },
  'windows-x86_64': { platform: 'windows', arch: 'x64' },
  'windows-aarch64': { platform: 'windows', arch: 'arm64' },
  'linux-x86_64': { platform: 'linux', arch: 'x64' },
  'linux-aarch64': { platform: 'linux', arch: 'arm64' },
})

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`)
  const value = at >= 0 ? process.argv[at + 1] : undefined
  // 后面跟的是另一个参数（矩阵里为空时占位会消失）就按没给处理。
  return value && !value.startsWith('--') ? value : fallback
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

/** 目录版遍历：macOS 的 .app 是目录，文件遍历看不到它。 */
function walkDirs(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const full = path.join(dir, entry.name)
    out.push(full)
    walkDirs(full, out)
  }
  return out
}

/** 扩展名从文件名里剥出来：`.app.tar.gz` 这种多段后缀不能只看最后一段。 */
function suffixOf(file) {
  const name = path.basename(file)
  if (name.endsWith('.app.tar.gz')) return '.app.tar.gz'
  if (name.endsWith('.AppImage.tar.gz')) return '.AppImage.tar.gz'
  if (name.endsWith('.nsis.zip')) return '.nsis.zip'
  return path.extname(name)
}

function sha256(file) {
  const hash = createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let bytes
    while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, bytes))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * 从 bundle 目录里认更新包：Tauri 给每个更新包生成同名 `.sig`，签名文件是唯一可靠的标记。
 * 安装包则按平台各认一种（macOS .app、Windows NSIS .exe、Linux AppImage）。
 */
/**
 * 实际的 bundle 目录：本机构建在 target/release/bundle，带 --target 交叉编译的在
 * target/<triple>/release/bundle；给的路径不对时按这个规律再找一圈。
 */
export function resolveBundleDir(given) {
  const hasSigs = (dir) => walk(dir).some((file) => file.endsWith('.sig'));
  if (hasSigs(given)) return given;
  const targetRoot = path.dirname(path.dirname(given));
  if (fs.existsSync(targetRoot)) {
    for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(targetRoot, entry.name, 'release', 'bundle');
      if (hasSigs(candidate)) return candidate;
    }
  }
  return given;
}

export function collect({ bundleDir: givenBundleDir, version, target, outDir, run = execFileSync }) {
  const info = TARGETS[target]
  if (!info) throw new Error(`未知的 target ${target}`)
  const bundleDir = resolveBundleDir(givenBundleDir)
  const files = walk(bundleDir)
  const sigs = files.filter((file) => file.endsWith('.sig'))
  if (!sigs.length) throw new Error(`在 ${bundleDir} 里没找到任何更新签名（*.sig）`)
  fs.mkdirSync(outDir, { recursive: true })

  const entries = []
  for (const sig of sigs) {
    const bundle = sig.slice(0, -'.sig'.length)
    if (!fs.existsSync(bundle)) continue
    const name = `AI-HUB-Server-${version}-${target}${suffixOf(bundle)}`
    const targetFile = path.join(outDir, name)
    fs.copyFileSync(bundle, targetFile)
    fs.copyFileSync(sig, `${targetFile}.sig`)
    entries.push({ name, bundle: targetFile, signature: fs.readFileSync(sig, 'utf8').trim() })
  }
  if (!entries.length) throw new Error('有签名文件，但对应的更新包一个都不在')

  const installer = findInstaller({ bundleDir, target, version, outDir, run })
  const core = collectCore({ target, outDir, run })
  const meta = {
    target,
    platform: info.platform,
    arch: info.arch,
    version,
    bundles: entries.map(({ name, signature }) => ({ name, signature })),
    installer,
    core,
  }
  fs.writeFileSync(path.join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
  return meta
}

/** 把随包核心打成当前平台可用的 tar.gz，并另打一份 npm 平台包作为备源。 */
function collectCore({ target, outDir, run }) {
  const pluginRoot = path.join(ROOT, 'src-tauri', 'resources', 'plugin')
  const pluginDir = path.join(pluginRoot, 'node_modules', 'dsh-mobile-plugin')
  if (!fs.existsSync(path.join(pluginDir, 'package.json'))) {
    throw new Error(`没有找到随包核心：${pluginDir}（先跑 stage-package）`)
  }
  const coreVersion = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')).version
  if (!coreVersion) throw new Error('随包核心没有版本号')
  const name = `AI-HUB-Core-${coreVersion}-${target}.tar.gz`
  const file = path.join(outDir, name)
  // .bin 里是一堆指向包的符号链接，运行时用不到；去掉后 Windows 解包也不用处理符号链接。
  run('tar', ['-czf', file, '-C', pluginRoot, '--exclude', 'node_modules/.bin', 'node_modules'])
  return {
    name,
    version: coreVersion,
    sha256: sha256(file),
    ...(process.env.DESKTOP_CORE_NPM_READY === '1'
      ? { npm: packNpmCore({ pluginRoot, outDir, version: coreVersion, target, run }) }
      : {}),
  }
}

/** 把同一份随包核心打成 npm 平台包 tgz（顶层 package/，内含完整 node_modules），供桌面端备源下载。 */
export function packNpmCore({ pluginRoot, outDir, version, target, run = execFileSync }) {
  const npmPackage = `dsh-mobile-core-${target.replace(/_/g, '-')}`
  const npmName = `${npmPackage}-${version}.tgz`
  const npmFile = path.join(outDir, npmName)
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-core-npm-'))
  try {
    const pkgDir = path.join(stage, 'package')
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: npmPackage,
      version,
      description: `Desktop core service bundle for ${target}`,
      license: 'MIT',
      os: target.startsWith('darwin') ? 'darwin' : target.startsWith('windows') ? 'win32' : 'linux',
      cpu: target.endsWith('aarch64') ? 'arm64' : 'x64',
    }, null, 2) + '\n')
    fs.cpSync(path.join(pluginRoot, 'node_modules'), path.join(pkgDir, 'node_modules'), { recursive: true, dereference: true })
    run('tar', ['-czf', npmFile, '-C', stage, 'package'])
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
  return { name: npmName, package: npmPackage, url: `https://registry.npmjs.org/${npmPackage}/-/${npmName}`, sha256: sha256(npmFile) }
}

function findInstaller({ bundleDir, target, version, outDir, run }) {
  const files = walk(bundleDir)
  if (target.startsWith('darwin')) {
    const appDir = walkDirs(bundleDir).find((dir) => dir.endsWith('.app'))
    if (!appDir) throw new Error('没有找到 macOS 的 .app 产物')
    const name = `AI-HUB-Server-${version}-${target}.zip`
    const file = path.join(outDir, name)
    run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appDir, file])
    return { name, file, sha256: sha256(file) }
  }
  if (target.startsWith('windows')) {
    const exe = files.find((file) => file.toLowerCase().endsWith('.exe') && !file.includes('-setup.nsis'))
    if (!exe) throw new Error('没有找到 Windows 安装包（NSIS .exe）')
    const name = `AI-HUB-Server-${version}-${target}.exe`
    const file = path.join(outDir, name)
    fs.copyFileSync(exe, file)
    return { name, file, sha256: sha256(file) }
  }
  const appImage = files.find((file) => file.endsWith('.AppImage'))
  if (!appImage) throw new Error('没有找到 Linux 的 AppImage')
  const name = `AI-HUB-Server-${version}-${target}.AppImage`
  const file = path.join(outDir, name)
  fs.copyFileSync(appImage, file)
  return { name, file, sha256: sha256(file) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = arg('target', '')
  const version = arg('version', '')
  const outDir = path.resolve(arg('out', path.join(ROOT, 'artifacts', target)))
  const bundleDir = path.resolve(arg('bundle-dir', path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle')))
  if (!target || !version) {
    console.error('用法：node scripts/ci-collect.mjs --target darwin-aarch64 --version 0.1.0 --out <目录>')
    process.exit(2)
  }
  const meta = collect({ bundleDir, version, target, outDir })
  console.log(`已收集 ${target}：${meta.bundles.map((item) => item.name).join(', ')}；安装包 ${meta.installer.name}`)
}
