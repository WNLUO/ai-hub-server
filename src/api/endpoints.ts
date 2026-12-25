// 后端路由只在这里拼一次；页面与 hooks 不自己手写路径。
// 手机路径不在本表：配置面绝不调用 /api/mobile/v1/*。
// 2026-12-20：新增设备提示的读取与动作两条本机路由。

const encoded = (value: string) => encodeURIComponent(value);

export const endpoints = {
  pairingStatus: '/api/pairing/status',
  pairingCode: '/api/pairing/code',
  pairingRevoke: '/api/pairing/revoke',

  agentPresets: '/api/agent-presets',
  agentCatalogRefresh: '/api/agent-catalog/refresh',
  agentPresetActivate: '/api/agent-presets/activate',
  agentPresetRemove: (id: string) => `/api/agent-presets/${encoded(id)}/remove`,

  hostNotice: '/api/host-notice',
  hostNoticeAction: '/api/host-notice/action',
} as const;
