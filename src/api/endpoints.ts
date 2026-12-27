// 后端路由只在这里拼一次；页面与 hooks 不自己手写路径。
// 手机路径不在本表：配置面绝不调用 /api/mobile/v1/*。
// 2026-12-20：新增设备提示的读取与动作两条本机路由。
// 2026-12-26：新增桌面状态与更新检查路由；配对二维码也收进表内，去掉状态条与更新渠道的旧路由。

const encoded = (value: string) => encodeURIComponent(value);

export const endpoints = {
  pairingStatus: '/api/pairing/status',
  pairingRevoke: '/api/pairing/revoke',

  relayPairing: '/api/relay/pairing',
  relayRegenerate: '/api/relay/regenerate',

  agentPresets: '/api/agent-presets',
  agentCatalogRefresh: '/api/agent-catalog/refresh',
  agentPresetActivate: '/api/agent-presets/activate',
  agentPresetRemove: (id: string) => `/api/agent-presets/${encoded(id)}/remove`,

  hostNotice: '/api/host-notice',
  hostNoticeAction: '/api/host-notice/action',

  desktopStatus: '/api/desktop/status',
  desktopAutostart: '/api/desktop/autostart',

  updateAuto: '/api/update/auto',
  updateCheck: '/api/update/check',
} as const;
