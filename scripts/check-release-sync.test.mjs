// 发版同步核对守卫：三个桌面平台两个渠道都要到同一正式版。
import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluate } from './check-release-sync.mjs'

const apps = (version) => Object.fromEntries(['34', '35', '36'].map((id) => [id, {
  data: { versions: ['stable-arm64', 'stable-x64'].map((channel) => ({
    channel,
    version_name: version,
    file_name: `AI-HUB-Server-${version}-${channel}.zip`,
    is_public: true,
    is_latest: true,
    status: 'active',
  })) },
}]))

test('三平台两渠道版本一致时通过', () => {
  assert.deepEqual(evaluate(apps('0.1.10'), '0.1.10'), [])
})

test('某个平台停在旧版或渠道缺最新记录会被抓出', () => {
  const stale = apps('0.1.9')
  const problems = evaluate(stale, '0.1.10')
  assert.equal(problems.length, 6)
  assert.match(problems[0], /macos stable-arm64：版本 0\.1\.9/)

  const missing = apps('0.1.10')
  missing['35'].data.versions = missing['35'].data.versions.filter((v) => v.channel !== 'stable-x64')
  assert.deepEqual(evaluate(missing, '0.1.10'), ['windows stable-x64：没有公开的最新版本'])
})
