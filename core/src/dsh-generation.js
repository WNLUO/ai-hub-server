'use strict';

// 厂商插入回执逾期时，清单和实时摘要都标出仍待确认的本地轮次。
// 项目暂不可读时标出本地快照；档案写回执只归实际应答的 Agent。
// 已被厂商接收的投递即使观察超时也保留运行事实，迟到的原轮生命周期再写结局。
// 会话流重订时补发本代 ACP 已给出的 jobs 整帧，显式的空清单也可收掉旧任务。
// 桌面投递回查锚定本代日志水位，只有原会话的完整持久历史能证明缺失。
// 内存会话与磁盘会话使用相同的排他历史游标。
// 2026-12-29：停止在分派前比对原轮，厂商只确认本轮已结束时保留未知原因。
// 2026-12-29：工作区对齐只采本次会话回包所带的完整项目，缺项时保留登记与待补删记录。
// 2026-12-29：会话清单只在 ACP 全部页读取成功后生效，暂不可读保留手机清单和原生归档集合。
// 2026-12-27：手机状态依赖表补当前 Agent 身份（来自桌面 core，供模型菜单隐藏非 DSH 的团队开关）。
// 2026-12-12：桌面端的第一代 DSH 后端适配。业务代码来自装好的移动端插件包，
// 适配本身住在桌面端；这一层负责把插件的路由注册到稳定路由表，并造出它认识
// 的宿主上下文。会话能力落到 ACP 上；移动接口按插件包里的设备凭据校验，
// 未配对请求一律 401。
// 2026-12-13：宿主更新折成 App 认识的事件形状：图片引用、流式增量、工具卡、
// 交付卡，以及跨重启不撞号的 seq。
// 2026-12-13：会话侧补齐 fork / search / selectModel / projections，让移动端
// 那几个原本落到 host-unavailable 的动词在桌面宿主打出真实结果。
// 2026-12-13：宿主上下文补齐工作区按 id 查与目录只读浏览门面；插件索要但桌面端
// 根本没有的宿主服务（schedule / agentTeams / textToSpeech 等）保持结构化拒绝。
// 2026-12-13：把会话镜像的实时事件接成插件 apiProxy.events.mux/host 的异步帧序列，
// 逐字增量与审批卡边收边推；v2 没有 App 帧的透传类型明确丢弃，只折压缩事件。
// 2026-12-13：接入本机定时任务与网页版入口服务，换代只复用同一实例。
// 2026-12-13：定时任务补最小本地执行器——随当前代把 ACP 会话能力注入已有 schedule 实例，
// 换代只刷新依赖不重建；没有客户端就停住，dispose 时一并摘掉定时器。
// 2026-12-23：手机「添加工作区」不再限已登记根，目录浏览与建子目录接到 bridge。
// 2026-12-23：bridge 覆盖 workspace.list 时先同步 ACP 项目根；apiProxy 挂进宿主服务表供插件宿主装配。
// 2026-12-26：会话历史按需向 ACP 回放（外部已有会话不再空白）；v1 整消息与 state_update
// 也进镜像；外部会话摘要带更新时间/预览/运行状态；seq 水位落盘、历史默认不截断。
// 2026-12-27：手机归档要落到 Codex 自己那份（thread/archive），清单也带回归档线程与归档集合；
// 轮次收尾折成插件认的 completed / aborted / max-tokens，修「回复完了还显示正在处理」。
// 2026-12-26：v2 回放/转录的用户消息回声认领回 App 那条（不重复）；ACP 退出给运行中
// 轮次补 error 收尾并放行排队发送。
// 2026-12-27：会话代理把 agent-not-connected 翻成给用户看的中文；手机不再显示 ACP 内部报错。
// 2026-12-27：工作区清单改成与 Codex 项目双向对齐（增/改名/删/排序），bridge 写操作支持异步。

const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { createHistoryStore } = require('./history-store.js');
const { createWorkspaceRegistry } = require('./desktop-workspace-registry.js');
const { createProjectSync } = require('./desktop-project-sync.js');
const { projectsFromSessionPage } = require('./desktop-project-list.js');
const { createModelCatalog } = require('./desktop-model-catalog.js');
const {
  createDesktopImageStore,
  normalizeImageBlocks,
  ALLOWED_MEDIA_TYPES,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
} = require('./desktop-image-store.js');
const { createPluginInventory, createGatewayShim } = require('./desktop-plugin-inventory.js');
const { createHostCapabilities } = require('./host-capabilities.js');
const { createSpeechToText } = require('./speech-to-text.js');
const { createDesktopScheduleService } = require('./host-services/desktop-schedule-service.js');
const { createHostWebService } = require('./host-services/host-web-service.js');
const { normalizeV2Update, resetV2EventState, disposeV2EventState } = require('./acp-v2-events.js');

/**
 * 把当前代的会话能力交给跨代复用的 schedule 实例。只在 mirror/acp 都在时装定时器；
 * 缺客户端时先停住，不报错。prompt 走 mirror，让定时投递在同一份会话历史里留痕。
 */
function startScheduleExecutor(schedule, { acp, mirror, registry } = {}) {
  if (!schedule || typeof schedule.start !== 'function') return false;
  if (!acp || !mirror) {
    if (typeof schedule.stop === 'function') schedule.stop();
    return false;
  }
  return schedule.start({
    prompt: (sessionId, text) => mirror.prompt({ sessionId, content: [{ type: 'text', text }] }),
    newSession: typeof acp.newSession === 'function' ? (spec) => acp.newSession(spec) : null,
    roots: typeof registry?.roots === 'function' ? () => registry.roots() : null,
  });
}

function stopScheduleExecutor(schedule) {
  if (schedule && typeof schedule.stop === 'function') schedule.stop();
}

const ok = (value) => ({ result: { ok: true, value } });
const fail = (code, message) => ({ result: { ok: false, error: { code, message } } });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** ACP session/list 可以带 nextCursor；单页失败或缺少会话身份时，整份都不能用来判断谁已删除。 */
async function readAcpSessionList(acp, options = {}) {
  const sessions = [];
  const cursors = new Set();
  const ids = new Set();
  let cursor;
  for (;;) {
    if (acp.connected === false) throw new Error('助手未连接');
    const page = await acp.listSessions(cursor ? { ...options, cursor } : options);
    if (acp.connected === false || !Array.isArray(page?.sessions)
      || page.stale === true || page.partial === true || page.complete === false) {
      throw new Error('会话清单不完整');
    }
    for (const row of page.sessions) {
      if (typeof row?.sessionId !== 'string' || !row.sessionId.trim() || ids.has(row.sessionId)) throw new Error('会话清单身份无效');
      ids.add(row.sessionId);
      sessions.push(row);
    }
    cursor = page.nextCursor;
    if (cursor == null || cursor === '') {
      if (page.hasMore === true) throw new Error('会话清单缺少下一页');
      return { sessions, projects: projectsFromSessionPage(page, cursors.size > 0) };
    }
    if (typeof cursor !== 'string' || cursors.has(cursor)) throw new Error('会话清单游标无效');
    cursors.add(cursor);
  }
}

/** callSessions 把业务参数放在 payload 里，外面那层只是 rpcId / method。 */
function payloadOf(args) {
  let value = args;
  if (value && value.payload && typeof value.payload === 'object') value = value.payload;
  // host-bridge 的 wire 参数包一层 request；嵌套进 payload 时也照样拆开。
  if (value && value.request && typeof value.request === 'object' && !Array.isArray(value.request)) value = value.request;
  if (value && typeof value === 'object' && value.rpcId === undefined) return value;
  return {};
}

/**
 * App 的答案形状（selected + custom）折成适配器要的扁平值：自定义文本优先，其次单选，
 * 最后多选数组。表单里的布尔/数字由适配器自己按字段类型转换。
 */
function interactionValues(answers) {
  const values = {};
  for (const answer of Array.isArray(answers) ? answers : []) {
    if (!answer || typeof answer.id !== 'string') continue;
    const custom = typeof answer.custom === 'string' ? answer.custom : '';
    const selected = Array.isArray(answer.selected) ? answer.selected.filter((item) => typeof item === 'string') : [];
    if (custom) values[answer.id] = custom;
    else if (selected.length === 1) values[answer.id] = selected[0];
    else if (selected.length > 1) values[answer.id] = selected;
    else values[answer.id] = '';
  }
  return values;
}

const SEARCH_QUERY_MAX_CODE_UNITS = 500;
const SEARCH_RESULT_LIMIT = 20;
const SEARCH_SNIPPET_MAX_CODE_POINTS = 240;

/**
 * ACP v2 透传但在主会话流里没有 App 帧的类型：明确丢弃，不 note、不广播。
 * 计划走投影的 todos（见 /session/projections），子 Agent 走 parentSessionId 的独立子会话流，
 * 模型菜单走 /session/models，其余的 reduceFrame（app/src/hooks/streamFrame.ts）根本没有 case。
 */
const DROP_V2_UPDATE_TYPES = new Set([
  'plan_update', 'plan_removed', 'subagent_update', 'notice',
  'config_option_update', 'session_message', 'session_message_chunk', 'replay_complete',
  'terminal_update', 'terminal_output_chunk',
]);

/** 与移动端同口径：去 NUL、去首尾空白，按码元截到 500 且不劈开代理对。 */
function sanitizeSearchQuery(value) {
  const cleaned = String(value == null ? '' : value).replace(/\0/g, '').trim();
  if (cleaned.length <= SEARCH_QUERY_MAX_CODE_UNITS) return cleaned;
  let end = SEARCH_QUERY_MAX_CODE_UNITS;
  const last = cleaned.charCodeAt(end - 1);
  const next = cleaned.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  return cleaned.slice(0, end);
}

/** 码元下标 → 码点下标，避免截取窗口从代理对中间切开。 */
function codePointIndexAt(text, unitIndex) {
  let index = 0;
  for (let i = 0; i < unitIndex && i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    index += 1;
  }
  return index;
}

/**
 * ACP 的 stopReason 折成移动端事件契约中的结局，另保留厂商未说明原因的结束事件。
 *
 * 插件与 App 只认 `completed` / `aborted` / `error` / `max-tokens`（见
 * dsh-mobile-plugin/lib/mobile/turn-lifecycle.js 的名单）。把 ACP 原词 `end_turn` /
 * `cancelled` 原样发出去，那一轮在手机侧就永远停在「运行中」：对话页一直是「正在处理」，
 * 侧栏也一直是「正在进行」（2026-12-27 用户反馈）。
 */
function turnReasonKind(value) {
  const raw = typeof value === 'string' ? value.toLowerCase().replace(/_/g, '-') : '';
  if (raw === 'unconfirmed') return 'unconfirmed';
  if (!raw) return 'completed';
  if (raw === 'max-tokens' || raw === 'max-token' || raw === 'max-output-tokens') return 'max-tokens';
  if (raw === 'cancel' || raw === 'cancelled' || raw === 'canceled' || raw === 'abort' || raw === 'aborted' || raw === 'interrupted') return 'aborted';
  if (raw === 'error' || raw === 'failed' || raw === 'failure' || raw === 'refusal') return 'error';
  return 'completed';
}

/** 一条事件里最后可见的文本；会话列表的预览与重启恢复共用同一口径。 */
function textOfEvent(event) {
  if (!event || typeof event !== 'object' || !event.data) return '';
  if (event.type === 'assistant/chunk') {
    const chunk = event.data.chunk;
    return chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string' ? chunk.text : '';
  }
  const message = event.type === 'user/message' ? event.data : event.data.message;
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/** ACP 摘要里的时间有的给毫秒数、有的给 ISO 字符串；只接受能解析的正值。 */
function timestampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // 秒级 epoch 也认（个别适配器直接透传厂商的秒级时间戳）；毫秒值原样返回。
    return value < 1e12 ? Math.round(value * 1000) : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

/** 更新里的 content 可能是数组、单个块，或直接在 update 上放 text。 */
function contentBlocksOf(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return [value];
  return [];
}

function contentTextOf(value) {
  return contentBlocksOf(value)
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/** 不同适配器的摘要预览字段名不一；先认最贴近 App 的几种，再认常见的别名。 */
function previewOf(item) {
  if (!item || typeof item !== 'object') return '';
  for (const key of ['lastMessage', 'lastMessageText', 'preview', 'lastMessagePreview', 'summary']) {
    const value = item[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string' && value.text.trim()) return value.text;
      const text = contentTextOf(value.content);
      if (text.trim()) return text;
      if (typeof value.message === 'string' && value.message.trim()) return value.message;
    }
  }
  return '';
}

/** 厂商会把自己的提示包进信封（cross-session-message / user_query）；比对回显时先剥掉。 */
function normalizeEchoText(value) {
  return String(value == null ? '' : value)
    .replace(/<cross-session-message[^>]*>([\s\S]*?)<\/cross-session-message>/g, '$1')
    .replace(/<\/?user_query>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 按 cwd 反查登记过的工作区 id。 */
function workspaceIdOf(cwd, registry) {
  if (!cwd || !registry || typeof registry.list !== 'function') return '';
  const target = path.resolve(String(cwd));
  const items = registry.list().items || [];
  const found = items.find((item) => item && (
    (typeof item.path === 'string' && path.resolve(item.path) === target)
    || (Array.isArray(item.directories) && item.directories.some((dir) => typeof dir === 'string' && path.resolve(dir) === target))
  ));
  return found ? String(found.workspaceId || '') : '';
}

/**
 * 把 ACP 侧报上来的项目根同步成桌面工作区。
 *
 * 支持项目清单的宿主（Codex 桌面端）走整份对齐；其余宿主仍按根追加登记，
 * 多目录项目只认第一条根，不能把同一项目的第二条根登记成另一个工作区。
 */
function syncAcpProjects(acp, registry, listedProjects) {
  if (!acp || !registry) return;
  const projectAware = typeof acp.can === 'function' && acp.can('project/list')
    && typeof registry.reconcileProjects === 'function';
  if (projectAware) {
    if (listedProjects) registry.reconcileProjects(listedProjects);
    return;
  }
  if (typeof registry.register !== 'function') return;
  const projects = listedProjects ?? (typeof acp.projects === 'function' ? acp.projects() : []);
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!project || typeof project !== 'object') continue;
    const name = typeof project.name === 'string' ? project.name : '';
    const paths = Array.isArray(project.paths) ? project.paths : [];
    const root = paths.find((value) => typeof value === 'string' && value);
    if (!root) continue;
    try { registry.register({ path: root, title: name }); } catch { /* 重复或不可登记都跳过 */ }
  }
}

/**
 * 从工具结果里挑出声明交付的本地路径：只认 path / filePath / file_path 键上的字符串。
 * 绝对路径直接收；相对路径只有落在某个已登记根内才收。这里只读路径字符串，
 * 绝不创建目录、也不往用户仓库写任何文件。
 */
function filePathsIn(value, roots) {
  const found = [];
  const accept = (raw) => {
    if (typeof raw !== 'string') return;
    const text = raw.trim();
    if (!text || text.includes('\0')) return;
    let target = null;
    if (path.isAbsolute(text)) {
      target = path.resolve(text);
    } else {
      for (const root of roots) {
        if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
        const base = path.resolve(root);
        const resolved = path.resolve(base, text);
        if (resolved === base || resolved.startsWith(`${base}${path.sep}`)) { target = resolved; break; }
      }
    }
    if (target && !found.includes(target)) found.push(target);
  };
  const walk = (node, key) => {
    if (typeof node === 'string') {
      if (key === 'path' || key === 'filePath' || key === 'file_path') accept(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, key);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [childKey, child] of Object.entries(node)) walk(child, childKey);
  };
  walk(value, '');
  return found;
}

/**
 * 把 ACP 的会话与流式更新折成插件认识的"会话摘要 + 带序号的事件流"。
 *
 * 落盘历史负责跨重启恢复序号与轮号；本进程只留正在攒的那一轮草稿。
 */
function createSessionMirror(acp, store = null, catalog = null, imageStore = null, registry = null, interactionBroker = null, nativeArchived = null) {
  const deliverySource = randomUUID();
  const events = new Map();
  const meta = new Map();
  const titles = new Map();
  const turns = new Map();
  const activeAssistant = new Map();
  const presentedSeen = new Map();
  const selections = new Map();
  const usages = new Map();
  let seq = 0;
  // 实时订阅者：note() 落盘后按会话广播，events.mux 就从这里拿帧，不再轮询历史。
  const eventListeners = new Set();
  // ACP 权限请求按 rpcId（即 ACP 的 request id）记账，轮尾与取消时补结算帧。
  const pendingApprovals = new Map();
  const approvalFrames = new Map();
  const approvalSummaries = new Map();
  let approvalSettledListener = null;
  const loadedSessions = new Set();
  let defaultOptionsListTried = false;
  const loadingSessions = new Map();
  const hydratedSessions = new Set();
  const knownSessions = new Set();
  const sessionCwds = new Map();
  let knownSessionsReady = false;
  const pendingPromptTexts = new Map();
  const usageUpdatedDuringTurn = new Set();
  const contextWindowOverrides = new Map();
  const backgroundJobs = new Map();
  const runningTurns = new Set();
  const promptTails = new Map();
  const promptActive = new Set();

  /**
   * ACP 明确说不能收图时才拦；没声明（旧适配 / 第三方 Agent）保持未知，不擅自否掉。
   * 返回 true / false / null（未知）。
   */
  const imagePromptState = () => {
    if (typeof acp.promptCapabilities !== 'function') return null;
    try {
      const value = acp.promptCapabilities().image;
      return typeof value === 'boolean' ? value : null;
    } catch {
      return null;
    }
  };

  /** 不落盘的实时帧也占号；水位写失败不该拖垮会话。 */
  const bumpSeqWatermark = (value) => {
    if (!store || typeof store.bumpSeq !== 'function') return;
    try { store.bumpSeq(value); } catch { /* 水位文件不可写时按旧路径继续 */ }
  };

  const publish = (sessionId, entry) => {
    for (const listener of [...eventListeners]) {
      try { listener(sessionId, entry); } catch { /* 单个订阅者出错不影响落盘 */ }
    }
  };

  /** 只上实时流、不进历史的信号（标题变化由投影给历史，重复落一份会画两遍）。 */
  const broadcastOnly = (sessionId, event) => {
    const value = ++seq;
    bumpSeqWatermark(value);
    publish(sessionId, { seq: value, time: Date.now(), ...event });
  };

  const rootsOf = () => {
    const roots = new Set();
    // 登记过的工作区优先：工具结果里的相对路径是相对会话工作区写的。
    if (registry && typeof registry.roots === 'function') {
      for (const root of registry.roots()) {
        if (typeof root === 'string' && path.isAbsolute(root)) roots.add(path.resolve(root));
      }
    }
    const sessionRows = typeof acp.sessions === 'function' ? acp.sessions()
      : (Array.isArray(acp.sessions) ? acp.sessions : []);
    for (const item of sessionRows || []) {
      if (typeof item.cwd === 'string' && path.isAbsolute(item.cwd)) roots.add(path.resolve(item.cwd));
    }
    roots.add(process.cwd());
    return [...roots];
  };

  // 不落盘帧的序号水位单独落盘；重启后先接上它，再从落盘事件里取最大值兜底。
  if (store && typeof store.maxSeq === 'function') {
    try { seq = Math.max(seq, Number(store.maxSeq()) || 0); } catch { /* 坏水位按 0 */ }
  }
  // 重启后从落盘事件接着数：事件序号撞号会让插件按 seq 去重时把新消息当旧的丢掉。
  if (store && typeof store.list === 'function' && typeof store.read === 'function') {
    try {
      for (const rawId of store.list()) {
        const sessionId = String(rawId);
        const result = store.read(sessionId, { maxMessages: 50 });
        const persisted = Array.isArray(result?.events) ? result.events : [];
        let lastText = '';
        let updatedAt = 0;
        for (const entry of persisted) {
          if (Number.isFinite(entry?.seq)) seq = Math.max(seq, entry.seq);
          if (Number.isFinite(entry?.time)) updatedAt = Math.max(updatedAt, entry.time);
          if (Number.isFinite(entry?.data?.turn)) {
            turns.set(sessionId, Math.max(turns.get(sessionId) || 0, entry.data.turn));
          }
          const text = textOfEvent(entry);
          if (text) lastText = text;
        }
        events.set(sessionId, []);
        meta.set(sessionId, { updatedAt, running: false, lastMessage: lastText });
      }
    } catch {
      // 坏掉的落盘索引不该让整个会话镜像起不来。
    }
  }

  // 旧安装可能已裁剪过早期历史；没有源头标记时，最多只为本次接管以后的日志作证。
  const deliveryStartSeq = seq;
  const touch = (sessionId, running) => {
    const current = meta.get(sessionId) || {};
    meta.set(sessionId, { ...current, updatedAt: Date.now(), running: running === true });
  };

  /** 更新只抬更新时间，不能把正在跑的一轮顺手标成空闲。 */
  const touchActivity = (sessionId) => {
    const current = meta.get(sessionId) || {};
    meta.set(sessionId, { ...current, updatedAt: Date.now(), running: current.running === true });
  };

  /** 本进程事件与落盘事件按 seq 合成一份：重启后本进程是空的，反之下盘可能慢一步。 */
  const historyOf = (sessionId) => {
    const bySeq = new Map();
    for (const entry of events.get(sessionId) || []) {
      if (Number.isFinite(entry?.seq)) bySeq.set(entry.seq, entry);
    }
    if (store && typeof store.read === 'function') {
      try {
        const persisted = store.read(sessionId, { maxMessages: Number.MAX_SAFE_INTEGER });
        for (const entry of Array.isArray(persisted?.events) ? persisted.events : []) {
          if (Number.isFinite(entry?.seq) && !bySeq.has(entry.seq)) bySeq.set(entry.seq, entry);
        }
      } catch {
        // 坏索引不该让分叉与检索整体失败。
      }
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  };

  const usageOf = (sessionId) => usages.get(sessionId) || {
    uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
  };

  /** ACP 各版本用量字段名不一，按常见别名累加；没有用量就留四个 0。 */
  const addUsage = (sessionId, usage) => {
    if (!usage || typeof usage !== 'object') return;
    const number = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
    const current = usageOf(sessionId);
    usages.set(sessionId, {
      uncachedInputTokens: current.uncachedInputTokens + number(usage.uncachedInputTokens ?? usage.inputTokens ?? usage.promptTokens),
      cacheReadTokens: current.cacheReadTokens + number(usage.cacheReadTokens ?? usage.cacheReadInputTokens),
      cacheWriteTokens: current.cacheWriteTokens + number(usage.cacheWriteTokens ?? usage.cacheWriteInputTokens),
      outputTokens: current.outputTokens + number(usage.outputTokens ?? usage.completionTokens),
    });
  };

  const note = (sessionId, event, persist = true) => {
    const list = events.get(sessionId) || [];
    const value = ++seq;
    if (!persist) bumpSeqWatermark(value);
    const entry = { seq: value, time: Date.now(), ...event };
    list.push(entry);
    events.set(sessionId, list);
    if (event.type === 'turn/start') runningTurns.add(sessionId);
    else if (event.type === 'turn/end') runningTurns.delete(sessionId);
    touch(sessionId, runningTurns.has(sessionId));
    const text = textOfEvent(entry);
    if (text) {
      const current = meta.get(sessionId) || {};
      const value = event.type === 'assistant/chunk' ? `${current.lastMessage || ''}${text}` : text;
      meta.set(sessionId, { ...current, lastMessage: value });
    }
    if (persist && store) store.append(sessionId, entry);
    publish(sessionId, entry);
    return entry;
  };

  const activeOf = (sessionId, messageId) => {
    let active = activeAssistant.get(sessionId);
    if (!active) {
      active = { turn: turns.get(sessionId) || 0, step: 1, textIndex: 0, textBlock: null, content: [] };
      activeAssistant.set(sessionId, active);
    }
    if (messageId) active.messageId = String(messageId);
    return active;
  };

  /** 整段助手消息在收尾时落定，排在它这一轮所有增量之后。 */
  const settleAssistant = (sessionId) => {
    const active = activeAssistant.get(sessionId);
    if (!active) return null;
    activeAssistant.delete(sessionId);
    const content = active.content.filter((block) => block.type !== 'text' || block.text !== '');
    if (!content.length) return null;
    return note(sessionId, {
      type: 'assistant/message',
      data: { turn: active.turn, step: active.step, message: { id: active.messageId || `a-${seq}`, role: 'assistant', content } },
    });
  };

  const setUnconfirmedPromptTurn = (sessionId, turn) => {
    const current = meta.get(sessionId);
    if (!current || (current.unconfirmedPromptTurn ?? null) === turn) return;
    meta.set(sessionId, { ...current, unconfirmedPromptTurn: turn });
    publish(sessionId, {
      type: 'session/summary', sessionId,
      summary: { sessionId, running: current.running === true, unconfirmedPromptTurn: turn },
    });
  };

  const endTurn = (sessionId, stopReason, error) => {
    settleAssistant(sessionId);
    pendingPromptTexts.delete(sessionId);
    if (interactionBroker) interactionBroker.cancelSession(sessionId, 'turn-ended');
    // server.js 先于本订阅拿到 respond，桌面端作答不会经过上面的包装；轮尾统一收卡。
    for (const [rpcId, sid] of [...pendingApprovals]) if (sid === sessionId) settleApproval(rpcId, 'unavailable');
    note(sessionId, {
      type: 'turn/end',
      data: {
        turn: turns.get(sessionId) || 0,
        reason: { kind: turnReasonKind(stopReason), ...(error ? { error } : {}) },
      },
    });
    setUnconfirmedPromptTurn(sessionId, null);
  };

  const isSessionRunning = (sessionId) => runningTurns.has(sessionId)
    || meta.get(sessionId)?.running === true || activeAssistant.has(sessionId);

  /** 用于就地替换后的终态通知：不占新的落盘 seq，App 按消息 id 覆盖旧气泡。 */
  const publishNoSeq = (sessionId, event) => {
    publish(sessionId, { time: Date.now(), ...event });
  };

  /** v2 usage_update 是累积快照；折进 projections 读的四个桶，避免统计页偏小。 */
  const applyUsageUpdate = (sessionId, update) => {
    const used = isObject(update.used) ? update.used : null;
    if (used) {
      const number = (value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
      };
      usages.set(sessionId, {
        uncachedInputTokens: number(used.uncachedInputTokens ?? used.inputTokens ?? used.promptTokens),
        cacheReadTokens: number(used.cacheReadTokens ?? used.cacheReadInputTokens),
        cacheWriteTokens: number(used.cacheWriteTokens ?? used.cacheWriteInputTokens),
        outputTokens: number(used.outputTokens ?? used.completionTokens),
      });
      usageUpdatedDuringTurn.add(sessionId);
    }
    if (isObject(update.size)) {
      const contextWindow = Number(update.size.contextWindow);
      if (Number.isFinite(contextWindow) && contextWindow > 0) {
        contextWindowOverrides.set(sessionId, Math.floor(contextWindow));
      }
    }
  };

  /**
   * ACP v2 的 background_update 在 App 没有对应帧；这里折成已有的 session/jobs 整帧，
   * App 的任务面板就能看到仍在跑的后台调用。空列表照发，用来清掉上一轮的任务。
   */
  const publishBackgroundJobs = (sessionId, background) => {
    if (!Array.isArray(background)) return;
    const prior = backgroundJobs.get(sessionId);
    const next = new Map();
    for (const [index, item] of background.entries()) {
      if (!isObject(item)) continue;
      const type = typeof item.type === 'string' && item.type ? item.type : 'background';
      const ref = item.toolCallId ?? item.terminalId ?? item.sessionId ?? item.id ?? String(index);
      const id = `${type}:${String(ref)}`;
      if (next.has(id)) continue;
      const startedAt = prior?.get(id)?.startedAt ?? Date.now();
      const title = typeof item.title === 'string' && item.title
        ? item.title
        : (typeof item.label === 'string' && item.label ? item.label : `${type} ${String(ref)}`);
      next.set(id, {
        id,
        kind: type,
        label: title.trim() || type,
        status: 'running',
        startedAt,
      });
    }
    backgroundJobs.set(sessionId, next);
    publish(sessionId, { type: 'session/jobs', sessionId, jobs: [...next.values()] });
  };

  /** 历史回放里的 tool_call_update 常与本地已落盘的 tool/result 一模一样；同状态同内容不重复记。 */
  const hasSameToolResult = (sessionId, data) => {
    const content = JSON.stringify(data?.message?.content || []);
    return (events.get(sessionId) || []).some((entry) => entry.type === 'tool/result'
      && entry.data?.toolCallId === data.toolCallId
      && entry.data?.status === data.status
      && JSON.stringify(entry.data?.message?.content || []) === content
      && Boolean(entry.data?.error) === Boolean(data.error));
  };

  /**
   * ACP v1 的整条消息（Claude 桌面端 / Cursor 桌面端 / 支持 agent_message 的适配器）。
   * 走和 v2 一样的 messageId 去重；没有 id 的整条消息就是一条新消息。
   */
  const recordWholeMessage = (sessionId, update, role) => {
    const content = contentBlocksOf(update.content !== undefined
      ? update.content
      : (typeof update.text === 'string' ? [{ type: 'text', text: update.text }] : []));
    if (!content.length) return;
    const messageId = update.messageId ? String(update.messageId) : '';
    if (role === 'user') {
      const incoming = contentTextOf(content);
      const pendingText = pendingPromptTexts.get(sessionId) || '';
      if (pendingText) {
        const left = normalizeEchoText(incoming);
        const right = normalizeEchoText(pendingText);
        if (left && right && (left === right || left.includes(right) || right.includes(left))) {
          pendingPromptTexts.delete(sessionId);
          return;
        }
      }
      const message = {
        id: messageId || `u-${seq + 1}`,
        role: 'user',
        content,
        source: { kind: 'user' },
      };
      if (messageId) {
        const found = (events.get(sessionId) || []).find((entry) => entry.type === 'user/message'
          && String(entry.data?.id || '') === messageId);
        if (found) {
          found.data = { ...found.data, ...message };
          found.time = Date.now();
          if (store && typeof store.replace === 'function') {
            store.replace(sessionId, found.seq, { ...found, data: found.data, time: found.time });
          }
          publishNoSeq(sessionId, { type: 'user/message', data: found.data });
          return;
        }
      }
      note(sessionId, { type: 'user/message', data: message });
      return;
    }
    const active = activeAssistant.get(sessionId);
    const message = {
      id: messageId || (active && active.messageId) || `a-${seq + 1}`,
      role: 'assistant',
      content,
    };
    const turn = active ? active.turn : (turns.get(sessionId) || 0);
    const step = Number.isFinite(update.step) ? update.step : (active ? active.step : 1);
    if (active) activeAssistant.delete(sessionId);
    const found = (events.get(sessionId) || []).find((entry) => entry.type === 'assistant/message'
      && String(entry.data?.message?.id || '') === message.id);
    if (found) {
      found.data = {
        ...found.data,
        turn,
        step,
        message: { ...(isObject(found.data?.message) ? found.data.message : {}), ...message },
      };
      found.time = Date.now();
      if (store && typeof store.replace === 'function') {
        store.replace(sessionId, found.seq, { ...found, data: found.data, time: found.time });
      }
      publishNoSeq(sessionId, { type: 'assistant/message', data: found.data });
      return;
    }
    note(sessionId, { type: 'assistant/message', data: { turn, step, message } });
  };

  const onUpdate = ({ sessionId, update } = {}) => {
    if (!sessionId || !update || typeof update !== 'object') return;
    if (!events.has(sessionId)) events.set(sessionId, []);
    if (update.sessionUpdate === 'prompt_receipt_update') {
      if (isSessionRunning(sessionId)) setUnconfirmedPromptTurn(sessionId, update.pending ? turns.get(sessionId) : null);
      return;
    }
    if (update.sessionUpdate === 'state_update') {
      const state = String(update.state || '');
      if (state === 'running') {
        if (meta.get(sessionId)?.running !== true) {
          const turn = (turns.get(sessionId) || 0) + 1;
          turns.set(sessionId, turn);
          note(sessionId, { type: 'turn/start', data: { turn } });
        }
      } else if (state === 'idle' && isSessionRunning(sessionId)) {
        endTurn(sessionId, update.stopReason, update.error);
      }
      return;
    }
    if (update.sessionUpdate === 'user_message') {
      recordWholeMessage(sessionId, update, 'user');
      return;
    }
    if (update.sessionUpdate === 'agent_message') {
      recordWholeMessage(sessionId, update, 'assistant');
      return;
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = update.content || {};
      if (content.type === 'image') {
        const mediaType = String(content.mediaType || content.mimeType || 'image/png');
        const base64 = typeof content.data === 'string'
          ? content.data.replace(/^data:[^,]*base64,/, '').replace(/\s+/g, '')
          : '';
        const bytes = Buffer.isBuffer(content.data) ? content.data
          : (base64 ? Buffer.from(base64, 'base64') : null);
        let block = null;
        if (imageStore && bytes && bytes.length) {
          const saved = imageStore.put(bytes, mediaType);
          if (saved.ok) {
            imageStore.ref(saved.id, sessionId);
            const dims = imageStore.dims(saved.id) || {};
            block = {
              type: 'image',
              mediaType: saved.mediaType,
              attachment: {
                attachmentId: saved.id,
                mediaType: saved.mediaType,
                bytes: saved.bytes,
                ...(dims.width ? { width: dims.width } : {}),
                ...(dims.height ? { height: dims.height } : {}),
              },
            };
          }
        }
        if (!block) block = { type: 'image', mediaType, data: base64 };
        const active = activeOf(sessionId, update.messageId);
        active.textBlock = null;
        active.textIndex += 1;
        active.content.push(block);
        touchActivity(sessionId);
        return;
      }
      const text = String(content.text ?? '');
      if (!text) return;
      const active = activeOf(sessionId, update.messageId);
      if (!active.textBlock) {
        active.textBlock = { type: 'text', text: '' };
        active.content.push(active.textBlock);
      }
      active.textBlock.text += text;
      const step = Number.isFinite(update.step) ? update.step : active.step;
      note(sessionId, {
        type: 'assistant/chunk',
        data: { turn: turns.get(sessionId) || 0, step, chunk: { type: 'text-delta', index: active.textIndex, text } },
      });
      touchActivity(sessionId);
      return;
    }
    if (update.sessionUpdate === 'tool_call') {
      const toolCall = update.toolCall || {};
      const active = activeOf(sessionId);
      active.textBlock = null;
      active.textIndex += 1;
      active.content.push({
        type: 'tool-call',
        id: String(toolCall.id ?? toolCall.toolCallId ?? ''),
        name: String(toolCall.name || ''),
        arguments: typeof toolCall.arguments === 'string' ? toolCall.arguments : JSON.stringify(toolCall.arguments ?? {}),
      });
      // 旧形状留着兼容老插件；App 认的是上面这块 tool-call 与下面的 tool/result。
      note(sessionId, { type: 'tool/call', data: { toolCall } }, false);
      touchActivity(sessionId);
    } else if (update.sessionUpdate === 'tool_call_update') {
      const callId = String(update.toolCallId ?? update.toolCall?.id ?? '');
      const status = String(update.status || '');
      const isError = /error|fail|reject|cancel/i.test(status);
      const parts = [];
      for (const item of Array.isArray(update.content) ? update.content : []) {
        if (item && item.type === 'content' && typeof item.text === 'string') parts.push({ type: 'text', text: item.text });
      }
      if (!parts.length && update.rawOutput != null) {
        const text = typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput);
        if (text) parts.push({ type: 'text', text });
      }
      const data = {
        toolCallId: callId,
        status,
        message: { source: { callId }, content: parts, isError },
        ...(isError ? { error: { code: 'tool-error' } } : {}),
      };
      if (hasSameToolResult(sessionId, data)) {
        touchActivity(sessionId);
        return;
      }
      note(sessionId, { type: 'tool/result', data });
      const paths = filePathsIn({ result: update.result, content: update.content, rawOutput: update.rawOutput }, rootsOf());
      if (paths.length) {
        const seen = presentedSeen.get(sessionId) || new Set();
        const turn = turns.get(sessionId) || 0;
        const files = [];
        for (const file of paths) {
          const key = `${turn}:${file}`;
          if (seen.has(key)) continue;
          seen.add(key);
          files.push({ path: file, name: path.basename(file) });
        }
        if (files.length) {
          presentedSeen.set(sessionId, seen);
          note(sessionId, { type: 'deliverables/presented', data: { turn, callId, files } });
        }
      }
      touchActivity(sessionId);
      return;
    }
    // v2 压缩事件：App 认 compaction/start|end|summary，但三样都要求 data.compactionId。
    // 载荷真的带 id 才产帧；没有就宁可不产，绝不编一个 App 对不上号的空壳 id。
    if (update.sessionUpdate === 'compaction_update') {
      const id = String(update.compactionId ?? update.id ?? '');
      if (!id) return;
      const state = String(update.state ?? update.status ?? '').toLowerCase();
      if (state === 'running' || state === 'active' || state === 'start' || state === 'started') {
        note(sessionId, {
          type: 'compaction/start',
          data: { compactionId: id, turn: turns.get(sessionId) || 0 },
        }, false);
      } else if (/^(done|complete|completed|end|ended|fail|failed|error)$/.test(state)) {
        const error = update.error ? String(update.error.message || update.error) : '';
        note(sessionId, {
          type: 'compaction/end',
          data: { compactionId: id, turn: turns.get(sessionId) || 0, ...(error ? { error } : {}) },
        }, false);
      }
      return;
    }
    if (update.sessionUpdate === 'compaction_summary_chunk') {
      const id = String(update.compactionId ?? update.id ?? '');
      if (!id) return;
      const part = String(update.content?.text ?? update.text ?? update.delta ?? '');
      const summary = `${approvalSummaries.get(sessionId) || ''}${part}`;
      if (summary) {
        approvalSummaries.set(sessionId, summary);
        note(sessionId, {
          type: 'compaction/summary',
          data: { compactionId: id, summary, counts: update.counts },
        }, false);
      }
      return;
    }
    // 其余 v2 透传类型在主会话事件流里没有 App 帧：明确丢弃（见 DROP_V2_UPDATE_TYPES 注释）。
    if (DROP_V2_UPDATE_TYPES.has(update.sessionUpdate)) return;
  };

  const isV2 = () => Number(acp.protocolVersion) === 2;
  const seenV2ToolCalls = new Set();
  const v2Sessions = new Set();

  /** 只有 App 发出的 user/message 带 source.app；旧数据靠 u-<seq> 形状认。 */
  const isAppUserMessage = (entry) => {
    if (!entry || entry.type !== 'user/message') return false;
    const data = entry.data || {};
    if (data.source && data.source.kind === 'user' && data.source.app === true) return true;
    return /^u-\d+$/.test(String(data.id || ''));
  };

  /**
   * 厂商回放 / 转录里同文的用户消息：认领到 App 已经落过的那条上，不另起一条。
   * 只按「同文且尚未认领」一对一匹配；真的重复发言仍会各留一条。
   */
  const adoptUserEcho = (sessionId, vendorId, content) => {
    const list = events.get(sessionId) || [];
    if (list.some((entry) => entry.type === 'user/message'
      && String(entry.data?.vendorMessageId || '') === vendorId)) return true;
    const wanted = normalizeEchoText(contentTextOf(content));
    if (!wanted) return false;
    const target = list.find((entry) => isAppUserMessage(entry)
      && !entry.data?.vendorMessageId
      && normalizeEchoText(contentTextOf(entry.data?.content)) === wanted);
    if (!target) return false;
    target.data = { ...target.data, vendorMessageId: vendorId };
    if (store && typeof store.replace === 'function') {
      try { store.replace(sessionId, target.seq, { ...target }); } catch { /* 写盘失败仍保留内存里的认领 */ }
    }
    return true;
  };

  const replaceV2Message = (sessionId, item) => {
    const list = events.get(sessionId) || [];
    const id = String(item.messageId || '');
    const type = item.sessionUpdate === 'user_message' ? 'user/message' : 'assistant/message';
    const found = list.find((entry) => entry.type === type
      && String(entry.data?.message?.id || entry.data?.id || '') === id);
    const message = item.message || { id, role: item.sessionUpdate === 'user_message' ? 'user' : 'assistant' };
    const merged = { ...message, id, content: Array.isArray(item.content) ? item.content : (message.content || []) };
    if (!found && type === 'user/message' && id && adoptUserEcho(sessionId, id, merged.content)) return;
    if (found) {
      const active = activeAssistant.get(sessionId);
      const hasLiveDraft = type === 'assistant/message' && active
        && String(active.messageId || active.data?.message?.id || '') === id;
      if (hasLiveDraft) {
        // 同一 id 的草稿增量已经推过实时帧：就地改旧 seq 手机收不到终局，草稿会一直挂着
        // 和这条消息画两遍。补一条新序号的落定消息，App 按 turn/step 收掉草稿。
        activeAssistant.delete(sessionId);
        note(sessionId, {
          type: 'assistant/message',
          data: { turn: active.turn, step: active.step, message: merged },
        });
        return;
      }
      const before = JSON.stringify(found.data);
      if (found.data.message) found.data.message = merged;
      else found.data = merged;
      // 回放里大量消息与本地历史完全一样：不重写文件、不重复推终态帧。
      if (JSON.stringify(found.data) === before) return;
      found.time = Date.now();
      if (store && typeof store.replace === 'function') {
        store.replace(sessionId, found.seq, { ...found, data: found.data, time: found.time });
      }
      // 就地改旧 seq 不会让已经连着的 App 收到终态；补一条不带 seq 的覆盖帧（不占水位）。
      publishNoSeq(sessionId, { type: found.type, data: found.data });
      return;
    }
    note(sessionId, { type, data: type === 'user/message' ? merged : { message: merged } });
    const active = activeAssistant.get(sessionId);
    if (active && String(active.messageId || active.data?.message?.id || '') === id) activeAssistant.delete(sessionId);
  };

  /** ACP 进程退出/连接断开：给仍在跑的轮次补错误收尾，并放行排队的发送。 */
  const connectionLost = (reason = 'Agent 进程已退出，轮次已取消') => {
    backgroundJobs.clear();
    for (const sessionId of new Set([...runningTurns, ...activeAssistant.keys()])) {
      if (meta.get(sessionId)?.unconfirmedPromptTurn) endTurn(sessionId, 'unconfirmed');
      else endTurn(sessionId, 'error', { message: reason });
    }
    for (const [sessionId, current] of meta) {
      if (current && current.running === true) touch(sessionId, false);
    }
    activeAssistant.clear();
    promptActive.clear();
    promptTails.clear();
    pendingPromptTexts.clear();
    loadedSessions.clear();
    for (const rpcId of [...pendingApprovals.keys()]) settleApproval(rpcId, 'cancelled');
  };
  const onMirrorExit = () => connectionLost();
  if (typeof acp.on === 'function') acp.on('exit', onMirrorExit);
  const dispatchUpdate = ({ sessionId, update } = {}) => {
    if (!sessionId || !update || typeof update !== 'object') return;
    if (!events.has(sessionId)) events.set(sessionId, []);
    if (!isV2()) {
      onUpdate({ sessionId, update });
      return;
    }
    v2Sessions.add(sessionId);
    for (const item of normalizeV2Update(update, sessionId)) {
      if (item.sessionUpdate === 'turn_state') {
        if (item.state === 'idle') {
          endTurn(sessionId, item.stopReason, item.error);
        } else if (item.state === 'running' && !isSessionRunning(sessionId)) {
          const turn = (turns.get(sessionId) || 0) + 1;
          turns.set(sessionId, turn);
          note(sessionId, { type: 'turn/start', data: { turn } });
        }
        continue;
      }
      if (item.sessionUpdate === 'usage_update') {
        applyUsageUpdate(sessionId, item);
        continue;
      }
      if (item.sessionUpdate === 'background_update') {
        publishBackgroundJobs(sessionId, item.background);
        continue;
      }
      if (item.replace) {
        replaceV2Message(sessionId, item);
        continue;
      }
      if (item.sessionUpdate === 'tool_call_update' && item.toolCallId) {
        const key = `${sessionId}:${item.toolCallId}`;
        if (!seenV2ToolCalls.has(key)) {
          seenV2ToolCalls.add(key);
          onUpdate({
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCall: { id: item.toolCallId, name: item.name, arguments: item.rawInput },
            },
          });
        }
      }
      onUpdate({ sessionId, update: item });
    }
  };
  acp.on('update', dispatchUpdate);

  /**
   * ACP 的 session/request_permission 在 acpClient 上以 'permission' 事件出现，server.js 的
   * Tauri SSE 已经在听，但镜像历史与移动 API 都没有它。这里从同一事件取数据，折成 App
   * 认识的 approval/requested（rpcId 用 ACP 请求 id，options 折成 questions 行），让手机
   * 在对的会话里看到可回答的卡。不碰 server.js，也不把宿主内部字段带上线路。
   */
  const onPermission = (request) => {
    if (!request || typeof request !== 'object') return;
    const sessionId = String(request.sessionId || '');
    const rpcId = String(request.id ?? '');
    if (!sessionId || !rpcId) return;
    if (!events.has(sessionId)) events.set(sessionId, []);
    const options = Array.isArray(request.options) ? request.options : [];
    const questions = options.map((option, index) => ({
      id: String(option?.optionId ?? option?.id ?? `option-${index + 1}`),
      question: String(option?.name ?? option?.label ?? option?.description ?? option?.kind ?? `选项 ${index + 1}`),
    })).filter((item) => item.id && item.question);
    const toolName = String(request.toolCall?.name ?? request.toolName ?? request.title ?? '');
    const command = String(request.command ?? request.toolCall?.command ?? '');
    const reason = String(request.reason ?? request.description ?? '');
    const data = {
      id: rpcId,
      approvalId: rpcId,
      rpcId,
      sessionId,
      ...(toolName ? { toolName } : {}),
      ...(reason ? { reason } : {}),
      ...(command ? { command } : {}),
      ...(questions.length ? { questions } : {}),
    };
    pendingApprovals.set(rpcId, sessionId);
    const frame = { type: 'approval/requested', rpcId, sessionId, approvalId: rpcId, ...data, data };
    approvalFrames.set(rpcId, frame);
    note(sessionId, frame, false);
    // 答复走 server.js 的 /api/permissions/:id；这里只负责补一张结算帧把手机上的卡收掉。
    const respond = request.respond;
    if (typeof respond === 'function') {
      request.respond = (...args) => {
        // args[0] 是交给 ACP 的 optionId；拒绝与取消不能报成批准。
        const optionId = String(args?.[0] ?? '');
        const outcome = /reject|deny|decline|refuse|cancel/i.test(optionId) ? 'rejected' : 'approved';
        settleApproval(rpcId, outcome);
        return respond(...args);
      };
    }
  };
  const settleApproval = (rpcId, outcome) => {
    const sessionId = pendingApprovals.get(rpcId);
    if (!sessionId) return;
    pendingApprovals.delete(rpcId);
    approvalFrames.delete(rpcId);
    if (typeof approvalSettledListener === 'function') approvalSettledListener(rpcId);
    note(sessionId, {
      type: 'approval/resolved',
      rpcId,
      sessionId,
      approvalId: rpcId,
      data: { id: rpcId, approvalId: rpcId, sessionId, outcome },
    }, false);
  };
  const onPermissionCancelled = (event) => {
    if (event && event.id != null) settleApproval(String(event.id), 'cancelled');
  };
  if (typeof acp.on === 'function') {
    acp.on('permission', onPermission);
    acp.on('permission-cancelled', onPermissionCancelled);
  }

  const hasLocalHistory = (sessionId) => {
    const current = events.get(sessionId);
    if (Array.isArray(current) && current.length) return true;
    if (store && typeof store.read === 'function') {
      try { return store.read(sessionId, { maxMessages: 1 }).events.length > 0; } catch { return false; }
    }
    return false;
  };

  /**
   * 重启后把本地落盘的历史装回内存，供 v2 回放按 messageId 去重；
   * 不预灌的话，整条回放会被当成新消息再写一遍，历史就重复了。
   */
  const hydrateEventsFromStore = (sessionId) => {
    if (!store || typeof store.read !== 'function' || hydratedSessions.has(sessionId)) return;
    try {
      const result = store.read(sessionId, { maxMessages: Number.MAX_SAFE_INTEGER });
      const bySeq = new Map();
      for (const entry of Array.isArray(result?.events) ? result.events : []) {
        if (Number.isFinite(entry?.seq)) bySeq.set(entry.seq, entry);
      }
      for (const entry of events.get(sessionId) || []) {
        if (Number.isFinite(entry?.seq)) bySeq.set(entry.seq, entry);
      }
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      events.set(sessionId, merged);
      for (const entry of merged) {
        if (entry.type === 'tool/result' && entry.data && entry.data.toolCallId) {
          seenV2ToolCalls.add(`${sessionId}:${String(entry.data.toolCallId)}`);
        }
      }
      hydratedSessions.add(sessionId);
    } catch {
      // 读不到旧历史时仍允许回放；去重退化成内存内去重。
    }
  };

  const refreshKnownSessions = async () => {
    if (typeof acp.listSessions !== 'function') return false;
    try {
      const { sessions } = await readAcpSessionList(acp);
      for (const row of sessions) {
        const id = String(row?.sessionId || '');
        if (id) knownSessions.add(id);
        if (id && typeof row?.cwd === 'string' && row.cwd) sessionCwds.set(id, row.cwd);
      }
      knownSessionsReady = true;
      return true;
    } catch {
      return false;
    }
  };

  const hasAcpSession = async (sessionId) => {
    if (knownSessions.has(sessionId)) return true;
    if (Array.isArray(acp.sessions)) {
      for (const row of acp.sessions) {
        const id = String(row?.sessionId || '');
        if (id) knownSessions.add(id);
        if (id && typeof row?.cwd === 'string' && row.cwd) sessionCwds.set(id, row.cwd);
      }
      if (knownSessions.has(sessionId)) return true;
    }
    if (!knownSessionsReady) {
      const listed = await refreshKnownSessions();
      if (knownSessions.has(sessionId)) return true;
      if (listed) return false;
    }
    if (knownSessionsReady) return false;
    // 列表能力不可用时让 loadSession 自己判断；失败在调用方按空历史处理。
    return true;
  };

  /**
   * App 打开一条本地没有落盘的会话时，先让 ACP 回放它的历史（session/load / resume）。
   * 同一会话并发调用共用同一个 Promise；已加载过或 ACP 正在跑这一轮时不再加载。
   */
  const ensureHistoryLoaded = async (sessionId) => {
    if (!sessionId || typeof acp.loadSession !== 'function') return false;
    if (loadedSessions.has(sessionId)) return false;
    // v1 适配器回放的是没有 messageId 的整条消息，已有本地历史时再回放只会多一份；
    // 只有 v2 能用 messageId 去重，才在重启后对已有历史的会话补一次 resume。
    if (hasLocalHistory(sessionId) && !isV2()) return false;
    if (typeof acp.isBusy === 'function') {
      try { if (acp.isBusy(sessionId)) return false; } catch { /* 查询失败时照旧尝试 */ }
    }
    const inflight = loadingSessions.get(sessionId);
    if (inflight) return inflight;
    const work = (async () => {
      try {
        if (!(await hasAcpSession(sessionId))) return false;
        if (hasLocalHistory(sessionId) && !isV2()) return false;
        if (isV2()) hydrateEventsFromStore(sessionId);
        if (isV2()) resetV2EventState(sessionId);
        if (!events.has(sessionId)) events.set(sessionId, []);
        const cwd = sessionCwds.get(sessionId);
        await acp.loadSession({ sessionId, ...(cwd ? { cwd } : {}) });
        loadedSessions.add(sessionId);
        return true;
      } catch {
        return false;
      } finally {
        loadingSessions.delete(sessionId);
      }
    })();
    loadingSessions.set(sessionId, work);
    return work;
  };

  /** 等一条正在跑的轮次结束：自己的 prompt 或桌面端直接发起的轮次都要等。 */
  const waitForPromptTurn = async (sessionId) => {
    while (promptActive.has(sessionId) || isSessionRunning(sessionId)
      || (typeof acp.isBusy === 'function' && acp.isBusy(sessionId))) {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
  };

  const performPrompt = async (payload) => {
    const sessionId = String(payload.sessionId || '');
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    if (!sessionId) return fail('bad-request', '需要 sessionId');
    // 能力声明说不能收图的 Agent，别把图片静默转成空文本再发进去。
    if (blocks.some((block) => block && block.type === 'image') && imagePromptState() === false) {
      return fail('image-unsupported', '这个 Agent 不支持图片消息，请改用文字发送');
    }
    let acpBlocks;
    try {
      acpBlocks = normalizeImageBlocks(blocks, imageStore);
    } catch (error) {
      return fail('bad-image-block', error.message);
    }
    promptActive.add(sessionId);
    try {
      // 重启后第一条消息也要先把本地历史装回来并 resume（v2），否则模型上下文是断的。
      await ensureHistoryLoaded(sessionId);
      for (const block of blocks) {
        if (block && block.type === 'image' && block.uploadId && imageStore) imageStore.ref(block.uploadId, sessionId);
      }
      const userContent = acpBlocks.map((block) => {
        if (block.type === 'text') return { type: 'text', text: String(block.text ?? '') };
        const matched = /^data:([^;,]+);base64,([\s\S]*)$/.exec(String(block.data || ''));
        const mimeType = String(block.mimeType || matched?.[1] || 'image/png');
        const base64 = matched ? matched[2] : String(block.data || '');
        if (!imageStore || !base64) return { type: 'image', data: base64, mimeType };
        const saved = imageStore.put(Buffer.from(base64, 'base64'), mimeType);
        if (!saved.ok) return { type: 'image', data: base64, mimeType };
        imageStore.ref(saved.id, sessionId);
        const dims = imageStore.dims(saved.id) || {};
        return {
          type: 'image',
          attachment: {
            attachmentId: saved.id,
            mediaType: saved.mediaType,
            bytes: saved.bytes,
            ...(dims.width ? { width: dims.width } : {}),
            ...(dims.height ? { height: dims.height } : {}),
          },
        };
      });
      const turn = (turns.get(sessionId) || 0) + 1;
      turns.set(sessionId, turn);
      if (!events.has(sessionId) && (isV2() || !hasLocalHistory(sessionId))) {
        events.set(sessionId, []);
        // 没见过的会话先恢复一次，否则跨重启的首条消息没有上下文。
        if (typeof acp.loadSession === 'function') {
          try {
            if (isV2()) hydrateEventsFromStore(sessionId);
            if (isV2()) resetV2EventState(sessionId);
            const cwd = sessionCwds.get(sessionId);
            await acp.loadSession({ sessionId, ...(cwd ? { cwd } : {}) });
            loadedSessions.add(sessionId);
          } catch { /* 新会话本来就没有可恢复内容 */ }
        }
      }
      pendingPromptTexts.set(sessionId, contentTextOf(userContent));
      usageUpdatedDuringTurn.delete(sessionId);
      note(sessionId, { type: 'turn/start', data: { turn } });
      note(sessionId, {
        type: 'user/message',
        data: {
          id: `u-${seq}`,
          role: 'user',
          content: userContent,
          source: { kind: 'user', app: true, ...(requestId ? { rpcId: requestId } : {}) },
        },
      });
      let result;
      try {
        result = await acp.prompt(sessionId, acpBlocks, requestId ? { idempotencyKey: requestId } : {});
      } catch (error) {
        if (error?.code === 'prompt-observation-timeout') throw error;
        const busy = error?.code === 'session-busy';
        if (turns.get(sessionId) === turn) {
          pendingPromptTexts.delete(sessionId);
          if (isSessionRunning(sessionId)) {
            if (meta.get(sessionId)?.unconfirmedPromptTurn === turn && acp.connected === false) endTurn(sessionId, 'unconfirmed');
            else endTurn(sessionId, 'error', { message: busy ? '该会话已有进行中的轮次' : String(error?.message || error || '') });
          }
        }
        if (busy) return fail('session-busy', '该会话已有进行中的轮次，请等它结束或先停止');
        throw error;
      }
      if (!usageUpdatedDuringTurn.has(sessionId)) addUsage(sessionId, result?.usage);
      usageUpdatedDuringTurn.delete(sessionId);
      if (!isV2() && turns.get(sessionId) === turn && result?.stopReason !== undefined && result?.stopReason !== null
        && isSessionRunning(sessionId)) {
        endTurn(sessionId, result.stopReason);
      }
      return ok({});
    } finally {
      promptActive.delete(sessionId);
    }
  };

  const api = {
    async list() {
      let sessions;
      // 原生归档的宿主（Codex 桌面端）要把归档线程一起列出来：App 的归档视图靠
      // 「宿主清单 + 归档集合」过滤，只给未归档的那份，归档页就什么都看不到。
      // 桌面窗口自己的列表不经过这里（server.js 直接问 ACP），不受影响。
      try {
        const includeArchived = typeof acp.can === 'function' && acp.connected === true && acp.can('session/archive');
        const listed = await readAcpSessionList(acp, includeArchived ? { includeArchived: true } : {});
        sessions = listed.sessions;
        syncAcpProjects(acp, registry, listed.projects);
      } catch {
        return fail('host-session-list-degraded', '暂时无法读取这台电脑上的完整会话清单。');
      }
      knownSessionsReady = true;
      // 整份读成功后再替换，断线或后一页读失败时保留上次的归档集合。
      if (nativeArchived instanceof Set) {
        nativeArchived.clear();
        for (const item of sessions) {
          if (!item || item.archived !== true) continue;
          const id = String(item.sessionId || '');
          if (id) nativeArchived.add(id);
        }
      }
      const snapshot = registry && typeof registry.list === 'function' ? registry.list() : null;
      const items = sessions.map((item) => {
        const sessionId = String(item.sessionId || '');
        if (sessionId) knownSessions.add(sessionId);
        const title = String(item.title || titles.get(sessionId) || '');
        if (title) titles.set(sessionId, title);
        const cwd = String(item.cwd || '');
        if (sessionId && cwd) sessionCwds.set(sessionId, cwd);
        const current = meta.get(sessionId) || {};
        const itemUpdatedAt = Math.max(timestampOf(item.updatedAt), timestampOf(item.lastActivityAt),
          timestampOf(item.lastActiveAt), timestampOf(item.modifiedAt));
        const updatedAt = Math.max(current.updatedAt || 0, itemUpdatedAt);
        const lastMessage = previewOf(item) || String(current.lastMessage || '');
        const itemRunning = item.running === true || item.inProgress === true || item.active === true
          || (typeof item.status === 'string' && /^(running|active|busy|working|in[_-]?progress)$/i.test(item.status));
        const archived = item.archived === true;
        // 归档线程不可能还在跑：宿主的 archived 标记比进程内残留的 running 更权威。
        const running = !archived && (itemRunning || current.running === true);
        const blank = item.blank === true;
        meta.set(sessionId, { ...current, updatedAt, running, lastMessage, blank });
        const approvalCard = [...approvalFrames.values()].find((frame) => frame.sessionId === sessionId) || null;
        const questionCard = interactionBroker && typeof interactionBroker.pendingCard === 'function'
          ? interactionBroker.pendingCard(sessionId)
          : null;
        const pendingInteraction = approvalCard ? 'approval' : questionCard ? 'question' : '';
        const pendingCard = approvalCard || questionCard;
        return {
          sessionId,
          title,
          cwd,
          workspaceId: String(item.workspaceId || workspaceIdOf(cwd, registry) || ''),
          running,
          ...(current.unconfirmedPromptTurn ? { unconfirmedPromptTurn: current.unconfirmedPromptTurn } : {}),
          blank,
          lastMessage,
          updatedAt,
          ...(typeof item.origin === 'string' && item.origin ? { origin: item.origin } : {}),
          ...(typeof item.parentSessionId === 'string' && item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
          ...(pendingInteraction ? { pendingInteraction } : {}),
          ...(pendingCard ? { pendingCard } : {}),
          ...(archived ? { archived: true } : {}),
          projections: { values: { title } },
        };
      });
      const archivedIds = new Set(nativeArchived instanceof Set ? nativeArchived : []);
      try {
        if (registry && typeof registry.archivedSessionIds === 'function') {
          for (const id of registry.archivedSessionIds()) if (typeof id === 'string' && id) archivedIds.add(id);
        }
      } catch { /* 登记读失败就先只报宿主那份 */ }
      return ok({
        items,
        complete: true,
        emptyConfirmed: items.length === 0,
        ...(snapshot ? {
          revision: snapshot.revision,
          generatedAt: snapshot.generatedAt,
          pinnedSessionIds: registry && typeof registry.pinnedSessionIds === 'function' ? registry.pinnedSessionIds() : [],
        } : {}),
        ...(snapshot || archivedIds.size > 0 ? { archivedSessionIds: [...archivedIds] } : {}),
      });
    },

    async history(args) {
      const { sessionId, maxMessages = 50, beforeSeq, throughSeq, deliveryProbe, parentSessionId } = payloadOf(args);
      const id = String(sessionId || '');
      if (!id) return ok({ events: [], hasMore: false });
      // 本适配器没有子代理续话接口，普通会话的同号事件也不能认作子代理投递。
      if (deliveryProbe === true && parentSessionId) return fail('delivery-unknown', '此宿主未提供子代理投递历史');
      await ensureHistoryLoaded(id);
      if (store) {
        if (deliveryProbe === true) {
          const cursor = throughSeq ?? seq;
          if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > seq) return fail('delivery-unknown', '历史水位已变化');
          const cut = Math.min(beforeSeq ?? Infinity, cursor + 1);
          const page = store.read(id, { maxMessages, beforeSeq: cut, deliveryProbe: true });
          const complete = page.deliveryLog === 'complete';
          const known = loadedSessions.has(id) || (!isV2() && page.deliveryLog === 'complete');
          const deliveryPage = complete && known && acp.connected !== false
            && !promptActive.has(id) && !promptTails.has(id)
            ? { kind: 'session-log-page-v1', source: deliverySource, sessionId: id, parentSessionId: '', beforeSeq: beforeSeq ?? null,
              availableAfter: page.deliveryOrigin ? -1 : deliveryStartSeq }
            : undefined;
          return ok({ events: page.events, hasMore: page.hasMore, cursor, deliveryPage });
        }
        const result = store.read(id, { maxMessages, beforeSeq });
        return ok({ events: result.events, hasMore: result.hasMore });
      }
      const all = events.get(id) || [];
      const size = Number.isFinite(maxMessages) && maxMessages > 0 ? maxMessages : 50;
      const older = beforeSeq != null && Number.isFinite(Number(beforeSeq))
        ? all.filter((event) => event.seq < Number(beforeSeq)) : all;
      const window = older.slice(-size);
      return ok({ events: window, hasMore: window.length < older.length });
    },

    async prompt(args) {
      const payload = payloadOf(args);
      const sessionId = String(payload.sessionId || '');
      if (!sessionId) return fail('bad-request', '需要 sessionId');
      const mode = payload.mode === 'steer' ? 'steer' : 'queue';
      if (mode === 'steer') {
        const busy = promptActive.has(sessionId) || promptTails.has(sessionId)
          || isSessionRunning(sessionId)
          || (typeof acp.isBusy === 'function' && acp.isBusy(sessionId));
        if (busy) {
          return fail('session-busy', '当前会话正在运行，这个 Agent 不支持插话；请等这一轮结束或先停止');
        }
        return performPrompt(payload);
      }
      // queue（也是缺省值）：同一会话的发送按到达顺序串行，等上一轮真正结束再开下一轮。
      const previous = promptTails.get(sessionId) || Promise.resolve();
      const task = previous.catch(() => {}).then(async () => {
        await waitForPromptTurn(sessionId);
        return performPrompt(payload);
      });
      const tail = task.catch(() => {});
      promptTails.set(sessionId, tail);
      tail.then(() => {
        if (promptTails.get(sessionId) === tail) promptTails.delete(sessionId);
      });
      return task;
    },

    async models(args) {
      const { sessionId } = payloadOf(args);
      const id = String(sessionId || '');
      const value = catalog ? catalog.sessionModels(id) : {};
      // ACP 的 configOptions / modes 才是真实模型目录；本地 JSON 只是离线兜底。
      const readOptions = () => (id && typeof acp.configOptions === 'function' ? acp.configOptions(id) : null);
      let options = readOptions();
      const canReplay = id && typeof acp.loadSession === 'function' && !loadedSessions.has(id)
        && (isV2() || !hasLocalHistory(id));
      if (canReplay
        && (!options || !Array.isArray(options.groups) || options.groups.length === 0)) {
        try {
          if (isV2()) hydrateEventsFromStore(id);
          if (isV2()) resetV2EventState(id);
          if (!events.has(id)) events.set(id, []);
          const cwd = sessionCwds.get(id);
          await acp.loadSession({ sessionId: id, ...(cwd ? { cwd } : {}) });
          loadedSessions.add(id);
        } catch { /* 会话可能还没落盘，目录仍可走全局缓存 */ }
        options = readOptions();
      }
      let live = typeof acp.models === 'function' ? acp.models() : null;
      // 新对话还没有会话号：会话级 configOptions 是空的，模型附加开关要读 session/list
      // 带回来的默认模型配置项。没有目录分组时本来就会列一次；分组已有但默认项还没读到时补一次。
      const needsDefaultOptions = !id && typeof acp.catalogConfigOptions === 'function'
        && acp.catalogConfigOptions().length === 0 && !defaultOptionsListTried;
      if (typeof acp.listSessions === 'function'
        && (!options || !Array.isArray(options.groups) || options.groups.length === 0)
        && (!live || !Array.isArray(live.groups) || live.groups.length === 0 || needsDefaultOptions)) {
        if (needsDefaultOptions) defaultOptionsListTried = true;
        try { await acp.listSessions(); } catch { /* 目录拿不到时继续走本地兜底 */ }
        live = typeof acp.models === 'function' ? acp.models() : null;
        if (id) options = readOptions();
      }
      const sourceGroups = (options && Array.isArray(options.groups) && options.groups.length > 0)
        ? options.groups
        : (live && Array.isArray(live.groups) && live.groups.length > 0)
          ? live.groups
          : value.groups;
      const groups = (Array.isArray(sourceGroups) ? sourceGroups : []).map((group) => ({
        ...group,
        id: group.id || group.provider,
        name: group.name || group.displayName,
      }));
      const selectionFromGroups = (modelId, optionView) => {
        const wanted = String(modelId || '');
        for (const group of groups) {
          const found = (Array.isArray(group.models) ? group.models : []).find((model) => model.id === wanted);
          if (!found) continue;
          let effort = '';
          const entries = optionView && Array.isArray(optionView.configOptions) ? optionView.configOptions : [];
          for (const entry of entries) {
            const label = `${entry?.id || ''} ${entry?.category || ''} ${entry?.type || ''}`;
            if (!/effort|thought/i.test(label)) continue;
            const candidate = String(entry?.currentValue ?? entry?.value ?? '');
            if (candidate) effort = candidate;
          }
          if (!effort && found.reasoning && typeof found.reasoning.defaultEffort === 'string') {
            effort = found.reasoning.defaultEffort;
          }
          return {
            provider: String(group.id || group.provider || ''),
            model: wanted,
            ...(effort ? { reasoningEffort: effort } : {}),
          };
        }
        return { provider: '', model: wanted };
      };
      let current = selections.get(id) || (options && options.current) || (live && live.current) || null;
      if (typeof current === 'string') current = selectionFromGroups(current, options);
      if (!current && value.defaultModel && typeof value.defaultModel === 'object') current = value.defaultModel;
      if (!current && groups.length > 0) {
        const first = groups[0];
        const firstModel = Array.isArray(first.models) ? first.models[0] : null;
        if (firstModel && firstModel.id) current = selectionFromGroups(firstModel.id, options);
      }
      const defaultModel = current && typeof current === 'object' ? current : (value.defaultModel || null);
      const groupProviders = groups.map((group) => String(group.id || group.provider || '')).filter(Boolean);
      const hostProviders = Array.isArray(value.routableProviders) ? value.routableProviders : [];
      // 静态目录的可路由名单与 ACP 实时分组可能来自两套 id 命名空间（deepseek vs codex）：
      // 完全不相交时按实时分组走，有交集时仍保留宿主名单的过滤语义。
      const disjoint = hostProviders.length > 0 && groupProviders.length > 0
        && !groupProviders.some((provider) => hostProviders.includes(provider));
      const routableProviders = hostProviders.length > 0 && !disjoint ? hostProviders : groupProviders;
      // ACP configOptions 里的布尔「速度」行翻成 App 的开关行（例如 Codex 快速模式）。
      // 只认 category=speed + type=boolean，不让 App 理解任何厂商字段名；值统一为 on/off。
      const optionRows = [];
      const optionText = (candidate) => (typeof candidate === 'string' ? candidate : '');
      const optionSource = !id && typeof acp.catalogConfigOptions === 'function'
        ? acp.catalogConfigOptions()
        : (options && options.configOptions);
      for (const entry of (Array.isArray(optionSource) ? optionSource : [])) {
        if (!entry || entry.category !== 'speed' || entry.type !== 'boolean' || !optionText(entry.id)) continue;
        optionRows.push({
          id: optionText(entry.id),
          title: optionText(entry.name) || optionText(entry.id),
          value: entry.currentValue === true ? 'on' : 'off',
          choices: [],
          kind: 'switch',
        });
      }
      return ok({
        current,
        defaultModel,
        default: defaultModel || value.default || null,
        routable: groups.length > 0 || value.routable === true,
        routableProviders,
        groups,
        failures: Array.isArray(value.failures) ? value.failures : [],
        ...(optionRows.length ? { options: optionRows } : {}),
      });
    },

    async attachment(args) {
      const { attachment } = payloadOf(args);
      const id = String(attachment?.attachmentId || '');
      const found = imageStore && id ? imageStore.get(id) : null;
      if (!found) return fail('attachment-not-found', '这张图片已经不在本机缓存里');
      const dims = imageStore.dims(id) || {};
      return ok({
        attachment: {
          ...attachment,
          mediaType: found.mediaType,
          bytes: found.bytes,
          ...(dims.width ? { width: dims.width } : {}),
          ...(dims.height ? { height: dims.height } : {}),
        },
        data: found.data.toString('base64'),
      });
    },

    /** /api/sessions/:id/prompt 是直接打 ACP 的本机入口，也要在插件的历史里留下同一轮。 */
    noteExternalPromptStart(sessionId, text) {
      if (!events.has(sessionId)) events.set(sessionId, []);
      pendingPromptTexts.set(sessionId, String(text || ''));
      const turn = (turns.get(sessionId) || 0) + 1;
      turns.set(sessionId, turn);
      note(sessionId, { type: 'turn/start', data: { turn } });
      note(sessionId, {
        type: 'user/message',
        data: {
          id: `u-${seq}`,
          role: 'user',
          content: [{ type: 'text', text: String(text || '') }],
          source: { kind: 'user' },
        },
      });
    },

    noteExternalPromptEnd(sessionId, stopReason) {
      // Claude 桌面端 / Cursor 的 v1 prompt 回包只有 messageId，没有 stopReason；等 state_update idle。
      if (!isV2() && stopReason !== undefined && stopReason !== null && isSessionRunning(sessionId)) {
        endTurn(sessionId, stopReason);
      }
    },

    async cancel(args) {
      const { sessionId } = payloadOf(args);
      const turn = turns.get(sessionId);
      await acp.cancel(sessionId);
      if (turns.get(sessionId) !== turn) return ok({});
      // v2 的 idle state_update 才是收尾点，这里再写一条会重复轮次边界。
      if (isV2()) settleAssistant(sessionId);
      else if (isSessionRunning(sessionId)) endTurn(sessionId, 'cancelled');
      else settleAssistant(sessionId);
      touchActivity(sessionId);
      return ok({});
    },

    async load(args) {
      const { sessionId, cwd } = payloadOf(args);
      if (isV2()) hydrateEventsFromStore(sessionId);
      if (isV2()) resetV2EventState(sessionId);
      if (!events.has(sessionId)) events.set(sessionId, []);
      if (typeof acp.loadSession === 'function') await acp.loadSession({ sessionId, cwd });
      loadedSessions.add(sessionId);
      return ok({ sessionId });
    },

    async create(args) {
      const { cwd, workspaceId, fastMode } = payloadOf(args);
      let target = typeof cwd === 'string' && cwd ? cwd : undefined;
      if (!target && workspaceId && registry && typeof registry.byId === 'function') {
        const found = registry.byId(String(workspaceId));
        if (found && found.ok && found.item && typeof found.item.path === 'string') target = found.item.path;
      }
      const created = await acp.newSession({ cwd: target, ...(fastMode === true ? { fastMode: true } : {}) });
      const sessionId = String(created?.sessionId || '');
      if (sessionId && store?.markDeliveryOrigin) {
        try { store.markDeliveryOrigin(sessionId); } catch { /* 无法记住源头时，投递回查保持未知 */ }
      }
      if (isV2()) resetV2EventState(sessionId);
      events.set(sessionId, []);
      meta.set(sessionId, { updatedAt: Date.now(), running: false, lastMessage: '' });
      loadedSessions.add(sessionId);
      return ok({ sessionId });
    },

    async rename(args) {
      const { sessionId, title } = payloadOf(args);
      await acp.setTitle(sessionId, title);
      titles.set(sessionId, String(title));
      // 标题变化也要走实时流：侧栏与手机聊天页都认 session/title。标题本体在投影里，
      // 这里只推信号，不重复落一条历史。
      if (events.has(sessionId)) broadcastOnly(sessionId, { type: 'session/title', data: { title: String(title) } });
      return ok({ title: String(title) });
    },

    /** 只在 ACP 真的声明并实现 session/fork 时走它；没有就明确失败，绝不本地伪造上下文。 */
    async fork(args) {
      const payload = payloadOf(args);
      const sourceId = String(payload.sessionId || '');
      if (!sourceId) return fail('bad-request', '需要 sessionId');
      const request = {
        sessionId: sourceId,
        ...(payload.atSeq !== undefined && payload.atSeq !== null ? { atSeq: payload.atSeq } : {}),
        ...(payload.increaseTitle !== undefined ? { increaseTitle: payload.increaseTitle } : {}),
      };
      const canFork = typeof acp.forkSession === 'function'
        && (typeof acp.can !== 'function' || acp.can('session/fork') === true);
      if (!canFork) return fail('host-unavailable', '当前 Agent 不支持会话分叉（session/fork）');
      try {
        const forked = await acp.forkSession(request);
        const newId = String(forked?.sessionId || '');
        if (!newId) return fail('host-unavailable', 'Agent 没有返回分叉后的会话 id');
        if (isV2()) resetV2EventState(newId);
        events.set(newId, []);
        meta.set(newId, { updatedAt: Date.now(), running: false, lastMessage: '' });
        loadedSessions.add(newId);
        return ok({ sessionId: newId });
      } catch (error) {
        return fail('host-unavailable', `当前 Agent 的会话分叉失败: ${error && error.message ? error.message : String(error)}`);
      }
    },

    /** 扫本机全部会话的 user / assistant 正文，命中数优先、同分按最新事件。 */
    async search(args) {
      const query = sanitizeSearchQuery(payloadOf(args).query);
      if (!query) return ok({ items: [], hasMore: false });
      const needle = query.toLowerCase();
      const ids = new Set();
      if (store && typeof store.list === 'function') {
        try {
          for (const id of store.list()) ids.add(String(id));
        } catch {
          // 坏索引就只搜本进程见过的会话。
        }
      }
      for (const id of events.keys()) ids.add(String(id));
      const matched = [];
      for (const id of ids) {
        let best = null;
        for (const entry of historyOf(id)) {
          if (entry.type !== 'user/message' && entry.type !== 'assistant/message' && entry.type !== 'assistant/chunk') continue;
          const text = textOfEvent(entry);
          if (!text) continue;
          const lower = text.toLowerCase();
          const count = lower.split(needle).length - 1;
          if (count < 1) continue;
          if (!best || count > best.count || (count === best.count && entry.seq > best.seq)) {
            best = { count, seq: entry.seq, text, at: lower.indexOf(needle) };
          }
        }
        if (best) matched.push({ sessionId: id, ...best });
      }
      matched.sort((a, b) => b.count - a.count || b.seq - a.seq
        || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
      const items = matched.slice(0, SEARCH_RESULT_LIMIT).map(({ sessionId, text, at }) => {
        const points = Array.from(text);
        const center = codePointIndexAt(text, at);
        const start = Math.max(0, Math.min(center - 60, points.length - SEARCH_SNIPPET_MAX_CODE_POINTS));
        return { sessionId, snippet: points.slice(start, start + SEARCH_SNIPPET_MAX_CODE_POINTS).join('') };
      });
      return ok({ items, hasMore: matched.length > items.length });
    },

    /** 会话级模型选择：ACP 门控通过才落，成功后刷新 models 与投影里的当前视图。 */
    async selectModel(args) {
      const payload = payloadOf(args);
      const sessionId = String(payload.sessionId || '');
      const provider = typeof payload.provider === 'string' ? payload.provider.trim() : '';
      const model = typeof payload.model === 'string' ? payload.model.trim() : '';
      if (!sessionId || !provider || !model) return fail('bad-request', '需要 { sessionId, provider, model }');
      const selected = {
        provider,
        model,
        ...(payload.reasoningEffort ? { reasoningEffort: String(payload.reasoningEffort) } : {}),
      };
      const canSelect = typeof acp.setModel === 'function'
        && (typeof acp.can !== 'function'
          || acp.can('session/set_model') === true
          || acp.can('session/set_config_option') === true);
      if (!canSelect) return fail('host-unavailable', '这台电脑的宿主不支持切换模型');
      try {
        await acp.setModel({ sessionId, ...selected });
      } catch (error) {
        return fail('host-unavailable', `切换模型失败: ${error && error.message ? error.message : String(error)}`);
      }
      selections.set(sessionId, selected);
      return ok({ selected: { ...selected } });
    },

    /**
     * 会话级模型附加选项写入（宿主布尔开关）。只认 ACP 当前 configOptions 里
     * 确实存在的行，不接收 App 编出来的 config id；值用 on/off，翻成布尔交给 ACP。
     */
    async setModelOption(args) {
      const payload = payloadOf(args);
      const sessionId = String(payload.sessionId || '');
      const optionId = typeof payload.optionId === 'string' ? payload.optionId.trim() : '';
      const value = typeof payload.value === 'string' ? payload.value.trim() : '';
      if (!sessionId || !optionId || !value) return fail('bad-request', '需要 { sessionId, optionId, value }');
      const view = typeof acp.configOptions === 'function' ? acp.configOptions(sessionId) : null;
      const entries = Array.isArray(view && view.configOptions) ? view.configOptions : [];
      const row = entries.find((entry) => entry && typeof entry.id === 'string' && entry.id === optionId);
      if (!row || row.type !== 'boolean') return fail('bad-request', '当前 Agent 没有这个模型选项');
      if (value !== 'on' && value !== 'off') return fail('bad-request', '这个模型选项只接受 on / off');
      const canSet = typeof acp.setConfigOption === 'function'
        && (typeof acp.can !== 'function' || acp.can('session/set_config_option') === true);
      if (!canSet) return fail('host-unavailable', '这台电脑的宿主不支持切换这个选项');
      try {
        await acp.setConfigOption({ sessionId, configId: optionId, value: value === 'on' });
      } catch (error) {
        return fail('host-unavailable', `切换选项失败: ${error && error.message ? error.message : String(error)}`);
      }
      return ok({ value: true });
    },

    async projections(args) {
      const sessionId = String(payloadOf(args).sessionId || '');
      const entries = historyOf(sessionId);
      const usage = usageOf(sessionId);
      const options = sessionId && typeof acp.configOptions === 'function' ? acp.configOptions(sessionId) : null;
      const overrideWindow = contextWindowOverrides.get(sessionId) || 0;
      const contextWindow = overrideWindow > 0 ? overrideWindow
        : Number.isFinite(options?.contextWindow) ? options.contextWindow
          : Number.isFinite(options?.maxContextTokens) ? options.maxContextTokens : 0;
      const pressureTokens = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
      let messageChars = 0;
      for (const entry of entries) messageChars += Array.from(textOfEvent(entry)).length;
      let planEvent = null;
      for (const entry of entries) {
        if (entry.type === 'plan' || entry.type === 'plan/updated'
          || (entry.data && entry.data.plan && typeof entry.data.plan === 'object')) planEvent = entry;
      }
      const rawPlan = planEvent ? (planEvent.data?.plan || planEvent.data) : null;
      const active = Boolean(rawPlan && rawPlan.active === true);
      const pending = rawPlan && typeof rawPlan.pending === 'boolean' ? rawPlan.pending : undefined;
      const plan = { active, ...(pending === undefined ? {} : { pending }) };
      const selected = selections.get(sessionId)
        || (options && options.current && typeof options.current === 'object' ? options.current : null);
      const imagePrompt = imagePromptState();
      return ok({
        asOfSeq: entries.length ? entries.at(-1).seq : 0,
        values: {
          title: titles.get(sessionId) || '',
          tokenUsage: { ...usage },
          sessionStats: {
            turns: turns.get(sessionId) || 0,
            steps: entries.filter((entry) => entry.type === 'assistant/chunk' || entry.type === 'assistant/message').length,
            llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
          },
          contextPressure: { contextWindow, pressureTokens, projectedTokens: pressureTokens },
          contextBreakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: Math.round(messageChars / 4) },
          plan,
          planMode: { ...plan },
          modelSelection: { next: selected || null, lastUsed: selected || null },
          // 只报告 Agent 自己说过的能力：true / false / null（未知，老适配或没声明的）。
          promptCapabilities: { image: imagePrompt },
          // 明确不能收图就不下发 attachments 上限，免得 App 把它当成可用能力。
          ...(imagePrompt === false ? {} : {
            imageLimits: {
              maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
              maxImagesPerMessage: 20,
              maxMessageImageBytes: DEFAULT_MAX_TOTAL_BYTES,
              maxImagePixels: 64_000_000,
              maxImageDimension: 8192,
              mediaTypes: [...ALLOWED_MEDIA_TYPES],
            },
          }),
        },
        // ACP 更新没有逐轮耗时字段；这几个值保持 0，并在此说明来源，不用时间戳拼数字。
        statsSource: {
          llmMs: 'ACP 事件没有 LLM 耗时字段，保持 0',
          toolMs: 'ACP 工具事件没有耗时字段，保持 0',
          ttftMs: 'ACP 没有 step/start 边界，推导不出首字延迟，保持 0',
          ttftSteps: 'ACP 没有 step/start 边界，无可用步数，保持 0',
          decodeMs: 'ACP 没有逐字时间戳差，保持 0',
          decodeTokens: 'ACP 没有单独的解码 token 计数，保持 0',
          turns: '本进程 turn/start 计数',
          steps: '本进程 assistant/chunk 与 assistant/message 事件条数',
          tokenUsage: 'ACP prompt 返回的 usage 四桶累加',
        },
      });
    },

    /** 本进程目录、见过的会话目录和登记过的工作区，共同构成路径白名单的根。 */
    roots() {
      return rootsOf();
    },

    dispose() {
      acp.off('update', dispatchUpdate);
      if (typeof acp.off === 'function') {
        acp.off('permission', onPermission);
        acp.off('permission-cancelled', onPermissionCancelled);
        acp.off('exit', onMirrorExit);
      }
      eventListeners.clear();
      backgroundJobs.clear();
      pendingApprovals.clear();
      approvalSummaries.clear();
      for (const sessionId of v2Sessions) disposeV2EventState(sessionId);
      v2Sessions.clear();
    },
  };
  // 桌面内部接口按属性名调用，不列入通用网关的会话动词。
  Object.defineProperties(api, {
    // 仅移动 stop 处理器通过已有权限门访问，不加入通用网关的动词表。
    cancelTurn: {
      configurable: true,
      value: async (args) => {
        const { sessionId, turn, requestId } = payloadOf(args);
        if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(turn) || turn <= 0
          || typeof requestId !== 'string' || !requestId || turns.get(sessionId) !== turn || !runningTurns.has(sessionId)) {
          return fail('stop-unconfirmed', '派单的原轮已不在执行');
        }
        // 适配器在实际取消点再比投递号。回执只确认请求，轮次收尾由该轮自己的事件落盘。
        if (typeof acp.cancelPromptIfCurrent !== 'function' || await acp.cancelPromptIfCurrent(sessionId, requestId) !== true) {
          return fail('stop-unconfirmed', '无法确认原投递仍可停止，请打开目标会话核对');
        }
        return ok({ accepted: true });
      },
    },
    connectionLost: {
      enumerable: false,
      value: connectionLost,
    },
    subscribe: {
      enumerable: false,
      value: (listener) => {
        if (typeof listener !== 'function') return () => {};
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
    },
    publishExternal: {
      enumerable: false,
      value: (sessionId, frame) => {
        const id = String(sessionId || '');
        if (!id || !frame || typeof frame !== 'object') return;
        if (!events.has(id)) events.set(id, []);
        note(id, frame, false);
      },
    },
    settleApproval: {
      enumerable: false,
      value: (rpcId, optionId) => {
        const outcome = /reject|deny|decline|refuse|cancel/i.test(String(optionId || ''))
          ? 'rejected'
          : 'approved';
        settleApproval(String(rpcId), outcome);
      },
    },
    setApprovalSettledListener: {
      enumerable: false,
      value: (listener) => {
        approvalSettledListener = typeof listener === 'function' ? listener : null;
      },
    },
    snapshot: {
      enumerable: false,
      value: (sessionId) => {
        const active = activeAssistant.get(sessionId);
        const current = meta.get(sessionId) || {};
        const jobs = backgroundJobs.get(sessionId);
        return {
          turn: active ? active.turn : (turns.get(sessionId) || 0),
          step: active ? active.step : 0,
          running: current.running === true || Boolean(active),
          streaming: Boolean(active),
          ...(jobs ? { jobs: [...jobs.values()] } : {}),
        };
      },
    },
  });
  return api;
}

/**
 * events.mux 帧源。外包帧是 { payload: { type:'session/event', sessionId, event } }，
 * 与插件 stream.js 的会话流同一口径：它按 sessionId 收窄、按 event.seq 去重续传，
 * 逐字增量不带 seq 也能直接上屏。设备级（payload 没 sessionId）只推清单相关信号、
 * 审批/提问帧和正文水位信号，别的宿主内部数据一律不转发。
 */
const DEVICE_EVENT_TYPES = new Set([
  'turn/start', 'turn/end', 'user/message', 'assistant/message', 'assistant/chunk',
  'session/title', 'session/disposed',
]);
const ANSWERABLE_FRAME_TYPES = new Set([
  'approval/requested', 'approval/asked', 'approval/resolved', 'approval/decided',
  'question/requested', 'question/resolved',
]);

/** 取消信号统一入口；abort 时立刻解订阅，别把订阅者留在镜像里等 GC。 */
function onAbort(signal, handler) {
  if (!signal) return () => {};
  signal.addEventListener('abort', handler, { once: true });
  if (signal.aborted) handler();
  return () => signal.removeEventListener('abort', handler);
}

/**
 * 订阅 → 帧队列的通用泵。首帧可以是异步取的形状（设备级清单基线要先读一次镜像），
 * 订阅在取首帧之前就建立，期间的实时事件排队等首帧写完，不会漏。
 */
async function* eventFrames({ signal, subscribe, opening, transform }) {
  const queue = [];
  let wake = null;
  let ended = Boolean(signal && signal.aborted);
  let unsubscribe = () => {};
  const release = () => { const resolve = wake; wake = null; if (resolve) resolve(); };
  const finish = () => { ended = true; unsubscribe(); release(); };
  const detach = onAbort(signal, finish);
  if (ended) { detach(); return; }
  unsubscribe = typeof subscribe === 'function' ? subscribe((value) => {
    if (ended || (signal && signal.aborted)) return;
    const frame = transform(value);
    if (!frame) return;
    queue.push(frame);
    release();
  }) : () => {};
  try {
    if (opening && !ended) {
      const first = typeof opening === 'function' ? opening() : opening;
      const resolved = first && typeof first.then === 'function' ? await first : first;
      if (Array.isArray(resolved)) {
        for (const frame of resolved) if (frame && !ended) yield frame;
      } else if (resolved && !ended) {
        yield resolved;
      }
    }
    while (!ended && !(signal && signal.aborted)) {
      while (queue.length && !ended) yield queue.shift();
      if (ended || (signal && signal.aborted)) break;
      await new Promise((resolve) => { wake = resolve; });
    }
  } finally {
    unsubscribe();
    detach();
  }
}

async function* muxFrames(args, signal, source, interactionBroker = null) {
  const payload = payloadOf(args);
  const sessionId = typeof payload.sessionId === 'string' && payload.sessionId ? payload.sessionId : '';
  const subscribe = source && typeof source.subscribe === 'function' ? source.subscribe.bind(source) : null;
  if (sessionId) {
    // eventFrames 先订阅再取快照。首次读、断线和本地溢出重订都从当前业务状态开始。
    const opening = () => {
      const snap = source && typeof source.snapshot === 'function' ? source.snapshot(sessionId) : null;
      const frames = [];
      if (snap && (snap.running || snap.streaming) && snap.turn > 0) {
        frames.push({ payload: { type: 'session/event', sessionId, event: { type: 'turn/start', time: Date.now(), data: { turn: snap.turn } } } });
      }
      if (!payload.parentSessionId && Array.isArray(snap?.jobs)) {
        frames.push({ payload: { type: 'session/jobs', sessionId, jobs: snap.jobs } });
      }
      if (interactionBroker && typeof interactionBroker.pendingFrames === 'function') {
        for (const frame of interactionBroker.pendingFrames(sessionId)) {
          frames.push({ payload: { type: 'session/event', sessionId, event: frame } });
        }
      }
      return frames;
    };
    yield* eventFrames({
      signal,
      // 镜像订阅回调是 (sessionId, entry) 两个参数；这里只把 entry 交给帧转换。
      subscribe: subscribe ? (listener) => subscribe((__sid, entry) => listener(entry)) : null,
      opening,
      transform: (entry) => {
        if (!entry || typeof entry !== 'object') return null;
        if ((entry.sessionId || sessionId) !== sessionId) return null;
        // 后台任务走 App 已有的整帧类型，不能包成 session/event（那条路不认 jobs）。
        if (entry.type === 'session/jobs') return !payload.parentSessionId && entry.sessionId === sessionId ? { payload: entry } : null;
        // tool/call 只为老插件留着；App 不认它，正文里的 tool-call 块才是唯一一张卡。
        if (entry.type === 'tool/call' || entry.type === 'session/summary') return null;
        return { payload: { type: 'session/event', sessionId, event: entry } };
      },
    });
  }
  // 设备级：会话清单基线 + 清单相关信号。正文帧由插件自己的水位/补发链处理。
  const opening = source && typeof source.list === 'function'
    ? (async () => {
        try {
          const listed = await source.list();
          const value = listed && listed.result && listed.result.value;
          const items = value && Array.isArray(value.items) ? value.items : [];
          if (!items.length) return null;
          return { payload: { type: 'session/summary', items } };
        } catch {
          return null;
        }
      })
    : null;
  yield* eventFrames({
    signal,
    subscribe: subscribe ? (listener) => subscribe((sid, entry) => listener([sid, entry])) : null,
    opening,
    transform: ([sid, entry]) => {
      if (!entry || typeof entry !== 'object') return null;
      const type = String(entry.type || '');
      if (ANSWERABLE_FRAME_TYPES.has(type)) return { payload: entry };
      if (type === 'session/summary' || type === 'session/queue' || type === 'session/projection' || type === 'session/jobs') {
        return { payload: entry };
      }
      if (DEVICE_EVENT_TYPES.has(type)) {
        return { payload: { type: 'session/event', sessionId: String(sid || ''), event: entry } };
      }
      return null;
    },
  });
}

async function* hostFrames(signal, workspaceRegistry) {
  const snapshot = workspaceRegistry && typeof workspaceRegistry.list === 'function' ? workspaceRegistry.list() : null;
  if (snapshot && !(signal && signal.aborted)) {
    yield {
      payload: {
        type: 'host/workspace',
        items: Array.isArray(snapshot.items) ? snapshot.items : [],
        ...(snapshot.revision === undefined ? {} : { revision: snapshot.revision }),
        ...(snapshot.emptyConfirmed === undefined ? {} : { emptyConfirmed: snapshot.emptyConfirmed === true }),
        ...(snapshot.generatedAt === undefined ? {} : { generatedAt: snapshot.generatedAt }),
      },
    };
  }
  // 工作区改动由插件自己的清单轮询收；这里不转发任何宿主内部结构，只保持流到取消。
  if (!signal || signal.aborted) return;
  await new Promise((resolve) => {
    const done = () => { signal.removeEventListener('abort', done); resolve(); };
    onAbort(signal, done);
  });
}

/** 宿主 apiProxy 的最小形状：成功要回 {result:{ok:true,value}}。 */
function createApiProxy(sessions, roots, catalog = null, workspace = null, workspaceBridge = null, eventSource = null, syncWorkspace = null, interactionBroker = null, nativeArchived = null, sessionArchive = null) {
  /** bridge 的方法是同步或异步信封；只转真正存在的函数，缺方法一律结构化失败，绝不调到 undefined。 */
  const bridged = (namespace, method, fn, shape) => (...args) => {
    const failure = (error) => fail(
      'host-unavailable',
      `工作区后端调用失败: ${namespace}.${String(method)}: ${error && error.message ? error.message : String(error)}`,
    );
    const wrapResult = (out) => {
      if (out && typeof out === 'object' && Object.prototype.hasOwnProperty.call(out, 'result')) {
        return shape && out.result.ok === true ? { result: { ok: true, value: shape(out.result.value) } } : out;
      }
      return ok(shape ? shape(out) : out);
    };
    try {
      const out = fn(...args);
      if (out && typeof out.then === 'function') return out.then(wrapResult, failure);
      return wrapResult(out);
    } catch (error) {
      return failure(error);
    }
  };
  const unavailable = (namespace, method) => async () => fail('host-unavailable', `后端还没接上: ${namespace}.${String(method)}`);
  /**
   * 宿主自己那份归档集合（Codex 的 thread/archive）。
   *
   * App 的归档视图 = 本地登记 ∪ 宿主原生那份：只写本地登记时桌面端不认（用户 2026-12-27 报的
   * 就是这一条）；只认原生那份又会让老版本留下的纯本地归档从归档页里消失。取并集两边都留。
   */
  const nativeArchivedNow = () => (nativeArchived instanceof Set ? [...nativeArchived] : []);
  const archivedIdsNow = () => {
    const ids = new Set();
    try {
      if (workspace && typeof workspace.archivedSessionIds === 'function') {
        for (const id of workspace.archivedSessionIds()) if (typeof id === 'string' && id) ids.add(id);
      }
    } catch { /* 登记读失败就先只报宿主那份 */ }
    for (const id of nativeArchivedNow()) if (typeof id === 'string' && id) ids.add(id);
    return [...ids];
  };
  const withArchivedIds = (envelope) => {
    const value = envelope && envelope.result && envelope.result.ok === true ? envelope.result.value : null;
    if (!value || typeof value !== 'object' || !Array.isArray(value.archivedSessionIds)) return envelope;
    const ids = new Set(value.archivedSessionIds);
    for (const id of nativeArchivedNow()) ids.add(id);
    return { ...envelope, result: { ...envelope.result, value: { ...value, archivedSessionIds: [...ids] } } };
  };
  const readWorkspace = async (request, read) => {
    const source = sessionArchive?.source?.();
    let stale = source === '';
    try {
      if (typeof syncWorkspace === 'function') await syncWorkspace();
    } catch {
      stale = true;
    }
    const reply = await read();
    if (reply?.result?.ok !== true) return reply;
    const mobile = request?.rpcId === 'mobile' && request.method === 'workspace.list';
    if (!stale && source === sessionArchive?.source?.()) return mobile ? ok({ ...reply.result.value, complete: true }) : reply;
    // 老插件只看 ok 和 items，不识别 stale。手机 RPC 直接报读失败，本机消费者仍能显示登记。
    if (mobile) return fail('host-workspace-list-degraded', '暂时无法读取完整的桌面工作区清单');
    return ok({ ...reply.result.value, stale: true, emptyConfirmed: false });
  };
  /**
   * 有原生归档的 Agent（Codex 桌面端）先把动作落到它自己那份，再写本地登记。
   *
   * 归档失败就整件事失败：不能让手机显示「已归档」而桌面侧栏还留着那条对话。
   * 取消归档是尽力而为——老版本留下的纯本地归档在 Codex 那边本来就没归档过，
   * 报错不该挡住用户把它从归档页里清掉。
   */
  const applyNativeArchive = async (sessionId, archived) => {
    let supported = false;
    try {
      supported = Boolean(sessionArchive) && typeof sessionArchive.supported === 'function'
        && sessionArchive.supported() === true;
    } catch {
      supported = false;
    }
    if (!supported || !sessionId) return { ok: true, skipped: true };
    try {
      await sessionArchive.set(sessionId, archived);
    } catch (error) {
      if (archived) return { ok: false, error: String(error && error.message ? error.message : error) };
      return { ok: true, failed: true };
    }
    return { ok: true };
  };

  return new Proxy({}, {
    get(_, namespace) {
      if (namespace === 'respond') {
        return (message) => {
          const envelope = isObject(message) ? message : {};
          const value = isObject(envelope.result?.value) ? envelope.result.value : {};
          const answers = isObject(value.answer) && Array.isArray(value.answer.answers) ? value.answer.answers : null;
          if (!interactionBroker || !answers) return { accepted: false, reason: 'not-pending' };
          return interactionBroker.answer({
            rpcId: envelope.rpcId,
            sessionId: value.sessionId,
            answers,
          });
        };
      }
      if (namespace === 'agentPresets') {
        // 桌面端没有「子代理预设」目录：列表按空返回，页面显示「没有预设」而不是报接口不可用；
        // 读取/选择这类需要预设文件的操作仍如实报不可用，不自造内容。
        return {
          list: async () => ok({ agents: [] }),
          read: unavailable('agentPresets', 'read'),
          select: unavailable('agentPresets', 'select'),
        };
      }
      if (namespace === 'interactions') {
        return {
          pendingCard: (sessionId) => (interactionBroker ? interactionBroker.pendingCard(String(sessionId || '')) : null),
          pending: (sessionId) => (interactionBroker ? interactionBroker.pendingFor(String(sessionId || '')) : []),
        };
      }
      if (namespace === 'sessions') {
        return new Proxy(sessions || {}, {
          get(target, method) {
            const fn = target[method];
            if (typeof fn !== 'function') return unavailable('sessions', method);
            // 手机上的原文只有这一层能改：Agent 没连上不是内部故障，要说得让用户知道
            // 该去电脑上点一下，而不是「加载失败」。其它错误照旧抛，不走这条。
            return async (...args) => {
              try {
                return await fn(...args);
              } catch (error) {
                if (error && error.code === 'agent-not-connected') {
                  return fail('agent-not-connected', '这台电脑上的 Agent 还没启动，请在电脑上打开 AI-HUB Server 点一下要用的 Agent。');
                }
                throw error;
              }
            };
          },
        });
      }
      if (namespace === 'workspace') {
        const base = {
          list: (request) => readWorkspace(request, () => {
            const snapshot = workspace && typeof workspace.list === 'function' ? workspace.list() : null;
            return ok({
              items: snapshot && Array.isArray(snapshot.items)
                ? snapshot.items
                : roots().map((item) => ({ path: item })),
              archivedSessionIds: archivedIdsNow(),
              pinnedSessionIds: workspace && typeof workspace.pinnedSessionIds === 'function' ? workspace.pinnedSessionIds() : [],
            });
          }),
          // 只读三件：清单、按 id 查、归档/置顶会话 id，都取自已实例化的工作区登记。
          byId: async (args) => {
            const workspaceId = String(payloadOf(args).workspaceId || '');
            const found = workspace && typeof workspace.byId === 'function' ? workspace.byId(workspaceId) : null;
            if (found && found.ok === true && found.item) return ok(found.item);
            return fail('not-found', `工作区不存在: ${workspaceId}`);
          },
          archivedSessionIds: async () => ok(
            archivedIdsNow(),
          ),
          pinnedSessionIds: async () => ok(
            workspace && typeof workspace.pinnedSessionIds === 'function' ? workspace.pinnedSessionIds() : [],
          ),
        };
        const readOnlyNames = new Set(['byId', 'archivedSessionIds', 'pinnedSessionIds']);
        if (workspaceBridge && typeof workspaceBridge === 'object') {
          return new Proxy(base, {
            get(target, method) {
              if (readOnlyNames.has(method)) return target[method];
              const fn = workspaceBridge[method];
              if (typeof fn === 'function') {
                const callBridge = bridged('workspace', method, fn.bind(workspaceBridge));
                 if (method === 'list') {
                  return (...args) => readWorkspace(args[0], async () => withArchivedIds(await callBridge(...args)));
                }
                if (method === 'archiveSession' || method === 'unarchiveSession') {
                  // 手机按归档/取消归档：先过 Agent 自己那份（Codex 的 thread/archive），
                  // 再写桌面端本地登记。顺序反了会出现「本地已归档、宿主没归档」的半截状态。
                  return async (...args) => {
                    const sessionId = String(payloadOf(args[0]).sessionId || '').trim();
                    const source = sessionArchive?.source?.();
                    if (source === '') return fail('agent-not-connected', '桌面 Agent 尚未连接');
                    const archived = method === 'archiveSession';
                    const native = await applyNativeArchive(sessionId, archived);
                    if (!native.ok) return fail('workspace-archive-failed', `桌面端归档失败：${native.error}`);
                    if (source !== sessionArchive?.source?.()) return fail('workspace-archive-failed', '归档期间桌面 Agent 已切换');
                    if (nativeArchived instanceof Set && !native.failed && !native.skipped) {
                      if (archived) nativeArchived.add(sessionId);
                      else nativeArchived.delete(sessionId);
                    }
                    return withArchivedIds(await callBridge(...args));
                  };
                }
                return callBridge;
              }
              if (typeof target[method] === 'function') return target[method];
              return unavailable('workspace', method);
            },
          });
        }
        // 写操作不能由手机触发；但缺方法必须结构化返回，不能让插件调到 undefined 变成 500。
        return new Proxy(base, {
          get(target, method) {
            if (typeof target[method] === 'function') return target[method];
            return unavailable('workspace', method);
          },
        });
      }
      if (namespace === 'host') {
        return new Proxy({}, {
          get(__, method) {
            const fn = workspaceBridge && (method === 'listDirectory' || method === 'createDirectory')
              ? workspaceBridge[method]
              : null;
            if (typeof fn === 'function') {
              // bridge 的 createDirectory 回路径字符串，与网关 directoryPicker 一致；
              // apiProxy.host 这条老协议按移动路由契约回 { path }。
              const shape = method === 'createDirectory' ? (value) => ({ path: value }) : null;
              return bridged('host', method, fn.bind(workspaceBridge), shape);
            }
            return unavailable('host', method);
          },
        });
      }
      if (namespace === 'llm') {
        return {
          providers: async () => ok(catalog ? catalog.providers() : { providers: [] }),
          models: async () => {
            const value = catalog ? catalog.models() : { groups: [] };
            return ok({
              ok: true,
              groups: (Array.isArray(value.groups) ? value.groups : []).map((group) => ({
                ...group,
                id: group.id || group.provider,
                name: group.name || group.displayName,
              })),
              ...(value.revision === undefined ? {} : { revision: value.revision }),
            });
          },
        };
      }
      if (namespace === 'events') {
        const source = eventSource || (sessions && typeof sessions.subscribe === 'function' ? sessions : null);
        return {
          mux: (args, requestSignal) => muxFrames(args, requestSignal, source, interactionBroker),
          host: (__args, requestSignal) => hostFrames(requestSignal, workspace),
        };
      }
      if (namespace === 'settings' || namespace === 'credentials') {
        // 桌面端没有把宿主设置整棵 / 凭据槽搬到手机：这里不是「服务器没起来」，
        // 而是产品边界。说清楚去哪配，别让 App 猜成版本太旧或显示「未设置 Key」。
        const message = namespace === 'settings'
          ? '桌面端请在电脑上的 AI-HUB Server 里配置设置；这台电脑不提供手机读写的宿主设置'
          : '桌面端请在电脑上的 AI-HUB Server 里配置渠道和密钥；这台电脑不提供手机代填的凭据';
        return new Proxy({}, {
          get() {
            return async () => fail('host-unavailable', message);
          },
        });
      }
      return new Proxy({}, {
        get(__, method) {
          return unavailable(String(namespace), method);
        },
      });
    },
  });
}

async function create({ dir, pkg, shell, id }) {
  const stamp = `${Date.now()}-${Math.random()}`;
  const services = shell.services || (shell.services = {});
  const dataDir = process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop');
  const acp = services.acpClient || null;
  // 语音识别服务跟桌面壳同生命周期，换代不重建；未配置时插件会如实回不可用。
  const speechToText = services.speechToText || (services.speechToText = createSpeechToText({
    packageDir: dir,
    configPath: path.join(dataDir, 'voice.json'),
    logger: shell.logger || console,
  }));
  // 服务跨代复用，但 provider 必须跟着当前包目录走。
  if (typeof speechToText.setPackageDir === 'function') speechToText.setPackageDir(dir);

  const historyStore = services.historyStore || (services.historyStore = createHistoryStore({ dir: path.join(dataDir, 'history') }));
  // 统计采集只认会话数据源；桌面端的会话历史在这份 historyStore，不在 DSH 的 $DSH_HOME/sessions。
  services.desktopHistory = historyStore;
  const imageStore = services.imageStore || (services.imageStore = createDesktopImageStore({ dir: path.join(dataDir, 'images') }));
  const modelCatalog = services.modelCatalog || (services.modelCatalog = createModelCatalog({
    configPath: path.join(dataDir, 'model-catalog.json'),
    acp,
  }));
  // 定时任务与网页版入口跟桌面壳同生命周期，换代只复用同一实例。
  const scheduleService = services.schedule || (services.schedule = createDesktopScheduleService({
    configPath: path.join(dataDir, 'schedule.json'),
  }));
  const hostWebService = services.hostWeb || (services.hostWeb = createHostWebService({}));
  const registry = services.desktopWorkspaceRegistry || (services.desktopWorkspaceRegistry = createWorkspaceRegistry({
    configPath: path.join(dataDir, 'workspaces.json'),
    initialRoots: [process.cwd()],
  }));
  if (!services.workspaceRegistry) {
    services.workspaceRegistry = {
      list: () => registry.list().items.map((item) => ({ id: item.workspaceId, ...item })),
      byId: (workspaceId) => registry.byId(String(workspaceId || '')),
      roots: () => registry.roots(),
      get archivedSessionIds() { return registry.archivedSessionIds(); },
      get pinnedSessionIds() { return registry.pinnedSessionIds(); },
    };
  }
  const pluginInventory = services.pluginInventory || (services.pluginInventory = createPluginInventory({
    configPath: path.join(dataDir, 'plugins.json'),
    packagesDir: path.resolve(process.cwd(), '.dsh-desktop', 'packages'),
  }));
  // 网关可能在镜像建好之前创建；先给它一张可变会话表，镜像就绪后再填进去。
  const gatewaySessions = services.gatewaySessions || {};
  if (!services.typertGateway) {
    services.typertGateway = createGatewayShim(pluginInventory, gatewaySessions, null, () => directoryPicker);
  }
  const hostCapabilities = services.hostCapabilities || (services.hostCapabilities = createHostCapabilities({
    workspaceRegistry: services.workspaceRegistry,
    modelCatalog,
    pluginInventory,
    imageStore,
    typertGateway: services.typertGateway,
    llm: services.llm,
    schedule: scheduleService,
  }));

  /**
   * Codex 原生归档：`thread/archive` 把线程挪进 Codex 自己的 archived_sessions，桌面端侧栏
   * 立刻收起。只有声明了 `session/archive` 的适配器才走这条路（其它 Agent / 老适配器退回
   * 只写本地登记，行为与改动前一致）。
   */
  const nativeArchived = new Set();
  const archiveSource = typeof services.currentAgentInfo === 'function' ? () => {
    const id = services.currentAgentInfo()?.id;
    return typeof id === 'string' && id.trim() ? `desktop:${id.trim()}` : '';
  } : undefined;
  const sessionArchive = acp ? {
    source: archiveSource,
    supported: () => {
      try {
        return acp.connected === true && typeof acp.can === 'function' && acp.can('session/archive') === true;
      } catch {
        return false;
      }
    },
    set: (sessionId, archived) => {
      if (archived) {
        if (typeof acp.archiveSession !== 'function') throw new Error('当前 Agent 不支持归档');
        return acp.archiveSession(sessionId);
      }
      if (typeof acp.unarchiveSession !== 'function') throw new Error('当前 Agent 不支持取消归档');
      return acp.unarchiveSession(sessionId);
    },
  } : null;

  // 工作区写桥接是可选模块：没装上时下面所有写动词都走结构化的 host-unavailable。
  // 项目同步跟着当前代走：读写都先和 Codex 桌面端的项目清单对齐。
  const projectSync = createProjectSync({ acp, registry });
  let workspaceBridge = null;
  try {
    const { createWorkspaceBridge } = require('./workspace-bridge.js');
    if (typeof createWorkspaceBridge === 'function') {
      workspaceBridge = createWorkspaceBridge({ registry, projects: projectSync, archiveSource });
    }
  } catch {
    // 模块还没落盘，保留只读能力即可，不能调到 undefined。
  }

  // 目录浏览与建子目录门面：路径校验与落盘形状全交给 bridge，与插件自带 browse 对齐。
  const directoryPicker = workspaceBridge && typeof workspaceBridge.listDirectory === 'function'
    ? {
        capability: () => ({ kind: 'browse' }),
        list: (payload) => workspaceBridge.listDirectory(payload),
        createDirectory: (payload) => workspaceBridge.createDirectory(payload),
      }
    : null;
  services.directoryPicker = directoryPicker;
  if (typeof hostCapabilities.setService === 'function') {
    hostCapabilities.setService('directoryPicker', directoryPicker);
  }

  // 配对模块必须在任何插件模块加载之前设好数据目录：凭据库的路径在模块加载时定死。
  let pairing = null;
  try {
    const pairingModule = require('./dsh-pairing.js');
    pairingModule.prepareDataDir(dataDir);
    pairing = pairingModule.loadRuntime({ dir });
    const state = pairing.core.loadState();
    // 局域网端口只在桌面自己分配了（≥1024）时采纳；插件宿主接管后这一格归插件的 sidecar，
    // 不能再把 0 写进状态——插件侧对 <1024 的端口直接拒收，局域网就永远起不来。
    const envLanPort = Number(process.env.DSH_DESKTOP_LAN_PORT || 0) || 0;
    if (envLanPort >= 1024) state.lanPort = envLanPort;
    // 一台电脑对外多台设备：手机看到的名字就是槽位名，不是机器主机名。
    if (process.env.DSH_DESKTOP_DEVICE_NAME) state.name = process.env.DSH_DESKTOP_DEVICE_NAME;
    // 插件宿主接管网络时，启用状态归插件（sidecar / 隧道都由它起）；旧适配层那条自己开
    // 局域网桥的老路才需要把它按下去，否则重启后远程控制会被无端关掉。
    if (process.env.DSH_DESKTOP_PLUGIN_HOST !== '1') state.enabled = false;
    pairing.state = state;
    if (!services.pairingManager) {
      const { createPairingManager } = require('./pairing-manager.js');
      services.pairingManager = createPairingManager({
        runtime: pairing,
        state,
        credentials: pairing.credentials,
        core: pairing.core,
        logger: shell.logger || console,
      });
    }
  } catch (error) {
    process.stderr.write(`桌面端配对能力未装载: ${error.message}\n`);
  }

  const { registerMobileRoutes } = await import(
    `${pathToFileURL(path.join(dir, 'lib', 'routes', 'mobile-api.js')).href}?v=${stamp}`
  );
  const { createGuarded } = await import(
    `${pathToFileURL(path.join(dir, 'lib', 'mobile', 'guarded.js')).href}?v=${stamp}`
  );
  const { authOutcome } = await import(
    `${pathToFileURL(path.join(dir, 'lib', 'mobile', 'auth.js')).href}?v=${stamp}`
  );

  const interactionBroker = services.interactionBroker || null;
  const mirror = acp ? createSessionMirror(acp, historyStore, modelCatalog, imageStore, registry, interactionBroker, nativeArchived) : null;
  if (mirror) {
    const originalRoots = mirror.roots.bind(mirror);
    mirror.roots = () => [...new Set([...registry.roots(), ...originalRoots()])];
    services.sessionMirror = mirror;
    Object.assign(gatewaySessions, mirror);
    if (interactionBroker && typeof interactionBroker.setPublisher === 'function') {
      interactionBroker.setPublisher((sessionId, frame) => mirror.publishExternal(sessionId, frame));
    }
    services.settleApproval = (rpcId, optionId) => mirror.settleApproval(rpcId, optionId);
    if (typeof mirror.setApprovalSettledListener === 'function') {
      mirror.setApprovalSettledListener((rpcId) => {
        if (typeof services.clearApproval === 'function') services.clearApproval(rpcId);
      });
    }
  }
  // 厂商适配器→核心的通用交互请求。中间层负责挂起与补卡，这里只做 ACP 回包。
  const interactionIds = new Map();
  const onAcpInteraction = (request) => {
    const respond = request && typeof request.respond === 'function' ? request.respond : null;
    if (!respond) return;
    const sessionId = String(request.sessionId || '');
    const questions = Array.isArray(request.questions) ? request.questions : [];
    if (!interactionBroker || !sessionId || questions.length === 0) {
      respond({ outcome: 'declined', reason: 'unsupported' });
      return;
    }
    const acpId = String(request.id ?? '');
    const promise = interactionBroker.ask({
      sessionId,
      questions,
      timeoutMs: Number(request.timeoutMs) || 0,
    });
    if (acpId) interactionIds.set(acpId, promise.rpcId);
    promise.then((result) => {
      if (acpId) interactionIds.delete(acpId);
      if (result.outcome === 'answered') {
        respond({ outcome: 'submitted', values: interactionValues(result.answers) });
      } else {
        respond({
          outcome: result.outcome,
          ...(result.reason ? { reason: result.reason } : {}),
        });
      }
    }, () => {
      if (acpId) interactionIds.delete(acpId);
      respond({ outcome: 'declined', reason: 'failed' });
    });
  };
  const onAcpInteractionCancelled = (event) => {
    if (!event || event.id == null) return;
    const rpcId = interactionIds.get(String(event.id));
    if (rpcId) interactionBroker.cancel(rpcId);
  };
  const onAcpExit = () => {
    if (interactionBroker && typeof interactionBroker.cancelAll === 'function') {
      interactionBroker.cancelAll('disconnected');
    }
  };
  if (acp && typeof acp.on === 'function') {
    acp.on('interaction', onAcpInteraction);
    acp.on('interaction-cancelled', onAcpInteractionCancelled);
    acp.on('exit', onAcpExit);
  }
  // 执行器挂在跨代复用的 schedule 实例上：换代只刷新这里的注入，不重建目录或定时器。
  startScheduleExecutor(scheduleService, { acp, mirror, registry });
  const ctx = {
    get: (name) => hostCapabilities.get(name) || services[name] || null,
    speechToText,
    logger: shell.logger || console,
    webServer: {
      port: Number(process.env.DSH_DESKTOP_PORT || 0) || 0,
      host: '127.0.0.1',
      register() {},
      registerUpgrade() {},
    },
    apiProxy: createApiProxy(
      mirror,
      mirror ? () => mirror.roots() : registry.roots,
      modelCatalog,
      registry,
      workspaceBridge,
      mirror,
      () => projectSync.sync(),
      interactionBroker,
      nativeArchived,
      sessionArchive,
    ),
  };
  services.apiProxy = ctx.apiProxy;
  // 升级请求发生在注册之后，给外壳留一个“当前代上下文”的取值口，换代后自然指向新代。
  services.currentContext = ctx;
  // 预览/mux/语音升级流由核心服务的单例提供；这里只发布它需要的本机依赖。
  const presented = (req) => {
    const header = req && req.headers && req.headers['x-dsh-device-credential'];
    if (typeof header === 'string' && header.trim()) return header.trim();
    const auth = req && req.headers && req.headers.authorization ? String(req.headers.authorization) : '';
    return auth.replace(/^Bearer\s+/i, '').trim();
  };
  const upgradeOutcome = (req) => {
    const outcome = authOutcome(req);
    if (outcome && outcome.record) req.__dshRecord = outcome.record;
    return outcome;
  };
  let upgradePermission = null;
  let permModule = null;
  try {
    permModule = await import(
      `${pathToFileURL(path.join(dir, 'lib', 'mobile', 'permissions.js')).href}?v=${stamp}`
    );
    if (pairing && typeof permModule.createUpgradePermission === 'function') {
      upgradePermission = permModule.createUpgradePermission({
        credentials: pairing.credentials,
        instanceId: pairing.state.instanceId,
        presentedCredential: presented,
      });
    }
  } catch { /* 权限模块缺失时升级流仍会明确失败，不影响普通会话 */ }
  services.upgradeDeps = {
    authorized: (req) => upgradeOutcome(req).ok === true,
    recordOf: (req) => upgradeOutcome(req).record || null,
    protectedPorts: () => [
      Number(process.env.DSH_DESKTOP_PORT || 0) || 0,
      Number(process.env.DSH_DESKTOP_LAN_PORT || 0) || 0,
    ].filter(Boolean),
    ownWebPort: () => Number(process.env.DSH_DESKTOP_PORT || 0) || 0,
    ownWebHost: () => '127.0.0.1',
    instanceId: pairing ? pairing.state.instanceId : '',
    credentials: pairing ? pairing.credentials : null,
    speechToText,
    permission: upgradePermission,
    resolvePermission: permModule ? permModule.resolvePermission : null,
    hasPermission: permModule ? permModule.hasPermission : null,
  };

  const routes = [];
  const upgrades = [];
  const deps = {
    registerRoute: (route) => {
      routes.push(route.path);
      if (typeof shell.registerGenerationRoute === 'function') {
        shell.registerGenerationRoute(id, {
          ...route,
          handler: (req, res) => route.handler(req, res),
        });
      }
    },
    registerUpgradeRoute: (route) => {
      upgrades.push(route.path);
      if (typeof shell.registerGenerationUpgrade === 'function') {
        shell.registerGenerationUpgrade(id, route);
      }
    },
    guarded: createGuarded(ctx, authOutcome, null, pairing ? pairing.guardedExtras(pairing, pairing.state, pairing.credentials) : {}),
    state: pairing ? pairing.state : { enabled: false, relayUrl: null, instanceId: '', pairingCode: '', pairingTicket: '', pairingPolicy: 'code' },
    hostMetadata: () => ({}),
    // 桌面 core 知道当前激活的是谁；这里必须显式给函数（哪怕暂时返回 null），
    // 路由层才分得清「桌面还没连 Agent」和「DSH 宿主自己就是 Agent」。
    agentInfo: () => {
      try {
        const read = shell.services && shell.services.currentAgentInfo;
        return typeof read === 'function' ? read() : null;
      } catch {
        return null;
      }
    },
    getSidecarSnapshot: () => ({}),
    safeLanCandidates: pairing ? pairing.lanCandidates : () => [],
    safeIpv6Candidates: pairing ? pairing.ipv6Candidates : () => [],
    lanPortInUse: () => Number(process.env.DSH_DESKTOP_LAN_PORT || 0) || 0,
    // 预览升级由核心服务的单例提供；这里只做委托，换代不会摘掉已建立的流。
    preview: {
      handleUpgrade: (req, socket, head) => {
        const servicesRef = shell.services || {};
        const upgrade = servicesRef.hostUpgrades;
        if (upgrade && upgrade.preview && typeof upgrade.preview.handleUpgrade === 'function') {
          return upgrade.preview.handleUpgrade(req, socket, head);
        }
        socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      },
    },
    hostWeb: hostWebService.handle,
    muxOwnedByShell: true,
    getVoiceContext: () => ctx,
  };

  registerMobileRoutes(pairing ? pairing.buildMobileDeps(deps, pairing, pairing.state) : deps);

  return {
    version: String(pkg.version || '0.0.0'),
    async health() {
      return {
        ok: true,
        plugin: pkg.name,
        version: pkg.version,
        routes: routes.length,
        upgrades: upgrades.length,
        acp: Boolean(acp),
      };
    },
    async dispose() {
      if (acp && typeof acp.off === 'function') {
        acp.off('interaction', onAcpInteraction);
        acp.off('interaction-cancelled', onAcpInteractionCancelled);
        acp.off('exit', onAcpExit);
      }
      if (mirror) mirror.dispose();
      stopScheduleExecutor(scheduleService);
      if (typeof shell.unregisterGeneration === 'function') shell.unregisterGeneration(id);
    },
  };
}

module.exports = { create, createSessionMirror, createApiProxy, startScheduleExecutor, stopScheduleExecutor };
