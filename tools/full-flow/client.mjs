// 全流程测试的移动端客户端：走真实 v2 密封配对与加密信封，不绕鉴权。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const e2ee = require(path.join(path.dirname(require.resolve('dsh-mobile-plugin/package.json')), 'lib/shared/e2ee.js'));

const API = '/api/mobile/v1';

function readRelayState(homeDir) {
  const file = path.join(homeDir, 'relay.json');
  if (!fs.existsSync(file)) throw new Error(`找不到 ${file}，桌面核心可能还没起好插件宿主`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!state.instanceId || !state.pairingTicket) throw new Error('relay.json 缺 instanceId 或 pairingTicket');
  return state;
}

function signedParts(baseUrl, session, method, apiPath, plain) {
  const full = apiPath.startsWith('/api/') ? apiPath : `${API}${apiPath}`;
  const queryAt = full.indexOf('?');
  const signedPath = queryAt >= 0 ? full.slice(0, queryAt) : full;
  const query = queryAt >= 0 ? full.slice(queryAt) : '';
  const keys = e2ee.deriveSessionKeys(Buffer.from(session.deviceKey, 'base64url'));
  const ts = Date.now();
  const nonce = crypto.randomBytes(12).toString('hex');
  let bodyBytes = Buffer.alloc(0);
  const headers = {
    'x-dsh-device-credential': session.deviceCredential,
    'x-dsh-proto': '2',
    'x-dsh-key-id': session.keyId,
    'x-dsh-ts': String(ts),
    'x-dsh-nonce': nonce,
  };
  if (plain !== undefined) {
    const sealed = e2ee.seal(keys.up, Buffer.from(JSON.stringify(plain), 'utf8'), e2ee.upAad(method, signedPath));
    bodyBytes = Buffer.from(JSON.stringify({ v: 2, c: sealed.toString('base64') }), 'utf8');
    headers['content-type'] = 'application/json';
  }
  headers['x-dsh-sig'] = e2ee.sign(keys.sig, e2ee.canonicalString({
    method, path: signedPath, query, ts, nonce, bodyBytes,
  }));
  return { url: `${baseUrl}${full}`, signedPath, keys, ts, nonce, headers, bodyBytes };
}

async function postRaw(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

/** 按手机的真实配对协议，用二维码票据换设备凭据；每次配对成功票据会轮换，不可复用。 */
export function pair(baseUrl, homeDir, deviceLabel = 'full-flow-test') {
  const state = readRelayState(homeDir);
  const deviceKey = crypto.randomBytes(32).toString('base64url');
  const keyId = crypto.randomBytes(8).toString('hex');
  const pairKey = e2ee.derivePairKey(Buffer.from(state.pairingTicket, 'base64url'), state.instanceId);
  const sealed = e2ee.seal(pairKey, Buffer.from(JSON.stringify({
    deviceKey,
    keyId,
    device: { name: deviceLabel, platform: 'test', version: '1.0.0' },
  }), 'utf8'), e2ee.pairAad(state.instanceId)).toString('base64');

  return postRaw(`${baseUrl}${API}/pair`, { instanceId: state.instanceId, sealed }, {
    'content-type': 'application/json',
  }).then(({ status, body }) => {
    if (status !== 200 || !body?.sealed) throw new Error(`配对失败 HTTP ${status}: ${JSON.stringify(body)}`);
    const opened = JSON.parse(e2ee.open(pairKey, Buffer.from(body.sealed, 'base64'), e2ee.pairAad(state.instanceId)).toString('utf8'));
    if (!opened.deviceCredential) throw new Error('配对回包缺 deviceCredential');
    return { ...opened, deviceKey, keyId };
  });
}

function unwrapEnvelope(body, keys, method, signedPath, ts, nonce) {
  const env = body?.env || (body?.v === 2 && typeof body.c === 'string' ? body : null);
  if (!env || typeof env.c !== 'string' || typeof env.n !== 'string') return body;
  const plain = e2ee.open(keys.down, Buffer.concat([
    Buffer.from(env.n, 'base64url'),
    Buffer.from(env.c, 'base64'),
  ]), e2ee.downAad(method, signedPath, ts, nonce));
  const inner = JSON.parse(plain.toString('utf8'));
  return body === env ? inner : { ...body, ...inner, env: undefined };
}

/** 已配对设备发一条加密移动 API 请求；返回 { status, body }，body 已解封。 */
export async function request(baseUrl, session, method, apiPath, plain = undefined, timeoutMs = 8000) {
  const { url, signedPath, keys, ts, nonce, headers, bodyBytes } = signedParts(baseUrl, session, method, apiPath, plain);
  const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(timeoutMs), ...(bodyBytes.length ? { body: bodyBytes } : {}) });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return {
    status: res.status,
    body: typeof parsed === 'object' && parsed !== null
      ? unwrapEnvelope(parsed, keys, method, signedPath, ts, nonce)
      : parsed,
  };
}

/** 订阅会话 SSE（逐帧密文），每收到一帧调用 onEvent(明文对象)；返回 AbortController。 */
export async function openStream(baseUrl, session, apiPath, onEvent) {
  const { url, signedPath, keys, ts, nonce, headers } = signedParts(baseUrl, session, 'GET', apiPath);
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  if (!res.ok || !res.body) throw new Error(`订阅会话流失败 HTTP ${res.status}`);
  let seq = 0;
  let buffer = '';
  (async () => {
    for await (const chunk of res.body) {
      buffer += Buffer.from(chunk).toString('utf8');
      let at = buffer.indexOf('\n');
      while (at >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf('\n');
        if (!line.startsWith('data: ')) continue;
        const wire = JSON.parse(line.slice(6));
        if (!wire || wire.v !== 2 || typeof wire.c !== 'string') continue;
        seq += 1;
        const plain = e2ee.open(keys.down, Buffer.concat([
          Buffer.from(wire.n, 'base64url'),
          Buffer.from(wire.c, 'base64'),
        ]), e2ee.sseAad(signedPath, ts, nonce, seq));
        onEvent(JSON.parse(plain.toString('utf8')));
      }
    }
  })().catch(() => {});
  return controller;
}
