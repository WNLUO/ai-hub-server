'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { canonical, verifyLinesSignature, lineBases, fetchDesktopLines, LINES_SOURCES } = require('../src/desktop-lines.js');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ format: 'pem', type: 'spki' });
const lines = [
  { id: 'github-direct', enabled: true, artifacts: { desktop: { server: 'https://github.com/a/desktop-latest/{asset}', launcher: 'https://github.com/b/latest/download/{asset}' } } },
  { id: 'r2-1', enabled: true, artifacts: { desktop: { server: 'https://r2.test/d/server/{asset}', launcher: 'https://r2.test/d/launcher/{asset}' } } },
  { id: 'off', enabled: false, artifacts: { desktop: { server: 'https://off.test/{asset}' } } },
];
const signed = (doc) => {
  const raw = { version: 'v1', updated_at: '2026-12-23T00:00:00Z', lines: doc.lines };
  const sig = crypto.sign(null, Buffer.from(canonical(raw)), privateKey).toString('base64');
  return { ...raw, signature: sig };
};

test('线路清单验签：合法通过，篡改或缺少签名拒绝', () => {
  const ok = signed({ lines });
  assert.equal(verifyLinesSignature(ok, publicPem), true);
  assert.equal(verifyLinesSignature({ ...ok, version: 'v2' }, publicPem), false);
  assert.equal(verifyLinesSignature({ ...ok, signature: '' }, publicPem), false);
});

test('桌面基址按清单顺序取，跳过停用线路与没有桌面产物的线路', () => {
  const withMobile = [...lines, { id: 'mobile', enabled: true, artifacts: {} }];
  const bases = lineBases(signed({ lines: withMobile }), publicPem);
  assert.deepEqual(bases.server, ['https://github.com/a/desktop-latest', 'https://r2.test/d/server']);
  assert.deepEqual(bases.launcher, ['https://github.com/b/latest/download', 'https://r2.test/d/launcher']);
  assert.deepEqual(lineBases({ version: 'v1', updated_at: '', lines, signature: 'bad' }, publicPem), { server: [], launcher: [] });
});

test('多个来源取 updated_at 最新且验签通过的那份', async () => {
  const older = signed({ lines });
  const newer = { ...older, updated_at: '2026-12-24T00:00:00Z' };
  newer.signature = crypto.sign(null, Buffer.from(canonical(newer)), privateKey).toString('base64');
  const docs = {
    'https://a/': older,
    'https://b/': newer,
    'https://c/': { ...older, version: 'tampered' },
  };
  const fetchImpl = async (url) => ({ ok: true, json: async () => docs[url] });
  const got = await fetchDesktopLines({ fetchImpl, sources: Object.keys(docs), publicKey: publicPem });
  assert.equal(got.updated_at, newer.updated_at);
  assert.equal(LINES_SOURCES.length >= 4, true);
});
