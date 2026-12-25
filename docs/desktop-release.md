<!-- 2026-12-24：桌面端分发与更新说明。外壳自更新与内置服务更新是两条线，别混。 -->
# 桌面端分发与更新

两条更新线，分开做：

- **桌面核心服务（移动端插件）**：随桌面端安装包带一份出厂版；桌面端从自己的桌面发布源（与外壳同一个发布仓、同一个渠道 tag 下的 `core.json` 与按平台打好的核心包）检查、下载、换代，**不重启外壳**，不走 npm。默认开，每 6 小时一次；装包失败保留旧版本。
- **桌面外壳**：Tauri 自更新，签名清单走 updater 端点。外壳更新必须替换二进制，Tauri 安装后重启一次窗口；所以外壳要尽量薄，逻辑都在服务里。

## 出包

全平台（macOS Intel/Apple 芯片、Windows x64/arm64、Linux x64/arm64）走发布仓的 GitHub Actions，手动触发，见 [桌面端 CI 发版](desktop-ci.md)。下面这条本机脚本是单平台出包与验签用的，结构没变。

```sh
TAURI_SIGNING_PRIVATE_KEY=~/.dsh-desktop/updater.key \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD= \
node scripts/release-desktop.mjs --github --platform
```

脚本做三件事：前端构建 → 把 Node 运行时、core、装好依赖的插件装进 `src-tauri/resources` → Tauri 打包并生成更新签名。产物在 `release/`：zip、`.app.tar.gz`、`.sig`、`latest.json`、校验和。

更新地址默认就是发布仓 `desktop-latest` 那个 tag 的下载基址；要换地址时用 `DESKTOP_UPDATE_BASE_URL` 覆盖。脚本把它写进 `latest.json`，也在构建时覆盖 updater 的端点 —— 仓库里的 `tauri.conf.json` 不带任何占位地址，构建出来的包一定指向本次真实地址。上传时确保 `.app.tar.gz` 与 `.sig` 同目录。

## 文件放在哪

一次发版产出的东西各去三处，版本号与内容必须是同一份：

1. **本机**：`release/` 里的 zip（安装包）、`AI-HUB-Server-<版本>.app.tar.gz` 与 `.sig`（更新包）、`latest.json`（更新清单）、`checksums.txt`。
2. **GitHub 发布仓**（`WNLUO/ai-hub-server-releases`，公开；可用 `DESKTOP_RELEASE_REPO` 覆盖）：两个 tag。
   - `desktop-v<版本>`：zip、tar.gz、sig、latest.json、checksums，留档，不再改动；
   - `desktop-latest`：只留当前一版的更新包、签名、清单、核心包与安装包，每次发版覆盖并清掉旧资产 —— 这是 updater 的固定地址，永远指向最新一版。
3. **分发平台**：只放 zip 安装包，按应用记录 + 版本上传、渠道 `stable-arm64`、`is_latest`。

更新源就取固定 tag 的下载基址：

```
https://github.com/WNLUO/ai-hub-server-releases/releases/download/desktop-latest
```

update 端点固定是本机服务，它按应用里的渠道设置去取上面两个 tag 里的 `latest.json`；清单里的 `url` 指向同一个 tag 下的 tar.gz。beta 与 stable 共用同一份安装包，应用里切换渠道即可。**发布仓必须是公开的**：安装包与更新清单都在这里匿名下载，源码仓通过 [README](../README.md) 指向它。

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

- 外壳更新：`tauri signer generate` 生成的私钥（默认 `~/.dsh-desktop/updater.key`）与 `tauri.conf.json` 里的公钥配对；私钥不进仓库，丢了就再也发不出能被识别的更新。
- 应用签名：脚本会自动从钥匙串挑一把 `Developer ID Application` 证书，也可以用 `APPLE_SIGNING_IDENTITY` 指定；Tauri 打包时直接签好（hardened runtime 已开）。
- 公证：设置 `APPLE_ID`、`APPLE_APP_PASSWORD`（应用专用密码）、`APPLE_TEAM_ID` 后脚本会跑 `notarytool submit --wait` 并 `stapler staple`。公证会改动 `.app`，所以更新包在公证之后重新打包并用私钥重签，保证清单签名和实际二进制一致。
- 没有证书时仍能出包，但只能本机测试；测试机每启动一次系统都可能重新问权限。

## 更新端点的形状

`latest.json` 按 Tauri v2 的静态清单格式提供：

```json
{ "version": "0.1.1", "pub_date": "...", "platforms": { "darwin-aarch64": { "signature": "...", "url": "...tar.gz" } } }
```

核心服务不再从 npm 查版本或执行 npm 装包。每次桌面端发布时，发布流程把随包插件按平台打成 `AI-HUB-Core-<插件版本>-<平台>.tar.gz`；同一个固定 tag 下的 `core.json` 在平台项里列出地址与 sha256（旧格式仍然兼容），清单先直连 GitHub、失败或超时再依次回退镜像。桌面端按渠道取这份清单，按版本大小比较：只有清单里更高的版本才会下载，按源顺序逐条尝试并校验对应 sha256，解到版本目录并原子换指针。清单项带 `sources` 时按「GitHub 直连 → GitHub 镜像 → npm 官方源 → npm 镜像」回退，每条源的首个候选 60 秒、镜像 5 分钟，单条源格式不对只丢掉它，不连累其它源；npm 平台包解包后多一层 `package/`，客户端一并兼容。装好的核心落在桌面数据目录 `~/.dsh-desktop/packages`，不放进 `.app`，应用升级不会连带清掉；启动时外壳和核心适配层用同一套择新规则（装过的新版优先，应用整体升级后随包那份更新则用随包的），所以在线更新的版本跨重启仍然有效。旧版桌面从 npm 装过的指针不再参与启动择新。

npm 备源 `dsh-mobile-core-<平台>` 与清单元数据 `dsh-mobile-core-manifest` 由 `DESKTOP_CORE_NPM_READY=1` 控制，只有打开时出包才额外打 npm 平台包并把第二条源写进 `core.json`。这些平台包走账号令牌发布，2026-12-20 账号因 FRP 平台包被判恶意而只读冻结期间不要开，清单里就不会出现还不存在的包地址，GitHub 主源与镜像照常工作（主插件走 OIDC 可信发布，不受这条冻结影响）；账号恢复后带这个开关发一次桌面端，再跑 `node tools/publish-core-npm.mjs --dir <产物目录> --manifest <core.json>`，把各平台核心包和清单一起发上 npm。客户端查找清单时先 GitHub 后 npm，任一可用就能更新，不必改客户端。

多线路（2026-12-23）：桌面外壳、核心服务与服务器安装脚本都读签名线路清单 `lines.json` 的 `artifacts.desktop.server`，按 GitHub 直连 → GitHub 代理 → 自建节点 / R2 逐条回退；`core.json` 与 `latest.json` 在每个自建基址上各有一份，下载地址指向同一基址，sha256 与 Tauri 签名不变。每次桌面发版在公开仓挂完资产后，本机按 [发版后的同步](desktop-release-sync.md) 推镜像并同步分发平台；线路清单不变时不必重签重发 `lines.json`，只有线路地址、节点或签名变化时跑 `node mirror-node/tools/sign-lines.mjs` 与 `node mirror-node/tools/publish-lines.mjs`。启动器那边的清单不重写地址，侧车按同一份线路清单换基址下载，Ed25519 验签与 sha256 照旧。

外壳更新查到新版本后先弹窗说明需要重启，用户点「立即更新」才下载安装；装完再让用户点「立即重启」，不会在用户没同意时重启。外壳更新清单与更新包下载同样支持 GitHub 镜像回退。Windows 上核心服务不再弹出黑色控制台窗口，日志写到桌面数据目录的 `core.log`。
