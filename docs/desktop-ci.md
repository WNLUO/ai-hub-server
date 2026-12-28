<!-- 2026-12-27：每核心版本一条 release；固定渠道 tag 只更新指针清单。 -->
# 桌面端的 CI 发版

2026-12-25。桌面端的 CI、源码、安装包与更新清单统一在公开仓 `WNLUO/ai-hub-server`（标准跑者免费且不限时长）。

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

核心清单由本机服务按当前渠道去 `WNLUO/ai-hub-server` 取：`stable` 取 `desktop-latest`，`beta` 取 `desktop-beta`。
渠道落在数据目录的 `update-channel.json`，当前桌面界面不提供切换入口，默认 `stable`；**同一份外壳安装包**，下次检查按该渠道取版本。
`mode=core` 的发版新建一条核心版本 release，并只更新渠道 tag 的 `core.json` 指针；不动外壳安装包，用户不会重装或重启桌面端。

渠道只影响更新来源，安装包与核心包的内容不随渠道改变。

## 一次性准备（公开仓的 Secrets）

在 `WNLUO/ai-hub-server` 的 Settings → Secrets and variables → Actions 里配置：

| Secret | 用途 | 必填 |
| --- | --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 更新包签名私钥内容（本机 `~/.dsh-desktop/updater.key`） | 是 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码，没有就留空字符串 | 视私钥 |
| `APPLE_CERTIFICATE` | Developer ID 证书导出的 p12，base64 后的内容 | macOS 签名 |
| `APPLE_CERTIFICATE_PASSWORD` | 导出 p12 时设的密码 | 同上 |
| `APPLE_SIGNING_IDENTITY` | 例如 `Developer ID Application: …` | 同上 |
| `APPLE_ID` / `APPLE_APP_PASSWORD` / `APPLE_TEAM_ID` | 公证用 | 同上 |
| `MIRROR_SSH_KEY` / `MIRROR_KNOWN_HOSTS` | 推送自建镜像节点的私钥与固定主机公钥 | 镜像同步 |
| `CLOUDFLARE_API_TOKEN` | 唯一的 Cloudflare API Token：推送 R2、同步 R2 白名单、清 CDN 缓存；权限见下 | 镜像同步 |

`CLOUDFLARE_API_TOKEN` 用一份 Custom Token，Zone 范围选 `uxu.me`，需要：Zone → Read、Cache Purge、Cache Rules → Edit（API 名 Cache Settings Write）、Zone WAF → Edit、Zone Settings → Read，以及 Account → Workers R2 Storage → Edit、Account Analytics → Read（R2 巡检也用这一份）。本机同一份存在 `~/.dsh/secrets/cloudflare-migration-token`（600），CI 里只放 Actions Secret，不再配置 `WRANGLER_CONFIG` 那类 OAuth 登录文件。

这些等证书发过来之后一步一步配，配置时会逐项核对。

## 发一次

1. 先把公开仓 `package.json` 里锁定的 `dsh-mobile-plugin` 版本抬到本次要发的核心版本——工作流打包的就是这一版，发布时也从产物里读它当版本号；
2. 外壳只需铺底一次（`mode=shell`，版本写进 `src-tauri/tauri.conf.json`，工作流核对输入与文件一致）；之后发版一律选 `mode=core`，不再抬外壳版本；
3. 在 `WNLUO/ai-hub-server` 的 Actions → Desktop release → Run workflow，填外壳版本、渠道、模式、是否发布；
4. 构建期间在 Actions 里看各条 matrix；`mode=core` 只跑前端构建、打包内置运行时和核心包，不编 Rust、不签名公证；
5. 勾了发布后按顺序做三件事：
   - 先发布 `desktop-core-v<核心版本>`：六平台完整核心包 `AI-HUB-Core-<核心版本>-<平台>.tar.gz`、`core.json`（地址指向本条 release）、`checksums.txt`；同一版本已存在就沿用已留档的 release（构建字节不同会告警并换回已留档的包），要换内容必须抬核心版本；
   - 再把 `core.json` 作为指针上传到渠道 tag（`desktop-latest` / `desktop-beta`），并清掉固定 tag 里以前堆的旧核心包；外壳安装包与 `latest.json` 不动；
   - `mode=shell` 还会生成 `latest.json` 与 `desktop-v<外壳版本>` 存档，核心包仍只进版本 release；
     外壳清单生成时强制要求 `checksums.txt` 含安装包哈希；沿用已有核心版本时只替换核心包哈希，
     不整份覆盖，并把四个无版本固定别名的哈希一并写入 `checksums.txt`；
     核心版 `checksums.txt` 只放核心包哈希，渠道 tag 与镜像那份保留外壳包与别名哈希；
6. 发布完成后工作流把本次核心包与指针清单直接推到对象存储与自建节点，随后按桶内保留对象同步 R2 精确白名单、清掉三条线路的 CDN 缓存，再逐条核对清单版本；全程不需要本机参与，也不需要人工清缓存。
   核心发版清理节点时只删旧核心包，外壳安装包与固定别名由外壳发版维护；外壳镜像同步逐条验收四个别名可下载且校验和齐全。

本机单平台脚本只负责出包与验签，不再上传 release；正式发版只走这条工作流。

各平台缓存 pnpm store、npm 安装、内置 Node 运行时与 Cargo 产物，按目标平台分开留最近一版；外壳没改时第二次发版只需增量编译，macOS 预签内置原生二进制也并行执行。
