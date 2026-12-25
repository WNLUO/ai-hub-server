// 从 magpie（https://github.com/yetone/magpie，MIT）同步 Agent 清单与图标。
// 数据来源：internal/agent/*.go 的 Agent 定义（ID/名称/图标/命令）+ docs/reference.md
// 的「Agent → 配置文件」表（用于本机安装检测）。图标来自 internal/gui/assets/icons。
// 用法：先在 /tmp 下 git clone --depth 1 https://github.com/yetone/magpie.git，再跑
// node tools/sync-magpie-agents.mjs [magpie 源码目录，默认 /tmp/magpie]
// 产出：core/data/agents.json 与 src/assets/agent-icons/*。
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(process.argv[2] || '/tmp/magpie');
const agentDir = join(source, 'internal/agent');
const iconDir = join(source, 'internal/gui/assets/icons');
const outData = join(root, 'core/data/agents.json');
const outIcons = join(root, 'src/assets/agent-icons');

const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function goAgents() {
  const fields = ['ID', 'Name', 'Icon', 'Bin'];
  const found = new Map();
  for (const file of readdirSync(agentDir)) {
    if (!file.endsWith('.go') || file.endsWith('_test.go')) continue;
    const text = readFileSync(join(agentDir, file), 'utf8');
    for (let start = text.indexOf('Agent{'); start >= 0; start = text.indexOf('Agent{', start + 1)) {
      let depth = 1;
      let index = start + 'Agent{'.length;
      while (index < text.length && depth > 0) {
        const char = text[index];
        if (char === '{') depth += 1;
        else if (char === '}') depth -= 1;
        index += 1;
      }
      const body = text.slice(start + 'Agent{'.length, index - 1);
      const entry = {};
      for (const field of fields) {
        const match = new RegExp(`${field}\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|\`([^\`]*)\`)`).exec(body);
        if (match) entry[field] = match[1] ?? match[2] ?? '';
      }
      if (!entry.ID || !/^[a-z0-9][a-z0-9-]*$/.test(entry.ID)) continue;
      if (!entry.Name) continue;
      if (!found.has(entry.ID)) found.set(entry.ID, entry);
    }
  }
  return [...found.values()];
}

function homePathOf(value) {
  const match = /^~\/([^`]+)/.exec(value);
  if (!match) return null;
  const parts = match[1].split('/').filter(Boolean);
  // 只到公共目录的路径不能当判据，任何机器都有。
  if (parts.length === 1 && !parts[0].startsWith('.')) return null;
  if (parts[0] === 'Library' && parts[1] === 'Application Support' && parts.length < 3) return null;
  if (parts[0] === '.local' && parts[1] === 'share' && parts.length < 3) return null;
  return parts.join('/');
}

function expandPath(value) {
  if (value.includes('*')) return [];
  const match = /\(([a-z0-9]+)\)$/i.exec(value);
  if (match) {
    const base = value.slice(0, match.index);
    return [base, base + match[1]];
  }
  return [value];
}

function docRows() {
  const path = join(source, 'docs/reference.md');
  if (!existsSync(path)) return [];
  const rows = [];
  const text = readFileSync(path, 'utf8');
  const start = text.indexOf('\n## Agents');
  const rest = start >= 0 ? text.slice(start + 1) : text;
  const end = rest.indexOf('\n## ', 1);
  const section = end >= 0 ? rest.slice(0, end) : rest;
  for (const line of section.split('\n')) {
    if (!line.startsWith('| ') || line.startsWith('| Agent') || line.startsWith('| ---')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    const name = cells[1];
    const files = [];
    for (const raw of (cells[2] || '').matchAll(/`([^`]+)`/g)) {
      const file = homePathOf(raw[1]);
      if (file) files.push(...expandPath(file));
    }
    if (name && !name.includes('`') && /^[A-Za-z]/.test(name)) rows.push({ name, files: [...new Set(files)] });
  }
  return rows;
}

function iconNames() {
  return new Map(readdirSync(iconDir).map((file) => [norm(file.replace(/\.[a-z0-9]+$/i, '')), file]));
}

function findIcon(candidates, icons) {
  const parts = [];
  for (const candidate of candidates) {
    const key = norm(candidate);
    if (!key) continue;
    const exact = icons.get(key);
    if (exact) return exact.replace(/\.[a-z0-9]+$/i, '');
    parts.push(...String(candidate).split(/[\s/().,]+/).map(norm));
  }
  for (const key of parts) {
    if (key.length < 4) continue;
    const exact = icons.get(key);
    if (exact) return exact.replace(/\.[a-z0-9]+$/i, '');
  }
  return '';
}

const icons = iconNames();
const byName = new Map(goAgents().map((agent) => [norm(agent.Name), agent]));
const agents = new Map();

for (const row of docRows()) {
  const key = norm(row.name);
  const go = byName.get(key)
    || [...byName.entries()].find(([name]) => name && (key.startsWith(name) || name.startsWith(key)))?.[1]
    || null;
  const bracket = /\(([^)]+)\)/.exec(row.name)?.[1] || '';
  const generic = ['chat', 'cli', 'desktop', 'app', 'ide'].includes(norm(bracket));
  const id = go?.ID || (generic ? key : (norm(bracket) || key));
  if (!id || agents.has(id)) continue;
  agents.set(id, {
    id,
    name: go?.Name || row.name,
    icon: go?.Icon || (id === 'dsh' ? 'deepseek-color' : findIcon([id, row.name, bracket], icons)),
    bin: go?.Bin || '',
    files: row.files,
  });
}

for (const go of byName.values()) {
  if (agents.has(go.ID)) continue;
  agents.set(go.ID, { id: go.ID, name: go.Name, icon: go.Icon || findIcon([go.ID, go.Name], icons), bin: go.Bin, files: [] });
}

// 列表里用不带括号补充说明的名字，跟上游列表一致。
const NAME_OVERRIDES = {
  dsh: 'DeepSeek Harness',
  vscodechat: 'VS Code',
  vscodeinsiderschat: 'VS Code Insiders',
  vscodiumchat: 'VSCodium',
};
for (const agent of agents.values()) {
  if (NAME_OVERRIDES[agent.id]) agent.name = NAME_OVERRIDES[agent.id];
}
const list = [...agents.values()].sort((a, b) => a.id.localeCompare(b.id));
mkdirSync(dirname(outData), { recursive: true });
rmSync(outIcons, { recursive: true, force: true });
mkdirSync(outIcons, { recursive: true });
let copied = 0;
for (const agent of list) {
  if (!agent.icon) continue;
  const file = icons.get(norm(agent.icon));
  if (!file) continue;
  cpSync(join(iconDir, file), join(outIcons, file));
  copied += 1;
}

writeFileSync(outData, JSON.stringify(list, null, 2) + '\n');
console.log(`agents: ${list.length}, icons: ${copied}, with files: ${list.filter((a) => a.files.length).length}`);
