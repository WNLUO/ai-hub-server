// AI-HUB Server 配置界面与后端 /api/* 对齐的类型。只描述数据形状，不在这里做业务判断。
// 2026-12-13：Preset 增加可选 version 与 connectedToApp，手机接入只认后端字段。
// 2026-12-17：界面只留 Agent 与配对，类型同步收窄。
// 2026-12-20：新增 HostNotice，提示文案、按钮与确认框全部由后端给。
// 2026-12-26：补登录自启与版本更新用到的本机接口形状；状态条、更新渠道与按 Agent 吊销已移除。
// 2026-12-27：补 Codex 桌面端「手动打开时自动接上」开关的形状。
// 2026-12-27：补 Agent 连接状态：连没连上、上次选的是哪个。

export type PairDevice = {
  deviceId: string;
  name?: string;
  model?: string;
  platform?: string;
  authorizedAt?: unknown;
  renewedAt?: unknown;
  expiresAt?: unknown;
};

export type PairStatus = {
  instanceId: string;
  paired: boolean;
  devices: PairDevice[];
  relayUrl: string;
};

export type Preset = {
  id: string;
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  description?: string;
  installed: boolean;
  version?: string;
  connectedToApp?: boolean;
  icon?: string;
  /** 厂商适配器标记；带 -desktop 的是桌面应用而不是本机 CLI。 */
  vendor?: string;
  /** 桌面共享服务是否在跑；缺省按可用处理。 */
  running?: boolean;
};

export type HostNoticeConfirm = {
  title: string;
  body: string;
  confirmLabel: string;
  destructive: boolean;
};

export type HostNoticeAction = {
  id: string;
  label: string;
  confirm: HostNoticeConfirm | null;
};

export type HostNotice = {
  id: string;
  tone: 'info' | 'warning' | 'error';
  title: string;
  body: string;
  action: HostNoticeAction | null;
};

/** Agent 连接状态：界面据此决定是否提示「手机连不上」，以及一键启动哪个。 */
export type AgentStatus = {
  connected: boolean;
  /** 当前真正连着的预设 id；没连上时为 null。 */
  activeId: string | null;
  /** 上次选的预设 id；从没选过是空串。 */
  lastAgentId: string;
  lastAgentName: string;
};

export type UpdateLastResult = {
  upToDate?: boolean;
  version?: string;
  at?: number;
  restarting?: boolean;
};

export type UpdateAutoView = {
  ok?: boolean;
  /** 后台是否开启自动更新（核心服务的自动换代）。 */
  service?: boolean;
  intervalMs?: number;
  running?: boolean;
  /** 检查进行中的阶段说明与开始时间，用于界面展示进度而不是干等。 */
  stage?: string;
  startedAt?: number;
  lastCheckedAt?: number | null;
  lastResult?: UpdateLastResult | null;
  lastError?: string | null;
};

export type UpdateCheckResult = {
  ok?: boolean;
  upToDate?: boolean;
  version?: string;
  at?: number;
  restarting?: boolean;
  error?: string;
};

export type DesktopAutostartView = {
  supported?: boolean;
  enabled?: boolean;
  startHidden?: boolean;
  error?: string | null;
};

export type DesktopCodexView = {
  supported?: boolean;
  platform?: string;
  autoReconnect?: boolean;
};

export type DesktopStatusView = {
  ok?: boolean;
  shellVersion?: string;
  platform?: string;
  appPath?: string;
  autostart?: DesktopAutostartView | null;
  codexDesktop?: DesktopCodexView | null;
  /** 插件宿主状态；装载失败时 error 给出原因。 */
  pluginHost?: {
    state?: string;
    error?: string | null;
    version?: string | null;
    routes?: number;
  } | null;
};

export type DesktopAutostartResult = {
  ok?: boolean;
  autostart?: DesktopAutostartView | null;
  error?: string;
};

export type DesktopCodexResult = {
  ok?: boolean;
  codexDesktop?: DesktopCodexView | null;
  error?: string;
};
