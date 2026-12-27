'use strict';

// 2026-12-18：桌面端插件宿主。把移动端插件整包装进桌面 core（最小 Cordis 上下文 +
// webServer 适配），网络层（sidecar/隧道/总控）、控制面（/api/relay/*）与面板路由由插件
// 自己装配，桌面端不再只挑移动 API 和配对两个函数。默认关闭，DSH_DESKTOP_PLUGIN_HOST=1
// 才起；插件注册的非移动路由都交给它（含 /api/relay/* 与面板用的 /api/cloudflare/*），
// 移动 API 仍走现有分代适配层，避免改造期打断会话链路。
//
// 依赖只从装好的插件包里解析：cordis 与插件同包安装，桌面端不多带一份。
// 2026-12-23：宿主上下文补上目录浏览门面与工作区登记，让插件识别 browse 能力、不再落本地兜底。

const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function remoteIsLoopback(req) {
  const address = req.socket && req.socket.remoteAddress;
  return LOOPBACK.has(String(address || ''));
}

/** 插件路由自带的档位宿主必须执行：只放行声明 anonymous 的与真本机来的请求。 */
function allowed(route, req) {
  if (!route || route.auth === 'anonymous') return true;
  return remoteIsLoopback(req);
}

function createPluginHost({ packageDir, server, logger = console, services = {} } = {}) {
  const routes = new Map();
  const upgrades = new Map();
  let root = null;
  let runtime = null;
  const status = { state: 'idle', error: null, routes: 0, version: null };

  function register(route) {
    if (!route || typeof route.path !== 'string' || typeof route.handler !== 'function') {
      throw new Error('插件路由缺少 path 或 handler');
    }
    if (routes.has(route.path)) throw new Error(`路由重复: ${route.path}`);
    routes.set(route.path, route);
    status.routes = routes.size;
    return () => routes.delete(route.path);
  }

  function registerUpgrade(route) {
    if (!route || typeof route.path !== 'string' || typeof route.handler !== 'function') {
      throw new Error('插件升级路由缺少 path 或 handler');
    }
    if (upgrades.has(route.path)) throw new Error(`升级路由重复: ${route.path}`);
    upgrades.set(route.path, route);
    return () => upgrades.delete(route.path);
  }

  function port() {
    try {
      const address = server && typeof server.address === 'function' ? server.address() : null;
      if (address && typeof address === 'object' && address.port) return address.port;
    } catch { /* 没监听时按 0 报 */ }
    return 0;
  }

  /** 交给插件宿主的 webServer：路由只进本模块的两张表，由桌面 core 的 HTTP 进出。 */
  const webServer = {
    get port() { return port(); },
    host: '127.0.0.1',
    get server() { return server; },
    register,
    registerUpgrade,
  };

  async function start() {
    if (root) return status;
    const dir = typeof packageDir === 'function' ? packageDir() : packageDir;
    if (typeof dir !== 'string' || !dir) {
      status.state = 'failed';
      status.error = '没有可装载的插件包目录';
      return status;
    }
    status.state = 'loading';
    try {
      const resolveFrom = createRequire(path.join(dir, 'package.json'));
      const cordisUrl = pathToFileURL(resolveFrom.resolve('@deepseek-ai/cordis')).href;
      const { Context } = await import(cordisUrl);
      root = new Context();
      root.provide('webServer', webServer);
      if (services.typertGateway) root.provide('typertGateway', services.typertGateway);
      if (services.apiProxy) root.provide('apiProxy', services.apiProxy);
      if (services.directoryPicker) root.provide('directoryPicker', services.directoryPicker);
      if (services.workspaceRegistry) root.provide('workspaceRegistry', services.workspaceRegistry);
      const pluginUrl = pathToFileURL(path.join(dir, 'lib', 'index.js')).href;
      const plugin = await import(pluginUrl);
      await root.plugin(plugin);
      try { runtime = root.get('dshMobilePluginRuntime') || null; } catch { runtime = null; }
      status.state = 'ready';
      status.version = runtime && typeof runtime.status === 'function'
        ? String((runtime.status() || {}).version || '')
        : '';
      logger.log && logger.log(`插件宿主已装载${status.version ? ` ${status.version}` : ''}，路由 ${routes.size} 条`);
    } catch (error) {
      status.state = 'failed';
      status.error = error && error.message ? error.message : String(error);
      logger.error && logger.error(`插件宿主装载失败: ${status.error}`);
      await dispose();
    }
    return status;
  }

  async function dispose() {
    const current = root;
    root = null;
    runtime = null;
    routes.clear();
    upgrades.clear();
    status.routes = 0;
    if (!current) return;
    try {
      if (current.fiber && typeof current.fiber.dispose === 'function') await current.fiber.dispose();
    } catch (error) {
      logger.warn && logger.warn(`插件宿主卸载失败: ${error && error.message}`);
    }
  }

  /** 命中就自己处理并返回 true；没命中交回调用方。 */
  function handle(req, res) {
    const pathname = String((req.url || '').split('?')[0]);
    // 移动 API 仍归当前一代的适配层（它绑定着本代的配对状态与鉴权）；这里只接插件注册的
    // 其它路由——relay 控制面、面板用的 /api/cloudflare/*、以及 SDK 等。原先只放行
    // /api/relay/*，高级设置里的面板一调用别的 /api/* 就 404。
    if (pathname === '/api/mobile/v1' || pathname.startsWith('/api/mobile/v1/')) return false;
    const route = routes.get(pathname);
    if (!route) return false;
    if (!allowed(route, req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('forbidden');
      return true;
    }
    try {
      route.handler(req, res);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String(error && error.message ? error.message : error));
    }
    return true;
  }

  function upgrade(pathname, req, socket, head) {
    const route = upgrades.get(pathname);
    if (!route) return false;
    if (!allowed(route, req)) {
      try { socket.destroy(); } catch { /* 已断开 */ }
      return true;
    }
    try {
      route.handler(req, socket, head);
    } catch { try { socket.destroy(); } catch { /* 已断开 */ } }
    return true;
  }

  // 只给桌面核心内部装配手机侧插件更新门面用；不进手机能力面。
  return { start, dispose, handle, upgrade, status: () => ({ ...status }), getRuntime: () => runtime };
}

module.exports = { createPluginHost };
