<!-- 2026-12-24：CI 挂完资产之后的本机同步 SOP，以及实际踩过的坑。 -->
# 桌面端发版后的同步

公开仓的 Desktop release 工作流只负责六平台出包、挂 `desktop-latest` / `desktop-v<版本>`，并把固定 tag 里的旧版本资产清掉，只留当前一版。
真正让用户拿到新版还要在本机做完下面两件事，少一件就会出现「GitHub 有新包、下载入口还是旧版」：

```sh
node mirror-node/tools/push-desktop.mjs --apply --verify
node scripts/sync-platform.mjs --dir <安装包目录> --version <版本>
node scripts/check-release-sync.mjs
```

镜像推送与平台同步互相独立，可以同时跑；核对放在两者之后。镜像推送按每条线路记下的产物大小跳过未变文件，`latest.json`、`core.json`、`checksums.txt` 与启动器清单仍每次强制重传；状态存在各线路缓存目录的 `pushed.json`，清掉缓存会全量重推一次。

`<安装包目录>` 放该版本的八个安装包（`zip` / `exe` / `AppImage` / `deb`），可从 `desktop-v<版本>` 下载；
`check-release-sync.mjs` 只读核对 GitHub 更新源、各条自建/R2 线路的 `latest.json`、以及分发平台
macOS / Windows / Linux 两条渠道是否都到了同一版，不一致会列出缺口并以非零退出。

## 同步时遇到过的两个问题

**镜像清单缓存按大小命中**：`push-desktop.mjs` 原先只按文件大小判断缓存是否要重下。
0.1.8 与 0.1.9 的 `latest.json`（3922 字节）、`core.json`（1631 字节）恰好等长，
于是旧清单被当成最新推到了各线路。清单文件现在每次强制重下，大安装包仍按大小复用缓存。

**分发平台大包直传 CDN 超时**：60MB 以上的包经 `app.wnluo.com` 的 CDN 上传时，
Node fetch 报 `ERR_HTTP2_STREAM_ERROR: NGHTTP2_ENHANCE_YOUR_CALM`，
HTTP/1.1 报 `524 Origin Time-out`。改走源站直连即稳定：

```sh
ssh -N -L 18080:127.0.0.1:8080 SHIYAN
DIST_BASE_URL=http://127.0.0.1:18080 node scripts/sync-platform.mjs --dir <安装包目录> --version <版本>
```

隧道只在本机开，令牌仍从 `~/.dsh/desktop/platform.env` 读；传完关掉隧道即可。

**R2 首次上传报 401**：`wrangler` 的 OAuth token 过期时首个 `r2 object put` 会返回
`401: Unauthorized / Authentication error`，随后本地配置已自动刷新。`push-desktop.mjs`
现在遇到这类 401 会刷新一次再重传同一文件；若仍失败，跑一次 `npx wrangler whoami`
后重跑同步命令即可。
