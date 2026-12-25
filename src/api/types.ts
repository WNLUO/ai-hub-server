// AI-HUB Server 配置界面与后端 /api/* 对齐的类型。只描述数据形状，不在这里做业务判断。
// 2026-12-13：Preset 增加可选 version 与 connectedToApp，手机接入只认后端字段。
// 2026-12-17：界面只留 Agent 与配对，类型同步收窄。
// 2026-12-20：新增 HostNotice，提示文案、按钮与确认框全部由后端给。

export type PairDevice = {
  deviceId: string;
  name?: string;
  model?: string;
  platform?: string;
  /** 这台设备配对上的 Agent（宿主未提供时为空）。 */
  agents?: Array<{ id: string; name?: string; icon?: string }>;
  authorizedAt?: unknown;
  renewedAt?: unknown;
  expiresAt?: unknown;
};

export type PairCode = {
  code: string;
  text: string;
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
