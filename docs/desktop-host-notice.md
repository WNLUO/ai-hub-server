# 桌面端的「设备提示」与代理动作

2026-12-20。App 侧已按这张契约实现（见 `app/src/services/viewmodels/host-notice.ts`；
移动路由在 `dsh-mobile-plugin/lib/mobile/host-notice.js`）。本文只描述桌面端要接上的那一半。

## 为什么

接入某家的桌面应用（目前是 Codex 桌面端）时，我们需要对方连到我们起的 app-server。
它已经在跑、且连的是别的地址时，旧实现会直接退出再拉起对方 —— 用户的会话与正在跑的任务
会被掐掉。改成：**不替用户做有风险的启动 / 重启**，把「需要做什么」交给手机与桌面界面显示，
用户点了才执行。

## 契约

桌面 core 对两处暴露同一条数据：

| 面 | 读 | 执行 |
| --- | --- | --- |
| 本机控制面（桌面界面） | `GET /api/host-notice` | `POST /api/host-notice/action` body `{noticeId, actionId}` |
| 宿主网关（插件 → 手机） | `hostNotice.current()` | `hostNotice.act({noticeId, actionId})` |

响应：`{ ok: true, notice: Notice | null }`。`notice`：

```json
{
  "id": "codex-desktop-restart",
  "tone": "warning",
  "title": "Codex 桌面端要重启一次才能接入",
  "body": "它现在连的是别的服务，点下面的按钮会让它退出再打开。正在跑的任务会中断。",
  "action": {
    "id": "restart-codex-desktop",
    "label": "重启 Codex 桌面端",
    "confirm": {
      "title": "重启 Codex 桌面端？",
      "body": "它正在跑的任务会中断。",
      "confirmLabel": "重启",
      "destructive": true
    }
  }
}
```

文案与按钮名全在桌面端这一侧，App 与插件都不认识具体动作；改提示、改按钮、改动作
都不用再发 App。动作 id 由桌面端解释，插件只回传两个 id。

## Codex 桌面端的两种提示

| 现场 | notice id | 动作 id | 点下去做什么 |
| --- | --- | --- | --- |
| 装了、没在运行 | `codex-desktop-launch` | `launch-codex-desktop` | 带本次 app-server 地址打开它 |
| 在运行、但连的不是本次地址 | `codex-desktop-restart` | `restart-codex-desktop` | 退出 → 等进程消失 → 带新地址重开 |

不出现这两种情况（没在跑就是没在跑、连的地址一致）时 `notice: null`。

## 行为变更

- `connect()` 不再自动 `open`、也不再自动退出对方的应用；只起我们自己的 `codex app-server`，
  并记录桌面端状态（在不在跑、连的哪个地址）。
- 端口沿用上次那个；被占时先看占用者：还是我们的 Codex 服务就直接接管（同一地址、会话还在），
  只有别的程序占着才换端口。换端口会让桌面端记的地址对不上，那才是「需要重启」的来源。
- 状态由适配器给出：`desktopNotice()` 产出一条 notice（或 null），`runNoticeAction(actionId)`
  执行对应的启动 / 重启，执行完重新判断状态并回新的 notice。
- Windows 读不到环境变量：桌面端在跑就按「需要重启」处理，不在跑就按「需要启动」处理。
- `codex-cli` 的 standalone 路径不参与这套提示：它不碰桌面窗口。

## 落点

- `core/src/vendor-adapters/codex-desktop.js`：状态判断、`desktopNotice()`、`runNoticeAction()`，
  自动启动 / 自动重启撤掉。
- `core/src/host-notice.js`：把适配器的状态收成 `{notice}`，供给控制面与网关。
- `core/src/server.js`：两条本机路由 + 把适配器实例交给 host-notice 服务。
- `core/src/desktop-plugin-inventory.js`：网关 shim 增加 `hostNotice` 命名空间（白名单）。
- `src/`：Agent 列表上方一块通用提示（标题、正文、按钮、确认、执行中、失败就地报错），
  数据走 `/api/host-notice`；不在前端写死 Codex。
