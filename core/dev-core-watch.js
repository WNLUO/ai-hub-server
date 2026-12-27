'use strict';

// 2026-12-27：开发用后端入口（保存即生效）。核心与插件目录任一处改动，node --watch 自动重起核心进程，
// 窗口与 Vite 都不用动。插件是 ESM、换代只刷新入口模块，所以统一走进程重启，保证改哪层都真的生效。

const path = require('node:path');
const { spawn } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const pluginDir = process.env.DSH_DESKTOP_PACKAGE || path.join(repoRoot, 'dsh-mobile-plugin');
const args = [
  `--watch-path=${path.join(__dirname, 'src')}`,
  `--watch-path=${path.join(pluginDir, 'lib')}`,
  '--watch-preserve-output',
  path.join(__dirname, 'src', 'server.js'),
];
const child = spawn(process.execPath, args, {
  stdio: 'inherit',
  // 从外壳的 CORE_CMD 进来时 cwd 是 src-tauri；固定回 dsh-desktop，工作区默认根才和 dev:core 一致。
  cwd: path.resolve(__dirname, '..'),
  env: {
    ...process.env,
    DSH_DESKTOP_PLUGIN_HOST: process.env.DSH_DESKTOP_PLUGIN_HOST || '1',
    DSH_DESKTOP_PACKAGE: pluginDir,
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code) => process.exit(typeof code === 'number' ? code : 0));
