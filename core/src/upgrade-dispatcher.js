// 移动端升级路由分发：把插件注册的 generationUpgrades 接到 http server 的 upgrade 事件。
// 2026-12-26：处理器写出 101 后抛错不再补 500，避免污染已升级的连接。
'use strict';

const REASONS = {
  404: 'Not Found',
  500: 'Internal Server Error',
  501: 'Not Implemented',
};

function writeRaw(socket, status, body) {
  if (!socket || typeof socket.write !== 'function' || socket.destroyed) return false;
  const text = String(body == null ? '' : body);
  const header = `HTTP/1.1 ${status} ${REASONS[status] || 'Error'}\r\n`
    + 'Content-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(text, 'utf8')}\r\n`
    + 'Connection: close\r\n\r\n';
  socket.write(Buffer.concat([Buffer.from(header, 'utf8'), Buffer.from(text, 'utf8')]));
  return true;
}

function closeWith(socket, status, body) {
  if (writeRaw(socket, status, body) && typeof socket.destroy === 'function') socket.destroy();
}

function createUpgradeDispatcher({ routes, logger, contextProvider } = {}) {
  async function handleUpgrade(req, socket, head) {
    let pathname = '';
    let replied = false;
    let bytesAtStart = 0;
    try { bytesAtStart = Number(socket && socket.bytesWritten) || 0; } catch { /* 取不到就按 0 算 */ }
    const reply = (status, body) => {
      if (replied) return;
      replied = true;
      closeWith(socket, status, body);
    };

    try {
      pathname = new URL(String((req && req.url) || ''), 'http://127.0.0.1').pathname;
      const entry = routes && typeof routes.get === 'function' ? routes.get(pathname) : null;
      if (!entry) {
        reply(404, `未找到升级路由：${pathname}\n`);
        return;
      }
      const handler = entry.route && entry.route.handler;
      if (typeof handler !== 'function') {
        reply(501, `升级路由没有可用处理器：${pathname}\n`);
        return;
      }
      // ctx 在升级发生的那一刻才取：注册期拿到的宿主可能已经被换代替掉。
      const ctx = typeof contextProvider === 'function' ? contextProvider() : undefined;
      await handler(req, socket, head, ctx);
    } catch (error) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`升级处理器异常 ${pathname}: ${error && error.message ? error.message : String(error)}`);
      }
      // handler 已经把 101 或隧道数据写进 socket 后（异步升级已经完成），再回 500 会污染
      // 已升级的连接。只要它写过字节就把连接交给它/ socket 自己收尾，不再补 HTTP 响应。
      let wrote = true;
      try { wrote = (Number(socket && socket.bytesWritten) || 0) > bytesAtStart; } catch { /* 取不到就保守不回 */ }
      if (!replied && !(socket && socket.destroyed) && !wrote) {
        reply(500, `升级处理器执行失败：${pathname}\n`);
      }
    }
  }

  return { handleUpgrade };
}

function notImplementedHandler(kind) {
  const label = kind ? String(kind) : '该能力';
  return (req, socket) => {
    closeWith(socket, 501, `${label}尚未接入升级处理：当前桌面版本没有实现这条长连接能力。\n`);
  };
}

module.exports = { createUpgradeDispatcher, notImplementedHandler };
