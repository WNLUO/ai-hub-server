# AI-HUB Server

<!-- 2026-12-25：独立公开仓，源码、安装包与更新清单都在本仓。 -->

> 独立的社区项目，与深度求索不存在隶属、合作、授权或背书关系。

## 下载安装

六个平台（macOS Intel / Apple 芯片、Windows x64 / arm64、Linux x64 / arm64）的安装包在 [本仓的 desktop-latest](https://github.com/WNLUO/ai-hub-server/releases/tag/desktop-latest)，选对应系统的安装包下载即可；历史版本见 [全部 Releases](https://github.com/WNLUO/ai-hub-server/releases)。装一次之后外壳永久常驻，后续发版由核心静默换代，不弹窗、不重装、不重启。

## 这是什么

一台电脑上跑一个总控进程，对外呈现多台设备；每台设备是一个独立子进程、一个独立配对身份和一个 Agent 运行时。手机 App 照常扫码绑定，不需要知道背后是 DSH 插件还是别的 Agent。

## 目录

- `core/`：Node 核心服务、ACP v1/v2 客户端、总控与设备槽位、配对、历史、升级流与能力适配。可无头运行。
- `src/`：React 配置界面，一页之内放手机配对与 Agent 清单；数据来自本机核心服务。开发走 Vite 热更新。
- `src/panel/`：从移动端插件控制台复制过来的前端（原插件不动）。桌面入口只挂 `PanelTop` 的网络线路配置区（高级设置）；`Root` / `Console` / `Onboarding` / `Remote` 等整页副本当前不在桌面入口上，改它们不会生效。接口由桌面 core 的插件宿主应答。
- `src-tauri/`：Tauri 2 外壳，只管窗口和核心进程生命周期。

## 本地开发

```sh
pnpm install --frozen-lockfile
pnpm test:core          # 核心测试，用内置模拟 Agent，不依赖厂商 CLI
pnpm dev:core           # 设备模式核心服务：127.0.0.1:37811（自动开插件宿主）
pnpm core               # 同上，但不开插件宿主
pnpm dev                # Vite 开发界面：127.0.0.1:5173
pnpm tauri dev          # 桌面外壳（窗口加载 Vite 地址，核心跑仓库里这一份）
```

日常开发只跑 `pnpm dev:core` 与 `pnpm dev`，浏览器开 `127.0.0.1:5173` 就是连着真后端的界面，**不用启动桌面壳**；壳只在验收窗口行为时跑一次 `pnpm tauri dev`。`dev:core` 默认把插件包指向本仓安装的公开 `dsh-mobile-plugin` npm 包。

想看首次接入引导：浏览器打开 `127.0.0.1:5173/?onboarding=1`，不会动真实配对数据。

总控模式也可直接跑 `node core/src/server.js --supervisor`。设备由总控按 `devices.json` 拉起，每台有独立端口、数据目录、实例号与凭据。前端改动走 Vite 热更新，不需要重编 Rust 外壳。

## 身份

桌面端自己带插件包，自己的实例号、配对与网络；App 连的是桌面端这一台，与用户本机 DSH 互不干扰。

## 常驻与登录自启

装好之后它一直在后台跑：关掉窗口只是收进菜单栏，图标里能把窗口叫回来、打开高级设置或退出，手机那边的服务不受影响。

登录时是否自动运行是可选项，默认关。在「启动与后台」里开启后，系统登录项里会出现它，随时可以关掉；还能选「启动时只在菜单栏里运行」，登录时不弹窗口。开发构建里这个开关不可用——没有安装包路径，写不了登录项。

## 打包与更新

```sh
node scripts/stage-package.mjs                      # 把 Node、core、装好依赖的插件放进 src-tauri/resources
TAURI_SIGNING_PRIVATE_KEY=~/.dsh-desktop/updater.key pnpm tauri build --bundles app
node scripts/release-desktop.mjs --github           # 出包 + 更新清单 + 挂 GitHub
```

外壳不再自更新：它只负责窗口和核心进程生命周期，按数据目录里的指针启动当前版本的核心。每次发版产出一份包含 Node、core、前端和插件的完整核心包，桌面端按 `core.json` 静默下载校验、切版本目录与指针，然后只重启核心子进程、刷新窗口——外壳进程不动，用户不再走安装流程。分发与签名见 [桌面端分发与更新](docs/desktop-release.md)。

## Agent 发现与运行时

Agent 来自本机清单（magpie 同步）里能按 ACP 启动的 CLI、ACP 官方注册表、内置桌面端适配器与用户自定义命令或绝对路径；内置模拟 Agent 只给协议测试用，不进列表。**Claude 桌面端**通过本机收件箱套接字发现在线 Claude Code / 桌面端会话，以跨会话纯文本消息投递并跟进回复，接收会话自己的权限规则仍生效。**Antigravity CLI（`agy`）**按原生 ACP 参数启动，免登录可用 API Key 配本机 Gemini 兼容端点跑逐字流式；它的本机共享服务需要账号登录，独立会话不与桌面窗口共用。Codex 分两条：**Codex CLI** 用本机 `codex` 起独立会话（自己的 app-server，不碰桌面窗口）；**Codex 桌面端** 识别本机 ChatGPT/Codex 桌面应用及其内置 Codex CLI，起共享 app-server；桌面端没在跑、或跑着但连的不是本次地址时，给出提示由用户点一下才打开 / 重启（接口见 [设备提示](docs/desktop-host-notice.md)，提示同时出现在桌面界面与手机上），不替用户中断正在跑的任务。用户先开 Codex 也能接上。**Cursor / Grok Build 桌面端**接它本机的 agent-host 共享守护进程，会话与桌面侧共用，正文整条消息更新、不逐字流式。注册表支持 npm、Python 与二进制分发；二进制不会自动下载，未安装时会明确报错。每个 Agent 槽位经启动前校验后才落库，设备进程按环境变量连接对应 Agent。

ACP 支持 v1 与 v2 双栈：按连接协商版本，v1 方法保持原语义，v2 的整消息替换、工具补丁、轮次收尾、计划、子会话、终端与回放事件会归约成适配层能消费的形状。非 ACP 的厂商 CLI 需要各自适配器，不能靠一层通用翻译接进来。

## DSH 适配与 App 契约

一代 DSH 后端 = 装好的移动端插件包 + 桌面端适配模块。业务代码与版本来自包，适配层把插件路由挂到稳定路由表，并造出插件认识的宿主上下文。

App 不改代码所需的能力已接：会话列表与工作区、发图与附件、Markdown 原文与逐字流式、工具调用与工具结果、交付卡、模型目录（优先读 ACP 配置，本机 JSON 兜底）、fork/search/stats/projections、预览与 mux 升级流。语音在有本机转写配置时可用，未配置时能力表如实显示不可用，不影响其他功能。

## 安装、换代与数据

外壳按 `~/.dsh-desktop/current-resources.json` 指向的版本目录启动核心；核心服务从桌面发布源的核心清单（`core.json`）查版本，下载本平台完整资源包、校验后解压进版本化目录并原子切指针，随后退出由外壳按新指针拉起；换代失败保持旧指针。加入设备时会把当前选中包路径传给子进程；各设备数据目录独立。

桌面数据默认在 `~/.dsh-desktop`（`DSH_DESKTOP_HOME` 可改），放状态、凭据、历史、图片、工作区、语音配置与诊断日志，不与 DSH 自己的 `~/.dsh` 混用。语音配置只存 provider 名与凭证，密钥不进日志。

## 边界

- 配置接口只监听 `127.0.0.1`；局域网入口只转发手机路由与配对，不暴露配置面；移动接口要带已配对设备凭据。
- 不提供 shell、系统设置或任意文件写入给手机；工作区写操作只限已登记根目录内，目录浏览只读且限层级。
- 预览、mux、语音升级流由核心服务单例持有，换代不摘已建立连接；新连接使用当前代的依赖与包代码。
- 不依赖 DSH 运行时，也不改移动端插件的稳定外壳。

## 已知限制

- 二进制分发的 Agent 不代下载，需自行安装或填绝对路径。
- 总控订阅这条腿代码已接好，但当前插件包上报的载荷不再带线路清单，没有产出者，快照会显示离线并退回局域网；手机真机跨网配对闭环也未验证。要让它真正生效，需先恢复远端的控制面上报。
- 用量若只由 Agent 通过更新流给出，统计桶可能显示 0。
- ACP v2 的逐项取消与后台任务帧已接到底层客户端，但子 Agent 实时卡、后台任务面板还没接到 App；定时任务服务只落盘、没有执行触发，写了也不会跑。
- 非 ACP 的厂商 CLI 需要各自适配器：Claude Code 有适配器，Codex CLI 走自己的 app-server，Antigravity 原生就是 ACP。Codex 桌面端、Cursor / Grok Build 桌面端依赖未公开的启动开关或守护进程套接字，升级需重测；Codex 共享模式下桌面自带的 app 工具不可用，Cursor / Grok Build 与 Codex 桌面端的 Windows 路径尚未实测。
- 控制口只听本机并拦跨源写，但不带 Origin 的同机进程仍能写；彻底强制令牌需要前端/外壳配合发一枚令牌。

## 前端开工前

界面就是一张网页：开发时 `pnpm dev` 在浏览器里直接改、直接看，走普通 HTTP 请求，不依赖 Tauri 原生桥；`pnpm build` 后才由 Tauri 窗口装载。后端给界面用的接口与"哪些能力当前拿不到真数据、该隐藏哪些入口"见 [后端状态说明](docs/desktop-backend-status.md)，开工前先读那份，避免做到一半回头补后端。
