// 2026-12-27：R2 上传缓存头、immutable 不覆写与旧版本保留的统一策略。
// 供 push-r2.mjs / push-desktop.mjs / prune-r2.mjs 共用，避免各发版脚本口径漂移。
// 口径：按构建号/版本号命名的二进制一次发布永不改字节 → immutable；
// 清单类 JSON / 签名 / 校验和会跟随转正式或重发更新 → 5 分钟边缘缓存 + 过期后 revalidate
// （不得设 immutable；也不用 max-age=0，否则每次清单请求都会穿透到 R2 计 Class B）。
// 2026-12-27 二轮：保留窗口收紧到「只留最新正式版」，并支持生成精确路径放行集（WAF 表达式上限 4096）。
// 2026-12-28：桌面首装包的无版本固定别名常驻 R2 并随外壳发版覆盖，按可变清单缓存（非 immutable）。

const MANAGED_PREFIXES = ['v/', 'd/', 'e/', 'o/', 'plugin-update/'];
const ALWAYS_KEEP = new Set([
  'lines.json',
  'public-relay-lines.json',
  'd/server/latest.json',
  'd/server/core.json',
  'd/server/checksums.txt',
  'd/server/AI-HUB-Server-windows-x86_64.exe',
  'd/server/AI-HUB-Server-darwin-aarch64.dmg',
  'd/server/AI-HUB-Server-darwin-x86_64.dmg',
  'd/server/AI-HUB-Server-linux-x86_64.AppImage',
  'd/launcher/launcher-manifest.json',
  'plugin-update/plugin-release.json',
  'e/extensions-catalog.json',
]);
const SEMVER = /(\d+\.\d+\.\d+)/;
/** Cloudflare 自定义规则单条表达式的硬上限（实测超出报 20127）。 */
export const WAF_EXPRESSION_LIMIT = 4096;
/**
 * 2026-12-27 定位调整：R2 是「国内可用的保底下载渠道」，只放高频、缺了就断的情况。
 * 下面这些交给 GitHub / us-1 / jp-1 承载，R2 上一律不留（谁再传上来，下一轮清理也会删掉）：
 * - iOS OTA：iOS 主要走 App Store，us-1/jp-1 都有；
 * - 隧道助手：电脑端一次性，GitHub 与两台节点都有；
 * - 扩展 zip / files.json：以后扩展会越来越多，R2 只留 extensions-catalog.json。
 * 核心包（AI-HUB-Core-*）是桌面端的换代载荷，桌面首装包与固定别名供国内直接下载，必须留；
 * 带版本旧包按 selectPrunable 的版本窗口自动清理。
 */
const RETIRED_ON_R2 = [
  /^o\//,
  /^tailcat-helper\//,
  /^e\/[^/]+\.zip$/,
  /^e\/[^/]+\.files\.json$/,
];

export function isRetiredOnR2(key) {
  return RETIRED_ON_R2.some((rule) => rule.test(String(key)));
}

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const MUTABLE_CACHE_CONTROL = 'public, max-age=300, must-revalidate';

export function isMutableKey(key) {
  if (ALWAYS_KEEP.has(String(key || '')) && /^d\/server\/AI-HUB-Server-/.test(String(key))) return true;
  const name = String(key || '').split('/').pop().toLowerCase();
  return name.endsWith('.json') || name.endsWith('.sig') || name === 'checksums.txt'
    || name === 'sha256sums' || name.startsWith('sha256sums.');
}

export function cacheControlFor(key) {
  return isMutableKey(key) ? MUTABLE_CACHE_CONTROL : IMMUTABLE_CACHE_CONTROL;
}

/**
 * 不可变键若已存在：字节（MD5/etag）一致就跳过上传，不一致则拒绝覆写；
 * 可变清单（如转正式后更新的 app-release.json / latest.json）允许重传。
 * 返回 { uploads, skipped }，uploads 为真正需要 put 的条目。
 */
export function planImmutableUploads(uploads, existingByKey, md5Of) {
  const todo = [];
  const skipped = [];
  for (const item of uploads) {
    const existing = existingByKey[item.key];
    if (!existing) {
      todo.push(item);
      continue;
    }
    if (isMutableKey(item.key)) {
      todo.push(item);
      continue;
    }
    const digest = md5Of(item.file);
    if (existing.etag && digest.toLowerCase() === String(existing.etag).toLowerCase()) {
      skipped.push(item.key);
      continue;
    }
    throw new Error(`不可变对象 ${item.key} 已存在且字节与本地不一致，拒绝覆写（先清理或用新构建号）`);
  }
  return { uploads: todo, skipped };
}

function semverCompare(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function topVersions(versions, keep) {
  return new Set([...versions].sort((a, b) => semverCompare(b, a)).slice(0, keep));
}

/**
 * 按当前保留窗口算出待删键。只处理已知受管前缀下能解析出构建号/版本号的键；
 * 认不出的键一律保留（fail-safe），避免误删清单或新增资产。
 */
export function selectPrunable(objects, { keepBuilds = 3, keepVersions = 2, stableBuild = null } = {}) {
  if (!Number.isInteger(keepBuilds) || keepBuilds < 1) throw new Error('keepBuilds 必须是正整数');
  if (!Number.isInteger(keepVersions) || keepVersions < 1) throw new Error('keepVersions 必须是正整数');

  const builds = new Set();
  const otaVersions = new Set();
  const versionSets = new Map();
  const addVersion = (group, version) => {
    if (!versionSets.has(group)) versionSets.set(group, new Set());
    versionSets.get(group).add(version);
  };

  for (const obj of objects) {
    const key = obj.key;
    if (key.startsWith('v/')) {
      const build = key.split('/')[1];
      if (/^\d+$/.test(build)) builds.add(build);
      continue;
    }
    if (key.startsWith('d/server/')) {
      const m = /^d\/server\/(AI-HUB-(?:Server|Core))-(\d+\.\d+\.\d+)-/.exec(key);
      if (m) addVersion(m[1], m[2]);
      continue;
    }
    if (key.startsWith('d/launcher/')) {
      const m = SEMVER.exec(key);
      if (m) addVersion('DSH.Launcher', m[1]);
      continue;
    }
    if (key.startsWith('plugin-update/')) {
      const m = /^plugin-update\/dsh-mobile-plugin-(\d+\.\d+\.\d+)\.tgz$/.exec(key);
      if (m) addVersion('dsh-mobile-plugin', m[1]);
      continue;
    }
    if (key.startsWith('e/')) {
      const m = /^e\/[^/]*-(\d+\.\d+\.\d+)\./.exec(key);
      if (m) addVersion('extension', m[1]);
      continue;
    }
    if (key.startsWith('o/')) {
      const m = /^o\/ios\/(\d+)\//.exec(key);
      if (m) otaVersions.add(m[1]);
    }
  }

  // stableBuild：只保留指定构建（正式版）。beta 构建不进 R2，转正后由这里认定。
  const pinnedBuild = stableBuild != null && builds.has(String(stableBuild)) ? String(stableBuild) : null;
  const keptBuilds = pinnedBuild
    ? new Set([pinnedBuild])
    : new Set([...builds].sort((a, b) => Number(b) - Number(a)).slice(0, keepBuilds));
  const keptOta = new Set([...otaVersions].sort((a, b) => Number(b) - Number(a)).slice(0, keepVersions));
  const keptVersions = new Map();
  for (const [group, versions] of versionSets) keptVersions.set(group, topVersions(versions, keepVersions));

  const drop = [];
  for (const obj of objects) {
    const key = obj.key;
    if (isRetiredOnR2(key)) { drop.push({ key, size: obj.size }); continue; }
    if (ALWAYS_KEEP.has(key)) continue;
    if (!MANAGED_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;

    let obsolete = false;
    if (key.startsWith('v/')) {
      const build = key.split('/')[1];
      obsolete = /^\d+$/.test(build) ? !keptBuilds.has(build) : true; // 非数字目录（如 v/probe/）视为探针，可清
    } else if (key.startsWith('d/server/')) {
      const m = /^d\/server\/(AI-HUB-(?:Server|Core))-(\d+\.\d+\.\d+)-/.exec(key);
      if (m) obsolete = !keptVersions.get(m[1]).has(m[2]);
    } else if (key.startsWith('d/launcher/')) {
      const m = SEMVER.exec(key);
      if (m) obsolete = !keptVersions.get('DSH.Launcher').has(m[1]);
    } else if (key.startsWith('plugin-update/')) {
      const m = /^plugin-update\/dsh-mobile-plugin-(\d+\.\d+\.\d+)\.tgz$/.exec(key);
      if (m) obsolete = !keptVersions.get('dsh-mobile-plugin').has(m[1]);
    } else if (key.startsWith('e/')) {
      const m = /^e\/[^/]*-(\d+\.\d+\.\d+)\./.exec(key);
      if (m) obsolete = !keptVersions.get('extension').has(m[1]);
    } else if (key.startsWith('o/')) {
      const m = /^o\/ios\/(\d+)\//.exec(key);
      if (m) obsolete = !keptOta.has(m[1]);
    }
    if (obsolete) drop.push({ key, size: obj.size });
  }

  return {
    keepBuilds: [...keptBuilds].sort((a, b) => Number(b) - Number(a)),
    keepOta: [...keptOta].sort((a, b) => Number(b) - Number(a)),
    keepVersions: Object.fromEntries([...keptVersions].map(([g, s]) => [g, [...s].sort(semverCompare).reverse()])),
    drop,
    dropBytes: drop.reduce((sum, item) => sum + (item.size || 0), 0),
  };
}

/**
 * 由保留对象反推 R2 域 WAF 的精确放行集，避免「白名单前缀下任意不存在路径」穿透到 R2 计 Class B。
 * 小集合（OTA / 插件 / 扩展 / 清单）用全路径 eq；大集合（构建目录 / 桌面版本）用最短版本前缀 starts_with。
 * 所有保留对象必须被覆盖，否则直接报错，不生成会断服的规则。
 */
export function allowedPathsFor(objects, { exactOnly = false, ...options } = {}) {
  const plan = selectPrunable(objects, options);
  const drop = new Set(plan.drop.map((item) => item.key));
  const starts = new Set();
  const exact = new Set();

  for (const obj of objects) {
    const key = obj.key;
    if (drop.has(key)) continue;
    const path = `/${key}`;
    if (exactOnly) {
      // 精确到对象：随机文件名在边缘就 403，不再穿透到 R2 计 Class B。
      exact.add(path);
    } else if (key.startsWith('v/')) {
      starts.add(`/v/${key.split('/')[1]}/`);
    } else if (key.startsWith('d/server/')) {
      const m = /^d\/server\/(AI-HUB-(?:Server|Core))-(\d+\.\d+\.\d+)-/.exec(key);
      if (m) starts.add(`/d/server/${m[1]}-${m[2]}-`);
      else exact.add(path);
    } else if (key.startsWith('d/launcher/')) {
      const m = SEMVER.exec(key);
      if (m) starts.add(`/d/launcher/DSH.Launcher_${m[1]}_`);
      else exact.add(path);
    } else if (key.startsWith('e/')) {
      const m = /^e\/([^/]*-\d+\.\d+\.\d+)\./.exec(key);
      if (m) starts.add(`/e/${m[1]}.`);
      else exact.add(path);
    } else {
      exact.add(path);
    }
  }

  const sortedStarts = [...starts].sort();
  const sortedExact = [...exact].sort();
  for (const obj of objects) {
    if (drop.has(obj.key)) continue;
    const path = `/${obj.key}`;
    if (!sortedExact.includes(path) && !sortedStarts.some((s) => path.startsWith(s))) {
      throw new Error(`WAF 放行集未覆盖保留对象 ${obj.key}，拒绝生成规则`);
    }
  }

  // 精确模式下用集合写法 `in { "a" "b" }`：比一串 eq 省一半以上字符，才塞得进 4096。
  const expression = exactOnly
    ? `http.request.uri.path in {${sortedExact.map((p) => JSON.stringify(p)).join(' ')}}`
    : [
      ...sortedStarts.map((s) => `starts_with(http.request.uri.path, ${JSON.stringify(s)})`),
      ...sortedExact.map((p) => `http.request.uri.path eq ${JSON.stringify(p)}`),
    ].join(' or ');
  return { starts: sortedStarts, exact: sortedExact, expression };
}

/**
 * 把放行集包成线上规则表达式，并卡死 Cloudflare 的 4096 字符上限。
 * 超限直接报错——宁可发版失败，也不写一条会被 Cloudflare 拒绝或截断的规则。
 */
export function r2AllowRuleExpression(host, allowExpression) {
  const expression = `(http.host eq "${host}" and not (${allowExpression}))`;
  if (expression.length > WAF_EXPRESSION_LIMIT) {
    throw new Error(
      `WAF 放行表达式 ${expression.length} 字符，超过 Cloudflare 上限 ${WAF_EXPRESSION_LIMIT}；`
      + '先清理旧版本（只留最新正式版）再同步白名单',
    );
  }
  return expression;
}

/**
 * 从各构建的 app-release.json 挑出当前正式版构建号（channel=stable 里最大的那个）。
 * beta 不进 R2；认不出正式版时返回 null，调用方必须据此拒绝删除，绝不猜。
 */
export function stableBuildFromManifests(manifests) {
  const stable = (manifests || [])
    .filter((entry) => /^\d+$/.test(String(entry?.build)) && entry?.manifest?.channel === 'stable')
    .map((entry) => String(entry.build))
    .sort((a, b) => Number(b) - Number(a));
  return stable[0] || null;
}
