'use strict';

// 2026-12-13：本机 Claude Code 会话的只读发现。默认开启——只有配置里显式写了
// enabled:false 才关闭。只读 <homeDir>/.claude/projects 下各项目目录里的 *.jsonl
// （跳过 subagents 子目录），只取元数据：sessionId、标题、cwd、mtime、source='claude-code'。
// 正文、token、密钥一律不返回；不写、不删、不搬动厂商文件，也不执行恢复命令。
// 配置只在桌面数据目录，本模块只读取它。
// 2026-12-26：每次扫描顺手清掉已消失/改名会话的缓存，内存不随历史增长。

const nodeFs = require('node:fs');
const path = require('node:path');

const MAX_SESSIONS = 200;
const TITLE_MAX = 120;
// Claude 的会话文件能长到几百 MB；标题和 cwd 都在开头，只读前一段就够，不整份吞进内存。
const MAX_READ_BYTES = 256 * 1024;
const PROJECTS_DIR = path.join('.claude', 'projects');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 只有 text 块算纯文本；tool_result、thinking 等块不进标题。 */
function plainText(content) {
  let parts;
  if (typeof content === 'string') parts = [content];
  else if (Array.isArray(content)) {
    parts = content.filter(isObject)
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text);
  } else parts = [];
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
}

/**
 * 把一段（可能接了半行的）文本并进缓存状态；坏行跳过，不让整个列表失败。
 */
function inspect(text, state) {
  const lines = (state.tail + text).split('\n');
  state.tail = lines.pop();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isObject(event)) continue;
    state.parsed += 1;
    const message = isObject(event.message) ? event.message : {};
    const fromUser = event.type === 'user' || message.role === 'user';
    if (!state.title && fromUser) {
      const title = plainText(message.content === undefined ? event.content : message.content);
      if (title) state.title = title;
    }
    if (!state.cwd && typeof event.cwd === 'string' && event.cwd) state.cwd = event.cwd;
  }
  return state;
}

function createClaudeSessionHistory({ homeDir, configPath, fs = nodeFs } = {}) {
  if (typeof homeDir !== 'string' || !homeDir) throw new TypeError('homeDir 必须是目录路径');
  if (typeof configPath !== 'string' || !configPath) throw new TypeError('configPath 必须是配置文件路径');
  if (!isObject(fs) || typeof fs.readFileSync !== 'function') throw new TypeError('fs 必须提供只读接口');

  const cache = new Map();

  /** 默认开启；只有显式写 enabled:false 才关闭。读配置失败不影响发现，也不写配置文件。 */
  function enabled() {
    let text;
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch {
      return true;
    }
    try {
      const value = JSON.parse(text);
      return !isObject(value) || value.enabled !== false;
    } catch {
      return true;
    }
  }

  function readRange(file, start, length) {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const bytes = fs.readSync(fd, buffer, offset, length - offset, start + offset);
        if (!bytes) break;
        offset += bytes;
      }
      return buffer.subarray(0, offset).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  function inspectFile(file) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      cache.delete(file);
      return null;
    }
    if (!isObject(stat) || (typeof stat.isDirectory === 'function' && stat.isDirectory())) return null;
    const size = Number(stat.size);
    const readSize = Math.min(size, MAX_READ_BYTES);
    const mtime = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs
      : (stat.mtime instanceof Date ? stat.mtime.getTime() : NaN);
    if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtime)) return null;

    const cached = cache.get(file);
    let state;
    if (cached && cached.size === size && cached.mtime === mtime) {
      state = cached;
    } else if (cached && size > cached.size && mtime >= cached.mtime) {
      // 文件只增长：从上次读到的位置续读，仍只取前一段。
      state = { ...cached, size, mtime };
      const start = Math.min(cached.readSize || 0, MAX_READ_BYTES);
      if (readSize > start) {
        try {
          inspect(readRange(file, start, readSize - start), state);
        } catch {
          cache.delete(file);
          return null;
        }
      }
      state.readSize = readSize;
    } else {
      // 首次或改写/缩短：重读开头，丢掉旧标题。
      state = { size, mtime, readSize, title: '', cwd: '', tail: '', parsed: 0 };
      try {
        inspect(readRange(file, 0, readSize), state);
      } catch {
        cache.delete(file);
        return null;
      }
    }
    cache.set(file, state);
    if (!state.parsed) return null;
    return {
      sessionId: path.basename(file, '.jsonl'),
      title: state.title || '',
      cwd: state.cwd || '',
      mtime: state.mtime,
      source: 'claude-code',
    };
  }

  function list() {
    if (!enabled()) {
      cache.clear();
      return [];
    }
    const projectsDir = path.join(homeDir, PROJECTS_DIR);
    let projectNames;
    try {
      projectNames = fs.readdirSync(projectsDir);
    } catch {
      return [];
    }
    if (!Array.isArray(projectNames)) return [];
    const items = [];
    const seen = new Set();
    for (const projectName of projectNames) {
      if (projectName === 'subagents' || typeof projectName !== 'string') continue;
      const dir = path.join(projectsDir, projectName);
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      if (!Array.isArray(names)) continue;
      for (const name of names) {
        if (name === 'subagents' || typeof name !== 'string' || path.extname(name) !== '.jsonl') continue;
        const file = path.join(dir, name);
        seen.add(file);
        const item = inspectFile(file);
        if (item) items.push(item);
      }
    }
    // 会话被删/改名后不能把旧缓存永远留在内存里；每次扫描只保留这次见到的文件。
    for (const file of [...cache.keys()]) {
      if (!seen.has(file)) cache.delete(file);
    }
    items.sort((a, b) => (b.mtime - a.mtime) || String(a.sessionId).localeCompare(String(b.sessionId)));
    return items.slice(0, MAX_SESSIONS);
  }

  return { list };
}

module.exports = { createClaudeSessionHistory };
