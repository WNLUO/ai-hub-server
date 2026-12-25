<!-- 2026-12-24：补构建缓存与固定标签清理，发版步骤对齐本机同步 SOP。 -->
# 桌面端的 CI 发版

2026-12-25。桌面端的 CI 直接在本仓跑（公开仓标准跑者免费且不限时长），构建完把安装包、更新包与清单发在本仓的 release 上。

## 为什么是手动触发

发版时机由人定，且一次六平台构建要二十来分钟。日常推送不跑，发版时在本仓的 Actions
页面点一次。

## 构建哪些平台

| 目标 | runner | 产物 |
| --- | --- | --- |
| darwin-aarch64 | `macos-26`（arm64） | `.app` 压缩包 + `.app.tar.gz` 更新包 |
| darwin-x86_64 | `macos-15-intel` | 同上（Intel 镜像官方维护到 2027 年 8 月） |
| windows-x86_64 | `windows-latest` | NSIS 安装包 + `.nsis.zip` 更新包 |
| windows-aarch64 | `windows-11-arm` | 同上 |
| linux-x86_64 | `ubuntu-22.04` | AppImage / deb + 更新包 |
| linux-aarch64 | `ubuntu-22.04-arm` | 同上 |

arm64 一路曾因 `macos-15` 队列连续两次排队 15 分钟被 GitHub 取消，已换到正式可用的 `macos-26`；Intel 一路维持 `macos-15-intel`。

Windows 不做代码签名（按产品决定），安装时系统会提示未知发布者；更新包签名走 Tauri 自己的私钥，
不受影响。

## 渠道

核心清单由本机服务按当前渠道去本仓取：`stable` 取 `desktop-latest`，`beta` 取 `desktop-beta`。
渠道是应用里的设置（界面底部「更新渠道」），**同一份外壳安装包**，切换后下次检查按新渠道取版本。
`mode=core` 的发版只重编六平台核心包并更新 `core.json`，不动外壳安装包，用户不会重装或重启桌面端。

渠道只影响更新来源，安装包与核心包的内容不随渠道改变。

## 一次性准备（本仓的 Secrets）

在本仓的 Settings → Secrets and variables → Actions 里配置：

| Secret | 用途 | 必填 |
| --- | --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 更新包签名私钥内容（本机 `~/.dsh-desktop/updater.key`） | 是 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码，没有就留空字符串 | 视私钥 |
| `APPLE_CERTIFICATE` | Developer ID 证书导出的 p12，base64 后的内容 | macOS 签名 |
| `APPLE_CERTIFICATE_PASSWORD` | 导出 p12 时设的密码 | 同上 |
| `APPLE_SIGNING_IDENTITY` | 例如 `Developer ID Application: …` | 同上 |
| `APPLE_ID` / `APPLE_APP_PASSWORD` / `APPLE_TEAM_ID` | 公证用 | 同上 |
| `MIRROR_SSH_KEY` / `MIRROR_KNOWN_HOSTS` | 推送自建镜像节点的私钥与固定主机公钥 | 镜像同步 |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | 推送 R2 镜像的凭据 | 镜像同步 |

这些等证书发过来之后一步一步配，配置时会逐项核对。

## 发一次

1. 外壳只需铺底一次（`mode=shell`，版本写进 `src-tauri/tauri.conf.json`，工作流核对输入与文件一致）；之后发版一律选 `mode=core`，不再抬外壳版本；
2. 在本仓的 Actions → Desktop release → Run workflow，填版本、渠道、模式、是否发布；
3. 构建期间在 Actions 里看各条 matrix；`mode=core` 只跑前端构建、打包内置运行时和核心包，不编 Rust、不签名公证；
4. 勾了发布：`mode=core` 把六个平台的完整核心包 `AI-HUB-Core-<插件版本>-<平台>.tar.gz` 与新 `core.json` 覆盖到渠道 tag，外壳安装包与 `latest.json` 不动；`mode=shell` 还会生成 `latest.json` 与版本 tag 留档；
5. 工作流转完最后一步会把本次产物直接推到 R2 与自建节点并核对清单版本，全程不需要本机参与。

各平台缓存 pnpm store、npm 安装、内置 Node 运行时与 Cargo 产物，按目标平台分开留最近一版；外壳没改时第二次发版只需增量编译，macOS 预签内置原生二进制也并行执行。
