'use strict';

// 2026-12-18：开发用的后端入口。前端开发只起 Vite 与它两个进程，不用开 Tauri 窗口。
// 自动打开插件宿主，包源默认指向本仓的移动端插件目录，改插件代码重起这一条即可生效。

const path = require('node:path');
const { spawn } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const child = spawn(process.execPath, [path.join(__dirname, 'src', 'server.js')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    DSH_DESKTOP_PLUGIN_HOST: process.env.DSH_DESKTOP_PLUGIN_HOST || '1',
    DSH_DESKTOP_PACKAGE: process.env.DSH_DESKTOP_PACKAGE || path.join(repoRoot, 'dsh-mobile-plugin'),
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code) => process.exit(typeof code === 'number' ? code : 0));
