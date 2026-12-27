// 2026-12-27：窗口开发入口。外壳照常走 pnpm tauri dev（改 src-tauri 自己重编重启），
// 核心换成 node --watch 盯 core/src 与插件 lib：保存即自动重起核心，窗口不用动。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const pluginDir = process.env.DSH_DESKTOP_PACKAGE || path.resolve(desktopRoot, '..', 'dsh-mobile-plugin');
// 外壳按空白拆 CORE_CMD，并且它起核心时的工作目录是 src-tauri，所以只写相对 src-tauri 的
// 无空格路径；真正的 --watch 参数由 dev-core-watch.js 用 __dirname 算成绝对路径。
const coreCommand = 'node ../core/dev-core-watch.js';

const child = spawn('pnpm', ['tauri', 'dev'], {
  cwd: desktopRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    DSH_DESKTOP_PLUGIN_HOST: '1',
    DSH_DESKTOP_PACKAGE: pluginDir,
    DSH_DESKTOP_CORE_CMD: coreCommand,
    // 核心看门狗盯这个 pid：本脚本一退，核心跟着退，不留占端口的孤儿。
    DSH_DESKTOP_PARENT_PID: String(process.pid),
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code) => process.exit(typeof code === 'number' ? code : 0));
