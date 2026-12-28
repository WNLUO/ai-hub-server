#!/usr/bin/env node
// 2026-12-20：把各平台 CI 收好的产物合成 Tauri 的 latest.json（一个平台键一项）与校验和。
// 2026-12-22：同时合成桌面核心服务的 core.json：每个平台一项核心包地址与 sha256，
// 桌面端按它自动更新核心，不再从 npm 查版或执行 npm 装包。
// 2026-12-23：平台项带 sources 数组时列出 GitHub 主源与 npm 备源，各自校验 sha256。
// 2026-12-25：支持只收核心包（没有外壳更新包时只生成 core.json，不动 latest.json）。
// 2026-12-27：外壳清单与核心清单可以各用各的基址：外壳指固定渠道 tag，核心指本次版本 release。
// 2026-12-29：外壳发版可要求 checksums.txt 必须含安装包 sha256，防止 install.sh 无校验。
// 用法：node scripts/build-manifest.mjs --dir artifacts --version 0.1.0 \
//        --base-url https://github.com/<repo>/releases/download/desktop-latest \
//        --core-base-url https://github.com/<repo>/releases/download/desktop-core-v0.5.301 --out latest.json

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback
}

/** 每项：平台键必须是真的会装这个系统的键，写错了那一类用户永远收不到更新。 */
export function buildManifest({ artifactsDir, version, baseUrl, coreBaseUrl = '', notes = '', date = new Date().toISOString(), requireInstallerChecksums = false }) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('缺少 base-url：更新包地址要指到发布仓的固定 tag')
  const coreBase = String(coreBaseUrl || base).replace(/\/+$/, '')
  if (!coreBase) throw new Error('缺少 core-base-url：核心包地址要指到对应版本的 release')
  if (!fs.existsSync(artifactsDir)) throw new Error(`产物目录不存在：${artifactsDir}`)

  const platforms = {}
  const corePlatforms = {}
  let coreVersion = ''
  const checksums = []
  const targets = fs.readdirSync(artifactsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()

  for (const target of targets) {
    const metaFile = path.join(artifactsDir, target, 'meta.json')
    if (!fs.existsSync(metaFile)) continue
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
    if (meta.version !== version) throw new Error(`${target} 的产物版本 ${meta.version} 与 ${version} 不一致`)
    // 同一个平台可能同时有 .app.tar.gz 与别的更新包；优先取签名实际对应的那个。
    const bundle = Array.isArray(meta.bundles) ? meta.bundles[0] : null
    if (bundle) {
      if (!bundle.signature) throw new Error(`${target} 缺少更新签名`)
      platforms[meta.target] = {
        signature: bundle.signature,
        url: `${base}/${encodeURIComponent(bundle.name)}`,
      }
    }
    if (meta.installer) checksums.push(`${meta.installer.sha256}  ${meta.installer.name}`)
    if (meta.core) {
      if (!meta.core.name || !/^[0-9a-f]{64}$/i.test(String(meta.core.sha256 || ''))) {
        throw new Error(`${target} 的核心包产物不完整`)
      }
      if (coreVersion && coreVersion !== meta.core.version) {
        throw new Error(`${target} 的核心版本 ${meta.core.version} 与 ${coreVersion} 不一致`)
      }
      coreVersion = meta.core.version
      const sources = [{
        url: `${coreBase}/${encodeURIComponent(meta.core.name)}`,
        sha256: String(meta.core.sha256).toLowerCase(),
      }]
      const npm = meta.core.npm
      if (npm && /^https:\/\//.test(String(npm.url || '')) && /^[0-9a-f]{64}$/i.test(String(npm.sha256 || ''))) {
        sources.push({ url: npm.url, sha256: String(npm.sha256).toLowerCase() })
      }
      corePlatforms[meta.target] = {
        url: sources[0].url,
        sha256: sources[0].sha256,
        ...(sources.length > 1 ? { sources } : {}),
      }
      checksums.push(`${meta.core.sha256}  ${meta.core.name}`)
    }
  }

  if (!Object.keys(platforms).length && !Object.keys(corePlatforms).length) {
    throw new Error('没有任何平台的产物，拒绝生成空清单')
  }
  if (requireInstallerChecksums && !checksums.some((line) => /  AI-HUB-Server-/.test(line))) {
    throw new Error('外壳产物缺少 installer.sha256，拒绝生成无法校验安装包的 checksums.txt')
  }
  const coreManifest = Object.keys(corePlatforms).length
    ? { version: coreVersion, desktopVersion: version, pub_date: date, platforms: corePlatforms }
    : null
  return {
    manifest: Object.keys(platforms).length ? {
      version,
      notes: notes || `AI-HUB Server ${version}`,
      pub_date: date,
      platforms,
    } : null,
    coreManifest,
    checksums: checksums.length ? `${checksums.join('\n')}\n` : '',
  }
}

/** 固定 tag 上追加单个平台的产物时按平台键合并，别把其它平台的条目冲掉。 */
export function mergePlatforms(existing, current) {
  const old = existing && typeof existing.platforms === 'object' && existing.platforms ? existing.platforms : {}
  return { ...current, platforms: { ...old, ...current.platforms } }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifactsDir = path.resolve(arg('dir', 'artifacts'))
  const version = arg('version', '')
  const baseUrl = arg('base-url', '')
  const coreBaseUrl = arg('core-base-url', '')
  const out = path.resolve(arg('out', path.join(artifactsDir, 'latest.json')))
  const notesFile = arg('notes-file', '')
  if (!version) {
    console.error('用法：node scripts/build-manifest.mjs --dir artifacts --version 0.1.0 --base-url <外壳基址> [--core-base-url <核心基址>] --out latest.json')
    process.exit(2)
  }
  const notes = notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').trim() : ''
  const requireInstallerChecksums = process.argv.includes('--require-installer-checksums')
  const { manifest, coreManifest, checksums } = buildManifest({ artifactsDir, version, baseUrl, coreBaseUrl, notes, requireInstallerChecksums })
  if (manifest) fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`)
  if (coreManifest) fs.writeFileSync(path.join(path.dirname(out), 'core.json'), `${JSON.stringify(coreManifest, null, 2)}\n`)
  if (checksums) fs.writeFileSync(path.join(path.dirname(out), 'checksums.txt'), checksums)
  const targets = Object.keys(manifest ? manifest.platforms : coreManifest.platforms)
  console.log(`已生成 ${manifest ? out + (coreManifest ? ' 与 core.json' : '') : 'core.json'}：${targets.join(', ')}`)
}
