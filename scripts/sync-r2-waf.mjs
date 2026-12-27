#!/usr/bin/env node
// 2026-12-27：按桶内当前保留资产同步 R2 域 WAF 规则（逐个对象的精确白名单 + HEAD 拦截 + 陌生 Origin 拦截）。
// 2026-12-28：随桌面发版脚本带一份，由 push-mirrors.mjs 在推送后自动执行。
// 发版后跑一次，避免「白名单只放行旧构建」把新版本下载拦掉，也避免任意不存在路径穿透到 R2 计 Class B。
// Origin 头会进边缘缓存键：换一个 Origin 就是一次 MISS 直接回源，所以 HEAD 那条规则同时拦陌生 Origin。
// 白名单精确到对象（不再用版本前缀）：随机文件名边缘 403，表达式超 4096 直接报错而不是写坏规则。
// 默认 dry-run；--apply 才写 Cloudflare。规则总数不超过 Free 套餐 5 条。
//
// 用法：
//   node scripts/sync-r2-waf.mjs
//   node scripts/sync-r2-waf.mjs --apply
//
// 凭据走 CLOUDFLARE_API_TOKEN 或本机 ~/.dsh/secrets/cloudflare-migration-token（600）。

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  allowedPathsFor, r2AllowRuleExpression, stableBuildFromManifests,
} from './r2-upload-policy.mjs';

const BUCKET = 'dsh-download';
const HOST = 'ai-hub-app-download-r2.uxu.me';
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || 'd4e5a11b5350adbf467b08edd7bc9db0';
const ZONE = process.env.CLOUDFLARE_ZONE_ID || '7b9d065d01abdfc32a7afa4abbc56450';
const R2_OBJECTS = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/r2/buckets/${BUCKET}/objects`;
const WAF_RULESET = `https://api.cloudflare.com/client/v4/zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`;
const ALLOW_DESC = 'R2 custom domain path allowlist default-deny';
const HEAD_DESC = 'block HEAD on R2 (uncached Class B)';
// 官网（Pages 自定义域 + 直接访问 pages.dev）的 Origin 放行，其余 Origin 一律边缘 403。
const CORS_ORIGINS = ['https://ai-hub.wnluo.com', 'https://ai-hub-web-epa.pages.dev'];

/** HEAD 与陌生 Origin 合并成一条规则：两者都是「缓存救不了、直接计 Class B」的请求。 */
export function r2BlockExpression(host = HOST, origins = CORS_ORIGINS) {
  const allowed = origins
    .map((origin) => `not any(http.request.headers["origin"][*] eq "${origin}")`)
    .join(' and ');
  return `(http.host eq "${host}" and (http.request.method eq "HEAD" or `
    + `(any(http.request.headers.names[*] eq "origin") and ${allowed})))`;
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1] ?? fallback;
}
function intArg(name, fallback) {
  const raw = argValue(name, String(fallback));
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} 必须是正整数，收到：${raw}`);
  return n;
}
function apiToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  try {
    const token = readFileSync(`${homedir()}/.dsh/secrets/cloudflare-migration-token`, 'utf8').trim();
    if (token) return token;
  } catch { /* 下面统一报错 */ }
  throw new Error('需要 CLOUDFLARE_API_TOKEN 或本机 ~/.dsh/secrets/cloudflare-migration-token');
}

async function call(method, url, token, body) {
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) {
    const message = (data.errors || []).map((e) => e.message).join(', ') || `HTTP ${response.status}`;
    throw new Error(`${method} ${url.split('/').pop()} 失败：${message}`);
  }
  return data;
}

async function listObjects(token) {
  const objects = [];
  let cursor = '';
  for (;;) {
    const url = `${R2_OBJECTS}?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const data = await call('GET', url, token);
    objects.push(...(data.result || []));
    const info = data.result_info || {};
    if (!info.is_truncated || !info.cursor) break;
    cursor = info.cursor;
  }
  return objects;
}

/** 读一个对象的正文（清单是小 JSON，直接解析）；不能用 call()，对象正文没有 success 信封。 */
async function readObjectJson(token, key) {
  const response = await fetch(`${R2_OBJECTS}/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`读取 ${key} 失败：HTTP ${response.status}`);
  return response.json();
}

/** 桶里每个构建的 app-release.json 都读一遍，挑出当前正式版。 */
async function resolveStableBuild(token, objects) {
  const builds = [...new Set(objects
    .map((obj) => /^v\/(\d+)\/app-release\.json$/.exec(obj.key)?.[1])
    .filter(Boolean))];
  const entries = [];
  for (const build of builds) {
    try {
      entries.push({ build, manifest: await readObjectJson(token, `v/${build}/app-release.json`) });
    } catch {
      entries.push({ build, manifest: null });
    }
  }
  return stableBuildFromManifests(entries);
}

async function main() {
  const apply = process.argv.includes('--apply');
  const keepBuilds = intArg('--keep-builds', 1);
  const keepVersions = intArg('--keep-versions', 1);
  const stableBuild = argValue('--stable-build', null);
  const token = apiToken();

  const objects = await listObjects(token);
  const resolvedStable = stableBuild || await resolveStableBuild(token, objects);
  if (!resolvedStable) {
    throw new Error('桶里认不出正式版构建（v/{build}/app-release.json 里没有 channel=stable）；'
      + '为免删掉在用的包，本脚本拒绝生成白名单。可用 --stable-build <构建号> 手动指定。');
  }
  const allow = allowedPathsFor(objects, { keepBuilds, keepVersions, stableBuild: resolvedStable, exactOnly: true });
  const current = await call('GET', WAF_RULESET, token);
  const rules = (current.result?.rules || []).map((rule) => ({
    id: rule.id,
    description: rule.description,
    action: rule.action,
    expression: rule.expression,
    enabled: rule.enabled,
  }));
  const allowRule = rules.find((rule) => rule.description === ALLOW_DESC);
  if (!allowRule) throw new Error(`现有 WAF 规则集里找不到「${ALLOW_DESC}」，先人工核对再同步`);
  allowRule.expression = r2AllowRuleExpression(HOST, allow.expression);
  // 预算闸门：Cloudflare 硬上限 4096，但真到那一步就发不了版了。
  // 留 200 字符应急余量，超预算先告警、逼近上限直接拒绝同步。
  const WARN_CHARS = 3700;
  const FAIL_CHARS = 3900;
  const chars = allowRule.expression.length;
  if (chars >= FAIL_CHARS) {
    throw new Error(
      `R2 白名单已到 ${chars} 字符（预算上限 ${FAIL_CHARS}，Cloudflare 硬上限 4096）。`
      + '先清理旧版本，或把低频资产移出 R2（见 r2-upload-policy.mjs 的 RETIRED_ON_R2），再同步。',
    );
  }
  if (chars >= WARN_CHARS) {
    console.warn(`⚠️ R2 白名单 ${chars} 字符，已接近预算上限 ${FAIL_CHARS}：留意再往上加资产会顶到 4096。`);
  }

  if (!rules.some((rule) => rule.description === HEAD_DESC)) {
    if (rules.length >= 5) throw new Error('Free 套餐最多 5 条自定义 WAF 规则，无法再添加 HEAD 拦截');
    rules.push({
      description: HEAD_DESC,
      action: 'block',
      expression: r2BlockExpression(),
      enabled: true,
    });
  } else if (!rules.find((rule) => rule.description === HEAD_DESC).expression.includes('origin')) {
    console.warn('⚠️ 现有 HEAD 规则里没有陌生 Origin 拦截，Origin 会拆缓存直接回源；请手工补上或删掉该规则后重跑本脚本。');
  }

  console.log(`R2 放行集：${allow.exact.length} 条精确路径（正式版构建 ${resolvedStable}），表达式 ${allowRule.expression.length}/4096 字符`);
  console.log(`正式版构建：${resolvedStable}（beta 不进 R2）`);
  console.log(`WAF 规则总数：${rules.length}/5`);
  const body = { description: current.result?.description || '', rules };

  const endpoint = apply ? WAF_RULESET : `${WAF_RULESET}?dry_run=true`;
  const result = await call('PUT', endpoint, token, body);
  if (!apply) {
    console.log('dry-run：Cloudflare 语法校验通过，未改线上；加 --apply 才写入。');
    return;
  }
  console.log(`已生效，WAF 规则集版本 ${result.result?.version}，共 ${result.result?.rules?.length} 条`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
