'use strict';

// 2026-12-23：桌面界面打包后从壳的协议加载，root 相对的 /api 会打到壳上而不是本机服务；
// 这类地址在开发态被 Vite 代理挡住看不出来，到了安装包里才炸（配对按钮就栽过一次）。
// 这条守卫只扫手写的界面层（src 下、跳过从插件控制台复制过来的 panel 那一份）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.resolve(__dirname, '..', '..', 'src');
// panel 是从插件控制台整份搬过来的，页面地址走它自己的同源前缀推算，不在这一层的范围里。
const SKIP_DIRS = new Set(['panel']);

function sources(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === SRC && SKIP_DIRS.has(entry.name)) continue;
      found.push(...sources(full));
      continue;
    }
    if (/\.(ts|tsx)$/.test(entry.name)) found.push(full);
  }
  return found;
}

/** fetch 的第一个参数直接写成以 / 开头的字面量（不是 // 开头的外部地址）。 */
const ROOT_RELATIVE_FETCH = /\bfetch\(\s*(['"`])\/(?!\/)/;
/** 注释行里出现同一个写法不算。 */
const COMMENT_LINE = /^\s*(\/\/|\*|\/\*)/;

test('桌面界面调本机接口一律带绝对地址，不写 root 相对的 /api', () => {
  const offenders = [];
  for (const file of sources(SRC)) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (COMMENT_LINE.test(line)) return;
      if (ROOT_RELATIVE_FETCH.test(line)) {
        offenders.push(`${path.relative(SRC, file)}:${index + 1}  ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `打包后这些请求会打到壳上、拿不到本机服务的数据：\n${offenders.join('\n')}`,
  );
});
