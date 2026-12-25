'use strict';

// 2026-12-13：桌面端按包内路径直接 require/import 移动端插件的内部模块。这份清单是两侧
// 唯一的联动口径：换代装载与发版预检都读它，缺文件或缺导出就当场拒收，不等运行期静默坏掉。

const fs = require('node:fs');
const path = require('node:path');

/** 契约改版抬这里；发版预检钉着同一号，改了就要人确认两侧一起走。 */
const CONTRACT_VERSION = 1;

/** 只有这一类后端才按包内路径取模块，别的后端不该被这份契约卡住。 */
const PLUGIN_NAME = 'dsh-mobile-plugin';

/**
 * 每条 = 包内相对路径 + 桌面端实际取用的导出名；from 只说明谁在用，不参与校验。
 * 新增条目必须同时被 desktop 侧的实际 require/import 与插件源码的导出对上。
 */
const PLUGIN_CONTRACT = Object.freeze([
  { path: 'lib/routes/mobile-api.js', exports: ['registerMobileRoutes'], from: 'dsh-generation.js' },
  { path: 'lib/mobile/guarded.js', exports: ['createGuarded'], from: 'dsh-generation.js' },
  { path: 'lib/mobile/auth.js', exports: ['authOutcome'], from: 'dsh-generation.js' },
  {
    path: 'lib/mobile/permissions.js',
    exports: ['createUpgradePermission', 'resolvePermission', 'hasPermission'],
    from: 'dsh-generation.js / dsh-pairing.js',
  },
  { path: 'lib/relay/preview.js', exports: ['createPreviewService'], from: 'host-upgrade-services.js' },
  { path: 'lib/mobile/mux.js', exports: ['createMuxService'], from: 'host-upgrade-services.js' },
  { path: 'lib/mobile/voice/stream.js', exports: ['createVoiceStreamService'], from: 'host-upgrade-services.js' },
  { path: 'lib/relay/core.js', exports: ['rotatePairing', 'ensureHistoryKey'], from: 'dsh-pairing.js' },
  {
    path: 'lib/relay/pairing-payload.cjs',
    exports: ['pairingPayload', 'pairingText', 'pairingHasAddress'],
    from: 'dsh-pairing.js',
  },
  { path: 'lib/relay/pairing-policy.js', exports: ['evaluate', 'hostPlatform'], from: 'dsh-pairing.js' },
  {
    path: 'dsh-mobile-credentials/lib/credentials.js',
    exports: ['findByKeyId'],
    from: 'dsh-pairing.js',
  },
  { path: 'lib/shared/e2ee-request.js', exports: ['readRawBody'], from: 'dsh-pairing.js' },
  { path: 'lib/relay/lan-network.cjs', exports: ['lanCandidates', 'ipv6Candidates'], from: 'dsh-pairing.js' },
]);

/**
 * 只读源码文本取导出名，不执行插件代码。插件内部模块统一 module.exports = { ... }，
 * 兼容 exports.x 与 ESM 命名导出，防止哪天有人把某个模块换成另一种写法就漏检。
 */
function sourceExports(text) {
  const names = new Set();
  const src = String(text || '');
  for (const match of src.matchAll(/module\s*\.\s*exports\s*=\s*\{([\s\S]*?)\}[ \t]*;?[ \t]*(?:\r?\n|$)/g)) {
    for (const part of match[1].split(',')) {
      const token = /^\s*([A-Za-z_$][\w$]*)\s*(?::|=|\s|$)/.exec(part);
      if (token) names.add(token[1]);
    }
  }
  for (const match of src.matchAll(/\bexports\.([A-Za-z_$][\w$]*)\s*=/g)) names.add(match[1]);
  for (const match of src.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1]);
  }
  for (const match of src.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const part of match[1].split(',')) {
      const token = /^\s*([A-Za-z_$][\w$]*)/.exec(part);
      if (token) names.add(token[1]);
    }
  }
  return names;
}

/** 校验装好的插件包：每条路径都得在，每个导出都得有；错误说清是哪个文件的哪个导出。 */
function validatePluginContract(packageDir) {
  const root = typeof packageDir === 'string' && packageDir.trim() ? path.resolve(packageDir.trim()) : '';
  if (!root) return { ok: false, errors: [{ message: '插件包目录为空' }], checked: 0 };
  const errors = [];
  for (const entry of PLUGIN_CONTRACT) {
    const abs = path.join(root, entry.path);
    if (!fs.existsSync(abs)) {
      errors.push({ path: entry.path, message: `插件包缺少文件 ${entry.path}` });
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch (error) {
      errors.push({ path: entry.path, message: `插件包读不到 ${entry.path}：${error.message}` });
      continue;
    }
    const exported = sourceExports(text);
    for (const name of entry.exports) {
      if (!exported.has(name)) {
        errors.push({ path: entry.path, exportName: name, message: `${entry.path} 缺少导出 ${name}` });
      }
    }
  }
  return { ok: errors.length === 0, errors, checked: PLUGIN_CONTRACT.length };
}

/** 把 spec 归一成要校验的目录；非插件后端（测试假体、别的后端）不拦。 */
function checkSpecContract(spec) {
  const raw = spec && typeof spec === 'object' ? spec.packageDir : spec;
  if (typeof raw !== 'string' || !raw.trim()) return { ok: true, skipped: true };
  const dir = path.resolve(raw.trim());
  let name = '';
  try {
    name = String(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name || '');
  } catch {
    return { ok: true, skipped: true };
  }
  if (name !== PLUGIN_NAME) return { ok: true, skipped: true };
  return validatePluginContract(dir);
}

/** 契约不合格的原因拼成一句话，交给既有错误通道（status.lastError / onError / 面板 error）。 */
function contractErrorMessage(result) {
  if (!result || result.ok !== false) return '';
  if (typeof result.error === 'string' && result.error) return result.error;
  const messages = (Array.isArray(result.errors) ? result.errors : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry && entry.message))
    .filter(Boolean);
  return messages.length ? messages.join('；') : '插件包不满足桌面端契约';
}

module.exports = {
  CONTRACT_VERSION,
  PLUGIN_NAME,
  PLUGIN_CONTRACT,
  sourceExports,
  validatePluginContract,
  checkSpecContract,
  contractErrorMessage,
};
