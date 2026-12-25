'use strict';

// 2026-12-13：桌面端 Agent 启动前校验层。总控从 ACP 注册表列出的 binary 条目
// installed 恒为 false，设备进程拿到空 command 也会照样显示 running；这一层把
// 「未安装 / 不可执行 / 不支持」变成明确的 error，不静默放行。只校验：不下载
// 二进制包、不安装运行时、不展开 shell，也绝不执行被测命令。fs、pathEnv、logger
// 全部由调用方注入，测试用临时目录与假 fs，不联网、不起真进程。

const path = require('node:path');

const BINARY_MESSAGE = '二进制分发请先把可执行文件放到 PATH 或填自定义绝对路径；本轮不代为下载';
const DEFAULT_TIMEOUT_MS = 5000;
const SUPPORTED_TYPES = new Set(['npx', 'uvx', 'binary']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function dirsFrom(pathEnv) {
  if (Array.isArray(pathEnv)) return pathEnv.filter((dir) => typeof dir === 'string' && dir);
  return text(pathEnv).split(path.delimiter).filter(Boolean);
}

/**
 * 纯函数，只用于日志：返回 command / args / cwd 与 env 的键名。
 * 绝不把 env 里的值带出来，调用方可以安全地把它直接写进日志。
 */
function describeLaunch(launch) {
  const source = isObject(launch) ? launch : {};
  const args = Array.isArray(source.args) ? source.args.map((arg) => String(arg)) : [];
  const envKeys = isObject(source.env) ? Object.keys(source.env).sort() : [];
  return {
    command: text(source.command),
    args,
    ...(text(source.cwd) ? { cwd: text(source.cwd) } : {}),
    envKeys,
  };
}

function createAgentLauncher({
  fs: fsys = require('node:fs'),
  pathEnv = process.env.PATH,
  logger = null,
} = {}) {
  const dirs = dirsFrom(pathEnv);
  const xok = (fsys && fsys.constants && fsys.constants.X_OK) || 1;

  function warn(message) {
    if (logger && typeof logger.warn === 'function') logger.warn(message);
  }

  function info(message) {
    if (logger && typeof logger.info === 'function') logger.info(message);
  }

  function reject(code, message) {
    const result = fail(code, message);
    warn(`[agent-launcher] ${code}: ${message}`);
    return result;
  }

  function canAccess(candidate) {
    try {
      fsys.accessSync(candidate, xok);
      return null;
    } catch (error) {
      return error || Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }
  }

  // 只做 accessSync(X_OK)，不执行、不解析包、不拉首包。
  function checkCommand(command) {
    if (path.isAbsolute(command)) return canAccess(command);
    let first = null;
    for (const dir of dirs) {
      const error = canAccess(path.join(dir, command));
      if (!error) return null;
      // 有一条命中执行权限就算可用；否则优先报「没找到」以外的原因。
      if (!first || (first.code === 'ENOENT' && error.code !== 'ENOENT')) first = error;
    }
    return first || Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }

  function accessError(command, error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return reject('command-not-found', `命令不存在或不在 PATH 中: ${command}`);
    }
    return reject('command-not-executable', `命令不可执行（需要可执行权限）: ${command}`);
  }

  function dirExists(dir) {
    if (fsys && typeof fsys.existsSync === 'function') return fsys.existsSync(dir);
    try {
      fsys.statSync(dir);
      return true;
    } catch {
      return false;
    }
  }

  function resolve(spec) {
    if (!isObject(spec)) return reject('invalid-spec', 'Agent 配置必须是对象');

    const distribution = isObject(spec.distribution) ? spec.distribution : null;
    const type = distribution ? text(distribution.type) : '';
    if (type && !SUPPORTED_TYPES.has(type)) {
      return reject('unsupported-distribution', `不支持的发布方式: ${type}`);
    }
    const isBinary = !!distribution && (distribution.binary === true || type === 'binary');

    const command = text(spec.command);
    if (!command) {
      return isBinary
        ? reject('binary-not-installed', BINARY_MESSAGE)
        : reject('command-required', 'command 不能为空');
    }
    if (spec.args !== undefined && !Array.isArray(spec.args)) {
      return reject('invalid-args', 'args 必须是数组');
    }
    if (spec.cwd !== undefined && spec.cwd !== null && spec.cwd !== '' && typeof spec.cwd !== 'string') {
      return reject('invalid-cwd', 'cwd 必须是字符串');
    }

    const accessFailure = checkCommand(command);
    if (accessFailure) {
      return isBinary
        ? reject('binary-not-installed', BINARY_MESSAGE)
        : accessError(command, accessFailure);
    }

    const cwd = text(spec.cwd);
    if (cwd && !dirExists(cwd)) return reject('cwd-not-found', `工作目录不存在: ${cwd}`);

    const launch = {
      command,
      args: Array.isArray(spec.args) ? spec.args.map((arg) => String(arg)) : [],
      ...(cwd ? { cwd } : {}),
      ...(isObject(spec.env) ? { env: { ...spec.env } } : {}),
    };
    info(describeLaunch(launch));
    return { ok: true, launch };
  }

  // 不注入 spawn 就完全不碰进程；注入后只跑 <command> --version。
  // 定时器可注入，测试用假时钟，不需要真的等待超时。
  function probe(spec, options = {}) {
    const opts = isObject(options) ? options : {};
    const spawn = typeof opts.spawn === 'function' ? opts.spawn : null;
    if (!spawn) return { ok: true, skipped: true };

    const resolved = resolve(spec);
    if (!resolved.ok) return Promise.resolve({ ok: false, error: resolved.error });

    const launch = resolved.launch;
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    const schedule = typeof opts.setTimeout === 'function' ? opts.setTimeout : (fn, ms) => setTimeout(fn, ms);
    const cancel = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : (id) => clearTimeout(id);

    return new Promise((resolvePromise) => {
      let settled = false;
      let child = null;
      let stdout = '';
      let timer = null;

      function finish(result) {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          try { cancel(timer); } catch { /* 定时器可能已经触发过 */ }
        }
        resolvePromise(result);
      }

      try {
        child = spawn(launch.command, ['--version'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(launch.cwd ? { cwd: launch.cwd } : {}),
          ...(launch.env ? { env: launch.env } : {}),
        });
      } catch (error) {
        finish({
          ok: false,
          error: {
            code: 'probe-spawn-failed',
            message: `启动探测失败: ${error && error.message ? error.message : String(error)}`,
          },
        });
        return;
      }

      if (!isObject(child) || typeof child.on !== 'function') {
        finish({ ok: false, error: { code: 'probe-spawn-failed', message: 'spawn 未返回可用的子进程' } });
        return;
      }

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => { stdout += String(chunk == null ? '' : chunk); });
      }
      child.on('error', (error) => {
        finish({
          ok: false,
          error: {
            code: 'probe-error',
            message: `探测失败: ${error && error.message ? error.message : String(error)}`,
          },
        });
      });

      const onClose = (code) => {
        if (code === 0) {
          finish({ ok: true, stdout });
          return;
        }
        finish({
          ok: false,
          error: {
            code: 'probe-nonzero',
            message: `探测 ${launch.command} --version 失败，退出码 ${code}`,
            ...(code !== null && code !== undefined ? { exitCode: code } : {}),
          },
        });
      };
      child.on('close', onClose);
      child.on('exit', onClose);

      timer = schedule(() => {
        if (settled) return;
        finish({
          ok: false,
          error: {
            code: 'probe-timeout',
            message: `探测 ${launch.command} --version 超时（${timeoutMs}ms）`,
          },
        });
        if (child && typeof child.kill === 'function') {
          try { child.kill(); } catch { /* 子进程可能已退出 */ }
        }
      }, timeoutMs);
    });
  }

  return { resolve, probe };
}

module.exports = { createAgentLauncher, describeLaunch };
