// 2026-12-28：桌面发版镜像同步后清缓存的两条纯逻辑：接口按 30 个 URL 拆批、三条线路各自生成地址。
import test from 'node:test'
import assert from 'node:assert/strict'

const { mirrorUrls, purgeBatches } = await import('./push-mirrors.mjs')

test('清缓存地址按 30 个一批拆分，不丢不重', () => {
  const urls = Array.from({ length: 65 }, (_, index) => `https://example.test/${index}`)
  const batches = purgeBatches(urls)
  assert.deepEqual(batches.map((batch) => batch.length), [30, 30, 5])
  assert.deepEqual(batches.flat(), urls)
})

test('三条线路分别生成文件地址，同名文件只列一次', () => {
  const targets = [
    { base: 'https://a.test/server' },
    { base: 'https://b.test/server' },
    { base: 'https://c.test/server' },
  ]
  assert.deepEqual(mirrorUrls(targets, ['core.json', 'AI-HUB-Core-0.5.227-darwin-aarch64.tar.gz', 'core.json']), [
    'https://a.test/server/core.json',
    'https://a.test/server/AI-HUB-Core-0.5.227-darwin-aarch64.tar.gz',
    'https://b.test/server/core.json',
    'https://b.test/server/AI-HUB-Core-0.5.227-darwin-aarch64.tar.gz',
    'https://c.test/server/core.json',
    'https://c.test/server/AI-HUB-Core-0.5.227-darwin-aarch64.tar.gz',
  ])
})
