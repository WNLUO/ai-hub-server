#!/usr/bin/env node
// 2026-12-20：把本机刚出的桌面端安装包同步到 APP 分发平台（app.wnluo.com）。
// 平台服务器连不上 GitHub、GitHub runner 也连不上平台，所以这一步固定在出包那台机器上跑：
// release-desktop.mjs 出包之后，拿 release 目录里的 zip 直接 multipart 上传。
// 用法：node scripts/sync-platform.mjs [--version 0.1.0] [--channel stable-arm64]
//       [--dir release] [--dry-run] [--no-latest] [--env <配置文件>]
// 凭据从环境变量读；没设时读 ~/.dsh/desktop/platform.env（KEY=VALUE，0600）。
// 大包直传 CDN 偶发 524 / NGHTTP2_ENHANCE_YOUR_CALM：开 SSH 隧道到源站再传，
// ssh -N -L 18080:127.0.0.1:8080 SHIYAN，然后 DIST_BASE_URL=http://127.0.0.1:18080 跑本脚本。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_ENV_FILE = path.join(homedir(), '.dsh', 'desktop', 'platform.env')
/** 平台按扩展名认平台：macOS 收 dmg / zip，Windows 收 msi / exe，Linux 收 appimage / deb。
 *  更新包（.app.tar.gz）不在这里：它是给 updater 的，平台只放安装包。 */
const ACCEPTED = {
  macos: ['.dmg', '.zip'],
  windows: ['.msi', '.exe'],
  linux: ['.appimage', '.deb'],
}

class SyncError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** 环境变量优先，其次读配置文件；只认 KEY=VALUE，注释与空行跳过。 */
export function loadConfig(envFile = DEFAULT_ENV_FILE, env = process.env) {
  const fileValues = {}
  if (envFile && existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const text = line.trim()
      if (!text || text.startsWith('#')) continue
      const at = text.indexOf('=')
      if (at < 1) continue
      fileValues[text.slice(0, at).trim()] = text.slice(at + 1).trim()
    }
  }
  const pick = (name) => (env[name] && env[name].trim()) || fileValues[name] || ''
  const baseUrl = pick('DIST_BASE_URL').replace(/\/+$/, '')
  const token = pick('DIST_API_TOKEN')
  if (!baseUrl || !token) {
    throw new SyncError('config', '缺少分发平台配置：需要 DIST_BASE_URL 与 DIST_API_TOKEN（环境变量或 ~/.dsh/desktop/platform.env）')
  }
  return {
    baseUrl,
    token,
    appIds: {
      macos: pick('DIST_APP_ID_MACOS') || pick('DIST_APP_ID'),
      windows: pick('DIST_APP_ID_WINDOWS') || pick('DIST_APP_ID'),
      linux: pick('DIST_APP_ID_LINUX') || pick('DIST_APP_ID'),
    },
  }
}

export function parseArgs(argv) {
  const args = {
    version: '',
    channel: '',
    dir: path.join(ROOT, 'release'),
    dryRun: false,
    latest: true,
    envFile: DEFAULT_ENV_FILE,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (!next || next.startsWith('--')) throw new SyncError('usage', `${flag} 需要一个值`)
      index += 1
      return next
    }
    if (flag === '--version') args.version = value()
    else if (flag === '--channel') args.channel = value()
    else if (flag === '--dir') args.dir = path.resolve(value())
    else if (flag === '--env') args.envFile = path.resolve(value())
    else if (flag === '--dry-run') args.dryRun = true
    else if (flag === '--no-latest') args.latest = false
    else throw new SyncError('usage', `不认识的参数 ${flag}`)
  }
  return args
}

/** 安装包平台与渠道：macOS arm64 走 stable-arm64，与启动器同一套判据。 */
export function platformOf(filename) {
  const name = String(filename).toLowerCase()
  if (name.endsWith('.dmg')) return 'macos'
  if (name.endsWith('.zip')) return name.includes('windows') ? 'windows' : 'macos'
  if (name.endsWith('.msi') || name.endsWith('.exe')) return 'windows'
  if (name.endsWith('.appimage') || name.endsWith('.deb')) return 'linux'
  // .app.tar.gz 是更新包，不是安装包。
  return null
}

export function channelOf(filename) {
  const name = String(filename).toLowerCase()
  if (name.includes('aarch64') || name.includes('arm64')) return 'stable-arm64'
  if (name.includes('amd64') || name.includes('x64') || name.includes('x86_64')) return 'stable-x64'
  return 'stable'
}

/**
 * 该上传哪些文件：只传安装包（zip / dmg），更新用的 tar.gz 与 latest.json 留在 GitHub，
 * 平台只负责「下载安装」，不承担更新源。
 */
export function planUploads({ dir, version, channel, appIds }) {
  const uploads = []
  const warnings = []
  // 目录里的文件按扩展名挑：不猜文件名，也不把更新包传上去。
  const listing = existsSync(dir) ? readdirSync(dir) : []
  for (const filename of listing) {
    const platform = platformOf(filename)
    if (!platform) continue
    if (!ACCEPTED[platform].some((ext) => filename.toLowerCase().endsWith(ext))) {
      warnings.push(`扩展名不在允许列表：${filename}`)
      continue
    }
    if (!appIds[platform]) {
      warnings.push(`缺少 ${platform} 的 App ID，跳过 ${filename}`)
      continue
    }
    uploads.push({
      platform,
      appId: appIds[platform],
      filename,
      file: path.join(dir, filename),
      channel: channel || channelOf(filename),
      version,
    })
  }
  return { uploads, warnings }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** 上传一个安装包；5xx/429 与网络异常重试 3 次，4xx 直接失败。 */
async function uploadVersion(config, { appId, file, filename, version, channel, latest, fetchImpl, log }) {
  let last = { ok: false, status: 0, body: '未发起请求' }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const form = new FormData()
      form.set('file', new Blob([readFileSync(file)]), filename)
      form.set('version_name', version)
      form.set('build_number', version)
      form.set('channel', channel)
      form.set('is_public', 'true')
      if (latest) form.set('is_latest', 'true')
      form.set('status', 'active')
      const res = await fetchImpl(`${config.baseUrl}/api/open/apps/${appId}/versions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.token}` },
        body: form,
        signal: AbortSignal.timeout(10 * 60_000),
      })
      const text = await res.text()
      let payload = null
      try { payload = JSON.parse(text) } catch { /* 非 JSON 一律按失败处理 */ }
      last = { ok: res.ok && !!payload?.data, status: res.status, body: text }
      if (last.ok || (res.status < 500 && res.status !== 429)) return last
    } catch (error) {
      last = { ok: false, status: 0, body: String(error?.message ?? error) }
    }
    if (attempt < 2) {
      const wait = 1000 * 2 ** attempt
      log(`${filename} 第 ${attempt + 1} 次上传失败（HTTP ${last.status}），${wait / 1000}s 后重试`)
      await sleep(wait)
    }
  }
  return last
}

async function main(argv) {
  const args = parseArgs(argv)
  const conf = JSON.parse(readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'))
  const version = args.version || conf.version || '0.0.0'
  const config = loadConfig(args.envFile)
  const log = (line) => console.log(line)

  const { uploads, warnings } = planUploads({
    dir: args.dir,
    version,
    channel: args.channel,
    appIds: config.appIds,
  })
  for (const warning of warnings) log(`跳过：${warning}`)
  if (!uploads.length) throw new SyncError('nothing', '没有可上传的安装包')

  for (const item of uploads) {
    const size = statSync(item.file).size
    const sha256 = createHash('sha256').update(readFileSync(item.file)).digest('hex')
    log(`${item.filename}  ${size} 字节  sha256 ${sha256}`)
  }

  if (args.dryRun) {
    for (const item of uploads) log(`[dry-run] ${item.filename} → ${item.platform} / ${item.channel}（app ${item.appId}）`)
    return
  }

  let uploaded = 0
  const failed = []
  for (const item of uploads) {
    const result = await uploadVersion(config, {
      ...item,
      latest: args.latest,
      fetchImpl: globalThis.fetch,
      log,
    })
    if (result.ok) {
      uploaded += 1
      log(`已上传 ${item.filename} → ${item.platform} / ${item.channel}`)
    } else {
      failed.push(`${item.filename}：HTTP ${result.status} ${result.body.slice(0, 200)}`)
      log(`失败 ${item.filename}：HTTP ${result.status} ${result.body.slice(0, 200)}`)
    }
  }
  if (failed.length) throw new SyncError('upload', `${failed.length} 个安装包上传失败：\n${failed.join('\n')}`)
  log(`同步完成：${version} 共上传 ${uploaded} 个安装包`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = error.code === 'usage' ? 2 : 1
  })
}
