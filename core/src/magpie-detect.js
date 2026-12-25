'use strict';

// 2026-12-17：本机装了哪些 Agent，优先问 magpie（它本来就做这件事：命令、应用、配置目录都认）。
// 没装 magpie 时返回 available: false，由调用方退回自己的启发式判断。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CANDIDATES = [
  'magpie',
  '/Applications/Magpie.app/Contents/MacOS/magpie',
  path.join(os.homedir(), 'Applications/Magpie.app/Contents/MacOS/magpie'),
];

function magpieBinary() {
  for (const candidate of CANDIDATES) {
    if (candidate.includes('/')) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
    const dirs = String(process.env.PATH || '').split(path.delimiter);
    for (const dir of dirs) {
      const file = path.join(dir, candidate);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        continue;
      }
    }
  }
  return '';
}

/** 归一化名称：小写、去空格符号、去括号里的补充说明。 */
function normName(value) {
  return String(value || '')
    .replace(/\([^)]*\)/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function detectInstalled() {
  const bin = magpieBinary();
  if (!bin) return { available: false, names: new Set() };
  try {
    const out = execFileSync(bin, ['ls'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const names = new Set();
    for (const line of String(out).split('\n')) {
      const text = line.trim();
      if (!text) continue;
      const name = text.split(/\s{2,}/)[0];
      if (name) names.add(normName(name));
    }
    return { available: true, names };
  } catch {
    return { available: false, names: new Set() };
  }
}

module.exports = { detectInstalled, normName, magpieBinary };
