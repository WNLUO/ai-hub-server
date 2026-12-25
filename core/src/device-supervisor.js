'use strict';

// 2026-12-12：桌面端多设备总控。一台电脑可挂多台设备，每台对应一个 Agent、
// 一个独立 slot 目录（配对身份与历史）和一个独立的核心子进程。清单落在本机
// homeDir/devices.json；status / startedAt / error 等运行态只留在内存，重读一律是
// stopped，但 desired 随清单落盘，server.js 的 bootstrapSupervisor 按 desired=running
// 自启，所以重启恢复以 desired 为准，不是把所有设备都读成停用。
// remove 只动清单，绝不清理 slot 里的凭据与会话数据。spawn 由调用方注入，
// 子进程按 ChildProcess 形状提供 kill / stdout / stderr / 事件，测试不真跑命令。
// 2026-12-13：补 desired 启停开关、端口占用探测与避让、崩溃退避重启、包路径透传。
// probePort 约定 true=被占用；默认实现用 node:net 试绑后关闭。退避等待由 sleep / timer 注入，
// 测试可同步控制；手动 stop / remove / shutdown / setEnabled(false) 用代次号挡住残留重启。
// 同一设备的并发 start 合流到一次启动（starting），先到的调用不会被后来者的代次号误判成失败。
// add 串行入队，避免异步端口探测让并发添加拿到同一个端口。

const crypto = require('node:crypto');
const path = require('node:path');
const net = require('node:net');
const defaultFs = require('node:fs');
const { spawn: defaultSpawn } = require('node:child_process');

const NAME_MAX = 64;
const NAME_RE = /^[\p{L}\p{N} _-]+$/u;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TAIL_LIMIT = 2000;
const PORT_SCAN_LIMIT = 100;
const SECRET_RE = /([\w-]*(?:token|secret|password|passwd|credential|authorization|api[-_]?key|private[-_]?key|ticket|hash|signature)[\w-]*)(\s*[:=]\s*)([^\s,;"']+)/gi;
const LONG_BLOB_RE = /[A-Za-z0-9+/=_-]{40,}/g;

function redact(text) {
  return String(text == null ? '' : text)
    .replace(SECRET_RE, (_match, key, sep) => `${key}${sep}[已隐藏]`)
    .replace(LONG_BLOB_RE, '[长串已隐藏]');
}

function appendTail(previous, chunk) {
  const joined = String(previous || '') + String(chunk == null ? '' : chunk);
  return joined.length > TAIL_LIMIT ? joined.slice(-TAIL_LIMIT) : joined;
}

/** true=端口被占用，false=可以绑定。探测失败按占用处理，调用方会往后换端口。 */
function defaultProbePort(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return resolve(true);
    let settled = false;
    let guard = null;
    let server = null;
    const finish = (occupied) => {
      if (settled) return;
      settled = true;
      if (guard) clearTimeout(guard);
      if (server) {
        try { server.close(); } catch { /* 没绑成功时 close 会抛，忽略 */ }
      }
      resolve(occupied);
    };
    server = net.createServer();
    server.once('error', () => finish(true));
    server.once('listening', () => finish(false));
    guard = setTimeout(() => finish(true), timeoutMs);
    if (guard && typeof guard.unref === 'function') guard.unref();
    try {
      server.listen(port);
    } catch {
      finish(true);
    }
  });
}

/** 由设备名导出稳定、可安全用作目录名的 id；非法名字返回 null。 */
function safeDeviceId(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > NAME_MAX) return null;
  if (!NAME_RE.test(trimmed)) return null;
  const ascii = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'dev';
  const digest = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 12);
  return `${ascii}-${digest}`;
}

function validateName(name) {
  if (typeof name !== 'string' || name.trim() === '') return '设备名不能为空';
  if (name.trim().length > NAME_MAX) return `设备名最长 ${NAME_MAX} 个字符`;
  if (!NAME_RE.test(name.trim())) return '设备名只能包含中英文字母、数字、空格、下划线和连字符';
  return null;
}

function validDevice(entry) {
  return entry && typeof entry === 'object'
    && typeof entry.id === 'string' && ID_RE.test(entry.id)
    && typeof entry.name === 'string' && entry.name.trim() !== ''
    && typeof entry.agentId === 'string' && entry.agentId.trim() !== ''
    && Number.isInteger(entry.port) && entry.port > 0;
}

function desiredOf(device) {
  return device && device.desired === 'stopped' ? 'stopped' : 'running';
}

function loadDevices(fs, manifestPath) {
  let text;
  try {
    text = fs.readFileSync(manifestPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.devices) ? parsed.devices : []);
  return rows.filter(validDevice).map((row) => ({
    id: row.id,
    name: row.name,
    agentId: row.agentId,
    enabled: typeof row.enabled === 'boolean' ? row.enabled : true,
    desired: desiredOf(row),
    port: row.port,
    ...(typeof row.command === 'string' ? { command: row.command } : {}),
    ...(Array.isArray(row.args) ? { args: row.args.filter((arg) => typeof arg === 'string') } : {}),
    ...(typeof row.cwd === 'string' ? { cwd: row.cwd } : {}),
    ...(typeof row.packageDir === 'string' && row.packageDir ? { packageDir: row.packageDir } : {}),
    ...(typeof row.entry === 'string' && row.entry ? { entry: row.entry } : {}),
  }));
}

function saveDevices(fs, manifestPath, devices) {
  const dir = path.dirname(manifestPath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(manifestPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify({ devices }, null, 2));
    fs.renameSync(temp, manifestPath);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // 临时文件可能压根没建出来，原错误才是要紧的。
    }
    throw error;
  }
}

function project(device, runtime) {
  const state = runtime || {};
  const status = state.status || 'stopped';
  return {
    id: device.id,
    name: device.name,
    agentId: device.agentId,
    enabled: device.enabled !== false,
    desired: desiredOf(device),
    port: device.port,
    status,
    ...(typeof device.packageDir === 'string' && device.packageDir ? { packageDir: device.packageDir } : {}),
    ...(typeof device.entry === 'string' && device.entry ? { entry: device.entry } : {}),
    ...(typeof state.error === 'string' && state.error ? { error: state.error } : {}),
    ...(typeof state.startedAt === 'number' ? { startedAt: state.startedAt } : {}),
  };
}

function createDeviceSupervisor({
  rootDir,
  homeDir,
  spawn = defaultSpawn,
  fs = defaultFs,
  basePort = 37900,
  now = Date.now,
  probePort = defaultProbePort,
  restartPolicy = { enabled: true, maxAttempts: 3, delaysMs: [1000, 2000, 4000] },
  timer = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  },
  sleep = (ms) => new Promise((resolve) => {
    const handle = timer.setTimeout(resolve, ms);
    if (handle && typeof handle.unref === 'function') handle.unref();
  }),
} = {}) {
  if (typeof rootDir !== 'string' || !rootDir) throw new Error('rootDir 不能为空');
  if (typeof homeDir !== 'string' || !homeDir) throw new Error('homeDir 不能为空');

  const policy = restartPolicy && typeof restartPolicy === 'object' ? restartPolicy : {};
  const retryEnabled = policy.enabled !== false;
  const maxAttempts = Number.isInteger(policy.maxAttempts) && policy.maxAttempts >= 0
    ? policy.maxAttempts
    : 3;
  const configuredDelays = Array.isArray(policy.delaysMs)
    ? policy.delaysMs.filter((ms) => Number.isFinite(ms) && ms >= 0)
    : [];
  const delaysMs = configuredDelays.length ? configuredDelays : [0];

  const manifestPath = path.join(homeDir, 'devices.json');
  const slotsDir = path.join(homeDir, 'slots');
  let devices = loadDevices(fs, manifestPath);
  const runtimes = new Map();

  function find(id) {
    return devices.find((device) => device.id === id) || null;
  }

  function runtimeOf(id) {
    let runtime = runtimes.get(id);
    if (!runtime) {
      runtime = { status: 'stopped', generation: 0, attempts: 0, retrying: false, starting: null };
      runtimes.set(id, runtime);
    }
    return runtime;
  }

  function invalidate(runtime) {
    runtime.generation = (runtime.generation || 0) + 1;
    runtime.retrying = false;
  }

  function persist() {
    saveDevices(fs, manifestPath, devices);
  }

  function stopRuntime(id) {
    const runtime = runtimes.get(id);
    if (!runtime) return;
    invalidate(runtime);
    runtime.starting = null;
    const child = runtime.child;
    runtime.child = null;
    runtime.stopping = true;
    runtime.status = 'stopped';
    runtime.error = '';
    runtime.tail = '';
    runtime.startedAt = null;
    runtime.attempts = 0;
    if (child && typeof child.kill === 'function') {
      try {
        child.kill();
      } catch {
        // 进程可能已经自己退出了。
      }
    }
  }

  /** 约定 probePort(port) 解析为 true=被占用、false=可用；抛错按被占用处理。 */
  async function portOccupied(port) {
    try {
      return Boolean(await probePort(port));
    } catch {
      return true;
    }
  }

  async function allocatePort() {
    const used = new Set(devices.map((device) => device.port).filter(Number.isInteger));
    const ceiling = basePort + PORT_SCAN_LIMIT;
    let candidate = basePort;
    while (candidate < ceiling) {
      if (!used.has(candidate) && !(await portOccupied(candidate))) return candidate;
      used.add(candidate);
      candidate += 1;
    }
    throw new Error(`找不到可用端口：从 ${basePort} 起连续 ${PORT_SCAN_LIMIT} 个端口都不可用`);
  }

  function handleCrash(device, runtime, reason) {
    runtime.child = null;
    runtime.status = 'failed';
    runtime.startedAt = null;
    runtime.error = redact(`${runtime.tail || ''}\n${reason}`);
    if (!retryEnabled || desiredOf(device) !== 'running') return;
    if (runtime.attempts >= maxAttempts) {
      runtime.error = redact(`${runtime.tail || ''}\n已重试 ${runtime.attempts} 次后仍失败: ${reason}`);
      return;
    }
    runtime.attempts += 1;
    runtime.retrying = true;
    const generation = runtime.generation;
    const delay = delaysMs[Math.min(runtime.attempts - 1, delaysMs.length - 1)];
    Promise.resolve()
      .then(() => sleep(delay))
      .then(() => {
        if (!runtime.retrying || runtime.generation !== generation) return null;
        if (runtime.stopping || desiredOf(device) !== 'running' || !find(device.id)) {
          runtime.retrying = false;
          return null;
        }
        return launch(device, runtime);
      })
      .catch((error) => {
        if (runtime.generation !== generation) return;
        runtime.retrying = false;
        runtime.status = 'failed';
        runtime.error = redact(`重启失败: ${error && error.message ? error.message : String(error)}`);
      });
  }

  async function launch(device, runtime) {
    const generation = runtime.generation;
    if (await portOccupied(device.port)) {
      if (runtime.generation === generation) {
        runtime.retrying = false;
        runtime.status = 'failed';
        runtime.error = redact(`端口 ${device.port} 已被占用，无法启动设备`);
      }
      return false;
    }
    if (runtime.generation !== generation || runtime.stopping || !find(device.id)) {
      runtime.retrying = false;
      return false;
    }

    const child = spawn(
      process.execPath,
      [path.join(rootDir, 'core', 'src', 'server.js')],
      {
        cwd: rootDir,
        env: {
          ...process.env,
          DSH_DESKTOP_HOME: path.join(slotsDir, device.id),
          DSH_DESKTOP_PORT: String(device.port),
          DSH_DESKTOP_LAN_PORT: '0',
          DSH_DESKTOP_DEVICE_NAME: String(device.name),
          DSH_DESKTOP_AGENT: JSON.stringify({
            command: device.command,
            args: device.args,
            cwd: device.cwd,
            agentId: device.agentId,
          }),
          ...(typeof device.packageDir === 'string' && device.packageDir
            ? { DSH_DESKTOP_PACKAGE: path.resolve(rootDir, device.packageDir) }
            : {}),
          ...(typeof device.entry === 'string' && device.entry
            ? { DSH_DESKTOP_ENTRY: device.entry }
            : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    runtime.child = child;
    runtime.status = 'running';
    runtime.startedAt = now();
    runtime.retrying = false;

    const errorStream = child && child.stderr;
    if (errorStream && typeof errorStream.on === 'function') {
      errorStream.on('data', (chunk) => {
        if (runtime.child !== child) return;
        const text = String(chunk);
        // 核心服务把正常启动行也写在 stderr，那不是设备故障。
        if (/AI-HUB Server(?:设备|总控)服务:/.test(text)) return;
        runtime.tail = appendTail(runtime.tail, text);
        runtime.error = redact(runtime.tail);
      });
    }
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => {
        if (runtime.child !== child) return;
        const reason = error && error.message ? error.message : String(error);
        handleCrash(device, runtime, `启动失败: ${reason}`);
      });
      child.on('exit', (code) => {
        if (runtime.child !== child) return;
        if (code === 0 || code === null) {
          runtime.child = null;
          runtime.status = 'stopped';
          runtime.startedAt = null;
          runtime.retrying = false;
          return;
        }
        handleCrash(device, runtime, `进程退出码 ${code}`);
      });
    }
    return true;
  }

  // 端口探测是异步的；并发 add 必须串行，否则两台设备会算出同一个空闲端口。
  let addQueue = Promise.resolve();
  function enqueueAdd(run) {
    const result = addQueue.then(run, run);
    addQueue = result.then(() => {}, () => {});
    return result;
  }

  async function performAdd({ name, agentId, command, args, cwd, packageDir, entry } = {}) {
    const invalid = validateName(name);
    if (invalid) return { ok: false, error: invalid };
    const trimmedName = name.trim();
    if (devices.some((device) => device.name === trimmedName)) return { ok: false, error: `设备名已存在: ${trimmedName}` };
    if (typeof agentId !== 'string' || agentId.trim() === '') return { ok: false, error: 'agentId 不能为空' };
    if (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string'))) {
      return { ok: false, error: 'args 必须是字符串数组' };
    }
    for (const [key, value] of [['cwd', cwd], ['packageDir', packageDir], ['entry', entry]]) {
      if (value !== undefined && typeof value !== 'string') return { ok: false, error: `${key} 必须是字符串` };
    }

    const id = safeDeviceId(trimmedName);
    if (!id || find(id)) return { ok: false, error: '设备名无法生成唯一 id' };
    let port;
    try {
      port = await allocatePort();
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
    const device = {
      id,
      name: trimmedName,
      agentId,
      enabled: true,
      desired: 'running',
      port,
      ...(typeof command === 'string' && command ? { command } : {}),
      ...(args !== undefined ? { args: [...args] } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(typeof packageDir === 'string' && packageDir ? { packageDir } : {}),
      ...(typeof entry === 'string' && entry ? { entry } : {}),
    };
    devices = [...devices, device];
    persist();
    fs.mkdirSync(path.join(slotsDir, id), { recursive: true });
    return { ok: true, device: project(device, runtimeOf(id)) };
  }

  return {
    list() {
      return { ok: true, devices: devices.map((device) => project(device, runtimes.get(device.id))) };
    },

    add(spec) {
      return enqueueAdd(() => performAdd(spec));
    },

    remove(id) {
      if (!find(id)) return { ok: false, error: `设备不存在: ${id}` };
      stopRuntime(id);
      runtimes.delete(id);
      devices = devices.filter((device) => device.id !== id);
      persist();
      // slot 里的凭据与历史是用户数据，按约定保留，不整目录清理。
      return { ok: true };
    },

    async start(id) {
      const device = find(id);
      if (!device) return { ok: false, error: `设备不存在: ${id}` };
      const runtime = runtimeOf(id);
      if (runtime.status === 'running' && runtime.child) return { ok: true, device: project(device, runtime) };
      if (runtime.retrying) return { ok: true, device: project(device, runtime) };
      if (runtime.starting) return runtime.starting;

      const pending = (async () => {
        invalidate(runtime);
        runtime.stopping = false;
        runtime.child = null;
        runtime.tail = '';
        runtime.error = '';
        runtime.startedAt = null;
        runtime.attempts = 0;

        if (!(await launch(device, runtime))) {
          return { ok: false, error: runtime.error || `设备启动失败: ${id}`, device: project(device, runtime) };
        }
        return { ok: true, device: project(device, runtime) };
      })();
      runtime.starting = pending;
      try {
        return await pending;
      } finally {
        if (runtime.starting === pending) runtime.starting = null;
      }
    },

    setEnabled(id, enabled) {
      const device = find(id);
      if (!device) return { ok: false, error: `设备不存在: ${id}` };
      if (enabled !== true && enabled !== false) return { ok: false, error: 'enabled 必须是布尔值' };
      if (enabled === false) stopRuntime(id);
      device.enabled = enabled;
      device.desired = enabled ? 'running' : 'stopped';
      persist();
      return { ok: true, device: project(device, runtimes.get(id)) };
    },

    stop(id) {
      if (!find(id)) return { ok: false, error: `设备不存在: ${id}` };
      stopRuntime(id);
      return { ok: true };
    },

    get(id) {
      const device = find(id);
      return device ? { ok: true, device: project(device, runtimes.get(id)) } : null;
    },

    status(id) {
      const device = find(id);
      if (!device) return null;
      const runtime = runtimes.get(id);
      return (runtime && runtime.status) || 'stopped';
    },

    shutdown() {
      for (const device of devices) stopRuntime(device.id);
      return { ok: true };
    },
  };
}

module.exports = { createDeviceSupervisor, safeDeviceId };
