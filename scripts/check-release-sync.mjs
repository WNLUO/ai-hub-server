#!/usr/bin/env node
// 2026-12-25：只读核对 GitHub 与镜像的外壳版本和核心版本；外壳固定后核心才是每次发版的变量。
// CI 挂完资产只是发了一半，本机还需跑镜像推送与平台同步；本脚本用来抓「漏同步」。
// 用法：node dsh-desktop/scripts/check-release-sync.mjs [--base <分发平台地址>]
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SERVER_REPO = 'WNLUO/ai-hub-server'
const LATEST_URL = `https://github.com/${SERVER_REPO}/releases/download/desktop-latest/latest.json`
const CORE_URL = `https://github.com/${SERVER_REPO}/releases/download/desktop-latest/core.json`
const R2_BASE = 'https://ai-hub-app-download-r2.uxu.me/d/server'
const APP_IDS = { macos: '34', windows: '35', linux: '36' }
const CHANNELS = ['stable-arm64', 'stable-x64']

/** 每个平台每个渠道都要有一条公开、active、标记为最新的目标版本。 */
export function evaluate(apps, expectedVersion) {
  const problems = []
  for (const [platform, appId] of Object.entries(APP_IDS)) {
    const versions = apps[appId]?.data?.versions ?? []
    for (const channel of CHANNELS) {
      const latest = versions.find((v) => v.channel === channel && v.is_public && v.is_latest && v.status === 'active')
      if (!latest) problems.push(`${platform} ${channel}：没有公开的最新版本`)
      else if (latest.version_name !== expectedVersion) {
        problems.push(`${platform} ${channel}：版本 ${latest.version_name}，期望 ${expectedVersion}`)
      } else if (!String(latest.file_name || '').includes(expectedVersion)) {
        problems.push(`${platform} ${channel}：安装包名与版本不符（${latest.file_name}）`)
      }
    }
  }
  return problems
}

async function json(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`${url}：HTTP ${res.status}`)
  return res.json()
}

async function main(argv) {
  const at = argv.indexOf('--base')
  const distBase = at >= 0 ? argv[at + 1] : 'https://app.wnluo.com'
  if (at >= 0 && !distBase) throw new Error('--base 需要一个值')

  const latest = await json(LATEST_URL)
  const version = latest.version
  const core = await json(CORE_URL)
  const lines = JSON.parse(readFileSync(path.join(ROOT, 'mirror-node/lines.json'), 'utf8'))
  const targets = [
    { id: 'r2', base: R2_BASE },
    ...lines.lines
      .filter((line) => line.enabled && line.kind === 'self-hosted' && line.artifacts?.desktop?.server)
      .map((line) => ({ id: line.id, base: line.artifacts.desktop.server.replace(/\/\{asset\}$/, '').replace(/\/+$/, '') })),
  ].filter((target, index, all) => all.findIndex((other) => other.base === target.base) === index)

  const problems = []
  console.log(`GitHub desktop-latest：${version}`)
  console.log(`GitHub desktop-latest 核心：${core.version}`)
  for (const target of targets) {
    try {
      const mirror = await json(`${target.base}/latest.json`)
      if (mirror.version !== version) problems.push(`镜像 ${target.id}：版本 ${mirror.version}，期望 ${version}`)
      for (const entry of Object.values(mirror.platforms || {})) {
        if (!entry.url.startsWith(`${target.base}/`)) {
          problems.push(`镜像 ${target.id}：${entry.url} 没有指向本线路基址`)
        }
      }
      const mirrorCore = await json(`${target.base}/core.json`)
      if (mirrorCore.version !== core.version) {
        problems.push(`镜像 ${target.id} 核心：版本 ${mirrorCore.version}，期望 ${core.version}`)
      }
      for (const entry of Object.values(mirrorCore.platforms || {})) {
        if (!entry.url.startsWith(`${target.base}/`)) {
          problems.push(`镜像 ${target.id} 核心包：${entry.url} 没有指向本线路基址`)
        }
      }
      if (!problems.some((p) => p.startsWith(`镜像 ${target.id}`))) {
        console.log(`  ✔ 镜像 ${target.id}：外壳 ${mirror.version} / 核心 ${mirrorCore.version}`)
      }
    } catch (error) {
      problems.push(`镜像 ${target.id}：${error.message}`)
    }
  }

  const apps = {}
  for (const [platform, appId] of Object.entries(APP_IDS)) {
    try {
      apps[appId] = await json(`${distBase}/api/public/apps/${appId}`)
    } catch (error) {
      problems.push(`分发平台 ${platform}：${error.message}`)
    }
  }
  problems.push(...evaluate(apps, version))
  if (!problems.length) {
    for (const [platform, appId] of Object.entries(APP_IDS)) {
      const latestVer = (apps[appId].data.versions || []).find((v) => v.is_latest)
      console.log(`  ✔ 分发平台 ${platform}：${latestVer?.version_name}`)
    }
    console.log('全平台同步一致')
    return
  }
  console.error('未同步到位：')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
