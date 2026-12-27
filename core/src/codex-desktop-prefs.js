'use strict';

// 2026-12-27：Codex 桌面端「手动打开时自动接上」开关。落数据目录，默认关闭；只存一个布尔值。
// 读坏一律按关闭处理——配置坏了不能成为去动用户桌面窗口的理由。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FILE_NAME = 'codex-desktop-prefs.json';
const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32']);

/**
 * 开关的读写。status() 每次都读盘：设置可能被本机接口随时改，缓存反而要处理失效。
 * set() 只认布尔值，返回改完之后的完整状态，界面直接拿返回值刷新。
 */
function createCodexDesktopPrefs({
  dataDir = process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop'),
  platform = process.platform,
  fs: fsys = fs,
} = {}) {
  const file = path.join(dataDir, FILE_NAME);

  function read() {
    try {
      const saved = JSON.parse(fsys.readFileSync(file, 'utf8'));
      return Boolean(saved && saved.autoReconnect === true);
    } catch {
      return false;
    }
  }

  function status() {
    return {
      supported: SUPPORTED_PLATFORMS.has(platform),
      platform,
      autoReconnect: read(),
    };
  }

  function set(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('设置必须是对象');
    }
    if (patch.autoReconnect !== undefined && typeof patch.autoReconnect !== 'boolean') {
      throw new Error('autoReconnect 必须是布尔值');
    }
    const next = {
      autoReconnect: patch.autoReconnect === undefined ? read() : patch.autoReconnect,
    };
    fsys.mkdirSync(dataDir, { recursive: true });
    fsys.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return status();
  }

  return { status, set, file };
}

module.exports = { createCodexDesktopPrefs, FILE_NAME };
