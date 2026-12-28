'use strict'

// 2026-12-20：多平台更新清单的纯逻辑：平台键、地址、校验和；错一项就是整类用户收不到更新。
// 2026-12-27：补一条「外壳与核心各用独立基址」的守卫，防止核心包又指回固定渠道 tag。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { buildManifest, mergePlatforms } = await import('./build-manifest.mjs')

function writeMeta(root, target, { version = '0.1.0', bundle = `${target}.app.tar.gz`, installer = null, core = null } = {}) {
  const dir = path.join(root, target)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    target,
    platform: target.split('-')[0],
    arch: target.split('-')[1],
    version,
    bundles: [{ name: bundle, signature: `sig-${target}` }],
    installer: installer ? { name: installer, sha256: `sha-${target}` } : null,
    core,
  }, null, 2))
}

test('六个平台各一项，地址指到同一个固定 tag', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-'))
  for (const target of ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'windows-aarch64', 'linux-x86_64', 'linux-aarch64']) {
    writeMeta(root, target, { installer: `${target}.zip` })
  }
  const { manifest, checksums } = buildManifest({
    artifactsDir: root,
    version: '0.1.0',
    baseUrl: 'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/',
    notes: '第一版',
  })
  assert.equal(Object.keys(manifest.platforms).length, 6)
  assert.equal(manifest.version, '0.1.0')
  assert.equal(manifest.notes, '第一版')
  assert.equal(
    manifest.platforms['darwin-x86_64'].url,
    'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/darwin-x86_64.app.tar.gz',
  )
  assert.equal(manifest.platforms['windows-aarch64'].signature, 'sig-windows-aarch64')
  assert.match(checksums, /sha-windows-x86_64 {2}windows-x86_64\.zip/)
})

test('平台键原样保留，不能自己拼错', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-'))
  writeMeta(root, 'darwin-aarch64')
  const { manifest } = buildManifest({ artifactsDir: root, version: '0.1.0', baseUrl: 'https://x/' })
  assert.deepEqual(Object.keys(manifest.platforms), ['darwin-aarch64'])
})

test('缺签名或版本对不上：直接拒绝，不生成本地能骗过自己的清单', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-'))
  writeMeta(root, 'darwin-aarch64', { version: '0.0.9' })
  assert.throws(
    () => buildManifest({ artifactsDir: root, version: '0.1.0', baseUrl: 'https://x/' }),
    /版本 0.0.9 与 0.1.0 不一致/,
  )
})

test('外壳发版要求校验和时，缺 installer.sha256 直接拒绝', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-'))
  writeMeta(root, 'linux-x86_64')
  assert.throws(
    () => buildManifest({ artifactsDir: root, version: '0.1.0', baseUrl: 'https://x/', requireInstallerChecksums: true }),
    /缺少 installer\.sha256/,
  )
  writeMeta(root, 'linux-x86_64', { installer: 'AI-HUB-Server-0.1.0-linux-x86_64.AppImage' })
  const { checksums } = buildManifest({ artifactsDir: root, version: '0.1.0', baseUrl: 'https://x/', requireInstallerChecksums: true })
  assert.match(checksums, /sha-linux-x86_64 {2}AI-HUB-Server-0\.1\.0-linux-x86_64\.AppImage/)
})

test('没有 base-url 或没有任何产物：拒绝', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-'))
  assert.throws(() => buildManifest({ artifactsDir: root, version: '0.1.0', baseUrl: '' }), /缺少 base-url/)
  assert.throws(() => buildManifest({ artifactsDir: root, version: '0.1.0', baseUrl: 'https://x/' }), /没有任何平台的产物/)
})

test('核心清单：每个平台一项地址与 sha256，版本取核心自己的版本', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-core-'))
  for (const target of ['darwin-aarch64', 'windows-x86_64']) {
    writeMeta(root, target, {
      core: { name: `AI-HUB-Core-0.5.300-${target}.tar.gz`, version: '0.5.300', sha256: 'a'.repeat(64) },
    })
  }
  const { coreManifest } = buildManifest({
    artifactsDir: root,
    version: '0.1.0',
    baseUrl: 'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/',
  })
  assert.equal(coreManifest.version, '0.5.300')
  assert.equal(coreManifest.desktopVersion, '0.1.0')
  assert.equal(Object.keys(coreManifest.platforms).length, 2)
  assert.equal(
    coreManifest.platforms['darwin-aarch64'].url,
    'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/AI-HUB-Core-0.5.300-darwin-aarch64.tar.gz',
  )
  assert.equal(coreManifest.platforms['windows-x86_64'].sha256, 'a'.repeat(64))
})

test('核心清单可以指向版本 release，外壳清单仍指固定入口', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-core-tag-'))
  writeMeta(root, 'darwin-aarch64', {
    version: '0.1.16',
    installer: 'darwin-aarch64.dmg',
    bundle: 'darwin-aarch64.app.tar.gz',
    core: {
      name: 'AI-HUB-Core-0.5.301-darwin-aarch64.tar.gz',
      version: '0.5.301',
      sha256: 'c'.repeat(64),
    },
  })
  const { manifest, coreManifest } = buildManifest({
    artifactsDir: root,
    version: '0.1.16',
    baseUrl: 'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/',
    coreBaseUrl: 'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-core-v0.5.301/',
  })
  assert.equal(
    manifest.platforms['darwin-aarch64'].url,
    'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/darwin-aarch64.app.tar.gz',
  )
  assert.equal(
    coreManifest.platforms['darwin-aarch64'].url,
    'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-core-v0.5.301/AI-HUB-Core-0.5.301-darwin-aarch64.tar.gz',
  )
  assert.equal(
    coreManifest.platforms['darwin-aarch64'].sha256,
    'c'.repeat(64),
  )
})

test('核心清单：带 npm 备源时输出 sources 两项，各自 sha256 独立', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-core-dual-'))
  writeMeta(root, 'darwin-aarch64', {
    core: {
      name: 'AI-HUB-Core-0.5.300-darwin-aarch64.tar.gz',
      version: '0.5.300',
      sha256: 'a'.repeat(64),
      npm: {
        name: 'dsh-mobile-core-darwin-aarch64-0.5.300.tgz',
        url: 'https://registry.npmjs.org/dsh-mobile-core-darwin-aarch64/-/dsh-mobile-core-darwin-aarch64-0.5.300.tgz',
        sha256: 'b'.repeat(64),
      },
    },
  })
  const { coreManifest } = buildManifest({
    artifactsDir: root,
    version: '0.1.0',
    baseUrl: 'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/',
  })
  assert.deepEqual(coreManifest.platforms['darwin-aarch64'].sources, [
    { url: 'https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest/AI-HUB-Core-0.5.300-darwin-aarch64.tar.gz', sha256: 'a'.repeat(64) },
    { url: 'https://registry.npmjs.org/dsh-mobile-core-darwin-aarch64/-/dsh-mobile-core-darwin-aarch64-0.5.300.tgz', sha256: 'b'.repeat(64) },
  ])
})

test('核心清单：各平台核心版本必须一致，缺 sha256 或没带核心的旧产物不生成', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-core-bad-'))
  writeMeta(root, 'darwin-aarch64', { core: { name: 'core-a.tar.gz', version: '0.5.300', sha256: 'a'.repeat(64) } })
  writeMeta(root, 'linux-x86_64', { core: { name: 'core-b.tar.gz', version: '0.5.301', sha256: 'b'.repeat(64) } })
  assert.throws(() => buildManifest({ artifactsDir: root, version: '0.1.0', baseUrl: 'https://x/' }), /核心版本/)

  const noCore = mkdtempSync(path.join(tmpdir(), 'dsh-manifest-no-core-'))
  writeMeta(noCore, 'darwin-aarch64')
  const built = buildManifest({ artifactsDir: noCore, version: '0.1.0', baseUrl: 'https://x/' })
  assert.equal(built.coreManifest, null)
})

test('单平台发版合并固定 tag 的旧清单：保留其它平台，同名条目用本次覆盖', () => {
  const existing = {
    version: '0.1.11',
    platforms: {
      'darwin-aarch64': { signature: 'old-arm', url: 'old-arm.tar.gz' },
      'windows-x86_64': { signature: 'old-win', url: 'old-win.zip' },
    },
  }
  const incoming = {
    version: '0.1.12',
    platforms: {
      'darwin-aarch64': { signature: 'new-arm', url: 'new-arm.tar.gz' },
    },
  }
  assert.deepEqual(mergePlatforms(existing, incoming), {
    version: '0.1.12',
    platforms: {
      'darwin-aarch64': { signature: 'new-arm', url: 'new-arm.tar.gz' },
      'windows-x86_64': { signature: 'old-win', url: 'old-win.zip' },
    },
  })
  assert.deepEqual(mergePlatforms(null, incoming), incoming)
})
