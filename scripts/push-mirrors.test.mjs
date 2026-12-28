// 2026-12-29：桌面发版镜像同步的纯逻辑：清缓存拆批、三条线路生成地址、节点清理范围。
import test from 'node:test'
import assert from 'node:assert/strict'

const { mirrorUrls, purgeBatches, pruneExpr, assertShellChecksums } = await import('./push-mirrors.mjs')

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

test('核心发版只清旧核心包，不删外壳安装包；外壳发版才清两类', () => {
  const names = ['core.json', 'AI-HUB-Core-0.5.229-linux-x86_64.tar.gz']
  const core = pruneExpr(names, false)
  assert.match(core, /-name 'AI-HUB-Core-\*'/)
  assert.doesNotMatch(core, /AI-HUB-Server-\*/, '核心发版不许清掉外壳安装包与固定别名')
  assert.match(core, /! -name 'core\.json'/)
  const shell = pruneExpr([...names, 'AI-HUB-Server-linux-x86_64.AppImage'], true)
  assert.match(shell, /-name 'AI-HUB-Server-\*'/)
  assert.match(shell, /-name 'AI-HUB-Core-\*'/)
  assert.match(shell, /! -name 'AI-HUB-Server-linux-x86_64\.AppImage'/)
})

test('外壳镜像验收要求四个固定别名都有 sha256 校验和', () => {
  const names = [
    'AI-HUB-Server-windows-x86_64.exe',
    'AI-HUB-Server-darwin-aarch64.dmg',
    'AI-HUB-Server-darwin-x86_64.dmg',
    'AI-HUB-Server-linux-x86_64.AppImage',
  ]
  const ok = names.map((name) => `${'a'.repeat(64)}  ${name}`).join('\n')
  assert.doesNotThrow(() => assertShellChecksums(ok))
  assert.throws(() => assertShellChecksums(ok.split('\n').slice(1).join('\n')), /AI-HUB-Server-windows-x86_64\.exe/)
})
