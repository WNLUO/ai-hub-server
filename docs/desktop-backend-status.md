# AI-HUB Server 后端状态（前端开工前读）

<!-- 2026-12-23：移除用户本机 DSH 的检测、借用与插件升级接口，桌面端只保留独立实例。 -->

> 2026-12-13 收尾记录，同日补上本机定时任务执行器、Claude Code 会话只读发现与 Agent 列表的手机接入状态。 purpose：让桌面前端能一次开工，不因后端缺口半路停下去补后端。
> 说清三件事：界面怎么开发、哪些后端接口是活的、哪些能力当前拿不到真数据因而前端该隐藏入口。

## 界面怎么开发

界面是一张普通网页，不是原生绘制：

- 开发时 `cd dsh-desktop && pnpm dev`，浏览器开 `127.0.0.1:5173`，改完立刻生效，不用开桌面程序、不用编 Rust。
- 前端与后端走普通 HTTP（`fetch` 到 `127.0.0.1:37811`），**不依赖 Tauri 原生 IPC**。所以浏览器里看到的就是连着真后端的真实界面，不是 mock。
- `pnpm build` 把网页打进 `dist/`，随 `resources` 一起进完整核心包；桌面窗口装好后自动打开本机核心提供的 `127.0.0.1:37811`，核心静默换代时界面跟着刷新，外壳不更新、不重启。

结论：前端可以完全在浏览器里做完，最后只在桌面窗口里验一次显示与窗口行为。

## 后端是谁

两处 Node 后端，加一个很薄的 Rust 壳：

- **Rust 壳**（`src-tauri/`）：开窗口、按数据目录指针启动并照看核心服务进程、退出时回收。没有业务逻辑，也不参与发版。
- **桌面 core**（`core/`）：总控、设备槽位、Agent 启停、配对、换代、事件流转，给网页提供 `/api/*` 接口。
- **移动端插件包**：被桌面 core 当"一代 DSH 后端"直接装载，提供会话、配对、加密、移动 API 路由。桌面端不复制它的源码，只造一个它认识的宿主上下文。插件为无头装载做了几处适配（摘掉按包名自挂载、官方工具行跟随当前运行时、进程崩溃不主动退出）。

## 前端可以直接用的接口（活的）

配置面（浏览器 fetch 这些，都在 `127.0.0.1:37811`）：

- 设备：`GET /api/devices`、`POST /api/devices`（增）、`/api/devices/:id/(start|stop|remove|enable|disable)`
- Agent：`GET /api/agent-catalog`、`POST /api/agent-catalog/refresh`、`GET/POST /api/agent-presets`、`/api/agent-presets/activate`、`/api/agent-presets/:id/remove`
- 状态：`GET /api/health`、`/api/mode`、`/api/generation/status`、`/api/generation/health`、`/api/pairing/status`、`/api/packages/status`、`/api/host/capabilities`
- 设备提示：`GET /api/host-notice`、`POST /api/host-notice/action`（body `{noticeId, actionId}`）。提示文字、按钮名与动作都由后端给，前端照原样显示并把动作 id 传回去；契约与行为见 [设备提示与代理动作](desktop-host-notice.md)。
- 配对：`POST /api/pairing/code`、`/api/pairing/revoke`
- 包：`POST /api/packages/check`、`/api/packages/install`、`/api/packages/rollback`
- 模型：`GET /api/models`、`/api/models/providers`、`POST /api/models/save`（整份保存，形状由后端校验）
- 其它只读：`GET /api/workspaces`、`/api/plugins`、`/api/plugins/entries`、`/api/plugins/detail/:name`、`/api/permissions`、`/api/directory/status`、`GET /api/sessions`、`/api/sessions/:id/history`
- 会话动作：`POST /api/sessions`、`/api/sessions/:id/prompt`、`/api/sessions/:id/cancel`、`/api/permissions/:id`（应答）、`POST /api/agent`（按命令直连 Agent）
- 实时事件：`GET /api/events`（SSE）给配置界面推 `{kind:'update'|'permission'}` 这类简单帧；手机的打字机增量/审批卡/工具卡实时帧走插件的 `/api/mobile/v1/session/stream`（内部已接 `events.mux`），两条不是一回事，前端别接错。
- 本机会话发现：`GET /api/sessions` 同时给出当前 Agent 报的会话和本机 Claude Code 会话的元数据；后者默认开启，只在配置里显式写关闭才停，只读 `.claude/projects` 下的一级会话文件，只给编号、标题、工作目录和更新时间，不返回正文，也不走手机接口。

Agent 列表行的 `version` 与 `connectedToApp` 是后端按真实读数投影的字段，`/api/agent-presets`（`presets`/`agents`）和 `/api/agent-catalog`（`agents`）每行都带：`version` 只有后端确实读到版本字符串才原样给出，读不到就是空字符串，不猜版本；`connectedToApp` 先读 `GET /api/pairing/status` 的 `paired`，未配对一律 false，已配对再看能否拿到 `deviceSupervisor.list` 的设备槽位——设备模式没有槽位接口，按该行 `installed !== false`（不是未安装条目）判 true；总控模式有槽位，只认 `enabled === true` 且 `agentId` 等于该行 `id` 的启用槽位。任一依赖读不到都安全退成 false，列表接口本身不会因接入状态失败。前端的接入徽标只读这两个后端字段。

App（手机）侧的移动 API 由插件整表挂在桌面 core 上，核心会话链路（列表、消息、模型、历史、发消息、流式）由会话镜像支撑，形状与 App 解析对得上。

## 当前拿不到真数据、前端该隐藏入口的能力

这些不是 bug，是 AI-HUB Server 语义下没有对应宿主服务。后端已在 `GET /api/host/capabilities` 的 `unavailableServices` 里逐项写明原因，**前端照这张表隐藏入口即可，不要为它们做界面**：

- 定时任务（整组）、会话团队、语音朗读（桌面只有转写没有合成）、后台任务面板、插件自更新、设备画像、权限预设、profileContext。
- 明确的能力边界（有意不给，别做入口）：工作区写操作、任意路径创建、手机侧 shell / 系统设置。

不要硬造空数据填这些入口——后端返回结构化的 unavailable，是为了让界面能明说"这台电脑没有这个功能"。

## 已知没做完、但不挡前端开工的项

按"会不会让前端做一半卡住"排序：

| 项 | 现状 | 对前端的影响 |
| --- | --- | --- |
| 总控订阅拿线路 | 客户端已接，但插件上报载荷不带线路清单，没有产出者 | "看线路"暂时无真数据；界面可先留空态，不要据此判定连接失败 |
| 子 Agent 实时卡 / 后台任务面板 | 底层有事件，未接到 App 的展示帧 | 会话里这两块暂不显示；不影响主聊天 |
| 定时任务执行 | 本机执行器已接 `after/at/every`：到点只把提示投给已登记会话，`new_once` 的工作目录限已登记根；`daily/weekly/cron/rrule` 只登记不执行 | 手机侧仍拿不到定时任务能力；本机界面也别做"新建即跑"的暗示，执行状态由后端如实给出 |
| 跨 CLI 会话发现 | 本机 Claude Code 会话只读发现已接且默认开启；其他 CLI 的会话文件没读 | 列表里可能同时出现在线会话与本机历史，标题可能为空；不要据此判连接失败，也不要做"打开本机会话"的入口 |
| 网页版入口 | 能给真地址，但没有一次性登录令牌，手机显示开不了 | 先不做"打开网页版"入口 |
| Codex / Gemini 适配器 | 没做（无稳定可脚本化接口，不硬造） | Agent 列表里这两家不会出现；Claude Code 有适配器，Antigravity 原生 ACP 按自定义 Agent 加 |
| 控制口强制令牌 | 跨源写已拦，同机无 Origin 进程仍可写 | 界面侧无需处理；彻底收紧要前端/外壳配合发令牌，另议 |

## 一条硬边界（改后端时别踩）

手机侧不提供 shell、系统设置、任意文件写入；工作区写只在登记根内、目录浏览只读且限层级；厂商适配器不给工具权限、不把厂商 stderr/凭据写进日志。前端不要设计需要这些能力的入口。

## 相关

- 产品形态与开发命令：../README.md
- AI-HUB Server 方案（含仓库/分发/更新设计）：desktop-launcher-design.md
- 另一个独立产品线"桌面远控启动器"：https://github.com/WNLUO/dsh-desktop-launcher（与本文的 AI-HUB Server 不是一回事）
