'use strict';

// turn/start 写出后保留同一个 RPC，回执迟到时仍按它给出的厂商轮号归账。
// 共享连接中断后只读原厂商轮号，原进程退出或该轮明确结束才写入执行结局。
// 普通派单也从原 turn/start 回执认领结束；提前到达的厂商通知等到回执后再归轮。
// 2026-12-29：派单停止只用本次 turn/start 回执的真实轮号，迟到的旧轮结束不关闭新轮。
// 2026-12-29：项目清单读完全部游标才给工作区对账，项目读取失败仍可返回独立的线程清单。
// 2026-12-29：移动清单须读完正常和归档两册，已被宿主列过的线程缺席时不再拿缓存补回。
// 2026-12-15：Codex 桌面端适配器。桌面端本身没有 ACP：它启动后连一个共享的 Codex app-server
// （由本适配器负责启动），自己的会话也落在那个服务里。这里对外伪装成 ACP v2 stdio Agent，
// 把 session/* 翻成 thread/* / turn/*；同一套共享服务让 App 和桌面窗口看到同一批会话。
// 该路径依赖 Codex 桌面端未公开的 CODEX_APP_SERVER_WS_URL 启动开关，版本变化时需要重测。
// 2026-12-27：接入 Codex 的快速模式（serviceTier）：模型清单给快速档才出「快速模式」开关，
// 用 thread/settings/update 立即落线程设置，旧版 app-server 不支持时留给下一轮 turn/start。
// 2026-12-16：断线自动重连；权限按用户选择授予；模型/推理强度随下一轮下发；历史补全到工具过程。
// 同日再补：阻塞提问与表单/链接请求改走 dsh/interaction/request；审批卡片带上命令、文件与权限摘要。
// 2026-12-20：connect() 不再自动打开或重启桌面端，改为给出 desktopNotice()，用户点按钮才执行。
// 2026-12-20：端口被占时先看占它的是谁：还是我们的 Codex 服务就直接接管（同一地址、会话还在），
// 只有真被别的程序占了才换端口——换端口才是那个会让桌面端必须重启的情况。
// 2026-12-24：Windows 读不到桌面端启动环境变量，记下我们带正确地址拉起的进程号，
// 避免刚点完「打开 / 重启」又立刻提示「要重启一次」。
// 2026-12-26：共享 app-server 不随适配器普通 close / 换代被杀；历史每次 resume 重放，
// 审批加超时，桌面端自己发起的轮次也向 App 推 running/idle。Windows 路径只有单测假体，真机未验。
// 2026-12-28：Windows 真机确认 WindowsApps 里的内置 CLI 与桌面应用都不能直接 spawn（EPERM）：
// 启动前把内置 CLI 准备成数据目录副本，桌面应用改走应用执行别名，进程检测仍用真实进程名。
// 2026-12-26：Windows 上经 npm 装的 codex.cmd 由 windows-shell.js 包 cmd.exe 后启动。
// 2026-12-27：开关打开后，检测到用户手动打开 Codex 桌面端且连的是别的服务，就带本次地址自动
// 重开一次；连续三次不成或 30 秒内不重复，免得和用户抢窗口。
// 2026-12-27：归档接上 Codex 自己那份——session/archive|unarchive 翻成 thread/archive|unarchive；
// 清单按调用方要求带回归档线程（App 的归档页），桌面窗口自己的列表仍然只拿未归档的。
// 2026-12-27：项目清单接通 project/list|create|update|delete|move，App 与 Codex 侧栏共用同一份工作区。
// 2026-12-28：审计修「已接上」误判：验服务实测可用、只接管带本方标记的服务、遍历全部主进程、共享服务 detached 保活。
// 2026-12-28：会话冲突只在实测到「另一边占着会话」错误时提示；本方占用提供手动释放入口，不误报。
// 2026-12-28：未打开的提示降为中性提醒（info）并缩短正文：不影响远程，只是想在桌面上也看时可点开。
// 2026-12-30：修 Windows 反复自动重开——应用执行别名只是中转启动器，它的 PID 会立刻退出，
// 不能再当真实窗口进程号；改按 tasklist 里的真实 ChatGPT.exe PID 认，探测失败按未知不动窗口，
// 自动重开在每次确认接上后最多一次，接不上就收手。

const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomBytes, randomUUID } = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: defaultSpawn, execFile: defaultExecFile } = require('node:child_process');
const { detectCodexDesktop, prepareCodexDesktopCli } = require('../codex-desktop-install.js');
const { readProjectPages } = require('../desktop-project-list.js');
const { wrapShellCommand } = require('../windows-shell.js');

const NAME = 'codex-desktop-vendor-adapter';
const VERSION = '0.1.0';
/** 我们自己起的共享 app-server 的归属标记，端口认领时核对，避免接管 Codex 自启或 IDE 的服务。 */
const OWNER_ENV_NAME = 'DSH_CODEX_APP_SERVER_OWNER';
const APPROVAL_OPTIONS = Object.freeze([
  { optionId: 'allow', kind: 'allow_once', name: '允许' },
  { optionId: 'reject', kind: 'reject_once', name: '拒绝' },
]);
const DEFAULT_INTERACTION_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RECONNECT_ATTEMPTS = 3;
const AUTO_RECONNECT_COOLDOWN_MS = 30 * 1000;
const DEFAULT_AUTO_RECONNECT_INTERVAL_MS = 5000;
const MAX_FILE_CHANGE_CACHE = 200;
const MAX_ATTACHMENTS = 200;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const SESSION_TITLE_MAX_CODE_POINTS = 80;
const ELICITATION_FORM_MODES = new Set(['form', 'openai/form', 'openaiForm']);
const URL_QUESTION_ID = 'url';
const SKIPPED_ANSWER = '（跳过）';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 会话名优先用 Codex 自己起的名字；没改过名时退回首条消息预览（截短，避免整段正文当标题）。 */
function sessionTitleOf(thread, fallback = '') {
  const named = text(thread && (thread.name ?? thread.title));
  if (named) return named;
  const previous = text(fallback);
  if (previous) return previous;
  const preview = isObject(thread) ? text(thread.preview).replace(/\s+/g, ' ') : '';
  if (!preview) return '';
  const points = Array.from(preview);
  return points.length > SESSION_TITLE_MAX_CODE_POINTS
    ? `${points.slice(0, SESSION_TITLE_MAX_CODE_POINTS).join('')}…`
    : preview;
}

function interactionAnswers(value) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim());
  }
  const single = text(value);
  return single ? [single] : [];
}

// ACP v2 把客户端能力放在 capabilities，v1 放在 clientCapabilities；两处都认。
function clientDeclaresInteractions(params) {
  for (const capabilities of [params.capabilities, params.clientCapabilities]) {
    if (!isObject(capabilities) || !isObject(capabilities.interactions)) continue;
    if (capabilities.interactions.request === true) return true;
  }
  return false;
}

function userInputQuestions(raw) {
  return (Array.isArray(raw) ? raw : []).map((question, index) => {
    if (!isObject(question)) return null;
    const id = text(question.id) || `q${index + 1}`;
    const prompt = text(question.question) || text(question.header) || id;
    if (!prompt) return null;
    const options = (Array.isArray(question.options) ? question.options : [])
      .map((option) => {
        if (!isObject(option)) return null;
        const label = text(option.label);
        const description = text(option.description);
        return label ? { label, ...(description ? { description } : {}) } : null;
      })
      .filter(Boolean);
    return {
      id,
      question: prompt,
      ...(text(question.header) ? { header: text(question.header) } : {}),
      ...(options.length ? { options } : {}),
    };
  }).filter(Boolean);
}

function schemaEnumChoices(spec) {
  const choices = [];
  if (Array.isArray(spec.enum)) {
    for (const value of spec.enum) choices.push({ label: String(value), value });
  } else if (Array.isArray(spec.oneOf)) {
    for (const item of spec.oneOf) {
      if (!isObject(item) || !Object.prototype.hasOwnProperty.call(item, 'const')) continue;
      const label = text(item.title) || String(item.const);
      choices.push({
        label,
        value: item.const,
        ...(text(item.description) ? { description: text(item.description) } : {}),
      });
    }
  }
  return choices;
}

function elicitationField(id, spec, required) {
  const title = text(spec.title) || text(spec.description) || id;
  const description = text(spec.description);
  const detail = [
    description && description !== title ? description : '',
    required ? '' : '可选',
  ].filter(Boolean).join('\n');
  const build = (options = null, multiSelect = false) => ({
    id,
    question: title,
    ...(detail ? { detail } : {}),
    ...(options ? { options } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
  });
  const optionList = (choices) => choices.map(({ label, description: hint }) => ({
    label,
    ...(hint ? { description: hint } : {}),
  }));
  const enumField = (choices) => ({
    question: build(optionList(choices)),
    kind: 'enum',
    labelToValue: new Map(choices.map((choice) => [choice.label, choice.value])),
    type: 'string',
  });
  const type = text(spec.type);
  const choices = schemaEnumChoices(spec);
  if (!type) return choices.length ? enumField(choices) : null;
  if (type === 'boolean') {
    return {
      question: build([{ label: '是' }, { label: '否' }]),
      kind: 'boolean',
      type,
    };
  }
  if (type === 'string') {
    if (['binary', 'byte', 'base64', 'data-url', 'dataurl'].includes(text(spec.format).toLowerCase())) {
      return null;
    }
    return choices.length ? enumField(choices) : { question: build(), kind: 'string', type };
  }
  if (type === 'number' || type === 'integer') {
    return { question: build(), kind: 'number', type };
  }
  if (type === 'array') {
    const items = isObject(spec.items) ? spec.items : null;
    const itemChoices = items ? schemaEnumChoices(items) : [];
    if (!itemChoices.length) return null;
    return {
      question: build(optionList(itemChoices), true),
      kind: 'multi-enum',
      labelToValue: new Map(itemChoices.map((choice) => [choice.label, choice.value])),
      type,
    };
  }
  return null;
}

function elicitationFormFields(params) {
  const schema = isObject(params.requestedSchema) ? params.requestedSchema : null;
  const properties = schema && isObject(schema.properties) ? schema.properties : null;
  if (!properties) return null;
  const required = new Set((Array.isArray(schema.required) ? schema.required : [])
    .map((key) => text(key))
    .filter(Boolean));
  const fields = [];
  for (const [id, spec] of Object.entries(properties)) {
    if (!isObject(spec)) return null;
    const field = elicitationField(id, spec, required.has(id));
    // 嵌套对象、文件和没见过的 schema 一律整单拒绝，不硬塞成文本。
    if (!field) return null;
    fields.push({ id, ...field });
  }
  return fields.length ? fields : null;
}

function elicitationFormContent(fields, values) {
  const content = {};
  for (const field of fields) {
    const answers = interactionAnswers(values[field.id]);
    if (!answers.length) continue;
    if (answers.length === 1 && answers[0] === SKIPPED_ANSWER) continue;
    if (field.kind === 'boolean') {
      if (answers[0] === '是') content[field.id] = true;
      else if (answers[0] === '否') content[field.id] = false;
      continue;
    }
    if (field.kind === 'number') {
      const number = Number(answers[0]);
      if (!Number.isFinite(number)) continue;
      content[field.id] = field.type === 'integer' ? Math.trunc(number) : number;
      continue;
    }
    if (field.kind === 'enum') {
      if (field.labelToValue.has(answers[0])) content[field.id] = field.labelToValue.get(answers[0]);
      continue;
    }
    if (field.kind === 'multi-enum') {
      const picked = answers
        .filter((label) => field.labelToValue.has(label))
        .map((label) => field.labelToValue.get(label));
      if (picked.length) content[field.id] = picked;
      continue;
    }
    content[field.id] = answers[0];
  }
  return content;
}

function permissionSummary(permissions) {
  const parts = [];
  const fileSystem = isObject(permissions.fileSystem) ? permissions.fileSystem : null;
  if (fileSystem) {
    const read = (Array.isArray(fileSystem.read) ? fileSystem.read : []).map(rawPath).filter(Boolean);
    const write = (Array.isArray(fileSystem.write) ? fileSystem.write : []).map(rawPath).filter(Boolean);
    if (read.length) parts.push(`读取 ${read.join('、')}`);
    if (write.length) parts.push(`写入 ${write.join('、')}`);
    for (const entry of Array.isArray(fileSystem.entries) ? fileSystem.entries : []) {
      if (!isObject(entry)) continue;
      const pathSpec = isObject(entry.path) ? entry.path : {};
      const target = rawPath(pathSpec.path) || rawPath(pathSpec.pattern) || rawPath(pathSpec.value);
      if (!target) continue;
      const access = text(entry.access) || 'read';
      parts.push(`${access === 'write' ? '写入' : access === 'deny' ? '禁止' : '读取'} ${target}`);
    }
  }
  const network = isObject(permissions.network) ? permissions.network : null;
  if (network) parts.push(network.enabled === false ? '网络：禁止' : '网络：允许');
  return parts.join('；');
}

function fileChangeTitle(paths) {
  if (!paths.length) return '文件修改';
  if (paths.length === 1) return `修改文件：${paths[0]}`;
  return `修改 ${paths.length} 个文件：${paths.slice(0, 3).join('、')}${paths.length > 3 ? ' 等' : ''}`;
}

// 路径按原样保留，末尾空格也是目录名的一部分，不能当普通文本去掉。
function rawPath(value) {
  return typeof value === 'string' ? value : '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mimeOfPath(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

function findFreePort(netModule = net) {
  return new Promise((resolve, reject) => {
    const server = netModule.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('没有空闲端口'))));
    });
  });
}

function socketText(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  if (data && typeof data.text === 'function') return null;
  return String(data == null ? '' : data);
}

function openSocket(url, WebSocketImpl) {
  if (typeof WebSocketImpl !== 'function') return Promise.reject(new Error('当前运行时没有 WebSocket 客户端'));
  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new WebSocketImpl(url);
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const cleanup = () => {
      if (typeof socket.removeEventListener === 'function') {
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
      } else if (typeof socket.off === 'function') {
        socket.off('open', onOpen);
        socket.off('error', onError);
      }
    };
    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (event) => {
      if (settled) return;
      settled = true;
      cleanup();
      const message = event && (event.message || event.error?.message) ? String(event.message || event.error.message) : 'WebSocket 连接失败';
      reject(new Error(message));
    };
    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
    } else if (typeof socket.on === 'function') {
      socket.on('open', onOpen);
      socket.on('error', onError);
    } else {
      reject(new Error('WebSocket 客户端缺少事件接口'));
    }
  });
}

function attachSocket(socket, onText) {
  const handler = (data) => {
    if (data && typeof data.text === 'function') {
      Promise.resolve(data.text()).then((value) => onText(value), () => {});
      return;
    }
    const value = socketText(data);
    if (value !== null) onText(value);
  };
  if (typeof socket.addEventListener === 'function') socket.addEventListener('message', (event) => handler(event.data));
  else if (typeof socket.on === 'function') socket.on('message', handler);
}

function loopbackPortOf(url) {
  const match = /^ws:\/\/127\.0\.0\.1:(\d+)\/?$/i.exec(text(url));
  const port = match ? Number(match[1]) : 0;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
}

function tcpPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* 已断开 */ }
      resolve(open);
    };
    socket.setTimeout(400);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

/**
 * 「这边服务真的能用」的实测：端口在听，并且 WebSocket 能完成一次 initialize 握手。
 * 只看窗口环境变量不够：服务死了 / 端口被别的服务占着时，环境变量仍然是上次那个地址。
 */
function probeAppServer(url, WebSocketImpl, timeoutMs = 1800) {
  const port = loopbackPortOf(url);
  if (!port || typeof WebSocketImpl !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    let sock = null;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { if (sock) sock.close(); } catch { /* 已断开 */ }
      resolve(ok);
    };
    void Promise.resolve().then(async () => {
      if (!(await tcpPortOpen(port))) return finish(false);
      try {
        sock = new WebSocketImpl(url);
      } catch {
        return finish(false);
      }
      timer = setTimeout(() => finish(false), timeoutMs);
      const onMessage = (data) => {
        const value = socketText(data);
        if (value === null) return;
        try {
          const message = JSON.parse(value);
          if (message && message.id === 1 && !message.error) finish(true);
        } catch { /* 非 JSON 忽略 */ }
      };
      const onFail = () => finish(false);
      const sendInit = () => {
        if (done) return;
        try {
          sock.send(JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { clientInfo: { name: 'dsh-desktop-probe', version: VERSION }, capabilities: { experimentalApi: true } },
          }));
        } catch { finish(false); }
      };
      if (typeof sock.addEventListener === 'function') {
        sock.addEventListener('message', (event) => onMessage(event.data));
        sock.addEventListener('open', sendInit);
        sock.addEventListener('error', onFail);
        sock.addEventListener('close', onFail);
        if (sock.readyState === 1) sendInit();
      } else if (typeof sock.on === 'function') {
        sock.on('message', onMessage);
        sock.on('open', sendInit);
        sock.on('error', onFail);
        sock.on('close', onFail);
        if (sock.readyState === 1) sendInit();
      } else {
        finish(false);
      }
    }).catch(() => finish(false));
  });
}

function execFileQuiet(execFileFn, command, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFileFn(command, args, options, () => resolve());
    } catch {
      resolve();
      return;
    }
    if (child && typeof child.on === 'function') child.on('error', () => resolve());
  });
}

function spawnAndWait(spawnFn, command, args, options) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(command, args, options);
    } catch (error) {
      reject(error);
      return;
    }
    if (child && typeof child.on === 'function') {
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`启动桌面端失败（退出码 ${code}）`))));
    } else {
      resolve();
    }
  });
}

const CODEX_PROGRAM_RE = /(?:^|[\\/])codex(?:\.(?:js|mjs|cjs|exe|cmd)|-[^\\/\s]+)?$/i;

/** 这条命令行是不是一个 Codex app-server：程序名是 codex，并且带 app-server 子命令。 */
function isCodexAppServerCommand(commandLine) {
  const line = text(commandLine);
  if (!line || !/(?:^|\s)app-server(?:\s|$)/.test(line)) return false;
  return (line.match(/"[^"]*"|\S+/g) || [])
    .map((word) => word.replace(/^["']+|["']+$/g, ''))
    .some((word) => CODEX_PROGRAM_RE.test(word));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 端口占用者是不是「我们上次亲自起的」那个共享 app-server。
 * 命令行像一个 codex app-server 还不够：Codex 自己、IDE 插件都会起同类进程；
 * 这里还要求地址就是保存的端口，且 macOS 上环境变量里带着我们写下的归属标记。
 * Windows 读不到别的进程的环境变量（且经过 cmd.exe 包装，PID 也会变），一律不认领。
 */
function defaultOwnerMatches(execFileFn, platform) {
  return async (port, owner, record) => {
    if (!owner || !record || !record.owner || platform === 'win32') return false;
    if (!isCodexAppServerCommand(owner.command)) return false;
    if (!String(owner.command).includes(`127.0.0.1:${port}`)) return false;
    const envText = await new Promise((resolve) => {
      try {
        execFileFn('/bin/ps', ['eww', '-p', String(owner.pid)], { timeout: 2000 }, (_err, stdout) => resolve(String(stdout || '')));
      } catch { resolve(''); }
    });
    return new RegExp(`${OWNER_ENV_NAME}=${escapeRegExp(record.owner)}(?:\\s|$)`).test(envText);
  };
}

/** 端口占用者 {pid, command}；读不到就当不知道（返回 null），调用方按「不是我们的」处理。 */
function findPortOwner(port, execFileFn, platform = process.platform) {
  const numeric = Number(port);
  if (!Number.isInteger(numeric) || numeric <= 0) return Promise.resolve(null);
  if (platform === 'darwin') {
    return new Promise((resolve) => {
      try {
        execFileFn('/usr/sbin/lsof', ['-nP', `-iTCP:${numeric}`, '-sTCP:LISTEN', '-t'], { timeout: 2000 }, (error, stdout) => {
          const pid = String(stdout || '').trim().split(/\s+/).filter(Boolean)[0];
          if (!pid) return resolve(null);
          try {
            execFileFn('/bin/ps', ['-p', pid, '-o', 'command='], { timeout: 2000 }, (_err, command) => {
              resolve({ pid: Number(pid), command: String(command || '').trim() });
            });
          } catch { resolve(null); }
        });
      } catch { resolve(null); }
    });
  }
  if (platform === 'win32') {
    return new Promise((resolve) => {
      try {
        execFileFn('netstat', ['-ano', '-p', 'tcp'], { timeout: 3000, windowsHide: true }, (error, stdout) => {
          if (error) return resolve(null);
          const pattern = new RegExp(`[:.]${numeric}(?!\\d)`);
          const line = String(stdout || '').split(/\r?\n/)
            .find((row) => /LISTENING/i.test(row) && pattern.test(row));
          const pid = line ? line.trim().split(/\s+/).pop() : '';
          if (!pid || !/^\d+$/.test(pid)) return resolve(null);
          try {
            execFileFn(
              'powershell',
              ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
              { timeout: 4000, windowsHide: true },
              (_err, command) => resolve({ pid: Number(pid), command: String(command || '').trim() }),
            );
          } catch { resolve(null); }
        });
      } catch { resolve(null); }
    });
  }
  return Promise.resolve(null);
}

function macProcessRunning(execFileFn, pattern) {
  return new Promise((resolve) => {
    try {
      execFileFn('/usr/bin/pgrep', ['-f', pattern], { timeout: 2000 }, (error, stdout) => {
        resolve(Boolean(stdout && String(stdout).trim()));
      });
    } catch {
      resolve(false);
    }
  });
}

async function waitForMacProcessExit(execFileFn, pattern, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await macProcessRunning(execFileFn, pattern))) return true;
    await sleep(250);
  }
  return false;
}

/** 只认主进程：Sparkle 更新器、崩溃上报这些 argv 里也带着 app 路径，按 appPath 等永远等不完。 */
function macMainPattern(appPath) {
  return `${String(appPath || '').replace(/\/+$/, '')}/Contents/MacOS/`;
}

async function waitForMacProcessStart(execFileFn, pattern, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await macProcessRunning(execFileFn, pattern)) return true;
    await sleep(250);
  }
  return false;
}

/**
 * 运行中的桌面端是不是已经连着我们这个地址：是的话重启服务后它会自己重连，不用动窗口。
 * pgrep 可能列出多个进程（主进程、helper），逐一看环境变量；只看第一个容易误判成「没接上」。
 */
async function macAppUsesUrl(execFile, pattern, url) {
  if (!url) return false;
  try {
    const pids = await new Promise((resolve) => {
      execFile('/usr/bin/pgrep', ['-f', pattern], { timeout: 2000 }, (_error, stdout) => resolve(String(stdout || '')));
    });
    for (const pid of pids.split(/\s+/).filter(Boolean)) {
      const envText = await new Promise((resolve) => {
        execFile('/bin/ps', ['eww', '-p', pid], { timeout: 2000 }, (_error, stdout) => resolve(String(stdout || '')));
      });
      const match = /CODEX_APP_SERVER_WS_URL=(\S+)/.exec(envText);
      if (match && match[1] === url) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Windows 用 tasklist 读真实桌面进程（ChatGPT.exe）的 PID 列表。
 * 失败/超时返回 null 表示状态未知，明确没有匹配才返回空数组——
 * 绝不能把「读不到」当成「没在跑」，否则一次探测抖动就会误判成要重开窗口。
 */
function windowsProcessPids(execFileFn, appPath) {
  // Windows 路径在 macOS 测试里也按两种分隔符取末段，不能只依赖 path.basename。
  const exe = String(appPath || '').split(/[\\/]/).filter(Boolean).pop() || '';
  if (!exe) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFileFn('tasklist', ['/FI', `IMAGENAME eq ${exe}`, '/NH', '/FO', 'CSV'], { timeout: 5000, windowsHide: true }, (error, stdout) => {
        if (error) return resolve(null);
        const pids = [];
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const match = /^\s*"[^"]*","(\d+)"/.exec(line);
          if (match) pids.push(Number(match[1]));
        }
        resolve(pids);
      });
    } catch {
      resolve(null);
    }
  });
}

/** 我们带地址拉起的进程还在不在：任一 PID 仍在真实进程表里就算还在，单个辅助进程退出不算被换掉。 */
function windowsManagedRunning(currentPids, managed) {
  const expected = managed && Array.isArray(managed.pids) ? managed.pids
    : (managed && Number(managed.pid) > 0 ? [Number(managed.pid)] : []);
  return expected.some((pid) => currentPids.includes(pid));
}

/** 应用执行别名只是中转启动器、会立刻退出；要等真正的 ChatGPT.exe 起来再记它的 PID。 */
async function waitForWindowsDesktopPids(execFileFn, appPath, timeoutMs) {
  const deadline = Date.now() + Math.max(timeoutMs, 1000);
  while (Date.now() < deadline) {
    const pids = await windowsProcessPids(execFileFn, appPath);
    if (pids === null) return null;
    if (pids.length) return pids;
    await sleep(250);
  }
  return [];
}

async function defaultLaunchDesktop({ appPath, launchPath, url, platform, env, mode = 'restart' }, { spawn, execFile, desktopWaitMs = 800 } = {}) {
  if (!appPath) throw new Error('没有找到 Codex 桌面端应用');
  const appEnv = { ...process.env, ...(env || {}), CODEX_APP_SERVER_WS_URL: url };
  const restart = mode !== 'launch';
  if (platform === 'darwin') {
    const main = macMainPattern(appPath);
    if (restart) {
      // 已经连着我们这个地址就不重启：新起的 app-server 落在同一端口，窗口自己会重连。
      if (await macAppUsesUrl(execFile, main, url)) return;
      await execFileQuiet(execFile, '/usr/bin/osascript', ['-e', 'tell application id "com.openai.codex" to quit'], { timeout: 5000 });
      // 先等它自己退干净；退不掉就强杀主进程再等一次，绝不在旧实例还活着时开第二个。
      if (!(await waitForMacProcessExit(execFile, main, 6000))) {
        await execFileQuiet(execFile, '/usr/bin/pkill', ['-f', main], { timeout: 3000 });
        await waitForMacProcessExit(execFile, main, 3000);
      }
    } else if (await macProcessRunning(execFile, main)) {
      // 已经不在了才开；判断后又起来的实例交给下一次 desktopNotice 重新判断。
      return;
    }
    await spawnAndWait(spawn, '/usr/bin/open', [
      '-na', appPath,
      '--env', `CODEX_APP_SERVER_WS_URL=${url}`,
    ], { env: appEnv, stdio: 'ignore' });
    // 等主进程真的起来再交回：固定 sleep 在冷启动时不够，App 起慢了照样连不上。
    if (!(await waitForMacProcessStart(execFile, main, Math.max(desktopWaitMs, 6000)))) {
      await sleep(desktopWaitMs);
    }
    return;
  }
  if (platform === 'win32') {
    // WindowsApps 里的 MSIX 应用不能直接 spawn（EPERM），要走应用执行别名；
    // 结束与检测仍按真实进程名（ChatGPT.exe），别把别名名当成进程名。
    const image = String(appPath || '').split(/[\\/]/).filter(Boolean).pop() || '';
    const target = text(launchPath) || appPath;
    if (restart) {
      // 连进程表都读不到时先别动手，免得杀了旧窗口却没把握拉起新的。
      if (await windowsProcessPids(execFile, appPath) === null) return null;
      await execFileQuiet(execFile, 'taskkill', ['/IM', image, '/T', '/F'], { timeout: 5000 });
      const deadline = Date.now() + 6000;
      let live = await windowsProcessPids(execFile, appPath);
      while (Date.now() < deadline && live !== null && live.length) {
        await sleep(250);
        live = await windowsProcessPids(execFile, appPath);
      }
      if (live === null || live.length) return null;
    } else {
      const live = await windowsProcessPids(execFile, appPath);
      if (live === null || live.length) return null;
    }
    let child;
    try {
      child = spawn(target, [], {
        env: appEnv,
        detached: true,
        stdio: 'ignore',
      });
    } catch (error) {
      throw new Error(`启动 Codex 桌面端失败: ${error.message}`);
    }
    if (child && typeof child.unref === 'function') child.unref();
    const pids = await waitForWindowsDesktopPids(execFile, appPath, Math.max(desktopWaitMs, 6000));
    return pids && pids.length ? { pids } : null;
  }
  throw new Error('Codex 桌面端目前只支持 macOS 和 Windows');
}

function createCodexDesktopBackend({
  cliPath,
  appPath,
  platform = process.platform,
  env = process.env,
  spawn = defaultSpawn,
  execFile = defaultExecFile,
  WebSocketImpl = globalThis.WebSocket,
  getPort = () => findFreePort(),
  startupTimeoutMs = 20000,
  requestTimeoutMs = 60000,
  logger = null,
  /** 测试注入：判断端口能不能用、查占用者；默认走本机探测。 */
  isPortFree = null,
  portOwner = null,
  /** 测试注入：保存端口上的占用者是不是我们亲自起的那个服务。 */
  ownerMatches = null,
  dataDir = process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop'),
  /** 独立会话与共享桌面端各记各的端口，不互相接管。 */
  portFileName = 'codex-app-server.json',
  allowAdopt = true,
  /**
   * 共享给 Codex 桌面窗口的服务不归适配器所有：普通 close / 换代只断开自己这条
   * WebSocket，不能把桌面窗口正在用的 app-server 杀掉。独立 CLI 的后台传 false。
   */
  keepServerOnClose = false,
} = {}) {
  const emitter = new EventEmitter();
  let proc = null;
  let serverUrl = '';
  let socket = null;
  let connected = false;
  let closed = false;
  let connecting = null;
  let nextId = 1;
  let serverUserAgent = '';
  const pending = new Map();

  const portFile = path.join(dataDir, portFileName);

  /** 上次用的端口与归属标记：沿用同一个地址，桌面端就不用每次被重启。 */
  function readPortRecord() {
    try {
      const saved = JSON.parse(fs.readFileSync(portFile, 'utf8'));
      const port = Number(saved && saved.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return { port: 0, owner: '' };
      return { port, owner: text(saved && saved.owner) };
    } catch {
      return { port: 0, owner: '' };
    }
  }

  function savePort(port, owner) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(portFile, `${JSON.stringify({ port, owner }, null, 2)}\n`, 'utf8');
    } catch { /* 记不住端口只是会多重启一次 */ }
  }

  /** 端口能不能用：连得上说明被占，返回 false。 */
  function portFree(port) {
    return new Promise((resolve) => {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      let settled = false;
      const finish = (free) => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch { /* 已断开 */ }
        resolve(free);
      };
      socket.setTimeout(300);
      socket.once('connect', () => finish(false));
      socket.once('error', () => finish(true));
      socket.once('timeout', () => finish(true));
    });
  }

  const probePortFree = isPortFree || portFree;
  const probePortOwner = portOwner || ((value) => findPortOwner(value, execFile, platform));
  const probeOwnerMatches = ownerMatches || defaultOwnerMatches(execFile, platform);

  function warn(message) {
    if (logger && typeof logger.warn === 'function') logger.warn(message);
  }

  function sendRaw(message) {
    if (!socket) throw new Error('Codex 服务未连接');
    socket.send(JSON.stringify(message));
  }

  function handleText(value) {
    let message;
    try {
      message = JSON.parse(value);
    } catch {
      return;
    }
    if (!isObject(message)) return;
    if (message.id !== undefined && message.id !== null && message.method === undefined) {
      const entry = pending.get(String(message.id));
      if (!entry) return;
      pending.delete(String(message.id));
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error) {
        const error = new Error(text(message.error.message) || 'Codex 服务请求失败');
        error.vendorRejected = true;
        if (message.error.code !== undefined) error.code = message.error.code;
        entry.reject(error);
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== 'string') return;
    if (message.id !== undefined && message.id !== null) {
      emitter.emit('request', {
        id: message.id,
        method: message.method,
        params: message.params,
        respond: (result, error) => {
          try {
            sendRaw({
              id: message.id,
              ...(error ? { error } : { result: result == null ? null : result }),
            });
          } catch {
            // 连接已经断开时没有可回复的对象。
          }
        },
      });
      return;
    }
    emitter.emit('notification', { method: message.method, params: message.params });
  }

  function request(method, params, timeoutMs = requestTimeoutMs, onReceiptPending) {
    return new Promise((resolve, reject) => {
      if (!socket || (typeof socket.readyState === 'number' && socket.readyState !== 1)) {
        reject(Object.assign(new Error('Codex 服务未连接'), { requestNotWritten: true }));
        return;
      }
      const id = nextId++;
      const entry = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (onReceiptPending) {
            onReceiptPending();
            return;
          }
          pending.delete(String(id));
          reject(new Error(`${method} 超时`));
        }, timeoutMs);
        if (entry.timer.unref) entry.timer.unref();
      }
      pending.set(String(id), entry);
      try {
        sendRaw({ id, method, params });
      } catch (error) {
        pending.delete(String(id));
        if (entry.timer) clearTimeout(entry.timer);
        reject(Object.assign(error, { requestNotWritten: true }));
      }
    });
  }

  async function waitPort(port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await new Promise((resolve) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          try { sock.destroy(); } catch { /* 已断开 */ }
          resolve(value);
        };
        if (typeof sock.setTimeout === 'function') sock.setTimeout(400);
        sock.once('connect', () => finish(true));
        sock.once('error', () => finish(false));
        sock.once('timeout', () => finish(false));
      });
      if (ok) return;
      await sleep(120);
    }
    throw new Error('Codex 服务启动超时');
  }

  function attachClose(target) {
    const onClose = () => {
      if (closed) return;
      connected = false;
      emitter.emit('exit', { source: 'socket', code: null, signal: null });
    };
    if (typeof target.addEventListener === 'function') target.addEventListener('close', onClose);
    else if (typeof target.on === 'function') target.on('close', onClose);
  }

  async function initializeSession() {
    const result = await request('initialize', {
      clientInfo: { name: 'dsh-desktop', version: VERSION },
      capabilities: { experimentalApi: true },
    });
    // app-server 会回自己的 userAgent（如 dsh-desktop/0.178.0-alpha.5）；握手失败时带上它，
    // 至少能看出是哪个版本，不用把“版本不兼容”变成一句空话。
    serverUserAgent = text(result?.userAgent) || text(result?.serverInfo?.name) || '';
    sendRaw({ method: 'initialized', params: {} });
  }

  /** 上一个服务还活着时直接接管：同一地址、同一批会话，桌面端不用重启。 */
  async function adoptOnPort(port) {
    const url = `ws://127.0.0.1:${port}`;
    let sock;
    try {
      sock = await openSocket(url, WebSocketImpl);
    } catch {
      return false;
    }
    socket = sock;
    attachSocket(sock, handleText);
    try {
      await initializeSession();
    } catch {
      try { sock.close(); } catch { /* 已断开 */ }
      socket = null;
      return false;
    }
    attachClose(sock);
    serverUrl = url;
    return true;
  }

  async function connect() {
    if (connected) return;
    if (connecting) return connecting;
    connecting = (async () => {
      if (!cliPath) throw new Error('没有找到 Codex 桌面端内置的 Codex CLI');
      // 端口沿用上次那个：桌面端窗口里记着这个地址，服务重起后它会自己重连，不用重启窗口。
      const saved = readPortRecord();
      let port = saved.port;
      let adopted = false;
      if (port) {
        if (!(await probePortFree(port))) {
          // 只接管带本方归属标记的服务：Codex 自启的、IDE 插件的同类 app-server 一律不碰，
          // 换端口后由桌面提示让窗口重开到这边，免得和「另一个服务」互抢。
          const running = await probePortOwner(port);
          if (allowAdopt && running && await probeOwnerMatches(port, running, saved)) {
            adopted = await adoptOnPort(port);
          }
          if (!adopted) port = 0;
        }
      }
      if (adopted) {
        connected = true;
        return;
      }
      if (!port) port = await getPort();
      const owner = saved.owner || randomBytes(12).toString('hex');
      savePort(port, owner);
      const url = `ws://127.0.0.1:${port}`;
      serverUrl = url;
      const childEnv = { ...process.env, ...(env || {}) };
      delete childEnv.CODEX_APP_SERVER_WS_URL;
      delete childEnv.CODEX_APP_SERVER_USE_LOCAL_DAEMON;
      delete childEnv.CODEX_APP_SERVER_FORCE_CLI;
      delete childEnv.CODEX_CLI_PATH;
      if (allowAdopt) childEnv[OWNER_ENV_NAME] = owner;
      const argv = ['app-server', '--listen', url];
      const wrapped = wrapShellCommand(cliPath, argv, { platform, env: childEnv });
      proc = spawn(wrapped ? wrapped.command : cliPath, wrapped ? wrapped.args : argv, {
        env: childEnv,
        stdio: 'ignore',
        windowsHide: true,
        // 共享服务要挺过桌面核心的退出/重启：独立进程组 + unref，别随父进程组一起被收走。
        ...(keepServerOnClose ? { detached: true } : {}),
        ...(wrapped ? { windowsVerbatimArguments: true } : {}),
      });
      if (keepServerOnClose && proc && typeof proc.unref === 'function') {
        try { proc.unref(); } catch { /* 只影响父进程退出，不影响服务本身 */ }
      }
      if (proc && typeof proc.on === 'function') {
        proc.on('error', (error) => {
          if (!connected) emitter.emit('error', error);
          warn(`Codex 服务启动失败: ${error.message}`);
        });
        proc.on('exit', (code, signal) => {
          if (closed) return;
          connected = false;
          for (const entry of pending.values()) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.reject(new Error('Codex 服务已退出'));
          }
          pending.clear();
          emitter.emit('exit', { source: 'process', code, signal });
        });
      }
      await waitPort(port, startupTimeoutMs);
      const deadline = Date.now() + startupTimeoutMs;
      let nextSocket = null;
      while (!nextSocket) {
        try {
          nextSocket = await openSocket(url, WebSocketImpl);
        } catch (error) {
          if (Date.now() > deadline) throw error;
          await sleep(150);
        }
      }
      socket = nextSocket;
      attachSocket(socket, handleText);
      attachClose(socket);
      try {
        await initializeSession();
      } catch (error) {
        const version = serverUserAgent ? `（${serverUserAgent}）` : '';
        throw new Error(`Codex 共享服务握手失败，可能是桌面端版本不兼容${version}: ${error.message || error}`);
      }
      connected = true;
    })();
    try {
      await connecting;
    } catch (error) {
      await close({ force: true });
      throw error;
    } finally {
      connecting = null;
    }
  }

  async function close({ force = false } = {}) {
    if (closed && !socket && !proc) return;
    closed = true;
    connected = false;
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error('Codex 服务已关闭'));
    }
    pending.clear();
    if (socket) {
      try { socket.close(); } catch { /* 已断开 */ }
      socket = null;
    }
    const keep = keepServerOnClose && !force;
    if (keep && proc && typeof proc.unref === 'function') {
      try { proc.unref(); } catch { /* 只影响父进程退出，不影响服务本身 */ }
    }
    if (!keep && proc && typeof proc.kill === 'function') {
      const dying = proc;
      try { dying.kill('SIGTERM'); } catch { /* 已退出 */ }
      // 服务不响应 SIGTERM 时补一刀，避免留下占着端口的孤儿进程。
      const killTimer = setTimeout(() => {
        try { dying.kill('SIGKILL'); } catch { /* 已退出 */ }
      }, 2000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }
    proc = null;
  }

  return {
    connect,
    request,
    close,
    on: emitter.on.bind(emitter),
    get connected() { return connected; },
    get url() { return serverUrl; },
  };
}

function userContent(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    if (!isObject(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string' && item.text) {
      out.push({ type: 'text', text: item.text });
    } else if (item.type === 'localImage' && text(item.path)) {
      try {
        // 历史回放里的图片会整段塞进一条 JSON；超大文件跳过，避免一页历史变成几十 MB。
        if (fs.statSync(item.path).size > MAX_INLINE_IMAGE_BYTES) continue;
        out.push({
          type: 'image',
          mediaType: mimeOfPath(item.path),
          data: fs.readFileSync(item.path).toString('base64'),
        });
      } catch {
        // 历史图片文件已经不在了，不编造占位图。
      }
    }
  }
  return out;
}

function codexStatus(value, fallback) {
  const status = text(value);
  if (status === 'inProgress') return 'in_progress';
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'declined') return 'failed';
  return status || fallback;
}

function toolUpdate(item) {
  if (!isObject(item) || !text(item.id)) return null;
  if (item.type === 'commandExecution') {
    return {
      name: 'command',
      rawInput: { command: item.command, cwd: item.cwd },
      status: codexStatus(item.status, 'completed'),
      ...(item.aggregatedOutput != null ? { rawOutput: String(item.aggregatedOutput) } : {}),
    };
  }
  if (item.type === 'fileChange') {
    return {
      name: 'fileChange',
      rawInput: item.changes,
      status: codexStatus(item.status, 'completed'),
    };
  }
  if (item.type === 'mcpToolCall') {
    const output = item.error != null ? item.error : item.result;
    return {
      name: `${text(item.server)}.${text(item.tool)}`,
      rawInput: item.arguments,
      status: codexStatus(item.status, 'completed'),
      ...(output != null ? { rawOutput: typeof output === 'string' ? output : JSON.stringify(output) } : {}),
    };
  }
  if (item.type === 'webSearch') {
    return {
      name: 'webSearch',
      rawInput: { query: item.query },
      status: 'completed',
      ...(item.results != null ? { rawOutput: JSON.stringify(item.results) } : {}),
    };
  }
  if (item.type === 'functionCallOutput' || item.type === 'dynamicToolCall') {
    const output = item.output ?? item.contentItems;
    return {
      name: text(item.name || item.tool) || 'tool',
      rawInput: item.arguments ?? {},
      status: codexStatus(item.status, 'completed'),
      ...(output != null ? { rawOutput: typeof output === 'string' ? output : JSON.stringify(output) } : {}),
    };
  }
  return null;
}

function createCodexDesktopAdapter({
  command = '',
  args = [],
  cwd = '',
  env = null,
  platform = process.platform,
  homeDir = os.homedir(),
  fs: fsys = fs,
  pathModule = path,
  spawn = defaultSpawn,
  execFile = defaultExecFile,
  WebSocketImpl = globalThis.WebSocket,
  backendFactory = null,
  detector = detectCodexDesktop,
  launchDesktop = null,
  desktopWaitMs = 800,
  /** 手机没回审批时的兜底时限；与交互请求一致，默认 5 分钟。 */
  approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  /** 断线后原轮仍在跑或暂时查不到时的只读复核间隔。 */
  turnRecoveryIntervalMs = 5000,
  /** true = 独立会话（Codex CLI）：只起自己的 app-server，不碰桌面窗口。 */
  standalone = false,
  /** true / 返回布尔值的 getter：手动打开 Codex 时自动带本次地址重开；未给就不轮询。 */
  autoReconnect = false,
  /** 轮询间隔与失败冷却可以缩短，方便测试；默认 5 秒 / 30 秒。 */
  autoReconnectIntervalMs = DEFAULT_AUTO_RECONNECT_INTERVAL_MS,
  autoReconnectCooldownMs = AUTO_RECONNECT_COOLDOWN_MS,
  dataDir = process.env.DSH_DESKTOP_HOME || pathModule.join(os.homedir(), '.dsh-desktop'),
  logger = null,
  /** 测试注入：本次共享服务是不是真的能握手；默认实测端口与 initialize。 */
  serverProbe = null,
} = {}) {
  const sessions = new Map();
  /** 本方已经 thread/resume 占住的会话：同一 thread 在共享 app-server 上同时只能被一个客户端打开。 */
  const heldThreads = new Set();
  /** 只有本方 thread/resume 真的被另一边挡住时才置真；单纯加载会话不算冲突。 */
  let sessionBlockedByOther = false;
  const prompts = new Map();
  // 留到下一次 started：同一轮迟到的正文可以补上，外轮的正文和重复的结束不能冒领。
  const vendorTurns = new Map();
  const targetedSessions = new Set();
  const pendingAcp = new Map();
  const pendingCodexApprovals = new Map();
  const pendingCodexInteractions = new Map();
  const fileChangePaths = new Map();
  const replaying = new Map();
  let acpSeq = 0;
  let backend = null;
  let backendReady = null;
  let closed = false;
  let desktopConnected = false;
  let desktopUrl = '';
  let managedDesktop = null;
  let clientInteractionsSupported = false;
  let modelCatalog = null;
  // Codex 的管理要求也可能整体关掉快速模式；读不到要求（老版本）时按「模型有档就可用」处理。
  let fastModeAllowed = true;
  let speedPolicyChecked = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let autoReconnectTimer = null;
  let autoReconnectBusy = false;
  let autoReconnectArmed = true;
  let autoReconnectNextAt = 0;
  const probeServer = serverProbe || ((url) => probeAppServer(url, WebSocketImpl));
  const approvalTimeout = Number.isFinite(Number(approvalTimeoutMs)) && Number(approvalTimeoutMs) > 0
    ? Math.min(Number(approvalTimeoutMs), DEFAULT_APPROVAL_TIMEOUT_MS)
    : DEFAULT_APPROVAL_TIMEOUT_MS;

  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;

  function write(message) {
    child.stdout.write(`${JSON.stringify(message)}\n`);
  }

  function reply(id, result, error) {
    write({ jsonrpc: '2.0', id, ...(error ? { error } : { result: result == null ? null : result }) });
  }

  function emitUpdate(sessionId, update) {
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  function sendAcpRequest(method, params) {
    const id = `r${++acpSeq}`;
    const promise = new Promise((resolve, reject) => {
      pendingAcp.set(id, { resolve, reject });
    });
    write({ jsonrpc: '2.0', id, method, params });
    return { id, promise };
  }

  function sendAcpNotification(method, params) {
    write({ jsonrpc: '2.0', method, params });
  }

  function abortAcpRequest(id) {
    const entry = pendingAcp.get(String(id));
    if (!entry) return;
    pendingAcp.delete(String(id));
    entry.reject(new Error('交互请求已取消'));
  }

  /**
   * 发一条 dsh/interaction/request 并等结果。客户端没声明能力、请求报错、超时或
   * 被服务端复位时都返回可判别的结果，调用方各自走降级路径。
   */
  function requestInteraction(requestId, sessionId, purpose, questions, meta = null, timeoutMs = 0) {
    if (!clientInteractionsSupported || !sessionId || !questions.length) return Promise.resolve(null);
    const timeout = Number(timeoutMs);
    const effectiveTimeout = Number.isFinite(timeout) && timeout > 0
      ? Math.min(timeout, DEFAULT_INTERACTION_TIMEOUT_MS)
      : DEFAULT_INTERACTION_TIMEOUT_MS;
    const pending = sendAcpRequest('dsh/interaction/request', {
      sessionId,
      purpose,
      questions,
      ...(meta && Object.keys(meta).length ? { meta } : {}),
      ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: effectiveTimeout } : {}),
    });
    const key = String(requestId);
    return new Promise((resolve) => {
      const entry = {
        acpId: pending.id,
        settled: false,
        timer: null,
        finish(result) {
          if (entry.settled) return;
          entry.settled = true;
          if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = null;
          }
          if (pendingCodexInteractions.get(key) === entry) pendingCodexInteractions.delete(key);
          resolve(result);
        },
      };
      pendingCodexInteractions.set(key, entry);
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        // 手机一直不回时撤掉请求，别让输入条和历史卡片一直挂着。
        sendAcpNotification('$/cancel_request', { requestId: pending.id });
        abortAcpRequest(pending.id);
        entry.finish({ outcome: 'timed_out' });
      }, effectiveTimeout);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();
      pending.promise.then((result) => entry.finish(result), () => entry.finish(null));
    });
  }

  function clearPendingInteractions() {
    for (const entry of [...pendingCodexInteractions.values()]) entry.finish({ outcome: 'cancelled' });
    pendingCodexInteractions.clear();
  }

  /** 审批挂起项与交互请求一样有超时；退出或换代时必须把计时器一起清掉。 */
  function clearPendingApprovals() {
    for (const entry of pendingCodexApprovals.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingCodexApprovals.clear();
  }

  function trackApproval(requestId, acpId, onTimeout) {
    const entry = { acpId, timer: null };
    pendingCodexApprovals.set(requestId, entry);
    entry.timer = setTimeout(() => {
      if (pendingCodexApprovals.get(requestId) !== entry) return;
      pendingCodexApprovals.delete(requestId);
      try { onTimeout(); } catch { /* 请求方已经断开 */ }
      sendAcpNotification('$/cancel_request', { requestId: acpId });
      abortAcpRequest(acpId);
    }, approvalTimeout);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    return entry;
  }

  function takeApproval(requestId) {
    const entry = pendingCodexApprovals.get(requestId);
    if (!entry) return null;
    pendingCodexApprovals.delete(requestId);
    if (entry.timer) clearTimeout(entry.timer);
    return entry;
  }

  function rememberFileChange(item) {
    if (!isObject(item) || item.type !== 'fileChange') return;
    const itemId = text(item.id);
    if (!itemId) return;
    const paths = [];
    for (const change of Array.isArray(item.changes) ? item.changes : []) {
      if (!isObject(change)) continue;
      const changed = rawPath(change.path);
      if (changed) paths.push(changed);
    }
    if (!paths.length) {
      fileChangePaths.delete(itemId);
      return;
    }
    // 重新插入保持顺序，超出上限时丢掉最早的一条。
    fileChangePaths.delete(itemId);
    fileChangePaths.set(itemId, paths);
    if (fileChangePaths.size > MAX_FILE_CHANGE_CACHE) {
      fileChangePaths.delete(fileChangePaths.keys().next().value);
    }
  }

  function cancelReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    const recovering = [...prompts.values()].some(prompt => prompt.recovering && prompt.confirmedTurnId);
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS && !recovering) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn('Codex 服务多次重连失败，等下一次请求再试');
      }
      return;
    }
    const delay = Math.min(15000, 500 * (2 ** Math.min(5, reconnectAttempts)));
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed) return;
      ensureBackend().then(() => {
        reconnectAttempts = 0;
      }, () => scheduleReconnect());
    }, delay);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  function ensureBackend() {
    if (closed) return Promise.reject(new Error('适配器已关闭'));
    if (backendReady) return backendReady;
    let created = null;
    const promise = (async () => {
      if (typeof backendFactory === 'function') {
        created = await backendFactory({ command, args, cwd, env, platform, homeDir, fs: fsys, pathModule });
      } else if (standalone && command) {
        // Codex CLI 自带 app-server：直接用它起独立会话，绝不动用户的桌面窗口。
        created = createCodexDesktopBackend({
          cliPath: command,
          appPath: '',
          platform,
          dataDir,
          portFileName: 'codex-cli-app-server.json',
          allowAdopt: false,
          env: { ...process.env, ...(env || {}) },
          spawn,
          execFile,
          WebSocketImpl,
          logger,
        });
      } else {
        const detected = detector({
          platform,
          env: { ...process.env, ...(env || {}) },
          fs: fsys,
          pathModule,
          homeDir,
          dataDir,
        });
        if (!detected.found) {
          const reason = detected.reason === 'unsupported-platform'
            ? 'Codex 桌面端目前只支持 macOS 和 Windows'
            : detected.reason === 'cli-missing'
              ? '找到了 Codex 桌面端但没找到它内置的 Codex CLI'
              : '没有找到 Codex 桌面端，请先安装 ChatGPT 或 Codex 桌面应用';
          throw new Error(reason);
        }
        const prepared = prepareCodexDesktopCli(detected, { fs: fsys, pathModule });
        if (!prepared.ok) throw new Error(prepared.error);
        created = createCodexDesktopBackend({
          cliPath: prepared.cliPath,
          appPath: detected.appPath,
          platform,
          dataDir,
          keepServerOnClose: true,
          env: { ...process.env, ...(env || {}) },
          spawn,
          execFile,
          WebSocketImpl,
          logger,
        });
      }
      if (closed) {
        try { if (created && typeof created.close === 'function') await created.close(); } catch { /* 已关闭 */ }
        throw new Error('适配器已关闭');
      }
      backend = created;
      // 地址一拿到就记下来：桌面端还没连上时也要能描述「该启动 / 该重启」，
      // 这正是用户点了才执行的那条路径 —— 不能等 connect 成功才有提示。
      desktopUrl = text(created.url) || desktopUrl;
      let ready = false;
      let attached = true;
      created.on('notification', notice => {
        if (attached && !closed && backend === created) onNotification(notice);
      });
      created.on('request', (request) => {
        if (!attached || closed || backend !== created) return;
        handleServerRequest(request).catch((error) => {
          try {
            request.respond(undefined, { code: -32603, message: text(error?.message) || '处理 Codex 请求失败' });
          } catch {
            // 连接已经断开时没有可回复的对象。
          }
        });
      });
      created.on('exit', (info) => {
        if (!attached || closed || backend !== created) return;
        attached = false;
        // 老后台没有 source；有退出码或信号才是实际进程退出。共享 socket 单独消失时服务可继续执行。
        const disconnected = !standalone && info?.source !== 'process' && info?.code == null && !info?.signal;
        backend = null;
        backendReady = null;
        desktopConnected = false;
        heldThreads.clear();
        sessionBlockedByOther = false;
        clearPendingInteractions();
        clearPendingApprovals();
        for (const pending of pendingAcp.values()) pending.reject(new Error('Codex 服务已断开'));
        pendingAcp.clear();
        fileChangePaths.clear();
        for (const [sessionId, prompt] of prompts) {
          clearTurnRecovery(prompt);
          if (disconnected || prompt.recovering && prompt.owner !== created) {
            prompt.recovering = true;
            if (prompt.confirmedTurnId === null) markReceiptPending(sessionId, prompt);
            prompt.following?.clear();
            prompt.early.length = 0;
            continue;
          }
          if (!prompt.settled) {
            prompt.settled = true;
            const message = 'Codex 服务已退出';
            if (prompt.confirmedTurnId === null) prompt.reply(undefined, { code: -32603, message });
            emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { message } });
          }
          prompts.delete(sessionId);
        }
        vendorTurns.clear();
        for (const sessionId of targetedSessions) if (!prompts.has(sessionId)) targetedSessions.delete(sessionId);
        modelCatalog = null;
        try { if (typeof created.close === 'function') void created.close(); } catch { /* 已经断开 */ }
        // 只在连上过之后自动重连；首次启动失败交给调用方决定是否再试。
        if (ready) scheduleReconnect();
      });
      try {
        if (typeof created.connect === 'function') await created.connect();
      } catch (error) {
        if (backend === created) {
          desktopConnected = false;
          backend = null;
          backendReady = null;
        }
        throw error;
      }
      if (!attached || closed || backend !== created) throw new Error('Codex 连接已更换');
      desktopConnected = true;
      desktopUrl = text(created.url) || desktopUrl;
      reconnectAttempts = 0;
      ready = true;
      for (const [sessionId, prompt] of prompts) void recoverTurn(sessionId, prompt, created);
      return created;
    })();
    backendReady = promise;
    promise.catch(() => {
      if (backendReady === promise) backendReady = null;
    });
    return promise;
  }

  function desktopLaunchNotice() {
    return {
      id: 'codex-desktop-launch',
      tone: 'info',
      title: 'Codex 桌面端还没打开',
      body: '不影响远程使用。想在桌面上也看到，点下面打开就行。',
      action: {
        id: 'launch-codex-desktop',
        label: '打开 Codex 桌面端',
        confirm: {
          title: '打开 Codex 桌面端？',
          body: '会启动 Codex 桌面端，并让它连上这次启动的 Codex 服务。',
          confirmLabel: '打开',
          destructive: false,
        },
      },
    };
  }

  function desktopRestartNotice() {
    return {
      id: 'codex-desktop-restart',
      tone: 'warning',
      title: '这个 Codex 窗口还没接上这边的会话',
      body: '它连的是另一套 Codex 服务，桌面窗口和 App 现在看到的不是同一批会话。'
        + '点下面的按钮会把它重开一次并接到这边；它正在跑的任务会中断。',
      action: {
        id: 'restart-codex-desktop',
        label: '重启 Codex 桌面端',
        confirm: {
          title: '重启 Codex 桌面端？',
          body: '它正在跑的任务会中断。',
          confirmLabel: '重启',
          destructive: true,
        },
      },
    };
  }

  /** 实测到会话被另一边占着时的提示：给出「先在窗口关掉会话，再重试」的入口。 */
  function desktopSessionBlockedNotice() {
    return {
      id: 'codex-desktop-session-blocked',
      tone: 'info',
      title: 'Codex 桌面端会话正被另一边占着',
      body: '这边打不开这个会话。请先在桌面窗口关掉对应对话，再点下面重试。',
      action: {
        id: 'retry-codex-desktop-sessions',
        label: '重试打开',
        confirm: null,
      },
    };
  }

  function detectDesktopForNotice() {
    try {
      const detected = detector({
        platform,
        env: { ...process.env, ...(env || {}) },
        fs: fsys,
        pathModule,
        homeDir,
        dataDir,
      });
      return detected && detected.found && detected.appPath ? detected : null;
    } catch {
      return null;
    }
  }

  /**
   * 桌面端现在该不该提示启动 / 重启；不知道地址、没安装、standalone 都不提示。
   * 「已接上」必须同时满足：共享服务实测能握手，且窗口确实指向本次地址 ——
   * 只看环境变量会把「服务死了 / 端口被别的程序占着」误报成正常。
   */
  async function desktopNotice() {
    if (closed || standalone || !desktopUrl) return null;
    const detected = detectDesktopForNotice();
    if (!detected) return null;
    if (platform === 'darwin') {
      const main = macMainPattern(detected.appPath);
      if (!(await macProcessRunning(execFile, main))) return desktopLaunchNotice();
      if (await probeServer(desktopUrl) && await macAppUsesUrl(execFile, main, desktopUrl)) {
        return sessionBlockedByOther ? desktopSessionBlockedNotice() : null;
      }
      return desktopRestartNotice();
    }
    if (platform === 'win32') {
      // Windows 读不到桌面端的启动环境变量：只认我们带地址拉起的那批真实进程号，
      // 应用执行别名的 PID 会立刻退出，不能用它判定；探测失败按未知，不提示更不重开。
      const pids = await windowsProcessPids(execFile, detected.appPath);
      if (pids === null) return null;
      if (!pids.length) {
        managedDesktop = null;
        return desktopLaunchNotice();
      }
      if (await probeServer(desktopUrl) && managedDesktop && managedDesktop.url === desktopUrl
        && windowsManagedRunning(pids, managedDesktop)) {
        return sessionBlockedByOther ? desktopSessionBlockedNotice() : null;
      }
      return desktopRestartNotice();
    }
    return null;
  }

  function noticeActionError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  async function runNoticeAction(actionId) {
    if (closed) throw noticeActionError('适配器已关闭，不能执行桌面提示动作', 'NOTICE_UNAVAILABLE');
    const id = text(actionId);
    if (id !== 'launch-codex-desktop' && id !== 'restart-codex-desktop' && id !== 'retry-codex-desktop-sessions') {
      throw noticeActionError(`不支持的桌面提示动作: ${id || '（空）'}`, 'UNKNOWN_NOTICE_ACTION');
    }
    if (standalone) {
      throw noticeActionError('Codex CLI 独立会话不会操作桌面端', 'NOTICE_UNAVAILABLE');
    }
    if (id === 'retry-codex-desktop-sessions') {
      sessionBlockedByOther = false;
      return desktopNotice();
    }
    if (!desktopUrl) {
      throw noticeActionError('Codex 共享服务还没起来，现在不能打开桌面端', 'NOTICE_UNAVAILABLE');
    }
    const detected = detectDesktopForNotice();
    if (!detected) {
      throw noticeActionError('没有找到 Codex 桌面端应用', 'NOTICE_UNAVAILABLE');
    }
    const launch = typeof launchDesktop === 'function'
      ? launchDesktop
      : (options) => defaultLaunchDesktop(options, { spawn, execFile, desktopWaitMs });
    const launched = await launch({
      appPath: detected.appPath,
      launchPath: detected.launchPath || detected.appPath,
      cliPath: detected.cliPath,
      url: desktopUrl,
      platform,
      env: { ...process.env, ...(env || {}) },
      mode: id === 'launch-codex-desktop' ? 'launch' : 'restart',
    });
    if (platform === 'win32') {
      // 兼容测试注入的「返回单个 PID」写法；真实启动返回应用执行别名拉起的 ChatGPT.exe 进程号组。
      const pids = typeof launched === 'object' && launched && Array.isArray(launched.pids)
        ? launched.pids.filter((pid) => Number(pid) > 0).map(Number)
        : (Number(launched) > 0 ? [Number(launched)] : []);
      managedDesktop = pids.length ? { url: desktopUrl, pids } : null;
    }
    // 桌面端现在才连得上：补一次连接，别让下一次会话列表自己去撞 20 秒超时。
    // 连不上也不在这里报错 —— 提示的是「点了会发生什么」，不是「一次连成」。
    void ensureBackend().catch(() => {});
    return desktopNotice();
  }

  /** 开关当前值：getter 抛错按关闭处理，配置坏了不能成为动用户窗口的理由。 */
  function autoReconnectWanted() {
    try {
      return typeof autoReconnect === 'function' ? autoReconnect() === true : autoReconnect === true;
    } catch {
      return false;
    }
  }

  /**
   * 开关打开时，用户自己打开 Codex 桌面端后自动带本次地址重开一次，不用再回 App 点按钮。
   * 每次确认接上后只自动重开一次；没接上就收手，不让异常状态反复杀用户窗口。
   */
  async function maybeAutoReconnect() {
    if (closed || standalone || autoReconnectBusy) return;
    if (!desktopUrl || !autoReconnectWanted()) return;
    if (Date.now() < autoReconnectNextAt) return;
    autoReconnectBusy = true;
    try {
      // 这边服务没起来时重开窗口没用，别和用户抢窗口。
      if (!(await probeServer(desktopUrl))) return;
      const notice = await desktopNotice();
      if (!notice) {
        autoReconnectArmed = true;
        return;
      }
      if (notice.id !== 'codex-desktop-restart' || !autoReconnectArmed) return;
      autoReconnectArmed = false;
      const cooldown = Number(autoReconnectCooldownMs);
      autoReconnectNextAt = Date.now()
        + (Number.isFinite(cooldown) && cooldown >= 0 ? cooldown : AUTO_RECONNECT_COOLDOWN_MS);
      await runNoticeAction('restart-codex-desktop');
    } catch (error) {
      warn(`自动接上 Codex 桌面端失败: ${error && error.message ? error.message : String(error)}`);
    } finally {
      autoReconnectBusy = false;
    }
  }

  /** 只有显式给了开关（true 或 getter）才开轮询；没开时连进程都不查。 */
  function startAutoReconnect() {
    if (standalone || autoReconnectTimer) return;
    if (autoReconnect !== true && typeof autoReconnect !== 'function') return;
    const raw = Number(autoReconnectIntervalMs);
    const every = Number.isFinite(raw) && raw >= 10 ? raw : DEFAULT_AUTO_RECONNECT_INTERVAL_MS;
    autoReconnectTimer = setInterval(() => { void maybeAutoReconnect(); }, every);
    if (typeof autoReconnectTimer.unref === 'function') autoReconnectTimer.unref();
  }

  async function models() {
    if (modelCatalog) return modelCatalog;
    const current = await ensureBackend();
    const result = await current.request('model/list', { limit: 100 });
    const rows = Array.isArray(result?.data) ? result.data : (Array.isArray(result?.models) ? result.models : []);
    if (!speedPolicyChecked) {
      speedPolicyChecked = true;
      try {
        const policy = await current.request('configRequirements/read');
        const flag = policy?.requirements?.featureRequirements?.fast_mode;
        if (typeof flag === 'boolean') fastModeAllowed = flag;
      } catch { /* 老 app-server 没有这个要求查询，按允许处理 */ }
    }
    modelCatalog = rows;
    return modelCatalog;
  }

  /** Codex 桌面端认「快速」的同一口径：id/name 为 fast 或 priority（见其 serviceTiers）。 */
  function isFastTier(value) {
    const token = text(value).toLowerCase();
    return token === 'fast' || token === 'priority';
  }

  /** 当前模型可用的快速档；没有就不出开关。旧版目录只有 additionalSpeedTiers 也兼容。 */
  function fastTierOf(model) {
    if (!fastModeAllowed) return null;
    const tiers = Array.isArray(model?.serviceTiers) ? model.serviceTiers : [];
    const found = tiers.find((tier) => isFastTier(tier?.id) || isFastTier(tier?.name));
    if (found) return { id: text(found.id), name: text(found.name) };
    const legacy = Array.isArray(model?.additionalSpeedTiers) ? model.additionalSpeedTiers : [];
    const legacyId = legacy.map((item) => text(item)).find((id) => isFastTier(id));
    return legacyId ? { id: legacyId, name: 'Fast' } : null;
  }

  function configOptionsFor(model, effort, serviceTier) {
    const rows = Array.isArray(modelCatalog) ? modelCatalog : [];
    const modelOptions = rows.map((row) => {
      const id = text(row.id ?? row.model);
      if (!id) return null;
      const efforts = Array.isArray(row.supportedReasoningEfforts)
        ? row.supportedReasoningEfforts
        : (Array.isArray(row.reasoningEfforts) ? row.reasoningEfforts : []);
      const effortOptions = efforts.map((effort) => {
        const effortId = text(effort.reasoningEffort ?? effort.id ?? effort.value);
        return effortId ? { id: effortId, name: text(effort.reasoningEffort ?? effort.name ?? effortId) } : null;
      }).filter(Boolean);
      const reasoning = {
        ...(effortOptions.length ? { efforts: effortOptions } : {}),
        ...(text(row.defaultReasoningEffort) ? { defaultEffort: text(row.defaultReasoningEffort) } : {}),
      };
      return {
        id,
        name: text(row.displayName ?? row.name ?? id),
        ...(Object.keys(reasoning).length ? { reasoning } : {}),
      };
    }).filter(Boolean);
    const defaultRow = rows.find((row) => row && row.isDefault) || rows[0];
    const active = rows.find((row) => text(row.id ?? row.model) === text(model)) || defaultRow;
    const effortRows = active && Array.isArray(active.supportedReasoningEfforts)
      ? active.supportedReasoningEfforts
      : (active && Array.isArray(active.reasoningEfforts) ? active.reasoningEfforts : []);
    const effortOptions = effortRows.map((row) => {
      const id = text(row.reasoningEffort ?? row.id ?? row.value);
      return id ? { id, name: text(row.reasoningEffort ?? row.name ?? id) } : null;
    }).filter(Boolean);
    const fallbackModel = text(defaultRow?.id ?? defaultRow?.model);
    const fallbackEffort = text(active?.defaultReasoningEffort) || (effortOptions[0] && effortOptions[0].id) || '';
    const options = [];
    if (modelOptions.length) {
      options.push({
        id: 'codex',
        name: 'Codex 模型',
        category: 'model',
        type: 'select',
        currentValue: text(model) || fallbackModel || modelOptions[0].id,
        options: modelOptions,
      });
    }
    if (effortOptions.length) {
      options.push({
        id: 'effort',
        name: '推理强度',
        category: 'thought_level',
        type: 'select',
        currentValue: text(effort) || fallbackEffort,
        options: effortOptions,
      });
    }
    const fastTier = active ? fastTierOf(active) : null;
    if (fastTier && fastTier.id) {
      options.push({
        id: 'fastMode',
        name: '快速模式',
        category: 'speed',
        type: 'boolean',
        currentValue: isFastTier(serviceTier),
      });
    }
    return options;
  }

  async function rememberSession(threadId, thread, fallback = {}) {
    const previous = sessions.get(threadId) || {};
    const model = text(thread?.model ?? fallback.model ?? previous.model);
    const effort = text(thread?.reasoningEffort ?? fallback.effort ?? previous.effort);
    const serviceTier = text(thread?.serviceTier ?? fallback.serviceTier ?? previous.serviceTier);
    const row = {
      ...previous,
      cwd: rawPath(thread?.cwd ?? fallback.cwd ?? previous.cwd),
      title: sessionTitleOf(thread, fallback.title ?? previous.title),
      model,
      effort,
      serviceTier,
    };
    try {
      await models();
    } catch {
      // 模型目录拿不到不影响会话本身。
    }
    row.configOptions = configOptionsFor(row.model, row.effort, row.serviceTier);
    sessions.set(threadId, row);
    return row;
  }

  /**
   * 每次 resume 都把厂商历史重放一遍：App 的历史是另一份镜像，离线期间桌面端新说的话
   * 只能靠这次回放补回来。整条消息按 messageId 幂等替换，重复回放不会多出气泡。
   * 同一会话的并发 resume 共用一次在途回放，失败后下次 resume 还能重试。
   */
  async function replayHistory(threadId) {
    const current = backend;
    if (!current || prompts.get(threadId)?.recovering) return;
    if (replaying.has(threadId)) return replaying.get(threadId);
    const job = (async () => {
      const turns = [];
      let cursor = null;
      for (let page = 0; page < 20; page += 1) {
        let result;
        try {
          result = await current.request('thread/turns/list', {
            threadId,
            limit: 200,
            itemsView: 'full',
            sortDirection: 'asc',
            ...(cursor ? { cursor } : {}),
          });
        } catch {
          return;
        }
        if (closed || backend !== current || prompts.get(threadId)?.recovering) return;
        const rows = Array.isArray(result?.data) ? result.data : (Array.isArray(result?.turns) ? result.turns : []);
        turns.push(...rows);
        cursor = text(result?.nextCursor);
        if (!cursor || rows.length === 0) break;
      }
      for (const turn of turns) {
        const items = Array.isArray(turn?.items) ? turn.items : [];
        for (const item of items) {
          if (!isObject(item) || !text(item.id)) continue;
          if (item.type === 'userMessage') {
            const content = userContent(item.content);
            if (content.length) emitUpdate(threadId, { sessionUpdate: 'user_message', messageId: item.id, content });
          } else if (item.type === 'agentMessage' && text(item.text)) {
            emitUpdate(threadId, {
              sessionUpdate: 'agent_message',
              messageId: item.id,
              content: [{ type: 'text', text: item.text }],
            });
          } else {
            // 命令、改文件、MCP 调用这些过程也回放，和实时轮次看到的一致。
            emitTool(item, threadId);
          }
        }
      }
    })();
    replaying.set(threadId, job);
    try {
      await job;
    } finally {
      if (replaying.get(threadId) === job) replaying.delete(threadId);
    }
  }

  function emitTool(item, sessionId) {
    const tool = toolUpdate(item);
    if (!tool) return;
    emitUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: item.id,
      name: tool.name,
      rawInput: tool.rawInput,
      status: tool.status,
      ...(tool.rawOutput !== undefined ? { rawOutput: tool.rawOutput } : {}),
    });
  }

  function knownTurnEnd(status) {
    if (status === 'failed' || status === 'error') return 'error';
    if (['interrupted', 'cancelled', 'canceled'].includes(status)) return 'cancelled';
    if (['completed', 'end_turn', 'success'].includes(status)) return 'end_turn';
    return null;
  }

  function clearTurnRecovery(prompt) {
    if (prompt.recoveryTimer) clearTimeout(prompt.recoveryTimer);
    delete prompt.recoveryTimer;
    delete prompt.recoveryRead;
  }

  async function recoverTurn(sessionId, prompt, current) {
    if (!current || closed || backend !== current || !desktopConnected || !prompt.recovering || !prompt.confirmedTurnId
      || prompts.get(sessionId) !== prompt || prompt.recoveryRead?.peer === current) return;
    clearTurnRecovery(prompt);
    const read = { peer: current };
    prompt.recoveryRead = read;
    const owns = () => !closed && desktopConnected && backend === current && prompt.recoveryRead === read
      && prompts.get(sessionId) === prompt;
    try {
      // thread/read 是只读的；resume 会占线程，turn/start 会再派一次，均不适合找回原轮。
      const reply = await current.request('thread/read', { threadId: sessionId, includeTurns: true });
      if (!owns()) return;
      const thread = reply?.thread || reply;
      if (thread?.id !== sessionId || !Array.isArray(thread.turns)) return;
      const exact = thread.turns.filter(row => row?.id === prompt.confirmedTurnId);
      if (exact.length !== 1) return;
      const turn = exact[0];
      if (turn.status === 'inProgress') {
        prompt.owner = current;
        return;
      }
      if (!knownTurnEnd(turn.status) || !Array.isArray(turn.items)
        || !turn.items.every(item => isObject(item) && text(item.id) && text(item.type)
          && (item.type !== 'agentMessage' || typeof item.text === 'string'))) return;
      // 缺口中的完整消息先按原有 item id 补齐，再走正常的结束/失败/停止路径。
      prompt.recovering = false;
      for (const item of turn.items) {
        if (!owns()) return;
        onNotification({ method: 'item/completed', params: { threadId: sessionId, turnId: turn.id, item } });
      }
      if (owns()) onNotification({ method: 'turn/completed', params: { threadId: sessionId, turn } });
    } catch {
      if (owns()) prompt.recovering = true;
    } finally {
      if (owns()) {
        delete prompt.recoveryRead;
        if (prompt.recovering) {
          prompt.recoveryTimer = setTimeout(() => { void recoverTurn(sessionId, prompt, current); }, turnRecoveryIntervalMs);
          prompt.recoveryTimer.unref?.();
        }
      }
    }
  }

  function sendPendingCancel(sessionId, prompt) {
    if (!prompt?.cancelPending || !prompt.messageId || prompts.get(sessionId) !== prompt) return;
    if (prompt.recovering && (!desktopConnected || prompt.owner !== backend || !prompt.confirmedTurnId)) return;
    prompt.cancelPending = false;
    if (prompt.confirmedTurnId) targetedSessions.add(sessionId);
    void backend?.request('turn/interrupt', { threadId: sessionId, turnId: prompt.messageId }).catch(() => {});
  }

  function onNotification({ method, params }) {
    if (closed || !isObject(params)) return;
    const sessionId = text(params.threadId);
    if (!sessionId) return;
    if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
      rememberFileChange(params.item);
    }
    const lifecycle = method === 'turn/started' || method === 'turn/completed';
    const itemUpdate = method === 'item/agentMessage/delta' || method === 'item/completed';
    const prompt = prompts.get(sessionId);
    const latest = vendorTurns.get(sessionId);
    if (!prompt && itemUpdate && latest) {
      const owner = text(params.turnId);
      if ((!owner && latest.bound) || (owner && latest.id && owner !== latest.id)) return;
    }
    if (prompt && (lifecycle || itemUpdate)) {
      const owner = text(lifecycle ? params.turn?.id : params.turnId);
      if (prompt.recovering && (!prompt.confirmedTurnId || !owner || owner === prompt.confirmedTurnId)) {
        // 重连通知只告诉我们该复查了；单独的结束帧可能没有断线期间的原轮正文。
        if (owner && method === 'turn/completed') void recoverTurn(sessionId, prompt, backend);
        return;
      }
      if (prompt.confirmedTurnId === null) {
        // 这些帧共用会话订阅。本发的回执回来前，连正文也不能先交给当前轮。
        prompt.early.push({ method, params, owner });
        return;
      }
      const legacy = !prompt.requestId && !prompt.receiptPending && !targetedSessions.has(sessionId);
      const expected = prompt.confirmedTurnId || (legacy ? latest?.id : '');
      if ((!owner || !expected) && !legacy) return;
      if (owner && expected && owner !== expected) {
        if (method === 'turn/started' && !prompt.priorTurns?.has(owner)) {
          if (!prompt.following) prompt.following = new Map();
          if (!prompt.following.has(owner)) prompt.following.set(owner, []);
        }
        // 下一轮的 started 有时早于本轮的 completed，先留住属于它的正文和结束事实。
        prompt.following?.get(owner)?.push({ method, params });
        return;
      }
    }
    if (method === 'thread/name/updated') {
      const row = sessions.get(sessionId);
      if (row) row.title = text(params.threadName) || row.title;
      return;
    }
    if (method === 'thread/archived' || method === 'thread/unarchived') {
      // 归档变了就丢掉缓存行：桌面窗口自己的 `/api/sessions` 只查未归档，缓存行会把它又
      // unshift 回列表，看着像「桌面端还留着这条对话」（2026-12-27 用户反馈）。
      if (method === 'thread/archived') sessions.delete(sessionId);
      return;
    }
    if (method === 'thread/settings/updated') {
      // 桌面端自己拨了速度 / 开关时，把同一份线程状态抄回来，下一轮和下次读取才不会旧。
      const row = sessions.get(sessionId);
      const settings = isObject(params.threadSettings) ? params.threadSettings : null;
      if (row && settings && Object.prototype.hasOwnProperty.call(settings, 'serviceTier')) {
        row.serviceTier = text(settings.serviceTier);
        if (Array.isArray(modelCatalog)) {
          row.configOptions = configOptionsFor(row.model, row.effort, row.serviceTier);
        }
      }
      return;
    }
    if (method === 'turn/started') {
      const turnId = text(params.turn?.id);
      if (!prompt && turnId && latest?.ended && latest.id === turnId) return;
      vendorTurns.set(sessionId, { id: turnId, ended: false, bound: Boolean(prompt?.requestId) });
      if (prompt && !prompt.requestId && !prompt.messageId) prompt.messageId = turnId;
      if (prompt && !prompt.early.length) sendPendingCancel(sessionId, prompt);
      // 桌面窗口里发起的轮次也要让 App 看到“正在跑”，不能只在本地有 prompt 时才推。
      emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'running' });
      return;
    }
    if (method === 'item/agentMessage/delta') {
      if (text(params.delta)) {
        emitUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: text(params.itemId) || text(params.turnId) || `item-${sessionId}`,
          content: { type: 'text', text: params.delta },
        });
      }
      return;
    }
    if (method === 'item/completed') {
      const item = params.item;
      if (!isObject(item)) return;
      if (item.type === 'agentMessage' && text(item.text)) {
        emitUpdate(sessionId, {
          sessionUpdate: 'agent_message',
          messageId: text(item.id) || `agent-${sessionId}`,
          content: [{ type: 'text', text: item.text }],
        });
      } else if (item.type === 'userMessage') {
        if (!prompts.has(sessionId)) {
          const content = userContent(item.content);
          if (content.length) emitUpdate(sessionId, {
            sessionUpdate: 'user_message',
            messageId: text(item.id) || `user-${sessionId}`,
            content,
          });
        }
      } else {
        emitTool(item, sessionId);
      }
      return;
    }
    if (method === 'turn/completed') {
      const turn = params.turn || {};
      const turnId = text(turn.id);
      if (!prompt) {
        if (latest?.ended || (targetedSessions.has(sessionId) && (!turnId || !latest?.id))) return;
        if (turnId && latest?.id && turnId !== latest.id) return;
      }
      const endedId = turnId || latest?.id;
      if (endedId) vendorTurns.set(sessionId, { id: endedId, ended: true, bound: Boolean(prompt?.requestId) });
      else vendorTurns.delete(sessionId);
      const raw = text(turn.status);
      const stopReason = turn.error ? 'error' : (knownTurnEnd(raw) ?? (!raw && !prompt?.stopRequested ? 'end_turn' : 'unconfirmed'));
      const error = stopReason === 'error'
        ? { message: text(turn.error?.message) || 'Codex 轮次失败' }
        : undefined;
      if (prompt) {
        clearTurnRecovery(prompt);
        prompt.settled = true;
        prompts.delete(sessionId);
      }
      // 桌面端自己发起的轮次没有本地 prompt，同样要推 idle，否则 App 会一直停在运行态。
      emitUpdate(sessionId, {
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason,
        ...(error ? { error } : {}),
      });
      if (prompt?.following) {
        for (const notices of prompt.following.values()) {
          for (const notice of notices) onNotification(notice);
        }
      }
      return;
    }
    if (method === 'serverRequest/resolved') {
      const requestId = text(String(params.requestId ?? ''));
      const approval = takeApproval(requestId);
      if (approval) {
        sendAcpNotification('$/cancel_request', { requestId: approval.acpId });
      }
      const interaction = pendingCodexInteractions.get(requestId);
      if (interaction) {
        // 已经答过的交互不在映射里，这里只会撤销还没答复的那条。
        sendAcpNotification('$/cancel_request', { requestId: interaction.acpId });
        interaction.finish({ outcome: 'cancelled' });
        abortAcpRequest(interaction.acpId);
      }
    }
  }

  async function approvalDecision(request, params, kind) {
    const threadId = text(params.threadId);
    if (!threadId) {
      request.respond(undefined, { code: -32603, message: '审批请求缺少会话' });
      return;
    }
    const itemId = text(params.itemId) || text(params.requestId) || randomUUID();
    let title;
    let toolName;
    let toolKind;
    let command = '';
    let reason = text(params.reason);
    const extra = {};
    if (kind === 'command') {
      command = text(params.command);
      title = command || '命令执行';
      toolName = '命令执行';
      toolKind = 'execute';
    } else if (kind === 'file') {
      const paths = fileChangePaths.get(itemId) || [];
      fileChangePaths.delete(itemId);
      command = paths.length
        ? paths.join('\n')
        : (text(params.grantRoot) ? `授权目录：${text(params.grantRoot)}` : '');
      title = fileChangeTitle(paths);
      toolName = '文件修改';
      toolKind = 'edit';
      if (text(params.grantRoot)) extra.grantRoot = text(params.grantRoot);
    } else {
      const summary = permissionSummary(isObject(params.permissions) ? params.permissions : {});
      title = summary ? `权限请求：${summary}` : (reason || '权限请求');
      toolName = '权限申请';
      toolKind = 'permissions';
      if (summary) reason = reason ? `${reason}\n${summary}` : summary;
    }
    const pending = sendAcpRequest('session/request_permission', {
      sessionId: threadId,
      toolCall: { toolCallId: itemId, title, name: toolName, kind: toolKind },
      options: APPROVAL_OPTIONS,
      ...(command ? { command } : {}),
      ...extra,
      ...(reason ? { reason } : {}),
    });
    const requestId = String(request.id);
    const timeoutResponse = kind === 'permissions'
      ? { permissions: {}, scope: 'turn' }
      : { decision: 'decline' };
    trackApproval(requestId, pending.id, () => request.respond(timeoutResponse));
    let result;
    try {
      result = await pending.promise;
    } catch {
      if (takeApproval(requestId)) request.respond(timeoutResponse);
      return;
    }
    if (!takeApproval(requestId)) return;
    const outcome = isObject(result?.outcome) ? result.outcome : result;
    const optionId = text(outcome?.optionId ?? result?.optionId);
    const cancelled = outcome?.outcome === 'cancelled';
    const accepted = !cancelled && /^allow|approve|accept/i.test(optionId);
    if (kind === 'permissions') {
      // 用户同意的是 Codex 这次请求的具体权限，原样授予；拒绝或取消时什么都不给。
      request.respond({
        permissions: accepted && isObject(params.permissions) ? params.permissions : {},
        scope: 'turn',
      });
      return;
    }
    const decision = cancelled ? 'cancel' : accepted ? 'accept' : 'decline';
    request.respond({ decision });
  }

  async function userInputDecision(request, params) {
    const threadId = text(params.threadId);
    const questions = userInputQuestions(params.questions);
    // 不阻塞的提问是给桌面窗口的提示，别占住手机输入条。
    if (params.isBlocking !== true || !threadId || !questions.length || !clientInteractionsSupported) {
      request.respond({ answers: {} });
      return;
    }
    const result = await requestInteraction(request.id, threadId, 'user-input', questions);
    if (!isObject(result) || result.outcome !== 'submitted' || !isObject(result.values)) {
      request.respond({ answers: {} });
      return;
    }
    const answers = {};
    for (const question of questions) {
      answers[question.id] = { answers: interactionAnswers(result.values[question.id]) };
    }
    request.respond({ answers });
  }

  /**
   * 权限提升给三档：仅本次、本会话、拒绝。用提问卡而不是审批卡，因为审批卡只有两态；
   * 默认仍然是“仅本次”，不会因为多给一档就悄悄升级。
   */
  async function permissionsDecision(request, params) {
    const threadId = text(params.threadId);
    const summary = permissionSummary(isObject(params.permissions) ? params.permissions : {});
    const reason = text(params.reason);
    if (!threadId) {
      request.respond({ permissions: {}, scope: 'turn' });
      return;
    }
    const result = await requestInteraction(request.id, threadId, 'user-input', [{
      id: 'permissions',
      question: '允许这次权限申请吗？',
      detail: [reason, summary].filter(Boolean).join('\n') || '这次请求会临时扩大工具权限。',
      detailFormat: 'text',
      options: [
        { label: '仅本次允许', description: '只对当前这一轮生效' },
        { label: '本会话允许', description: '在这个会话里后续同类请求不再问' },
        { label: '拒绝' },
      ],
    }], { title: '权限申请' });
    if (!isObject(result) || result.outcome !== 'submitted' || !isObject(result.values)) {
      request.respond({ permissions: {}, scope: 'turn' });
      return;
    }
    const picked = interactionAnswers(result.values.permissions);
    if (picked.includes('本会话允许')) {
      request.respond({
        permissions: isObject(params.permissions) ? params.permissions : {},
        scope: 'session',
      });
      return;
    }
    request.respond({
      permissions: picked.includes('仅本次允许') && isObject(params.permissions) ? params.permissions : {},
      scope: 'turn',
    });
  }

  function elicitationMeta(params, message) {
    const serverName = text(params.serverName);
    return {
      ...(serverName ? { serverName } : {}),
      ...(message ? { title: message } : {}),
    };
  }

  // 客户端不支持交互请求时，链接确认退回普通审批：允许才接受，绝不自动 accept。
  async function urlElicitationViaPermission(request, params, threadId) {
    const message = text(params.message) || '工具请求授权';
    const url = text(params.url);
    const pending = sendAcpRequest('session/request_permission', {
      sessionId: threadId,
      toolCall: {
        toolCallId: text(params.elicitationId) || randomUUID(),
        title: url || message,
        name: '打开链接',
        kind: 'permissions',
      },
      options: APPROVAL_OPTIONS,
      reason: url ? `${message}\n${url}` : message,
    });
    const requestId = String(request.id);
    trackApproval(requestId, pending.id, () => request.respond({ action: 'decline' }));
    let result;
    try {
      result = await pending.promise;
    } catch {
      if (takeApproval(requestId)) request.respond({ action: 'decline' });
      return;
    }
    if (!takeApproval(requestId)) return;
    const outcome = isObject(result?.outcome) ? result.outcome : result;
    const optionId = text(outcome?.optionId ?? result?.optionId);
    if (outcome?.outcome === 'cancelled') {
      request.respond({ action: 'cancel' });
      return;
    }
    request.respond({ action: /^allow|approve|accept/i.test(optionId) ? 'accept' : 'decline' });
  }

  async function urlElicitation(request, params, threadId) {
    const message = text(params.message) || '工具请求打开链接';
    const url = text(params.url);
    if (!url) {
      request.respond({ action: 'decline' });
      return;
    }
    const question = {
      id: URL_QUESTION_ID,
      question: message,
      detail: url,
      links: [{ label: '打开链接', url }],
      options: [{ label: '已在电脑完成' }, { label: '取消' }],
    };
    const result = await requestInteraction(
      request.id,
      threadId,
      'url',
      [question],
      elicitationMeta(params, message),
    );
    if (!isObject(result) || result.outcome !== 'submitted' || !isObject(result.values)) {
      request.respond({ action: 'decline' });
      return;
    }
    const picked = interactionAnswers(result.values[URL_QUESTION_ID]);
    request.respond({ action: picked.includes('已在电脑完成') ? 'accept' : 'decline' });
  }

  async function formElicitation(request, params, threadId, fields) {
    const message = text(params.message) || '工具需要填写信息';
    const result = await requestInteraction(
      request.id,
      threadId,
      'form',
      fields.map((field) => field.question),
      elicitationMeta(params, message),
    );
    if (!isObject(result)) {
      request.respond({ action: 'decline' });
      return;
    }
    if (result.outcome === 'cancelled' || result.outcome === 'timed_out') {
      request.respond({ action: 'cancel' });
      return;
    }
    if (result.outcome !== 'submitted' || !isObject(result.values)) {
      request.respond({ action: 'decline' });
      return;
    }
    request.respond({
      action: 'accept',
      content: elicitationFormContent(fields, result.values),
    });
  }

  async function elicitationDecision(request, params) {
    const threadId = text(params.threadId);
    if (!threadId) {
      request.respond({ action: 'decline' });
      return;
    }
    const mode = text(params.mode);
    if (mode === 'url') {
      if (clientInteractionsSupported) await urlElicitation(request, params, threadId);
      else await urlElicitationViaPermission(request, params, threadId);
      return;
    }
    const fields = ELICITATION_FORM_MODES.has(mode) ? elicitationFormFields(params) : null;
    if (!fields || !clientInteractionsSupported) {
      // 表单缺 schema 或手机端没有表单界面时明确拒绝，不让工具拿空内容继续跑。
      request.respond({ action: 'decline' });
      return;
    }
    await formElicitation(request, params, threadId, fields);
  }

  async function handleServerRequest(request) {
    const method = text(request.method);
    const params = isObject(request.params) ? request.params : {};
    if (method === 'item/commandExecution/requestApproval') {
      await approvalDecision(request, params, 'command');
      return;
    }
    if (method === 'item/fileChange/requestApproval') {
      await approvalDecision(request, params, 'file');
      return;
    }
    if (method === 'item/permissions/requestApproval') {
      if (clientInteractionsSupported) await permissionsDecision(request, params);
      else await approvalDecision(request, params, 'permissions');
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      await userInputDecision(request, params);
      return;
    }
    if (method === 'mcpServer/elicitation/request') {
      await elicitationDecision(request, params);
      return;
    }
    request.respond(undefined, { code: -32601, message: `适配器不处理这个 Codex 请求: ${method}` });
  }

  function saveImage(block) {
    const raw = typeof block.data === 'string' ? block.data : '';
    const base64 = raw.replace(/^data:[^,]*base64,/, '').replace(/\s+/g, '');
    if (!base64) return null;
    const mime = text(block.mimeType || block.mediaType) || 'image/png';
    const ext = mime.includes('/') ? mime.split('/')[1].split(';')[0] : 'png';
    const dir = pathModule.join(dataDir, 'codex-attachments');
    try {
      fsys.mkdirSync(dir, { recursive: true });
      const file = pathModule.join(dir, `${randomUUID()}.${ext || 'png'}`);
      fsys.writeFileSync(file, Buffer.from(base64, 'base64'));
      pruneAttachments(dir);
      return file;
    } catch {
      return null;
    }
  }

  /** 只保留最近 200 张；旧图被清掉后历史回放会跳过它，不编造占位图。 */
  function pruneAttachments(dir) {
    try {
      const names = fsys.readdirSync(dir);
      if (names.length <= MAX_ATTACHMENTS) return;
      const rows = [];
      for (const name of names) {
        const file = pathModule.join(dir, name);
        try {
          rows.push({ file, mtime: fsys.statSync(file).mtimeMs || 0 });
        } catch { /* 读不到 stat 的条目不动 */ }
      }
      rows.sort((a, b) => a.mtime - b.mtime);
      for (const row of rows.slice(0, Math.max(0, rows.length - MAX_ATTACHMENTS))) {
        try { fsys.unlinkSync(row.file); } catch { /* 已被清掉 */ }
      }
    } catch { /* 目录不存在或读不到时不影响发图 */ }
  }

  function markReceiptPending(sessionId, prompt) {
    if (prompts.get(sessionId) !== prompt || prompt.receiptPending) return;
    prompt.receiptPending = true;
    emitUpdate(sessionId, { sessionUpdate: 'prompt_receipt_update', pending: true });
  }

  function releasePromptNotices(sessionId, prompt) {
    const legacy = !prompt.requestId && !prompt.receiptPending && !targetedSessions.has(sessionId);
    const observed = new Set(prompt.early.map(notice => notice.owner).filter(Boolean));
    let expected = prompt.confirmedTurnId;
    if (!expected && legacy && observed.size === 1) expected = observed.values().next().value;
    observed.delete(expected);
    const acceptAnonymous = legacy && !observed.size;
    const previous = vendorTurns.get(sessionId);
    prompt.priorTurns = new Set(previous?.ended && previous.id !== expected ? [previous.id] : []);
    vendorTurns.set(sessionId, { id: expected || '', ended: false, bound: Boolean(prompt.requestId) });
    let sawOwn = false;
    for (const notice of prompt.early) {
      if (notice.owner && notice.owner === expected) {
        sawOwn = true;
        onNotification(notice);
      } else if (!notice.owner) {
        if (acceptAnonymous) onNotification(notice);
      } else if (!sawOwn) {
        prompt.priorTurns.add(notice.owner);
      } else if (!prompt.priorTurns.has(notice.owner) && (notice.method === 'turn/started'
          || prompt.following?.has(notice.owner) || vendorTurns.get(sessionId)?.id === notice.owner)) {
        // 回执特别晚时，后继轮可能也已开始；它的正文等自己的 started 之后才交付。
        onNotification(notice);
      }
    }
    prompt.early.length = 0;
    sendPendingCancel(sessionId, prompt);
  }

  async function handlePrompt(sessionId, params, respond) {
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const input = [];
    for (const block of blocks) {
      if (!isObject(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        input.push({ type: 'text', text: block.text, text_elements: [] });
      } else if (block.type === 'image') {
        const file = saveImage(block);
        if (file) input.push({ type: 'localImage', path: file });
      }
    }
    if (!input.length) {
      respond(undefined, { code: -32602, message: 'prompt 不能为空' });
      return;
    }
    if (prompts.has(sessionId)) {
      respond(undefined, { code: -32002, message: '该会话已有正在进行的轮次' });
      return;
    }
    const current = await ensureBackend();
    const entry = { owner: current, reply: respond, messageId: null, settled: false, requestId: params.idempotencyKey, confirmedTurnId: null, early: [] };
    prompts.set(sessionId, entry);
    try {
      // 模型与推理强度是下一轮 turn/start 的覆盖项，这套协议没有单独的“改会话设置”请求。
      const row = sessions.get(sessionId) || {};
      const result = await current.request('turn/start', {
        threadId: sessionId,
        input,
        ...(text(row.model) ? { model: text(row.model) } : {}),
        ...(text(row.effort) ? { effort: text(row.effort) } : {}),
        // 快速模式也是线程级设置；旧 app-server 没有 thread/settings/update 时靠这里补上。
        ...(Object.prototype.hasOwnProperty.call(row, 'serviceTier')
          ? { serviceTier: text(row.serviceTier) || null } : {}),
      }, undefined, () => markReceiptPending(sessionId, entry));
      const turn = result?.turn || result || {};
      if (prompts.get(sessionId) !== entry) return;
      entry.messageId = text(turn.id);
      entry.confirmedTurnId = entry.messageId;
      if (entry.receiptPending && entry.confirmedTurnId) {
        emitUpdate(sessionId, { sessionUpdate: 'prompt_receipt_update', pending: false });
      }
      respond({ messageId: entry.messageId });
      if (entry.recovering) void recoverTurn(sessionId, entry, backend);
      else releasePromptNotices(sessionId, entry);
    } catch (error) {
      // 如果连插入回执也丢了，没有厂商轮号可以核对；保留待确认，不因断链补造拒绝。
      if (prompts.get(sessionId) !== entry || (entry.recovering && !error.vendorRejected && !error.requestNotWritten)) return;
      prompts.delete(sessionId);
      const message = text(error?.message) || '启动 Codex 轮次失败';
      if (entry.receiptPending) emitUpdate(sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { message } });
      respond(undefined, { code: -32603, message });
    }
  }

  async function handleSessionNew(params) {
    const current = await ensureBackend();
    const request = {};
    const targetCwd = rawPath(params.cwd);
    if (targetCwd) request.cwd = targetCwd;
    if (params.fastMode === true) {
      // 新对话页先拨好的快速模式：建线程时就把线程级速度定下来，第一轮直接按快速跑。
      // 默认模型没有快速档（或管理要求禁用）时不悄悄降级，明确拒绝这次建会话。
      const catalog = await models();
      const rows = Array.isArray(catalog) ? catalog : [];
      const defaultRow = rows.find((row) => row && row.isDefault) || rows[0];
      const fastTier = defaultRow ? fastTierOf(defaultRow) : null;
      if (!fastTier || !fastTier.id) throw new Error('当前 Codex 模型不支持快速模式');
      request.serviceTier = fastTier.id;
    }
    const created = await current.request('thread/start', request);
    const thread = created?.thread || created || {};
    const id = text(thread.id);
    if (!id) throw new Error('Codex 没有返回会话 id');
    const row = await rememberSession(id, thread, {
      cwd: targetCwd || rawPath(thread.cwd),
      model: text(created.model ?? thread.model),
      effort: text(created.reasoningEffort ?? thread.reasoningEffort),
      ...(created && Object.prototype.hasOwnProperty.call(created, 'serviceTier')
        ? { serviceTier: text(created.serviceTier) } : {}),
    });
    row.awaitingList = true;
    return {
      sessionId: id,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      configOptions: row.configOptions,
    };
  }

  /** Codex 的一页页线程清单；`archived` 决定读正常那一册还是 archived_sessions。 */
  async function listThreads(current, archived) {
    const rows = [];
    const cursors = new Set();
    let cursor = null;
    for (;;) {
      const result = await current.request('thread/list', {
        limit: 200,
        archived,
        ...(cursor ? { cursor } : {}),
      });
      const pageRows = Array.isArray(result?.data) ? result.data : result?.threads;
      if (!Array.isArray(pageRows) || pageRows.some(item => !text(item?.id))) throw new Error('Codex 线程清单不完整');
      for (const row of pageRows) rows.push(row);
      cursor = result.nextCursor;
      if (cursor == null || cursor === '') {
        if (result.hasMore === true) throw new Error('Codex 线程清单缺少下一页');
        return rows;
      }
      if (typeof cursor !== 'string' || cursors.has(cursor)) throw new Error('Codex 线程清单游标无效');
      cursors.add(cursor);
    }
  }

  /**
   * 清单。
   *
   * `includeArchived` 是给移动端要的：App 的归档视图 = 宿主清单 + 归档集合，只给未归档那份
   * 归档页就空了；归档行带 `archived: true`，宿主镜像据此维护原生归档集合。
   * 桌面窗口自己的 `/api/sessions` 不带这个参数，仍只拿未归档线程。
   */
  async function handleSessionList(params = {}) {
    const current = await ensureBackend();
    const includeArchived = isObject(params) && params.includeArchived === true;
    const rows = await listThreads(current, false);
    if (includeArchived) {
      for (const item of await listThreads(current, true)) rows.push({ ...item, archived: true });
    }
    const out = [];
    const seen = new Set();
    for (const item of rows) {
      const id = text(item?.id);
      if (seen.has(id)) throw new Error('Codex 线程清单读取期间发生变化');
      seen.add(id);
      const cached = sessions.get(id) || {};
      out.push({
        sessionId: id,
        title: sessionTitleOf(item, cached.title),
        cwd: rawPath(item.cwd) || cached.cwd || '',
        ...(item.archived === true ? { archived: true } : {}),
      });
    }
    for (const [id, cached] of sessions) {
      // 刚新建/分叉的线程可能尚未落盘。只为这段窗口补行，已列过或只是打开过的线程以清单为准。
      if (seen.has(id)) cached.awaitingList = false;
      else if (cached.awaitingList) out.unshift({ sessionId: id, title: cached.title || '', cwd: cached.cwd || '' });
    }
    let configOptions = [];
    try {
      await models();
      // 会话列表的当前模型取目录的默认模型，不能拿第一条 thread 的模型冒充全局默认。
      const fallback = (Array.isArray(modelCatalog) ? modelCatalog : []).find((row) => row && row.isDefault)
        || (Array.isArray(modelCatalog) ? modelCatalog[0] : null)
        || {};
      const currentModel = text(fallback.id ?? fallback.model);
      const currentEffort = text(fallback.defaultReasoningEffort)
        || text((Array.isArray(fallback.supportedReasoningEfforts) ? fallback.supportedReasoningEfforts[0]?.reasoningEffort : ''));
      configOptions = configOptionsFor(currentModel, currentEffort, '');
    } catch {
      configOptions = [];
    }
    try {
      return { sessions: out, configOptions, projects: await listProjects(current) };
    } catch {
      return { sessions: out, configOptions };
    }
  }

  function projectRow(project) {
    return {
      id: text(project?.id),
      name: text(project?.name),
      paths: (Array.isArray(project?.roots) ? project.roots : [])
        .map((root) => rawPath(root?.path)),
    };
  }

  /** Codex 的项目清单，按 Codex 返回顺序翻完所有页。 */
  function listProjects(current) {
    return readProjectPages(
      cursor => current.request('project/list', { limit: 200, ...(cursor ? { cursor } : {}) }),
      page => {
        const rows = Array.isArray(page?.data) ? page.data : page?.projects;
        return Array.isArray(rows) ? rows.map(projectRow) : undefined;
      },
      pathModule,
    );
  }

  /** 归档 / 取消归档：翻成 Codex 自己的 thread/archive|unarchive，桌面端与 App 看到同一份。 */
  async function handleSessionArchive(sessionId, archived) {
    const current = await ensureBackend();
    await current.request(archived ? 'thread/archive' : 'thread/unarchive', { threadId: sessionId });
    if (archived) sessions.delete(sessionId);
    return {};
  }

  async function handleSessionResume(sessionId, params) {
    const current = await ensureBackend();
    let thread = null;
    let resumed = null;
    try {
      resumed = await current.request('thread/resume', { threadId: sessionId, excludeTurns: true });
      heldThreads.add(sessionId);
    } catch (error) {
      if (/already open|another app|another client|in use|同时.{0,6}打开/i.test(error && error.message ? error.message : '')) {
        sessionBlockedByOther = true;
      }
      if (!sessions.has(sessionId)) throw error;
    }
    try {
      const read = await current.request('thread/read', { threadId: sessionId, includeTurns: false });
      thread = read?.thread || read || null;
    } catch {
      thread = null;
    }
    const cached = sessions.get(sessionId) || {};
    const row = await rememberSession(sessionId, thread, {
      cwd: rawPath(params.cwd) || cached.cwd,
      title: cached.title,
      ...(resumed && Object.prototype.hasOwnProperty.call(resumed, 'serviceTier')
        ? { serviceTier: text(resumed.serviceTier) } : {}),
    });
    if (thread) await replayHistory(sessionId);
    return {
      sessionId,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      configOptions: row.configOptions,
    };
  }

  async function handleSetConfig(sessionId, params) {
    const current = await ensureBackend();
    const configId = text(params.configId ?? params.id);
    const value = typeof params.value === 'string' ? text(params.value) : '';
    const hasValue = typeof params.value === 'boolean' || value !== '';
    if (!sessionId || !configId || !hasValue) {
      throw new Error('sessionId、configId 与 value 不能为空');
    }
    const row = sessions.get(sessionId) || { cwd: '', title: '', model: '', effort: '', serviceTier: '' };
    const patch = {};
    if (configId === 'model' || configId === 'codex') patch.model = value;
    else if (configId === 'effort') patch.effort = value;
    else if (configId === 'fastMode') {
      if (typeof params.value === 'boolean') patch.fastMode = params.value;
      else if (value === 'true' || value === 'on') patch.fastMode = true;
      else if (value === 'false' || value === 'off') patch.fastMode = false;
      else throw new Error('快速模式只接受开关值');
    }
    else throw new Error(`不支持的配置项: ${configId}`);
    let catalog = null;
    try {
      catalog = await models();
    } catch {
      // 目录暂时拿不到就不拦，下一轮失败时由 Codex 自己报错。
    }
    let fastTier = null;
    if (patch.fastMode !== undefined) {
      if (!Array.isArray(catalog) || catalog.length === 0) {
        throw new Error('暂时拿不到 Codex 模型目录，无法切换快速模式');
      }
      const modelIdOf = (item) => text(item && (item.id ?? item.model));
      const activeForFast = (patch.model ? catalog.find((item) => modelIdOf(item) === patch.model) : null)
        || (row.model ? catalog.find((item) => modelIdOf(item) === text(row.model)) : null)
        || catalog.find((item) => item && item.isDefault)
        || catalog[0];
      fastTier = activeForFast ? fastTierOf(activeForFast) : null;
      if (patch.fastMode && (!fastTier || !fastTier.id)) throw new Error('当前模型不支持快速模式');
    }
    if (Array.isArray(catalog) && catalog.length) {
      const modelId = (item) => text(item && (item.id ?? item.model));
      const effortsOf = (item) => (Array.isArray(item?.supportedReasoningEfforts)
        ? item.supportedReasoningEfforts
        : (Array.isArray(item?.reasoningEfforts) ? item.reasoningEfforts : []))
        .map((entry) => text(entry?.reasoningEffort ?? entry?.id ?? entry?.value))
        .filter(Boolean);
      const chosen = patch.model
        ? catalog.find((item) => modelId(item) === patch.model)
        : null;
      if (patch.model && !chosen) throw new Error(`Codex 没有这个模型: ${patch.model}`);
      const active = chosen || (row.model ? catalog.find((item) => modelId(item) === text(row.model)) : null);
      if (patch.effort && active) {
        const efforts = effortsOf(active);
        if (efforts.length && !efforts.includes(patch.effort)) {
          throw new Error(`模型 ${modelId(active)} 不支持推理强度: ${patch.effort}`);
        }
      }
      // 换到不支持快速档的模型时清掉旧的快速档，避免下一轮带着模型不认的 tier。
      if (patch.model && active && isFastTier(row.serviceTier) && !fastTierOf(active)) {
        row.serviceTier = '';
      }
    }
    // 新选的值记在会话上，下一轮 turn/start 带给 Codex。
    if (patch.model) row.model = patch.model;
    if (patch.effort) row.effort = patch.effort;
    if (patch.fastMode !== undefined) {
      const nextTier = patch.fastMode ? text(fastTier && fastTier.id) : '';
      row.serviceTier = nextTier;
      // 新版 Codex app-server 可立即写线程设置；旧版没有这个请求就靠下一轮 turn/start 补上。
      try {
        await current.request('thread/settings/update', {
          threadId: sessionId,
          serviceTier: nextTier || null,
        });
      } catch { /* 下一轮 turn/start 会再带一次 */ }
    }
    row.configOptions = configOptionsFor(row.model, row.effort, row.serviceTier);
    sessions.set(sessionId, row);
    return { configOptions: row.configOptions };
  }

  async function dispatchRequest(message, respond) {
    const params = isObject(message.params) ? message.params : {};
    const method = message.method;
    if (method === 'initialize') {
      if (Number(params.protocolVersion) !== 2) {
        respond(undefined, { code: -32000, message: 'Codex 桌面端适配器只支持 ACP v2' });
        return;
      }
      clientInteractionsSupported = clientDeclaresInteractions(params);
      respond({
        protocolVersion: 2,
        info: { name: NAME, version: VERSION },
        capabilities: {
          session: {
            list: true,
            load: true,
            prompt: true,
            cancel: true,
            close: true,
            fork: true,
            set_title: true,
            set_model: true,
            set_config_option: true,
            // 手机归档要落到 Codex 自己的 archived_sessions，桌面端侧栏才会跟着收起。
            archive: true,
            unarchive: true,
          },
          // 工作区即 Codex 项目：清单与写操作都走 Codex 自己的 project/*，
          // 手机与桌面窗口看到的是同一批项目，不再各存一份。
          project: {
            list: true,
            create: true,
            update: true,
            delete: true,
            move: true,
          },
        },
        authMethods: [],
      });
      if (!backendReady) ensureBackend().catch(() => {});
      return;
    }

    await ensureBackend();

    if (method === 'session/new') {
      respond(await handleSessionNew(params));
      return;
    }
    if (method === 'session/list') {
      respond(await handleSessionList(params));
      return;
    }
    if (method === 'project/list') {
      const current = await ensureBackend();
      respond({ projects: await listProjects(current) });
      return;
    }
    if (method === 'project/create') {
      const current = await ensureBackend();
      const target = rawPath(params.path);
      if (!target) {
        respond(undefined, { code: -32602, message: 'path 必须是非空绝对路径' });
        return;
      }
      const title = text(params.title) || pathModule.basename(target) || target;
      const existing = (await listProjects(current)).find((project) => project.paths.includes(target));
      if (existing) {
        respond({ project: existing });
        return;
      }
      const result = await current.request('project/create', {
        idempotencyKey: text(params.idempotencyKey) || randomUUID(),
        name: title,
        roots: [{ path: target }],
      });
      const project = projectRow(result?.project);
      respond({ project: project.id ? project : { id: '', name: title, paths: [target] } });
      return;
    }
    if (method === 'project/update') {
      const current = await ensureBackend();
      const projectId = text(params.projectId);
      if (!projectId) {
        respond(undefined, { code: -32602, message: 'projectId 不能为空' });
        return;
      }
      const payload = { projectId };
      const name = text(params.name);
      if (name) payload.name = name;
      if (Array.isArray(params.paths)) {
        const roots = params.paths.map((value) => rawPath(value)).filter(Boolean).map((value) => ({ path: value }));
        if (roots.length) payload.roots = roots;
      }
      const result = await current.request('project/update', payload);
      respond({ project: projectRow(result?.project) });
      return;
    }
    if (method === 'project/delete') {
      const current = await ensureBackend();
      const projectId = text(params.projectId);
      if (!projectId) {
        respond(undefined, { code: -32602, message: 'projectId 不能为空' });
        return;
      }
      await current.request('project/delete', { projectId });
      respond({});
      return;
    }
    if (method === 'project/move') {
      const current = await ensureBackend();
      const projectId = text(params.projectId);
      if (!projectId) {
        respond(undefined, { code: -32602, message: 'projectId 不能为空' });
        return;
      }
      const beforeProjectId = text(params.beforeProjectId);
      await current.request('project/move', {
        projectId,
        ...(beforeProjectId ? { beforeProjectId } : {}),
      });
      respond({});
      return;
    }
    if (method === 'session/archive' || method === 'session/unarchive') {
      const sessionId = text(params.sessionId);
      if (!sessionId) {
        respond(undefined, { code: -32602, message: 'sessionId 不能为空' });
        return;
      }
      respond(await handleSessionArchive(sessionId, method === 'session/archive'));
      return;
    }
    if (method === 'session/load' || method === 'session/resume') {
      const sessionId = text(params.sessionId);
      if (!sessionId) {
        respond(undefined, { code: -32602, message: 'sessionId 不能为空' });
        return;
      }
      respond(await handleSessionResume(sessionId, params));
      return;
    }
    if (method === 'session/prompt') {
      const sessionId = text(params.sessionId);
      if (!sessionId) {
        respond(undefined, { code: -32602, message: 'sessionId 不能为空' });
        return;
      }
      await handlePrompt(sessionId, params, respond);
      return;
    }
    if (method === 'session/set_title') {
      const sessionId = text(params.sessionId);
      const title = text(params.title);
      if (!sessionId || !title) {
        respond(undefined, { code: -32602, message: 'sessionId 与 title 不能为空' });
        return;
      }
      await backend.request('thread/name/set', { threadId: sessionId, name: title });
      const row = sessions.get(sessionId);
      if (row) row.title = title;
      respond({ title });
      return;
    }
    if (method === 'session/set_config_option') {
      const sessionId = text(params.sessionId);
      respond(await handleSetConfig(sessionId, params));
      return;
    }
    if (method === 'session/set_model') {
      const sessionId = text(params.sessionId);
      const model = text(params.model);
      if (!sessionId || !model) {
        respond(undefined, { code: -32602, message: 'sessionId 与 model 不能为空' });
        return;
      }
      await handleSetConfig(sessionId, {
        configId: 'model',
        value: model,
        ...(text(params.reasoningEffort || params.effort)
          ? { effort: text(params.reasoningEffort || params.effort) }
          : {}),
      });
      if (text(params.reasoningEffort || params.effort)) {
        await handleSetConfig(sessionId, {
          configId: 'effort',
          value: text(params.reasoningEffort || params.effort),
        });
      }
      respond({});
      return;
    }
    if (method === 'session/fork') {
      const sessionId = text(params.sessionId);
      if (!sessionId) {
        respond(undefined, { code: -32602, message: 'sessionId 不能为空' });
        return;
      }
      const result = await backend.request('thread/fork', { threadId: sessionId });
      const created = result?.thread || result || {};
      const id = text(created.id ?? result?.threadId);
      if (!id) throw new Error('Codex 没有返回分叉后的会话 id');
      const row = await rememberSession(id, created, {
        cwd: sessions.get(sessionId)?.cwd || '',
        ...(result && Object.prototype.hasOwnProperty.call(result, 'serviceTier')
          ? { serviceTier: text(result.serviceTier) } : {}),
      });
      row.awaitingList = true;
      respond({ sessionId: id });
      return;
    }
    if (method === 'session/close') {
      const sessionId = text(params.sessionId);
      if (sessionId) {
        try { await backend.request('thread/unsubscribe', { threadId: sessionId }); } catch { /* 已经卸载就不用再退订 */ }
        heldThreads.delete(sessionId);
        const latest = vendorTurns.get(sessionId);
        if (!prompts.has(sessionId) && (!latest || latest.ended)) {
          vendorTurns.delete(sessionId);
          targetedSessions.delete(sessionId);
        }
      }
      respond({ ok: true });
      return;
    }
    respond(undefined, { code: -32601, message: `适配器不支持的方法: ${method}` });
  }

  function onResponse(message) {
    const entry = pendingAcp.get(String(message.id));
    if (!entry) return;
    pendingAcp.delete(String(message.id));
    if (message.error) entry.reject(new Error(text(message.error.message) || 'ACP 请求失败'));
    else entry.resolve(message.result);
  }

  function handleMessage(message) {
    if (!isObject(message) || typeof message.method !== 'string') {
      if (isObject(message) && message.id !== undefined && message.method === undefined) onResponse(message);
      return;
    }
    if (message.id === undefined || message.id === null) {
      if (message.method === 'session/cancel') {
        const sessionId = text(message.params?.sessionId);
        const prompt = prompts.get(sessionId);
        if (prompt) {
          prompt.stopRequested = true;
          prompt.cancelPending = true;
          if (prompt.confirmedTurnId !== null) sendPendingCancel(sessionId, prompt);
        }
        return;
      }
      return;
    }
    const respond = (result, error) => reply(message.id, result, error);
    dispatchRequest(message, respond).catch((error) => {
      respond(undefined, { code: -32603, message: text(error?.message) || 'Codex 桌面端请求失败' });
    });
  }

  let inputBuffer = '';
  child.stdin = new Writable({
    write(piece, encoding, callback) {
      inputBuffer += String(piece == null ? '' : piece);
      let index = inputBuffer.indexOf('\n');
      while (index >= 0) {
        const line = inputBuffer.slice(0, index).trim();
        inputBuffer = inputBuffer.slice(index + 1);
        if (line) {
          try { handleMessage(JSON.parse(line)); } catch { /* 半行或坏行不回应，等调用方超时 */ }
        }
        index = inputBuffer.indexOf('\n');
      }
      callback();
    },
  });

  child.kill = (signal = 'SIGTERM') => {
    if (child.killed) return false;
    child.killed = true;
    closed = true;
    managedDesktop = null;
    heldThreads.clear();
    sessionBlockedByOther = false;
    cancelReconnect();
    if (autoReconnectTimer) {
      clearInterval(autoReconnectTimer);
      autoReconnectTimer = null;
    }
    clearPendingInteractions();
    clearPendingApprovals();
    for (const pending of pendingAcp.values()) pending.reject(new Error('适配器已关闭'));
    pendingAcp.clear();
    fileChangePaths.clear();
    for (const prompt of prompts.values()) clearTurnRecovery(prompt);
    prompts.clear();
    vendorTurns.clear();
    targetedSessions.clear();
    try {
      if (backend && typeof backend.close === 'function') void backend.close();
    } catch {
      // 关闭失败不阻塞退出。
    }
    child.emit('exit', null, signal);
    return true;
  };
  child.close = child.kill;
  child.cancelPromptIfCurrent = async (sessionId, requestId) => {
    const prompt = prompts.get(sessionId);
    const turnId = prompt?.confirmedTurnId;
    const started = vendorTurns.get(sessionId)?.id;
    if (!desktopConnected || !backend || !requestId || prompt?.requestId !== requestId || !turnId
      || prompt.owner !== backend || prompt.following?.size || (started && started !== turnId)) return false;
    targetedSessions.add(sessionId);
    prompt.stopRequested = true;
    await backend.request('turn/interrupt', { threadId: sessionId, turnId });
    return true;
  };
  child.desktopNotice = desktopNotice;
  child.runNoticeAction = runNoticeAction;
  /** 桌面控制台手动释放本方占着的会话：Codex 窗口报「已在另一个应用中打开」时给用户一个出口。 */
  child.releaseHeldThreads = async () => {
    const current = backendReady ? await backendReady.catch(() => null) : null;
    const ids = [...heldThreads];
    if (current) {
      for (const threadId of ids) {
        try { await current.request('thread/unsubscribe', { threadId }); } catch { /* 已经释放 */ }
      }
    }
    heldThreads.clear();
    return ids.length;
  };
  startAutoReconnect();

  return child;
}

module.exports = {
  createCodexDesktopAdapter,
  macMainPattern,
  createCodexDesktopBackend,
  defaultLaunchDesktop,
  describeCodexDesktopLaunch: (options = {}) => ({
    command: text(options.appPath),
    cli: text(options.cliPath),
    platform: text(options.platform),
  }),
};
