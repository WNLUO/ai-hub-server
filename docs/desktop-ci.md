<!-- 2026-12-24：补构建缓存与固定标签清理，发版步骤对齐本机同步 SOP。 -->
# 桌面端的 CI 发版

2026-12-25。桌面端的 CI 跑在公开仓 `WNLUO/ai-hub-server-releases`，直接检出本公开源码仓的 `main`，构建完把安装包、更新包与清单发在发布仓的 release 上。

## 为什么是手动触发

发版时机由人定，且一次六平台构建要二十来分钟。日常推送不跑，发版时在公开仓的 Actions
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

更新端点固定指向本机服务（`http://127.0.0.1:37811/api/update/manifest`），清单由服务按当前
渠道去公开仓取：`stable` 取 `desktop-latest`，`beta` 取 `desktop-beta`。渠道是应用里的设置
（界面底部「更新渠道」），**同一份安装包**，切换后下次检查按新渠道取版本，不需要重装。

`--platform` 发到分发平台的安装包也还是同一份；渠道只影响更新来源。

## 一次性准备（公开仓的 Secrets）

在 `WNLUO/ai-hub-server-releases` 的 Settings → Secrets and variables → Actions 里配置：

| Secret | 用途 | 必填 |
| --- | --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 更新包签名私钥内容（本机 `~/.dsh-desktop/updater.key`） | 是 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码，没有就留空字符串 | 视私钥 |
| `APPLE_CERTIFICATE` | Developer ID 证书导出的 p12，base64 后的内容 | macOS 签名 |
| `APPLE_CERTIFICATE_PASSWORD` | 导出 p12 时设的密码 | 同上 |
| `APPLE_SIGNING_IDENTITY` | 例如 `Developer ID Application: …` | 同上 |
| `APPLE_ID` / `APPLE_APP_PASSWORD` / `APPLE_TEAM_ID` | 公证用 | 同上 |

这些等证书发过来之后一步一步配，配置时会逐项核对。

## 发一次

1. 先把版本号改到 `src-tauri/tauri.conf.json`（工作流会核对，输入与文件不一致会直接失败）；
2. 在公开仓的 Actions → Desktop release → Run workflow，填版本、渠道、是否发布；
3. 构建期间在 Actions 里看各条 matrix；
4. 勾了发布：本仓会出现 `desktop-beta` / `desktop-latest` 与版本 tag，`latest.json` 由各平台的签名与地址合成；同时每个平台产出一份核心包 `AI-HUB-Core-<插件版本>-<平台>.tar.gz`，`core.json` 列出各平台核心包的地址与 sha256，供桌面端自动更新核心服务；NPM 账号恢复并发布 npm 核心平台包后（主插件的 OIDC 可信发布不受这次账号冻结影响），给工作流设置 `DESKTOP_CORE_NPM_READY=1` 才会把第二条源写进清单，冻结期保持关闭；固定 tag 上传后清掉旧版本资产，只留当前一版，历史版本仍在 `desktop-v<版本>` 留档；
5. 回本机按 [桌面端发版后的同步](desktop-release-sync.md) 做完镜像推送、平台同步与核对；镜像推送和平台同步互相独立，可以并行跑，核对放在两者之后。

各平台缓存 pnpm store、npm 安装、内置 Node 运行时与 Cargo 产物，按目标平台分开留最近一版；外壳没改时第二次发版只需增量编译，macOS 预签内置原生二进制也并行执行。
