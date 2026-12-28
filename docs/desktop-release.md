<!-- 2026-12-27：每核心版本一条 release；固定渠道 tag 只放指针清单与外壳安装包。 -->
# 桌面端分发与更新

用户只装一次：从 0.1.16 起外壳不再自更新、不重启，只按数据目录指针启动核心子进程并照看它。之后每次发版走一条线：

- **完整核心包**：把 Node、core、前端 `dist` 和装好依赖的插件打成平台资源包，`core.json` 列出地址与 sha256。桌面端按渠道静默检查、下载校验、解压进版本目录并原子切指针，然后核心子进程退出、外壳按新指针拉起并刷新窗口。装包失败保持旧指针，不影响当前版本。

外壳安装包固定留在 `desktop-v0.1.16` 与 `desktop-latest`；后续发版用工作流的 `mode: core`，新建一条核心版本 release 并更新固定 tag 的 `core.json` 指针，不碰外壳安装包与 `latest.json`。

## 出包

全平台（macOS Intel/Apple 芯片、Windows x64/arm64、Linux x64/arm64）走公开仓 `WNLUO/ai-hub-server` 的 GitHub Actions，手动触发，见 [桌面端 CI 发版](desktop-ci.md)。下面这条本机脚本是单平台出包与验签用的，**只产出文件，不再上传 release**。

```sh
TAURI_SIGNING_PRIVATE_KEY=~/.dsh-desktop/updater.key \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD= \
node scripts/release-desktop.mjs
```

脚本做三件事：前端构建 → 把 Node 运行时、core、前端 `dist`、装好依赖的插件装进 `src-tauri/resources` → Tauri 打包。产物在 `release/`：dmg、`.app.tar.gz`、`.sig`、`latest.json`、核心包、校验和。

`latest.json` 的地址默认取公开仓固定入口，`core.json` 默认指向 `desktop-core-v<核心版本>`；要换地址时用 `DESKTOP_UPDATE_BASE_URL` / `DESKTOP_CORE_BASE_URL` 覆盖。`latest.json` 只留给 0.1.15 及更早版本最后一次升到 0.1.16 使用；新外壳不查它。

## 文件放在哪

一次发版产出的东西分三处，版本号与内容必须是同一份：

1. **核心版本 release**（`desktop-core-v<核心版本>`；核心版本就是随包插件版本）：
   - 六平台完整核心包 `AI-HUB-Core-<核心版本>-<平台>.tar.gz`；
   - `core.json`：下载地址指向本条 release，外壳版本写在 `desktopVersion` 里；
   - `checksums.txt`。发布后不再改动；同一版本再发只沿用已有 release 里的包与清单（本次构建字节不同会告警并换回已留档的包），要换内容必须抬核心版本。
2. **渠道入口**（`desktop-latest` 稳定 / `desktop-beta` 测试）：
   - `desktop-latest` 保留 0.1.16 外壳安装包与 `latest.json`，不再覆盖；
   - 两个渠道 tag 每次核心发版都只更新 `core.json` 指针，地址指向核心版本 release；旧核心包不再堆在这里。这是客户端唯一认的固定地址。
3. **外壳版本存档**（`desktop-v<外壳版本>`）：`mode=shell` 时才生成，zip、tar.gz、sig、latest.json、checksums 留档，不再改动。

更新源仍取固定 tag 的下载基址：

```
https://github.com/WNLUO/ai-hub-server/releases/download/desktop-latest
```

核心清单端点固定是本机服务，它按应用里的渠道设置去取 `desktop-latest` / `desktop-beta` 的 `core.json`；这份清单只是指针，真正的包在各核心版本 release 里。beta 与 stable 共用同一份外壳安装包，应用里切换渠道即可。**发布仓必须是公开的**：源码、安装包与核心清单都在这里匿名获取。

## 回滚

把旧版本的 `core.json` 重新上传到对应渠道 tag 即可切回；核心版本 release 不删不改，下载地址一直有效。镜像线路要再跑一次同步（或重跑发版工作流里的镜像步骤），否则走镜像的客户端还会看到新版。

## 签名与公证

- 外壳更新：0.1.16 之后不再签发外壳更新包，旧的签名私钥只用于把 0.1.15 及更早版本升到 0.1.16。
- 应用签名：脚本会自动从钥匙串挑一把 `Developer ID Application` 证书，也可以用 `APPLE_SIGNING_IDENTITY` 指定；Tauri 打包时直接签好（hardened runtime 已开）。
- 公证：设置 `APPLE_ID`、`APPLE_APP_PASSWORD`（应用专用密码）、`APPLE_TEAM_ID` 后工作流对最终 `.dmg` 跑 `notarytool submit --wait` 并 `stapler staple`；Tauri 生成的 `.app.tar.gz` 更新包保留原签名不动。
- 没有证书时仍能出包，但只能本机测试；测试机每启动一次系统都可能重新问权限。

## 更新端点的形状

`latest.json` 按 Tauri v2 的静态清单格式提供，只给 0.1.15 及更早的外壳最后一次升级用：

```json
{ "version": "0.1.1", "pub_date": "...", "platforms": { "darwin-aarch64": { "signature": "...", "url": "...tar.gz" } } }
```

核心包 `AI-HUB-Core-<插件版本>-<平台>.tar.gz` 含完整的 `resources/`（Node、core、dist、plugin），版本号沿用随包插件版本，与 0.5.222 及之前连续。核心版本 release 里的 `core.json` 在平台项里列出地址与 sha256；固定 tag 下那份只有指针。客户端先直连 GitHub、失败或超时再依次回退镜像，只有版本更高才下载，校验 sha256 后解到 `~/.dsh-desktop/versions` 下的版本目录，原子写 `current-resources.json`，再退出核心子进程让外壳按新指针拉起；界面检测到服务版本变化自动刷新，全程不重装、不重启外壳。

多线路（2026-12-25）：桌面外壳、核心服务与服务器安装脚本都读签名线路清单 `lines.json` 的 `artifacts.desktop.server`，按 GitHub 直连 → GitHub 代理 → 自建节点 / R2 逐条回退；`core.json` 与 `latest.json` 在每个自建基址上各有一份，下载地址指向同一基址，sha256 与 Tauri 签名不变。发版工作流在挂完 GitHub 资产后，直接把本次产物推到 R2 与各自建节点并核对版本，**不再需要本机下载再上传**；`mode=core` 只推新核心包与指针 `core.json`，不动外壳安装包与 `latest.json`。CDN 缓存规则是一年，所以推送完成后会自动按桶内保留对象同步 R2 精确白名单、清掉三条线路的缓存再复核，避免同名文件或清单继续回旧内容（2026-12-28 补）。这几步和推送共用同一个 `CLOUDFLARE_API_TOKEN`，不再需要单独的 wrangler OAuth 登录配置。线路清单不变时不必重签重发 `lines.json`，只有线路地址、节点或签名变化时跑 `node mirror-node/tools/sign-lines.mjs` 与 `node mirror-node/tools/publish-lines.mjs`。启动器那边的清单不重写地址，侧车按同一份线路清单换基址下载，Ed25519 验签与 sha256 照旧。

外壳固定别名与校验和（2026-12-29 补）：官网与 `install.sh` 用的四个无版本别名（`AI-HUB-Server-{windows-x86_64.exe,darwin-aarch64.dmg,darwin-x86_64.dmg,linux-x86_64.AppImage}`）随外壳发版覆盖到 GitHub、R2、us-1、jp-1，并把别名与版本化安装包的 sha256 一并写进渠道 tag 与镜像的 `checksums.txt`；沿用已有核心 release 时不得整份覆盖该文件。镜像同步逐条验收四个别名可取且校验和齐全，核心发版只清旧核心包、不删外壳包。本机补推工具 `mirror-node/tools/push-desktop.mjs` 同样带别名与验收。

旧版 0.1.15 及更早的外壳仍按 `latest.json` 升到 0.1.16 这一次，之后永久不再需要外壳更新。Windows 上核心服务不再弹出黑色控制台窗口，日志写到桌面数据目录的 `core.log`。
