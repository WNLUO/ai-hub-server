// 2026-12-13：桌面端网页版入口门面——给出本机 web 真正监听的地址与端口，并给移动路由
// 一个会回包的处理函数，替掉 dsh-generation 里那个永不回包的空函数。AI-HUB Server 没有 DSH
// 网页版的一次性登录令牌，令牌位如实回 null、available 回 false，不编地址也不造凭据。
'use strict';

function realPort(raw) {
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/**
 * port 优先用调用方给的当前值，其次是 DSH_DESKTOP_PORT，最后才是 server.js 的默认值 37811。
 * 这是本机地址，不是给手机直连的公网地址：环回端口只能在电脑上打开。
 */
function createHostWebService({ port, host, lanPort } = {}) {
  const listeningPort = realPort(port) ?? realPort(process.env.DSH_DESKTOP_PORT) ?? 37811;
  const listeningHost = typeof host === 'string' && host.trim() ? host.trim() : '127.0.0.1';
  const origin = `http://${listeningHost}:${listeningPort}`;
  const localLanPort = realPort(lanPort) ?? realPort(process.env.DSH_DESKTOP_LAN_PORT);

  function info() {
    return {
      ok: true,
      available: false,
      reason: 'no-launch-token',
      port: listeningPort,
      host: listeningHost,
      origin,
      launchToken: null,
      pluginPages: false,
      ...(localLanPort === null ? {} : { lanPort: localLanPort }),
    };
  }

  /** GET /api/mobile/v1/host-web 的处理函数，签名对齐插件路由表 (ctx, req, res)。 */
  function handle(_ctx, _req, res) {
    const body = JSON.stringify(info());
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body, 'utf8'),
    });
    res.end(body);
  }

  return { info, status: info, handle, port: () => listeningPort };
}

module.exports = { createHostWebService };
