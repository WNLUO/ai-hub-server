'use strict';

// 2026-12-12：桌面端插件只读清单。数据只来自注入的本机 JSON 配置与已安装包目录：
// 配置提供 entries / bundles / registries / versions / details（说明文档的相对路径），
// packagesDir 提供已安装包的 package.json 与本地说明文档。只读、不写盘、不执行安装命令；
// 包名、语言标记与文档相对路径都先校验，解析后仍须落在包目录内部。configPath 或
// packagesDir 不存在、配置损坏时一律按空清单处理，不抛异常。
// 2026-12-13：网关 shim 增加会话命名空间转发，方法表由集成方注入，表外一律不转发。
// 2026-12-23：网关 shim 补 directoryPicker.list / createDirectory，拆宿主门面信封并保留 wire 错误码。
//
// 配置形状（每个字段都可以缺，缺了就是空）：
//   { entries: [{ entryId, moduleName, enabled, fiberPhase }],
//     bundles: [{ name, version, enabled, installed, meta, ... }],
//     registries: { registry, fallbackRegistries, resolved },
//     versions: { "<包名>": [{ version, tags, prerelease, bundle, ... }] },
//     details: { "<包名>": { "<语言>": "README.zh.md", "default": "README.md" } } }

const fs = require('node:fs');
const path = require('node:path');

const PHASES = new Set(['failed', 'pending', 'active', 'loading', 'unloading']);
const NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const LANG_RE = /^[a-z]{2,8}(?:[-_][a-z0-9]{2,8})?$/i;
const DOC_EXT_RE = /\.(?:md|markdown|txt)$/i;
const MAX_NAME = 300;
const MAX_LANG = 16;
const MAX_REL = 300;
const README_BASES = ['README', 'readme', 'Readme'];
// 会话命名空间只认这些扁平方法名；session 之外的命名空间与表外方法都不进这里。
const SESSION_METHODS = new Set([
  'fork', 'search', 'selectModel', 'projections',
  'list', 'prompt', 'cancel', 'rename', 'create', 'load', 'attachment', 'models',
  'history', 'updateQueue',
]);
const DIRECTORY_PICKER_METHODS = new Set(['list', 'createDirectory']);

function failure(code, message) {
  return { ok: false, error: { code, message } };
}

function text(value, max) {
  if (typeof value !== 'string') return null;
  const out = value.trim();
  if (!out) return null;
  return out.length <= max ? out : out.slice(0, max);
}

function arrayOf(value) {
  return Array.isArray(value) ? value : [];
}

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function displayOf(value) {
  if (typeof value === 'string' && value.trim()) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) return objectOf(value);
  return null;
}

/** 只认普通 npm 包名（含 @scope/name），带 ..、反斜杠或绝对路径的名字一律无效。 */
function validName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length > 0 && name.length <= MAX_NAME && NAME_RE.test(name) && name !== '.' && name !== '..';
}

function inside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function readUtf8(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file) {
  const raw = readUtf8(file);
  if (raw === null) return {};
  try {
    const data = JSON.parse(raw);
    return objectOf(data);
  } catch {
    return {};
  }
}

function packagesRootOf(packagesDir) {
  if (typeof packagesDir !== 'string' || !packagesDir) return null;
  try {
    return fs.statSync(packagesDir).isDirectory() ? path.resolve(packagesDir) : null;
  } catch {
    return null;
  }
}

function packageDirOf(root, name) {
  if (!root || !validName(name)) return null;
  const parts = name.startsWith('@') ? name.split('/') : [name];
  const dir = path.resolve(root, ...parts);
  if (!inside(root, dir)) return null;
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

function packageOf(root, name) {
  const dir = packageDirOf(root, name);
  if (!dir) return null;
  return { dir, data: readJson(path.join(dir, 'package.json')) };
}

/** 文档相对路径：只许包内普通的 .md/.markdown/.txt，不带 ..、盘符、反斜杠或绝对路径。 */
function safeRelative(value) {
  if (typeof value !== 'string') return null;
  const rel = value.trim();
  if (!rel || rel.length > MAX_REL) return null;
  if (rel.includes('\0') || rel.includes('\\') || path.isAbsolute(rel)) return null;
  if (/^[a-zA-Z]:/.test(rel)) return null;
  if (rel.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return DOC_EXT_RE.test(rel) ? rel : null;
}

/** meta.detail / config.details 既可能是一份文件名，也可能是一张按语言索引的表。 */
function mappedPaths(source, language, origin) {
  const raw = typeof source === 'string' ? { default: source } : objectOf(source);
  const base = language.split(/[-_]/)[0];
  const keys = [language, base, 'default', 'en'];
  const out = [];
  for (const key of keys) {
    const rel = safeRelative(raw[key]);
    if (rel && !out.some((item) => item.rel === rel)) out.push({ rel, origin });
  }
  return out;
}

function readmePaths(language) {
  const base = language.split(/[-_]/)[0];
  const tags = language === 'en' || base === 'en' ? [] : [...new Set([language, base])];
  const out = [];
  for (const tag of tags) {
    for (const name of README_BASES) out.push({ rel: `${name}.${tag}.md`, origin: 'detail' });
  }
  for (const name of README_BASES) {
    for (const ext of ['md', 'markdown', 'txt']) out.push({ rel: `${name}.${ext}`, origin: 'readme' });
  }
  return out;
}

function createPluginInventory({ configPath, packagesDir } = {}) {
  function list() {
    const entries = [];
    for (const row of arrayOf(readJson(configPath).entries)) {
      const entryId = typeof row?.entryId === 'string' ? row.entryId.trim() : '';
      const moduleName = typeof row?.moduleName === 'string' ? row.moduleName.trim() : '';
      if (!entryId || entryId.length > 200 || !moduleName || moduleName.length > 300) continue;
      entries.push({
        entryId,
        moduleName,
        enabled: row.enabled === true,
        fiberPhase: PHASES.has(row.fiberPhase) ? row.fiberPhase : null,
      });
    }
    return { ok: true, entries };
  }

  function listBundles() {
    const config = readJson(configPath);
    const root = packagesRootOf(packagesDir);
    const items = [];
    for (const row of arrayOf(config.bundles)) {
      const name = typeof row?.name === 'string' ? row.name.trim() : '';
      if (!validName(name) || items.some((item) => item.name === name)) continue;
      const pkg = packageOf(root, name);
      const meta = objectOf(row.meta);
      const pkgMeta = objectOf(pkg?.data?.meta);
      const update = row.update === 'registry' || row.update === 'git' ? row.update
        : row.updatable === true ? 'registry' : null;
      items.push({
        name,
        version: text(row.version, 64) || text(pkg?.data?.version, 64) || null,
        title: displayOf(meta.title) || displayOf(pkgMeta.title) || null,
        description: displayOf(meta.description) || displayOf(pkgMeta.description)
          || text(row.description, 400) || text(pkg?.data?.description, 400) || null,
        source: text(row.source, 300) || null,
        enabled: row.enabled === true,
        installed: row.installed === true || Boolean(pkg),
        official: row.official === true,
        optional: row.optional === true,
        removable: row.removable === true,
        update,
      });
    }
    return { ok: true, items };
  }

  function registries() {
    const raw = objectOf(readJson(configPath).registries);
    const fallbackRegistries = [];
    for (const item of arrayOf(raw.fallbackRegistries)) {
      const value = text(item, 300);
      if (value && !fallbackRegistries.includes(value)) fallbackRegistries.push(value);
    }
    return {
      ok: true,
      registry: text(raw.registry, 300),
      fallbackRegistries,
      resolved: text(raw.resolved, 300),
    };
  }

  function listVersions(name) {
    if (!validName(name)) return failure('invalid-name', `非法插件包名: ${String(name)}`);
    const raw = objectOf(readJson(configPath).versions)[name];
    const versions = [];
    for (const row of arrayOf(raw)) {
      const version = text(row?.version, 64);
      if (!version || versions.some((item) => item.version === version)) continue;
      const tags = arrayOf(row.tags).map((tag) => text(tag, 32)).filter(Boolean).slice(0, 20);
      versions.push({
        version,
        tags,
        prerelease: row.prerelease === true,
        bundle: row.bundle === true,
        ...(text(row.publishedAt, 64) ? { publishedAt: text(row.publishedAt, 64) } : {}),
        ...(text(row.deprecated, 400) ? { deprecated: text(row.deprecated, 400) } : {}),
      });
    }
    const installed = listBundles().items.find((item) => item.name === name);
    const current = registries();
    return {
      ok: true,
      name,
      status: 'listed',
      versions,
      installed: installed?.version || null,
      registry: current.registry,
      attempts: [],
      omitted: 0,
    };
  }

  function detail(name, language) {
    if (!validName(name)) return failure('invalid-name', `非法插件包名: ${String(name)}`);
    const lang = typeof language === 'string' && language.trim() ? language.trim() : 'en';
    if (lang.length > MAX_LANG || !LANG_RE.test(lang)) {
      return failure('invalid-language', `非法语言标记: ${String(language)}`);
    }
    const root = packagesRootOf(packagesDir);
    if (!root) return failure('packages-unavailable', '本机没有可用的已安装插件目录');
    const pkg = packageOf(root, name);
    if (!pkg) return failure('not-installed', `本机没有安装 ${name}`);

    const config = readJson(configPath);
    const candidates = [
      ...mappedPaths(objectOf(pkg.data.meta).detail, lang, 'detail'),
      ...mappedPaths(objectOf(config.details)[name], lang, 'detail'),
      ...readmePaths(lang),
    ];
    let realDir = null;
    try {
      realDir = fs.realpathSync(pkg.dir);
    } catch {
      return failure('not-installed', `本机没有安装 ${name}`);
    }
    const seen = new Set();
    for (const candidate of candidates) {
      const rel = safeRelative(candidate.rel);
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      const file = path.resolve(pkg.dir, rel);
      if (!inside(pkg.dir, file)) continue;
      let real = null;
      try {
        real = fs.realpathSync(file);
      } catch {
        continue;
      }
      if (!inside(realDir, real)) continue;
      const markdown = readUtf8(real);
      if (markdown === null) continue;
      return { ok: true, status: 'found', name, origin: candidate.origin, path: rel, markdown };
    }
    return failure('detail-not-found', `${name} 没有本地说明文档`);
  }

  return { list, listBundles, registries, listVersions, detail, readBundleDetail: detail };
}

function unavailable(label) {
  return { result: { ok: false, error: { code: 'host-unavailable', message: `后端还没接上: ${label}` } } };
}

/** 移动端 host-bridge 把业务参数放在 request 里；老调用直接给 payload，两种形状都认。 */
function sessionPayload(args) {
  const safe = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const inner = safe.request;
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : safe;
}

function gatewayResult(value) {
  return { result: { ok: true, value } };
}

function sessionError(error, label) {
  const code = error && typeof error.code === 'string' && error.code ? error.code : 'session-call-failed';
  const message = error && typeof error.message === 'string' && error.message
    ? error.message
    : `会话方法调用失败: ${label}`;
  return { result: { ok: false, error: { code, message } } };
}

/** 设备提示的失败：适配器自己带的 code（例如 host-unsupported / notice-stale）原样透传。 */
function hostNoticeError(error, label) {
  const code = error && typeof error.code === 'string' && error.code ? error.code : 'host-notice-failed';
  const message = error && typeof error.message === 'string' && error.message
    ? error.message
    : `设备提示调用失败: ${label}`;
  return { result: { ok: false, error: { code, message } } };
}

function payload(result, select) {
  if (!result || result.ok !== true) {
    const error = result?.error && typeof result.error === 'object'
      ? result.error
      : { code: 'inventory-error', message: '插件清单读取失败' };
    return { result: { ok: false, error } };
  }
  return { result: { ok: true, value: select(result) } };
}

/**
 * 宿主 directoryPicker 门面回 {result:{ok,value|error}} 信封；网关 invoke 按插件传输层契约
 * 直接回业务值本体，失败则带 code/message 抛出，由传输层翻成 {result:{ok:false,error}}。
 */
function directoryPickerResult(outcome, label) {
  const result = outcome && typeof outcome === 'object' ? outcome.result : null;
  if (result && result.ok === true) return result.value;
  const error = result && result.error && typeof result.error === 'object' ? result.error : null;
  const code = typeof error?.code === 'string' && error.code ? error.code : 'host-call-failed';
  const message = typeof error?.message === 'string' && error.message
    ? error.message
    : `目录浏览调用失败: ${label}`;
  const details = error?.details && typeof error.details === 'object' && !Array.isArray(error.details)
    ? { ...error.details }
    : {};
  if (typeof error?.path === 'string' && details.path === undefined) details.path = error.path;
  throw Object.assign(new Error(message), {
    code,
    ...(Object.keys(details).length ? { details } : {}),
  });
}

function invokeDirectoryPicker(picker, method, args, label) {
  const fn = picker && typeof picker[method] === 'function' ? picker[method] : null;
  const asError = (error) => (error && typeof error === 'object' && typeof error.code === 'string' && error.code
    ? error
    : Object.assign(new Error(error && error.message ? error.message : `后端还没接上: ${label}`), {
      code: 'host-unavailable',
    }));
  if (!fn) throw asError(null);
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  try {
    return Promise.resolve(fn.call(picker, safeArgs)).then(
      (outcome) => directoryPickerResult(outcome, label),
      (error) => { throw asError(error); },
    );
  } catch (error) {
    throw asError(error);
  }
}

function withoutOk(result) {
  const out = { ...result };
  delete out.ok;
  return out;
}

/**
 * 逐方法白名单。表外的方法（装、卸、更新、启停、取消安装等）一律回「后端还没接上」，
 * 不按命名空间兜底转发；表内方法只把 inventory 的只读结果翻成插件认识的 wire 值。
 * 会话命名空间单独走第二参数 sessions：只认 SESSION_METHODS 里、且注入体真的提供了的方法，
 * 返回值原样当业务值；其余命名空间仍只认下面这张表。
 * directoryPicker 走第四参数门面（或取值函数），只放行 list / createDirectory，拆信封后回业务值。
 */
function createGatewayShim(inventory, sessions, hostNotice, directoryPicker = null) {
  const allowed = {
    'pluginInventory.list': () => payload(inventory.list(), (value) => ({ entries: value.entries })),
    'pluginManager.listBundles': () => payload(inventory.listBundles(), (value) => value.items),
    // 插件市场的手机端读 npm 源用的是 `registries` 这个名字（`listRegistries` 是旧读法）。
    'pluginManager.registries': () => payload(inventory.registries(), withoutOk),
    'pluginManager.listRegistries': () => payload(inventory.registries(), (value) => withoutOk(value)),
    'pluginManager.listVersions': (args) => payload(inventory.listVersions(args.name), withoutOk),
    'pluginManager.readBundleDetail': (args) =>
      payload(inventory.readBundleDetail(args.name, args.language), withoutOk),
  };

  return {
    invoke({ namespace, method, args } = {}) {
      const label = `${String(namespace)}.${String(method)}`;
      // directoryPicker 两条是宿主门面委托：调用时再取门面，让跨代换上去的新实例自动生效。
      if (namespace === 'directoryPicker' && DIRECTORY_PICKER_METHODS.has(method)) {
        const picker = typeof directoryPicker === 'function' ? directoryPicker() : directoryPicker;
        return invokeDirectoryPicker(picker, method, args, label);
      }
      // 设备提示（2026-12-20）：`hostNotice.current` 读一条，`hostNotice.act` 执行提示上的动作。
      // 与其它命名空间同一套白名单：不按命名空间兜底转发，也不接受路径 / 命令一类的入参。
      if (namespace === 'hostNotice' && (method === 'current' || method === 'act')) {
        // 没有这个服务 = 这台电脑没有要提示的事，不是故障：照约定回一条空提示，
        // 手机那边据此什么都不画（与老宿主的表现一致）。
        if (!hostNotice || typeof hostNotice.current !== 'function') return gatewayResult({ notice: null });
        const work = method === 'current'
          ? hostNotice.current()
          : hostNotice.act(args && args.noticeId, args && args.actionId);
        return Promise.resolve(work).then(
          (notice) => gatewayResult({ notice: notice || null }),
          (error) => hostNoticeError(error, label),
        );
      }
      if (namespace === 'session' && typeof method === 'string' && SESSION_METHODS.has(method)) {
        let fn = null;
        try {
          fn = sessions && sessions[method];
        } catch {
          fn = null;
        }
        if (typeof fn === 'function') {
          try {
            const value = fn.call(sessions, sessionPayload(args));
            if (value && typeof value.then === 'function') {
              return Promise.resolve(value).then(
                (resolved) => gatewayResult(resolved),
                (error) => sessionError(error, label),
              );
            }
            return gatewayResult(value);
          } catch (error) {
            return sessionError(error, label);
          }
        }
      }
      const handler = allowed[label];
      if (typeof handler !== 'function') {
        // 桌面端只开放插件清单的只读面；安装/卸载/启停/升级等动作不在这一层，
        // 不能回成「版本太旧」（那会让用户以为升级能解决）。如实说明去哪操作。
        if (namespace === 'pluginManager') {
          return {
            result: {
              ok: false,
              error: {
                code: 'desktop-plugin-market-readonly',
                message: '桌面端只提供插件清单；安装、卸载、启停和升级请在电脑上的 AI-HUB Server 里操作',
              },
            },
          };
        }
        return unavailable(label);
      }
      const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      try {
        return handler(safeArgs);
      } catch (error) {
        return {
          result: {
            ok: false,
            error: { code: 'inventory-error', message: error?.message ? error.message : String(error) },
          },
        };
      }
    },
  };
}

module.exports = { createPluginInventory, createGatewayShim };
