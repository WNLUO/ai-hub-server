'use strict'

// 2026-12-20：桌面端安装包同步分发平台的纯逻辑：平台/渠道判定、选文件、配置读取。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { platformOf, channelOf, planUploads, loadConfig, parseArgs } = await import('./sync-platform.mjs')

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-desktop-platform-'))
  test.after?.(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('平台按扩展名判定：macOS / Windows / Linux 各有自己的安装包', () => {
  assert.equal(platformOf('AI-HUB-Server-0.1.0-macos-arm64.zip'), 'macos')
  assert.equal(platformOf('x.dmg'), 'macos')
  assert.equal(platformOf('AI-HUB-Server_0.1.0_windows_x64.zip'), 'windows')
  assert.equal(platformOf('x.msi'), 'windows')
  assert.equal(platformOf('x.exe'), 'windows')
  assert.equal(platformOf('x.AppImage'), 'linux')
  assert.equal(platformOf('x.deb'), 'linux')
  // 更新包与清单不是安装包。
  assert.equal(platformOf('AI-HUB-Server-0.1.0.app.tar.gz'), null)
  assert.equal(platformOf('latest.json'), null)
})

test('渠道按架构关键字：arm64 走 stable-arm64', () => {
  assert.equal(channelOf('AI-HUB-Server-0.1.0-macos-arm64.zip'), 'stable-arm64')
  assert.equal(channelOf('x-x64.zip'), 'stable-x64')
  assert.equal(channelOf('x.zip'), 'stable')
  assert.equal(channelOf('AI-HUB-Server-0.1.0-linux-x86_64.AppImage'), 'stable-x64')
  // darwin 里也有 win 三个字母，不能被当成 Windows。
  assert.equal(platformOf('AI-HUB-Server-0.1.0-darwin-aarch64.zip'), 'macos')
})

test('只传安装包：更新包与清单留在 GitHub', () => {
  const dir = tempDir()
  writeFileSync(path.join(dir, 'AI-HUB-Server-0.1.0-macos-arm64.zip'), 'zip')
  writeFileSync(path.join(dir, 'AI-HUB-Server-0.1.0.app.tar.gz'), 'tar')
  writeFileSync(path.join(dir, 'latest.json'), '{}')
  writeFileSync(path.join(dir, 'checksums.txt'), 'x')
  const { uploads, warnings } = planUploads({
    dir,
    version: '0.1.0',
    channel: '',
    appIds: { macos: '34', windows: '35', linux: '36' },
  })
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].filename, 'AI-HUB-Server-0.1.0-macos-arm64.zip')
  assert.equal(uploads[0].channel, 'stable-arm64')
  assert.equal(uploads[0].version, '0.1.0')
  assert.equal(uploads[0].appId, '34')
  assert.deepEqual(warnings, [])
})

test('没配 App ID：跳过并说清缺哪一格，不瞎传', () => {
  const dir = tempDir()
  writeFileSync(path.join(dir, 'x-macos-arm64.zip'), 'zip')
  const { uploads, warnings } = planUploads({ dir, version: '0.1.0', channel: '', appIds: { macos: '', windows: '', linux: '' } })
  assert.equal(uploads.length, 0)
  assert.match(warnings[0], /缺少 macos 的 App ID/)
})

test('配置文件读 KEY=VALUE，环境变量优先', () => {
  const dir = tempDir()
  const file = path.join(dir, 'platform.env')
  writeFileSync(file, '# 注释\nDIST_BASE_URL=https://app.example.com\nDIST_API_TOKEN=from-file\nDIST_APP_ID_MACOS=28\n')
  const fromFile = loadConfig(file, {})
  assert.equal(fromFile.baseUrl, 'https://app.example.com')
  assert.equal(fromFile.token, 'from-file')
  assert.equal(fromFile.appIds.macos, '28')
  const fromEnv = loadConfig(file, { DIST_API_TOKEN: 'from-env' })
  assert.equal(fromEnv.token, 'from-env')
})

test('缺平台地址或凭据：直接说清楚缺什么', () => {
  assert.throws(() => loadConfig('/nonexistent/platform.env', {}), /DIST_BASE_URL 与 DIST_API_TOKEN/)
})

test('参数解析：默认目录与 dry-run', () => {
  const args = parseArgs(['--version', '0.1.0', '--dry-run'])
  assert.equal(args.version, '0.1.0')
  assert.equal(args.dryRun, true)
  assert.match(args.dir, /release$/)
  assert.throws(() => parseArgs(['--version']), /需要一个值/)
})
