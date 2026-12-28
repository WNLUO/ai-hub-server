// 后端路由只在这里拼一次；页面与 hooks 不自己手写路径。
// 手机路径不在本表：配置面绝不调用 /api/mobile/v1/*。
// 2026-12-20：新增设备提示的读取与动作两条本机路由。
// 2026-12-26：新增桌面状态与更新检查路由；配对二维码也收进表内，去掉状态条与更新渠道的旧路由。
// 2026-12-27：新增 Codex 桌面端「手动打开时自动接上」开关的写入路由。
// 2026-12-27：新增 Agent 连接状态路由，给「手机连不上」状态卡与一键启动用。
// 2026-12-27：Agent 列表撤掉后自定义预设删除入口也没了，去掉 agentPresetRemove 与唯一用到它的 encoded。
// 2026-12-28：新增手动释放本方 Codex 会话占用的本机路由。

export const endpoints = {
  pairingStatus: '/api/pairing/status',
  pairingRevoke: '/api/pairing/revoke',

  relayPairing: '/api/relay/pairing',
  relayRegenerate: '/api/relay/regenerate',

  agentPresets: '/api/agent-presets',
  agentCatalogRefresh: '/api/agent-catalog/refresh',
  agentPresetActivate: '/api/agent-presets/activate',
  agentStatus: '/api/agent/status',

  hostNotice: '/api/host-notice',
  hostNoticeAction: '/api/host-notice/action',

  desktopStatus: '/api/desktop/status',
  desktopAutostart: '/api/desktop/autostart',
  desktopCodex: '/api/desktop/codex-desktop',
  desktopCodexRelease: '/api/desktop/codex-release',

  updateAuto: '/api/update/auto',
  updateCheck: '/api/update/check',
} as const;
