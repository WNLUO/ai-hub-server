/**
 * 装包/回滚与换代之间的串联层。
 *
 * package-manager 只写指针，GenerationManager 只认 swap；这里把两步接成一次动作：
 * 装包成功后立刻换代，换代失败把指针退回旧 id；回滚同样是先退指针再换代，换代失败再把指针恢复到回滚前的 id。
 * 换代前先过插件包契约校验：缺包内路径或工厂导出就当场拒换代、退回指针，原因仍走 error/logger。
 * 下游全部靠注入，不碰文件系统、不联网；查询与动作都不对外抛异常。
 */

'use strict';

const { checkSpecContract, contractErrorMessage } = require('./plugin-contract.js');
const { compareVersions } = require('./package-manager.js');

function safeLog(logger, text) {
  if (typeof logger !== 'function') return;
  try { logger(text); } catch { /* 日志失败不影响动作结果 */ }
}

function errorText(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message) return error.message;
  return String(error);
}

/** 把装包/回滚结果归一成 swap 需要的 { packageDir, entry }，不改动入参。 */
function toSwapSpec(result) {
  const source = result && typeof result === 'object' ? result : {};
  const rawDir = source.packageDir;
  const rawEntry = source.entry;
  const packageDir = typeof rawDir === 'string' && rawDir.trim() ? rawDir.trim() : '';
  const entry = typeof rawEntry === 'string' && rawEntry.trim() ? rawEntry.trim() : undefined;
  return { packageDir, entry };
}

function createPackageLink({
  packageManager,
  swap,
  rollbackPointer,
  logger,
  statusProvider,
  contractValidator = checkSpecContract,
} = {}) {
  async function callSwap(spec) {
    const result = await swap(spec);
    if (result && typeof result === 'object' && result.ok === false) {
      throw new Error(result.error || '换代失败');
    }
    return result;
  }

  function contractFailure(spec) {
    if (typeof contractValidator !== 'function') return '';
    try {
      return contractErrorMessage(contractValidator(spec));
    } catch (error) {
      return `插件包契约校验失败: ${error.message}`;
    }
  }

  function currentId() {
    try {
      const state = packageManager && typeof packageManager.status === 'function'
        ? packageManager.status()
        : null;
      const current = state && state.current;
      return current && typeof current.id === 'string' && current.id ? current.id : null;
    } catch {
      return null;
    }
  }

  async function install(spec) {
    let oldId = null;
    try {
      oldId = currentId();
      const installed = await packageManager.install(spec);
      if (!installed || typeof installed !== 'object') return { ok: false, error: '装包结果异常' };
      if (installed.ok === false) return installed;

      const swapSpec = toSwapSpec(installed);
      let generation;
      try {
        if (!swapSpec.packageDir) throw new Error('装包结果没有可用的 packageDir');
        const reason = contractFailure(swapSpec);
        if (reason) throw new Error(reason);
        generation = await callSwap(swapSpec);
      } catch (error) {
        const message = errorText(error);
        safeLog(logger, `换代失败，回退指针: ${message}`);
        try {
          const rolled = await rollbackPointer({ id: oldId });
          if (rolled && typeof rolled === 'object' && rolled.ok === false) {
            safeLog(logger, `指针回退失败: ${rolled.error || '未知原因'}`);
          }
        } catch (rollbackError) {
          safeLog(logger, `指针回退失败: ${errorText(rollbackError)}`);
        }
        return { ok: false, error: message, rollback: true };
      }
      return { ok: true, ...installed, generation };
    } catch (error) {
      const message = errorText(error);
      safeLog(logger, `装包换代失败: ${message}`);
      return { ok: false, error: message };
    }
  }

  async function rollback(spec) {
    let oldId = null;
    try {
      oldId = currentId();
      const request = typeof spec === 'string' ? { id: spec } : spec;
      const restored = await rollbackPointer(request);
      if (!restored || typeof restored !== 'object') return { ok: false, error: '回滚结果异常' };
      if (restored.ok === false) return restored;

      const swapSpec = toSwapSpec(restored);
      let generation;
      try {
        if (!swapSpec.packageDir) throw new Error('回滚结果没有可用的 packageDir');
        const reason = contractFailure(swapSpec);
        if (reason) throw new Error(reason);
        generation = await callSwap(swapSpec);
      } catch (error) {
        const message = errorText(error);
        safeLog(logger, `回滚后换代失败，恢复指针: ${message}`);
        let recoverError = null;
        try {
          const recovered = await rollbackPointer({ id: oldId });
          if (recovered && typeof recovered === 'object' && recovered.ok === false) {
            recoverError = errorText(recovered.error || '未知原因');
          }
        } catch (rollbackError) {
          recoverError = errorText(rollbackError);
        }
        if (recoverError) safeLog(logger, `指针恢复失败: ${recoverError}`);
        return {
          ok: false,
          error: recoverError ? `${message}；指针恢复失败: ${recoverError}` : message,
          rollback: true,
        };
      }
      return { ok: true, ...restored, generation };
    } catch (error) {
      const message = errorText(error);
      safeLog(logger, `回滚失败: ${errorText(error)}`);
      return { ok: false, error: message };
    }
  }

  function generationStatus() {
    if (typeof statusProvider === 'function') return statusProvider();
    if (swap && typeof swap.status === 'function') return swap.status();
    return null;
  }

  function status() {
    const merged = { ok: true, current: null, update: {}, history: [], generation: null };
    try {
      const state = packageManager && typeof packageManager.status === 'function'
        ? packageManager.status()
        : null;
      if (state && typeof state === 'object') {
        merged.current = state.current || null;
        merged.update = state.update || {};
        merged.history = Array.isArray(state.history) ? state.history : [];
      }
    } catch (error) {
      safeLog(logger, `包状态读取失败: ${errorText(error)}`);
    }
    try {
      const gen = generationStatus();
      merged.generation = gen && typeof gen === 'object' ? gen : null;
    } catch (error) {
      safeLog(logger, `换代状态读取失败: ${errorText(error)}`);
    }

    const pointerDir = merged.current && typeof merged.current.dir === 'string' ? merged.current.dir : '';
    const pointerId = merged.current && typeof merged.current.id === 'string' ? merged.current.id : '';
    const pointerVersion = merged.current && typeof merged.current.version === 'string' ? merged.current.version : '';
    const genDir = merged.generation && typeof merged.generation.dir === 'string' ? merged.generation.dir : '';
    const genId = merged.generation && typeof merged.generation.id === 'string' ? merged.generation.id : '';
    const genVersion = merged.generation && typeof merged.generation.version === 'string' ? merged.generation.version : '';
    // 启动时随包版本 >= 指针版本会优先用随包那份（见 chooseStartupPackage），目录不同是正常的。
    // 只有指针比当前代新、却没装载上，才是换代没接上。
    const pointerAhead = !pointerVersion || !genVersion || compareVersions(pointerVersion, genVersion) > 0;

    if (pointerDir && genDir && pointerDir !== genDir && pointerAhead) {
      merged.mismatch = true;
      merged.reason = `指针包目录 ${pointerDir} 与当前代目录 ${genDir} 不一致`;
    } else if (pointerId && genId && pointerId !== genId && pointerAhead) {
      merged.mismatch = true;
      merged.reason = `指针版本 ${pointerId} 与当前代版本 ${genId} 不一致`;
    } else if (pointerDir && !genDir) {
      merged.mismatch = true;
      merged.reason = '指针已指向包，但当前代尚未装载该包';
    }
    return merged;
  }

  return { install, rollback, status };
}

module.exports = { createPackageLink, toSwapSpec };
