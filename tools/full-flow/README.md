# 桌面端全流程测试（无 GUI、零 token）

一套直接打桌面核心与移动 API 的全流程测试。不起 Tauri 窗口、不起 App 模拟器、不配对真手机、不调真模型；
用脚本 ACP Agent 顶替厂商 CLI，按场景文件回确定的文本、工具调用与权限审批。

## 跑法

仓库根执行：

```sh
node dsh-desktop/tools/full-flow/run.mjs
```

默认隔离启动一个桌面核心（`tmp/desktop-full-flow/home-<时间>`），跑完自动收掉；也可传
`--port=38711`、`--home=<目录>`、`--out=<目录>`、`--base-url=http://127.0.0.1:37811` 指向已跑着的核心。
产物落 `tmp/desktop-full-flow/run-<时间>/`：`steps.jsonl`（逐条断言）、`report.md`（人读报告）、`core.log`。

流程骨架：握手与设备快照 → 工作区与目录 → 建会话/发消息/审批闭环 → 会话切换与停止 → 只读能力面抽查。
每一步都做「动作 + 断言」，任一断言失败退出码为 1。

## 脚本 Agent

`script-agent.js` 由桌面核心通过 `/api/agent` 拉起，走标准 ACP stdio JSON-RPC；
`scenario.json` 定义每轮回什么、要不要发工具调用与审批卡、拒绝时回什么、要不要延迟。
换场景只改场景文件或传 `--scenario=<文件>`，不碰产品代码。

## 和测试机的关系

两台容器（Windows / Debian）上按正常用户形态装好桌面端、一次配好防火墙与自动更新后，
同一套脚本可加 `--base-url` 直接打测试机，不需要进 Windows 终端逐条执行命令。
测试机前置与加速见 `NOTES-windows-vm.md`。
