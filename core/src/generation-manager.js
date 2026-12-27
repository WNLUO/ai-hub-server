// 换代/首次装载前按桌面端契约清单校验插件包；拒收原因只走既有 onError 与 stats.lastError。
// 2026-12-26：自检失败的新代先 dispose 再报错；上一代仍按原 spec 重装恢复。
'use strict';

const { loadGeneration } = require('./package-loader.js');
const { checkSpecContract, contractErrorMessage } = require('./plugin-contract.js');

/**
 * 稳定外壳与可换代后端之间的那一层。
 *
 * swap 先在新目录里装载并自检，过了才把 current 指过去；自检失败就保留旧代。
 * 长连接（SSE / 审批）不归这一代持有，换代不会把它们掐断。
 */
class GenerationManager {
  constructor({ onError = () => {}, shell = {}, contractValidator = checkSpecContract } = {}) {
    this.current = null;
    this.onError = onError;
    this.shell = shell;
    this.contractValidator = contractValidator;
    this.stats = { swaps: 0, failures: 0, lastError: null };
    this.currentSpec = null;
    this.swapQueue = Promise.resolve();
  }

  async prepare(spec, id) {
    // 插件包缺路径/缺导出时连装载都不试，直接用既有换代失败通道把原因留给面板/诊断。
    if (typeof this.contractValidator === 'function') {
      let check;
      try {
        check = this.contractValidator(spec);
      } catch (error) {
        throw new Error(`插件包契约校验失败: ${error.message}`);
      }
      const reason = contractErrorMessage(check);
      if (reason) throw new Error(reason);
    }
    const next = await loadGeneration({ ...spec, shell: this.shell, id });
    try {
      const result = await next.health();
      if (result && result.ok === false) throw new Error(result.error || '这一代自检没过');
      return next;
    } catch (error) {
      // 自检失败的新代可能已经订阅了 ACP / 注册了路由，不能把半成品留在进程里。
      if (typeof next.dispose === 'function') {
        try { await next.dispose(); } catch { /* 清理失败不盖住原始自检错误 */ }
      }
      throw error;
    }
  }

  /** 并发换代串行化：第二个 swap 必须等第一个（含旧代 dispose）收口后再开始装载。 */
  swap(spec) {
    const run = this.swapQueue.then(() => this.swapNow(spec), () => this.swapNow(spec));
    this.swapQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async swapNow(spec) {
    const previous = this.current;
    const previousSpec = this.currentSpec;
    // 先停旧代，再装新代：新镜像从 history 恢复 seq 时旧镜像已不再订阅 ACP 更新。
    // 不这样做的话，新镜像恢复完还能看到旧镜像继续追加事件，seq 撞号后手机按水位去重会丢帧。
    if (previous) {
      this.current = null;
      if (typeof previous.dispose === 'function') {
        try {
          await previous.dispose();
        } catch (error) {
          this.onError(`旧代清理失败: ${error.message}`);
        }
      }
    }
    try {
      const next = await this.prepare(spec, spec.id);
      this.current = next;
      this.currentSpec = spec;
      this.stats.swaps += 1;
      this.stats.lastError = null;
      return this.status();
    } catch (error) {
      this.stats.failures += 1;
      this.stats.lastError = error.message;
      this.onError(`换代失败，继续用旧代: ${error.message}`);
      if (previousSpec) {
        // 旧代为了给新镜像让出 seq 已经停了，按上一份 spec 重新装载回来；装载成功仍算旧代继续可用。
        try {
          this.current = await this.prepare(previousSpec, previousSpec.id);
          this.currentSpec = previousSpec;
        } catch (restoreError) {
          this.onError(`旧代恢复失败: ${restoreError.message}`);
        }
      }
      throw error;
    }
  }

  status() {
    const base = { ...this.stats };
    if (!this.current) return { loaded: false, ...base };
    return {
      id: this.current.id,
      loaded: true,
      version: this.current.version,
      source: this.current.source,
      dir: this.current.dir,
      ...base,
    };
  }

  async health() {
    if (!this.current) return { ok: false, error: '没有已装载的后端' };
    return this.current.health();
  }

  async dispatch(method, params) {
    if (!this.current || typeof this.current.handle !== 'function') return null;
    return this.current.handle(method, params);
  }
}

module.exports = { GenerationManager };
