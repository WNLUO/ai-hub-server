# 非 ACP 厂商 CLI 适配器

## 调研结论（2026-12-13 实查）

`acp-client.js` 只认 stdio 上的 ACP JSON-RPC。厂商 CLI 的 headless 输出不是 ACP，接进来必须各自写适配器；本目录只做这件事，不修改协议客户端。

| CLI | 非交互接口（官方文档/本机实测） | 原生 ACP | 本机 PATH |
| --- | --- | --- | --- |
| Claude Code | `claude -p` / `--print`，`--output-format stream-json`，`--input-format stream-json`，`--include-partial-messages`，`--session-id <uuid>`，`--resume <id>`；逐行 JSON 事件 `system/init`、`assistant`、`stream_event`、`result`。本机 `claude --version` = 2.1.139，`--help` 无 `--acp`。 | 无 | 有：`/opt/homebrew/bin/claude` |
| Codex CLI | `codex exec "<prompt>"` 非交互；`--json` 输出 JSONL（`thread.started`、`turn.started`、`item.started/updated/completed`、`turn.completed`、`turn.failed`）；支持 `--resume` 续聊。`codex app-server` 虽是 JSON-RPC，但方法是 `thread/*`、`turn/*`，不是 ACP。 | 无 | 无（`~/.codex` 配置目录存在） |
| Gemini CLI | `gemini -p` / `--prompt`，`--output-format json\|stream-json`；JSONL 事件 `init`、`message`、`tool_use`、`tool_result`、`error`、`result`；退出码 0/1/42/53。 | 无 | 无（`~/.gemini` 配置目录存在） |
| Antigravity | `agy acp` **就是**原生 ACP v1 服务器（stdio JSON-RPC，官方注册示例 `command: "agy", args: ["acp"]`）；另有 `agy -p` headless。 | 有 | 无（`~/.gemini/antigravity` 目录存在） |

依据：[Claude Code headless](https://code.claude.com/docs/en/headless)、[Codex exec 非交互](https://raw.githubusercontent.com/openai/codex/main/docs/exec.md)、[Codex exec JSON 事件](https://github.com/openai/codex/pull/5399/files)、[Gemini CLI headless](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/headless.md)、[Antigravity ACP](https://antigravity.google/docs/cli/acp.md)。

Codex 桌面端不走 `codex exec`，也不要求它提供 ACP：`codex-desktop.js` 先启动一个共享的 Codex
app-server（监听回环 WebSocket），再用 `CODEX_APP_SERVER_WS_URL` 让 ChatGPT/Codex 桌面端连到
这个服务，自己作为另一个客户端说 ACP v2。已有会话可列出、打开并回放历史，发消息、审批、图片、
模型/推理强度也已接上。限制：这个启动开关不是公开契约；共享模式下桌面自带的 app 工具不可用；
Windows 只做了安装识别与启动路径，尚未真机验证。

Cursor / Grok Build 桌面端（2026-11-30 更名）走它自己的本机 agent-host 守护进程：
`cursor-desktop.js` 先接上或拉起共享守护进程，以 ConnectRPC（h2c、unix 套接字）列会话、
投递消息、订阅轮次生命周期和审批，再对外伪装成 ACP v1 stdio Agent；正文从守护进程落盘的
JSONL 记录读取与增量跟进。守护进程套接字与启动参数不是稳定公开契约，版本升级需重测；
当前按整条消息给正文，不做 token 级逐字流式。

Antigravity CLI（`agy`）原生提供 ACP v1 stdio 服务 `agy acp`，目录里按这个参数启动，
不需要厂商适配器。免登录时走 `modelProvider: "gemini"` + `GEMINI_API_KEY` + 自定义
Gemini 兼容端点，可直接跑通逐字流式；但它的「共享本地 CLI 服务」（`agy server` 与
`daemon/cli-server.json`）强制要求已保存的账号凭据，API Key 模式起不来，因此免登录
场景下会话与桌面窗口不共享，需要账号登录才能使用那套共享服务。

Claude 桌面端（Code 标签页）与 Claude Code 共用本机收件箱套接字发现
（`~/.claude/sessions/<pid>.json`）：`claude-desktop.js` 发现在线会话、按套接字路径哈希
读出 peer token，以原生跨会话消息帧投递纯文本，并从会话 JSONL 回放历史与跟进回复。
这只投递文本、不替对方审批，接收会话自己的权限规则仍生效；要求 Claude Code 2.1.224+
且会话绑定了收件箱套接字，免登录时可用 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`
走本机 Anthropic Messages 兼容网关。

## 已实现：`claude-code.js`

返回一个 **JsonRpcPeer 可直接消费的假子进程**（`stdout`/`stderr`/`stdin`/`on('exit')`/`kill()`），所以 `AcpClient` 的握手、能力门控、`session/update`、`state_update` 收尾逻辑原样复用。

能做的：

- `initialize`（v1/v2 按请求版本回包）、`session/new`、`session/list`、`session/prompt`、`session/cancel`、`session/load`、`session/resume`、`session/close`。
- 每轮把提示词作为**一个 argv 元素**传给 `claude -p`，`stream-json` 归一成 `agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`state_update`；`result` 归一成 JSON-RPC 回包与 idle。
- 第二轮用 `--resume <sessionId>` 续聊；`sessionId` 来自 `session/new` 生成的 UUID，CLI 侧用同一 UUID 落会话。
- 流式 delta 与完整 assistant 消息去重，不会把回答刷两遍。

明确做不到的（不伪造）：

- 没有手机侧实时权限审批：print 模式不能回调手机问「同意吗」。工具默认 `--tools ""` 全关，权限模式从本机配置来（默认 `dontAsk`），不拼接手机输入。需要工具时由宿主配置显式开放，**手机提示词永远改不了工具策略**。
- 没有真实会话历史目录：`session/list` 只列这个适配器进程内见过的会话，不代表 Claude Code 本机全量历史；`session/load` 只是把 id 记为可续聊，不校验厂商侧是否存在。
- 没有模型目录、切模型、配置选项、`fork`、`set_title`：不声明这些能力，`acp-client.can()` 会挡住。
- 没有逐项取消（工具/终端）：工具默认关闭，不需要伪造取消能力。
- 厂商 `stderr` 原文（可能含 token/OAuth 文本）既不转发也不写日志；错误轮次只回 `stopReason: 'error'`，不把厂商错误文本当正文。

## 其余 CLI 怎么处理

- **Antigravity**：不用适配器。装好并登录 `agy` 后，在 `agent-catalog.js` 的自定义 Agent 里填 `command: "agy"`、`args: ["acp"]`，它本身就是 ACP v1 Agent；需要进程隔离时加 `--process-per-session`。本机 `agy` 不在 PATH，探测会如实显示 `commandFound: false`。
- **Codex / Gemini**：有稳定的非交互 JSONL，可以按同样的「假 stdio 子进程」模式做适配器（Codex 优先，`exec --json` 事件最完整、默认只读）。本轮未实现，不交空壳。
- **Codex 桌面端**：已有独立适配器（见上），不复用 `codex exec` 路径。
- 若将来这些 CLI 提供原生 ACP 服务器，优先走原生路径，适配器只作为过渡。

## 接入方式（主对话）

`AcpClient.connect()` 目前直接 `spawn(command, args, ...)`。加一个可选注入点即可，不改协议客户端：

```js
const child = createProcess
  ? createProcess({ command, args, cwd, env })
  : spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
```

宿主在选中厂商 Agent 时传 `createProcess = (spec) => createClaudeCodeAdapter({ command: spec.command, ...config })`；其它 ACP Agent 继续走默认 `spawn`。安全日志用 `describeVendorLaunch()`，它只输出命令、参数与工作目录，不带 env 值。
