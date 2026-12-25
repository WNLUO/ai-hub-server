'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

/**
 * 从「装好的包」里装载一代后端。
 *
 * 开发时装的是本地打出来的开发包，用户装的是正式包，走的是同一条路径：
 * 先找到 package.json 所在目录，再按 package.json 的 type 决定用 require 还是
 * import 载入入口。入口模块必须导出 create()，返回 { version, health, handle, dispose }。
 * 装载阶段只读盘、不切当前代，失败时调用方手里的旧代毫发无损。
 */

function resolvePackageDir(spec) {
  if (typeof spec !== 'string' || !spec.trim()) throw new Error('包地址不能为空');
  const value = spec.trim();
  let dir;
  if (value.startsWith('.') || path.isAbsolute(value)) {
    dir = path.resolve(process.cwd(), value);
  } else {
    try {
      dir = path.dirname(require.resolve(`${value}/package.json`));
    } catch (error) {
      throw new Error(`找不到包 ${value}: ${error.message}`);
    }
  }
  if (!fs.existsSync(path.join(dir, 'package.json'))) throw new Error(`不是有效包目录: ${dir}`);
  return dir;
}

function readPackage(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch (error) {
    throw new Error(`读不到包声明: ${error.message}`);
  }
}

function requireFresh(file) {
  const resolved = require.resolve(file);
  delete require.cache[resolved];
  return require(resolved);
}

function importFresh(file) {
  return import(`${pathToFileURL(file).href}?v=${Date.now()}-${Math.random()}`);
}

function isEsm(file, nearestPackage) {
  const ext = path.extname(file);
  if (ext === '.mjs') return true;
  if (ext === '.cjs') return false;
  return nearestPackage?.type === 'module';
}

function findNearestPackage(file) {
  let dir = path.dirname(file);
  for (;;) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      try { return JSON.parse(fs.readFileSync(candidate, 'utf8')); } catch { return null; }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function normalizeGeneration(moduleValue, context) {
  const factory = typeof moduleValue?.create === 'function'
    ? moduleValue.create
    : typeof moduleValue?.default?.create === 'function'
      ? moduleValue.default.create
      : null;
  if (!factory) throw new Error('这一代没有导出 create()');
  const generation = await factory(context);
  if (!generation || typeof generation.health !== 'function') throw new Error('这一代缺少 health()');
  return generation;
}

async function loadGeneration({ packageDir, entry = 'generation.cjs', shell, id }) {
  const dir = resolvePackageDir(packageDir);
  const pkg = readPackage(dir);
  const file = path.isAbsolute(entry) ? entry : path.resolve(dir, entry);
  if (!path.isAbsolute(entry) && !file.startsWith(dir + path.sep)) throw new Error('入口不在包目录里');
  if (!fs.existsSync(file)) throw new Error(`包里没有入口文件: ${entry}`);

  const context = {
    id: id || `${pkg.name || path.basename(dir)}@${pkg.version || '0.0.0'}`,
    dir,
    packageDir: dir,
    pkg,
    shell: shell || {},
  };
  const moduleValue = isEsm(file, findNearestPackage(file))
    ? await importFresh(file)
    : requireFresh(file);
  const generation = await normalizeGeneration(moduleValue, context);

  return {
    id: context.id,
    dir,
    packageName: String(pkg.name || ''),
    version: String(generation.version ?? pkg.version ?? '0.0.0'),
    source: String(pkg.name || path.basename(dir)),
    health: generation.health,
    handle: generation.handle,
    dispose: generation.dispose,
  };
}

module.exports = { loadGeneration, resolvePackageDir };
