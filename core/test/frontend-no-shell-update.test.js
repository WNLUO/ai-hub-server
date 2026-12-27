'use strict';

// 2026-12-25：需求变更后的守卫——桌面外壳永久常驻，界面不得再触发外壳下载安装与重启。
// 换代统一由 core 的静默更新承担，用户只走一次安装流程。
// 2026-12-26：界面新增「检查更新」按钮，触发的是核心的静默换代，不涉及外壳下载安装与重启；
// 这条需求变化后，「检查更新」不再属于违禁词，外壳自更新的下载/重启入口仍然禁止。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.resolve(__dirname, '..', '..', 'src');
const FORBIDDEN = [
  /@tauri-apps\/plugin-updater/,
  /@tauri-apps\/plugin-process/,
  /\bdownloadAndInstall\b/,
  /立即重启|重启以完成更新|重启桌面端/,
];

function sources(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === SRC && entry.name === 'panel') continue;
      found.push(...sources(full));
      continue;
    }
    if (/\.(ts|tsx)$/.test(entry.name)) found.push(full);
  }
  return found;
}

test('桌面界面不再带外壳自更新与重启入口', () => {
  const offenders = [];
  for (const file of sources(SRC)) {
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      for (const pattern of FORBIDDEN) {
        if (pattern.test(line)) offenders.push(`${path.relative(SRC, file)}:${index + 1}  ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `这些入口会要求用户重装或重启外壳：\n${offenders.join('\n')}`);
});
