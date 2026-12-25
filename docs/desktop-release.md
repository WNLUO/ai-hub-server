<!-- 2026-12-25：外壳只装一次、永久常驻；后续发版只发完整核心包，静默换代。 -->
# 桌面端分发与更新

用户只装一次：从 0.1.16 起外壳不再自更新、不重启，只按数据目录指针启动核心子进程并照看它。之后每次发版走一条线：

- **完整核心包**：把 Node、core、前端 `dist` 和装好依赖的插件打成平台资源包，`core.json` 列出地址与 sha256。桌面端按渠道静默检查、下载校验、解压进版本目录并原子切指针，然后核心子进程退出、外壳按新指针拉起并刷新窗口。装包失败保持旧指针，不影响当前版本。

外壳安装包固定留在 `desktop-v0.1.16` 与 `desktop-latest`；后续发版用工作流的 `mode: core`，只上传新核心包和新 `core.json`，不碰外壳安装包与 `latest.json`。

## 出包

全平台（macOS Intel/Apple 芯片、Windows x64/arm64、Linux x64/arm64）走本仓的 GitHub Actions，手动触发，见 [桌面端 CI 发版](desktop-ci.md)。下面这条本机脚本是单平台出包与验签用的，结构没变。

```sh
TAURI_SIGNING_PRIVATE_KEY=~/.dsh-desktop/updater.key \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD= \
node scripts/release-desktop.mjs --github --platform
```

脚本做三件事：前端构建 → 把 Node 运行时、core、前端 `dist`、装好依赖的插件装进 `src-tauri/resources` → Tauri 打包。产物在 `release/`：dmg、`.app.tar.gz`、`.sig`、`latest.json`、核心包、校验和。

核心清单地址默认就是本仓固定 tag 的下载基址；要换地址时用 `DESKTOP_UPDATE_BASE_URL` 覆盖。`latest.json` 只留给 0.1.15 及更早版本最后一次升到 0.1.16 使用；新外壳不查它。

## 文件放在哪

一次发版产出的东西各去三处，版本号与内容必须是同一份：

1. **本机**：`release/` 里的 dmg / exe / AppImage（安装包）、`AI-HUB-Server-<版本>.app.tar.gz` 与 `.sig`（更新包）、`latest.json`（更新清单）、`checksums.txt`。
2. **本仓 Releases**（`WNLUO/ai-hub-server`，公开；可用 `DESKTOP_RELEASE_REPO` 覆盖）：两个 tag。
   - `desktop-v<版本>`：zip、tar.gz、sig、latest.json、checksums，留档，不再改动；
   - `desktop-latest`：保留 0.1.16 外壳安装包与 `latest.json` 不再覆盖；每次核心发版只更新 `core.json` 与各平台完整核心包。这是核心清单的固定地址。
3. **分发平台**：只放 zip 安装包，按应用记录 + 版本上传、渠道 `stable-arm64`、`is_latest`。

更新源就取固定 tag 的下载基址：

```
https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest
```

核心清单端点固定是本机服务，它按应用里的渠道设置去取 `desktop-latest` / `desktop-beta` 的 `core.json`；beta 与 stable 共用同一份外壳安装包，应用里切换渠道即可。**本仓必须是公开的**：源码、安装包与核心清单都在这里匿名获取。

## 分发平台

平台上已经建好一个应用分组「AI-HUB Server」（产品 slug `ai-hub-server`），下面三条平台记录，和 App 那边「一个应用分组、各平台各自一条记录」是同一个做法：

| 平台 | 包名 | 用途 |
| --- | --- | --- |
| macOS | `com.dsh.desktop` | 现在就能发 |
| Windows | `com.dsh.desktop.windows` | 记录已建，构建还没接 |
| Linux | `com.dsh.desktop.linux` | 记录已建，构建还没接 |

发版用的上传凭据与三个 App ID 放在 `~/.dsh/desktop/platform.env`（0600）：

```
DIST_BASE_URL=https://app.wnluo.com
DIST_API_TOKEN=...
DIST_APP_ID_MACOS=34
DIST_APP_ID_WINDOWS=35
DIST_APP_ID_LINUX=36
```

`--platform` 把 release 目录里的安装包直接传到对应平台记录（渠道 `stable-arm64` / `stable-x64`、`is_latest`）。平台服务器连不上 GitHub，所以这一步固定在出包这台机器上跑。只补传平台可以单独执行：

```sh
node scripts/sync-platform.mjs --dir release --dry-run
```

换一台机器发版时，把这四行配置补上即可；token 由平台后台「API Token」里新建（ci:write）。

## 签名与公证

- 外壳更新：0.1.16 之后不再签发外壳更新包，旧的签名私钥只用于把 0.1.15 及更早版本升到 0.1.16。
- 应用签名：脚本会自动从钥匙串挑一把 `Developer ID Application` 证书，也可以用 `APPLE_SIGNING_IDENTITY` 指定；Tauri 打包时直接签好（hardened runtime 已开）。
- 公证：设置 `APPLE_ID`、`APPLE_APP_PASSWORD`（应用专用密码）、`APPLE_TEAM_ID` 后工作流对最终 `.dmg` 跑 `notarytool submit --wait` 并 `stapler staple`；Tauri 生成的 `.app.tar.gz` 更新包保留原签名不动。
- 没有证书时仍能出包，但只能本机测试；测试机每启动一次系统都可能重新问权限。

## 更新端点的形状

`latest.json` 按 Tauri v2 的静态清单格式提供：

```json
{ "version": "0.1.1", "pub_date": "...", "platforms": { "darwin-aarch64": { "signature": "...", "url": "...tar.gz" } } }
```

核心包 `AI-HUB-Core-<插件版本>-<平台>.tar.gz` 含完整的 `resources/`（Node、core、dist、plugin），版本号沿用随包插件版本，与 0.5.222 及之前连续。固定 tag 下的 `core.json` 在平台项里列出地址与 sha256；清单先直连 GitHub、失败或超时再依次回退镜像。桌面端按渠道取清单，只有版本更高才下载，校验 sha256 后解到 `~/.dsh-desktop/versions` 下的版本目录，原子写 `current-resources.json`，再退出核心子进程让外壳按新指针拉起；界面检测到服务版本变化自动刷新，全程不重装、不重启外壳。

多线路（2026-12-23）：桌面外壳、核心服务与服务器安装脚本都读签名线路清单 `lines.json` 的 `artifacts.desktop.server`，按 GitHub 直连 → GitHub 代理 → 自建节点 / R2 逐条回退；`core.json` 与 `latest.json` 在每个自建基址上各有一份，下载地址指向同一基址，sha256 与 Tauri 签名不变。每次桌面发版在本仓挂完资产后，本机按 [发版后的同步](desktop-release-sync.md) 推镜像并同步分发平台；线路清单不变时不必重签重发 `lines.json`，只有线路地址、节点或签名变化时跑 `node mirror-node/tools/sign-lines.mjs` 与 `node mirror-node/tools/publish-lines.mjs`。启动器那边的清单不重写地址，侧车按同一份线路清单换基址下载，Ed25519 验签与 sha256 照旧。

旧版 0.1.15 及更早的外壳仍按 `latest.json` 升到 0.1.16 这一次，之后永久不再需要外壳更新。Windows 上核心服务不再弹出黑色控制台窗口，日志写到桌面数据目录的 `core.log`。
