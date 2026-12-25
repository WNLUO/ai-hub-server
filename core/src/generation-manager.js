// 换代/首次装载前按桌面端契约清单校验插件包；拒收原因只走既有 onError 与 stats.lastError。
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
    const result = await next.health();
    if (result && result.ok === false) throw new Error(result.error || '这一代自检没过');
    return next;
  }

  async swap(spec) {
    try {
      const next = await this.prepare(spec, spec.id);
      const old = this.current;
      this.current = next;
      this.stats.swaps += 1;
      this.stats.lastError = null;
      if (old && typeof old.dispose === 'function') {
        try {
          await old.dispose();
        } catch (error) {
          this.onError(`旧代清理失败: ${error.message}`);
        }
      }
      return this.status();
    } catch (error) {
      this.stats.failures += 1;
      this.stats.lastError = error.message;
      this.onError(`换代失败，继续用旧代: ${error.message}`);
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
