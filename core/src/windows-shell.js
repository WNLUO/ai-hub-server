'use strict';

// 2026-12-26：Windows .cmd/.bat 启动器统一经 cmd.exe 包装，供通用 ACP、Claude Code 与 Codex CLI 共用。
// 只负责拼命令行；是否允许 shell 脚本由调用方决定。

const SHELL_SCRIPT = /\.(?:cmd|bat)$/i;

function isShellScript(command, platform = process.platform) {
  return platform === 'win32' && SHELL_SCRIPT.test(String(command || ''));
}

/** cmd.exe 下的参数引用；空串要显式给一对引号，否则会被 cmd 当成没有这个参数。 */
function quoteCmdArg(value) {
  const arg = String(value ?? '');
  if (!arg) return '""';
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
}

/** 返回 { command, args, windowsVerbatimArguments }；不是 .cmd/.bat 时返回 null。 */
function wrapShellCommand(command, args = [], { platform = process.platform, env = process.env } = {}) {
  if (!isShellScript(command, platform)) return null;
  const shell = (env && env.ComSpec) || process.env.ComSpec || 'cmd.exe';
  const line = [command, ...(Array.isArray(args) ? args : [])].map(quoteCmdArg).join(' ');
  return {
    command: shell,
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

module.exports = { isShellScript, quoteCmdArg, wrapShellCommand };
