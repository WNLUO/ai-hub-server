'use strict';

// 2026-12-20：设备提示的桌面侧收口。适配器说「这台电脑上有一件事要用户点一下」，这里把它收成
// 一条 notice，同时供给本机控制面（桌面界面）与宿主网关（插件 → 手机）；动作的执行也只从这里转发。

/**
 * 设备提示服务（桌面 core）。
 *
 * 两处消费同一条数据：
 *  - 桌面界面：`GET /api/host-notice`、`POST /api/host-notice/action`；
 *  - 手机：插件经宿主网关的 `hostNotice.current` / `hostNotice.act` 取。
 *
 * 为什么不把文案写在这里：提示的内容完全取决于当前接的是哪家 Agent（Codex 桌面端在不在跑、
 * 连的哪个地址），那些事实只有适配器知道。这里只做三件事：拿当前 adapter、执行动作、
 * 执行完重新取一次。
 *
 * 动作 id 是适配器的语义；服务只校验「这条提示还在、动作确实是它给的」，不接受路径或命令。
 */

/** 带 code 的错误：网关与 HTTP 两条出口都会把 code / message 原样带出去。 */
function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function createHostNoticeService({ logger = console, defaultAdapter = null } = {}) {
  /** 当前这一代 Agent 适配器；不是厂商适配器（普通 ACP Agent）时保持 null。 */
  let adapter = null;

  /** 厂商适配器没登记时退回默认提示（例如「Agent 还没启动，点一下启动」）。 */
  function active() {
    if (adapter && typeof adapter.desktopNotice === 'function') return adapter;
    return typeof defaultAdapter === 'function' ? defaultAdapter() : defaultAdapter;
  }

  function warn(message) {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(`[host-notice] ${message}`);
    } catch {
      /* 记录失败不能反过来弄挂服务 */
    }
  }

  /** 换了 Agent / 重连之后指向新的适配器；传 null 表示当前没有可提示的适配器。 */
  function setAdapter(next) {
    adapter = next && typeof next.desktopNotice === 'function' ? next : null;
  }

  /** 当前提示；适配器自己判断不适用（没装 / 已连上 / standalone）时回 null。 */
  async function current() {
    const target = active();
    if (!target) return null;
    try {
      return await target.desktopNotice();
    } catch (error) {
      warn(`读取提示失败：${error && error.message ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * 执行提示上的动作。`noticeId` 用来挡住过期界面：用户盯着的那条提示如果已经换了，
   * 点下去就不该按旧语义执行。
   */
  async function act(noticeId, actionId) {
    const id = typeof actionId === 'string' ? actionId.trim() : '';
    if (!id) throw codedError('bad-request', 'actionId 必须是字符串');
    const target = active();
    if (!target || typeof target.runNoticeAction !== 'function') {
      throw codedError('host-unsupported', '这台电脑上的 Agent 不支持这种动作');
    }
    const notice = await current();
    if (!notice || (noticeId && noticeId !== notice.id)) {
      throw codedError('notice-stale', '这条提示已经过期，刷新之后再试');
    }
    await target.runNoticeAction(id);
    return current();
  }

  return { setAdapter, current, act };
}

module.exports = { createHostNoticeService };
