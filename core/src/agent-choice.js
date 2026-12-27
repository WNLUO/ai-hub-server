'use strict';

// 2026-12-27：记住这台电脑上次选中的 Agent。设备模式没有总控的设备清单可读，
// 重启后要靠它把 Agent 自动连回来，手机那边才不会一直看到「Agent 还没启动」。
// 只存预设 id；读坏了按「没选过」处理，一个坏文件不能成为起错 Agent 的理由。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FILE_NAME = 'agent-choice.json';

/**
 * 选择记录的读写。read() 每次都读盘：设置可能被本机接口随时改，缓存反而要处理失效。
 * remember() 只认非空 id，写失败也不抛——本次激活照常可用，下次开机退化成手动启动。
 */
function createAgentChoice({
  dataDir = process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop'),
  fs: fsys = fs,
} = {}) {
  const file = path.join(dataDir, FILE_NAME);

  function read() {
    try {
      const saved = JSON.parse(fsys.readFileSync(file, 'utf8'));
      return saved && typeof saved.id === 'string' ? saved.id.trim() : '';
    } catch {
      return '';
    }
  }

  function remember(id) {
    const value = String(id || '').trim();
    if (!value) return '';
    try {
      fsys.mkdirSync(dataDir, { recursive: true });
      fsys.writeFileSync(file, `${JSON.stringify({ id: value, at: Date.now() }, null, 2)}\n`, 'utf8');
    } catch { /* 写不进去不挡本次激活 */ }
    return value;
  }

  return { read, remember, file };
}

module.exports = { createAgentChoice, FILE_NAME };
