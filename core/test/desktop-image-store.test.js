'use strict';

// 2026-12-12：桌面端图片暂存与 ACP 图片块的单元测试。临时目录各自独立，t.after 只删自己建的。
// 2026-12-13：补重建索引的用例，索引文件在暂存目录旁，同样只清理自己建的临时文件。
// 2026-12-13：补 data+uploadId 优先级、mimeType 输入、双键输出、上限边界与重建后解析的用例。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createDesktopImageStore,
  normalizeImageBlocks,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
} = require('../src/desktop-image-store.js');
const { AcpClient } = require('../src/acp-client.js');

const INDEX_SUFFIX = '.dsh-img-index.json';

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-desktop-img-${label}-`));
  const index = `${dir}${INDEX_SUFFIX}`;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(index, { force: true });
  });
  return dir;
}

function png(width = 2, height = 3) {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function sizedPng(size) {
  const buffer = Buffer.alloc(size);
  png().copy(buffer);
  return buffer;
}

test('put/get 往返保留字节、类型与宽高，ref/dims 认自己的 id', (t) => {
  const store = createDesktopImageStore({ dir: tempDir(t, 'roundtrip') });
  const image = png();
  const put = store.put(image, 'image/png');

  assert.equal(put.ok, true);
  assert.match(put.id, /^sha256:[0-9a-f]{64}$/);
  assert.equal(put.mediaType, 'image/png');
  assert.equal(put.bytes, image.length);
  assert.equal(put.width, 2);
  assert.equal(put.height, 3);

  const got = store.get(put.id);
  assert.equal(got.ok, true);
  assert.equal(got.mediaType, 'image/png');
  assert.ok(Buffer.isBuffer(got.data));
  assert.ok(got.data.equals(image));
  assert.deepEqual(store.dims(put.id), { width: 2, height: 3 });
  assert.equal(store.ref(put.id, 's1'), true);
});

test('单张超限与类型不在白名单时明确拒绝，不留文件', (t) => {
  const dir = tempDir(t, 'limits');
  const store = createDesktopImageStore({ dir, maxImageBytes: 32 });

  const big = store.put(Buffer.alloc(33), 'image/png');
  assert.equal(big.ok, false);
  assert.equal(big.error.code, 'image-too-large');
  const other = store.put(png(), 'text/plain');
  assert.equal(other.ok, false);
  assert.equal(other.error.code, 'unsupported-media-type');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('总量超限淘汰最旧的，目录里不属于本模块的文件不动', (t) => {
  const dir = tempDir(t, 'evict');
  const store = createDesktopImageStore({ dir, maxImageBytes: 64, maxTotalBytes: 100 });
  const foreign = path.join(dir, 'someone-elses.bin');
  fs.writeFileSync(foreign, 'keep me');

  const first = store.put(Buffer.alloc(60, 1), 'image/png');
  const second = store.put(Buffer.alloc(60, 2), 'image/png');
  const third = store.put(Buffer.alloc(60, 3), 'image/png');

  assert.equal(store.get(first.id), null);
  assert.equal(store.get(second.id), null);
  assert.equal(store.get(third.id).ok, true);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep me');
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    'dsh-img-' + third.id.slice('sha256:'.length) + '.bin',
    'someone-elses.bin',
  ]);
});

test('ttl 过期后读不到，条目和文件一起清掉', async (t) => {
  const dir = tempDir(t, 'ttl');
  const store = createDesktopImageStore({ dir, ttlMs: 30 });
  const put = store.put(png(), 'image/png');
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(store.get(put.id), null);
  assert.equal(store.dims(put.id), null);
  assert.equal(store.ref(put.id, 's1'), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('未知 id 与外部路径都读不到，也不会删掉同名外来文件', (t) => {
  const dir = tempDir(t, 'unknown');
  const store = createDesktopImageStore({ dir });
  const image = png();
  const own = store.put(image, 'image/png');
  const strangerId = `sha256:${'b'.repeat(64)}`;
  const strangerFile = path.join(dir, `dsh-img-${'b'.repeat(64)}.bin`);
  fs.writeFileSync(strangerFile, image);

  assert.equal(store.get(strangerId), null);
  assert.equal(store.get(own.id.slice(7)), null);
  assert.equal(store.get('../outside/image.png'), null);
  assert.equal(store.get('/etc/passwd'), null);
  assert.equal(store.get(null), null);
  assert.ok(fs.existsSync(strangerFile));
  assert.ok(store.get(own.id).data.equals(image));
});

test('normalizeImageBlocks 保文本原样，把 data 与 uploadId 都转成 ACP 图片块', (t) => {
  const store = createDesktopImageStore({ dir: tempDir(t, 'normalize') });
  const image = png(4, 5);
  const put = store.put(image, 'image/png');
  const text = { type: 'text', text: '看这张' };
  const content = [
    text,
    { type: 'image', mediaType: 'image/png', data: image.toString('base64'), name: 'a.png' },
    { type: 'image', mediaType: 'image/png', uploadId: put.id, name: 'b.png' },
    { type: 'image', mediaType: 'image/png', data: `data:image/png;base64,${image.toString('base64')}` },
  ];

  const blocks = normalizeImageBlocks(content, store);
  assert.equal(blocks.length, 4);
  assert.deepEqual(blocks[0], text);
  for (const block of blocks.slice(1)) {
    assert.deepEqual(block, { type: 'image', data: image.toString('base64'), mediaType: 'image/png', mimeType: 'image/png' });
  }
});

test('normalizeImageBlocks 缺解析器、未知 id、超限和未知块类型都报错', (t) => {
  const dir = tempDir(t, 'normalize-errors');
  const store = createDesktopImageStore({ dir, maxImageBytes: 32, maxTotalBytes: 100 });
  const uploadId = `sha256:${'a'.repeat(64)}`;

  assert.throws(
    () => normalizeImageBlocks([{ type: 'image', mediaType: 'image/png', uploadId }], null),
    /uploadId 解析器/
  );
  assert.throws(
    () => normalizeImageBlocks([{ type: 'image', mediaType: 'image/png', uploadId }], store),
    /uploadId 无效或已过期/
  );
  assert.throws(
    () => normalizeImageBlocks([{ type: 'image', mediaType: 'image/png', data: Buffer.alloc(33).toString('base64') }], store),
    /单张图片超过 32 字节上限/
  );
  assert.throws(
    () => normalizeImageBlocks([{ type: 'video', data: 'x' }], store),
    /不支持的消息块类型/
  );

  const roomy = createDesktopImageStore({ dir, maxImageBytes: 100, maxTotalBytes: 100 });
  const data = Buffer.alloc(60).toString('base64');
  assert.throws(
    () => normalizeImageBlocks([
      { type: 'image', mediaType: 'image/png', data },
      { type: 'image', mediaType: 'image/png', data },
    ], roomy),
    /整条消息图片超过 100 字节上限/
  );
});

test('prompt 字符串沿用旧块形状，数组原样作为 ACP 块发出', async () => {
  const client = new AcpClient();
  const calls = [];
  client.peer = {
    send: async (method, params, options) => {
      calls.push({ method, params, options });
      return { stopReason: 'end_turn' };
    },
  };

  await client.prompt('s1', '你好');
  assert.equal(calls[0].method, 'session/prompt');
  assert.deepEqual(calls[0].params, { sessionId: 's1', prompt: [{ type: 'text', text: '你好' }] });
  assert.deepEqual(calls[0].options, { timeoutMs: 0 });

  const blocks = [
    { type: 'text', text: '看这张' },
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  ];
  await client.prompt('s1', blocks);
  assert.equal(calls[1].method, 'session/prompt');
  assert.deepEqual(calls[1].params.sessionId, 's1');
  assert.equal(calls[1].params.prompt, blocks);
});

test('新建第二个 store 从目录重建索引，旧图 get/dims/ref 可用，close 后 put 仍拒绝', (t) => {
  const dir = tempDir(t, 'reopen');
  const image = png(6, 7);
  const first = createDesktopImageStore({ dir });
  const put = first.put(image, 'image/png');
  assert.equal(put.ok, true);

  first.close();
  assert.equal(first.put(image, 'image/png').error.code, 'store-closed');

  const second = createDesktopImageStore({ dir });
  const got = second.get(put.id);
  assert.equal(got?.ok, true);
  assert.equal(got.mediaType, 'image/png');
  assert.ok(got.data.equals(image));
  assert.deepEqual(second.dims(put.id), { width: 6, height: 7 });
  assert.equal(second.ref(put.id, 's2'), true);
  assert.equal(second.put(png(), 'image/png').ok, true);
});

test('重建时忽略损坏文件、无元数据的同名文件和外来文件，且不删它们', (t) => {
  const dir = tempDir(t, 'reopen-skip');
  const first = createDesktopImageStore({ dir });
  const good = first.put(png(), 'image/png');

  const damaged = path.join(dir, `dsh-img-${'c'.repeat(64)}.bin`);
  fs.writeFileSync(damaged, 'not an image at all');
  const stray = path.join(dir, `dsh-img-${'d'.repeat(64)}.bin`);
  const strayImage = png(3, 4);
  fs.writeFileSync(stray, strayImage);
  const foreign = path.join(dir, 'someone-elses.bin');
  fs.writeFileSync(foreign, 'keep me');

  const second = createDesktopImageStore({ dir });
  assert.equal(second.get(`sha256:${'c'.repeat(64)}`), null);
  assert.equal(second.get(`sha256:${'d'.repeat(64)}`), null);
  assert.equal(second.get(good.id).ok, true);
  assert.equal(fs.readFileSync(damaged, 'utf8'), 'not an image at all');
  assert.ok(fs.readFileSync(stray).equals(strayImage));
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep me');
});

test('索引是坏 JSON 或含损坏条目时，新建 store 不抛也不删文件', (t) => {
  const dir = tempDir(t, 'reopen-bad-index');
  const first = createDesktopImageStore({ dir });
  const kept = first.put(png(), 'image/png');
  const index = `${dir}${INDEX_SUFFIX}`;

  fs.writeFileSync(index, '{not json');
  let second;
  assert.doesNotThrow(() => { second = createDesktopImageStore({ dir }); });
  assert.equal(second.get(kept.id), null);
  assert.equal(fs.readFileSync(index, 'utf8'), '{not json');
  assert.ok(fs.existsSync(path.join(dir, `dsh-img-${kept.id.slice(7)}.bin`)));

  const ghostId = `sha256:${'e'.repeat(64)}`;
  const mismatchId = `sha256:${'f'.repeat(64)}`;
  fs.writeFileSync(path.join(dir, `dsh-img-${'f'.repeat(64)}.bin`), png());
  fs.writeFileSync(index, JSON.stringify({ entries: [
    null,
    { id: 'nope', mediaType: 'image/png', bytes: 24, createdAt: Date.now() },
    { id: `sha256:${'1'.repeat(64)}`, mediaType: 'text/plain', bytes: 24, createdAt: Date.now() },
    { id: ghostId, mediaType: 'image/png', bytes: 24, createdAt: Date.now() },
    { id: mismatchId, mediaType: 'image/png', bytes: 25, createdAt: Date.now() },
  ] }));

  const third = createDesktopImageStore({ dir });
  assert.equal(third.get(kept.id), null);
  assert.equal(third.get(ghostId), null);
  assert.equal(third.get(mismatchId), null);
  assert.ok(fs.existsSync(path.join(dir, `dsh-img-${'f'.repeat(64)}.bin`)));
});

test('淘汰的图片不会被新 store 重建，外来文件仍在', (t) => {
  const dir = tempDir(t, 'reopen-evict');
  const first = createDesktopImageStore({ dir, maxImageBytes: 64, maxTotalBytes: 100 });
  const a = first.put(sizedPng(60), 'image/png');
  const b = first.put(sizedPng(60), 'image/png');
  const c = first.put(sizedPng(60), 'image/png');
  assert.equal(first.get(a.id), null);
  assert.equal(first.get(b.id), null);
  assert.equal(first.get(c.id).ok, true);

  const foreign = path.join(dir, 'someone-elses.bin');
  fs.writeFileSync(foreign, 'keep me');
  const second = createDesktopImageStore({ dir, maxImageBytes: 64, maxTotalBytes: 100 });
  assert.equal(second.get(a.id), null);
  assert.equal(second.get(b.id), null);
  assert.equal(second.get(c.id).ok, true);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep me');
});

test('data 与 uploadId 同时在时以内联 data 为准，旧 id 不再挡路', (t) => {
  const store = createDesktopImageStore({ dir: tempDir(t, 'data-wins') });
  const inline = png(8, 9);
  const staleId = `sha256:${'a'.repeat(64)}`;
  const data = inline.toString('base64');
  const expected = { type: 'image', data, mediaType: 'image/png', mimeType: 'image/png' };

  assert.deepEqual(normalizeImageBlocks([
    { type: 'image', mediaType: 'image/png', data, uploadId: staleId },
  ], store), [expected]);

  const other = png(1, 1);
  const put = store.put(other, 'image/png');
  const mixed = normalizeImageBlocks([
    { type: 'image', mediaType: 'image/png', data, uploadId: put.id },
  ], store);
  assert.equal(mixed[0].data, data);

  const noParser = normalizeImageBlocks([
    { type: 'image', mimeType: 'image/png', data, uploadId: staleId },
  ], null);
  assert.deepEqual(noParser, [expected]);
});

test('只给 mimeType 的图片块可用，输出同时带 mediaType 与 mimeType', (t) => {
  const store = createDesktopImageStore({ dir: tempDir(t, 'mime-input') });
  const image = png(2, 2);
  const data = image.toString('base64');
  const expected = { type: 'image', data, mediaType: 'image/png', mimeType: 'image/png' };

  assert.deepEqual(normalizeImageBlocks([
    { type: 'image', mimeType: 'image/png', data },
  ], store), [expected]);

  const put = store.put(image, 'image/png');
  assert.deepEqual(normalizeImageBlocks([
    { type: 'image', mimeType: 'image/png', uploadId: put.id },
  ], store), [expected]);
});

test('默认单张 20MB、整条 200MB，超过旧上限的图在默认配置下可存可发', (t) => {
  assert.equal(DEFAULT_MAX_IMAGE_BYTES, 20 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_TOTAL_BYTES, 200 * 1024 * 1024);

  const store = createDesktopImageStore({ dir: tempDir(t, 'defaults') });
  const image = sizedPng(3 * 1024 * 1024);
  assert.equal(store.put(image, 'image/png').ok, true);
  const blocks = normalizeImageBlocks([
    { type: 'image', mediaType: 'image/png', data: image.toString('base64') },
  ], store);
  assert.equal(blocks[0].data, image.toString('base64'));
});

test('注入的上限在边界处精确生效，超限一字节即拒', (t) => {
  const dir = tempDir(t, 'boundary');
  const store = createDesktopImageStore({ dir, maxImageBytes: 64, maxTotalBytes: 128 });
  const exact = sizedPng(64);
  const over = sizedPng(65);

  assert.equal(store.put(exact, 'image/png').ok, true);
  assert.equal(store.put(over, 'image/png').error.code, 'image-too-large');
  assert.doesNotThrow(() => normalizeImageBlocks([
    { type: 'image', mediaType: 'image/png', data: exact.toString('base64') },
  ], store));
  assert.throws(
    () => normalizeImageBlocks([
      { type: 'image', mediaType: 'image/png', data: over.toString('base64') },
    ], store),
    /单张图片超过 64 字节上限/
  );
});

test('重建索引后 uploadId 仍能解析成 ACP 图片块', (t) => {
  const dir = tempDir(t, 'reopen-normalize');
  const image = png(5, 6);
  const first = createDesktopImageStore({ dir });
  const put = first.put(image, 'image/png');
  assert.equal(put.ok, true);
  first.close();

  const second = createDesktopImageStore({ dir });
  const blocks = normalizeImageBlocks([
    { type: 'text', text: '看这张' },
    { type: 'image', mediaType: 'image/png', uploadId: put.id },
  ], second);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], { type: 'text', text: '看这张' });
  assert.deepEqual(blocks[1], {
    type: 'image', data: image.toString('base64'), mediaType: 'image/png', mimeType: 'image/png',
  });
});
