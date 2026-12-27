// 2026-12-26：控制口写请求不再放行无 Origin 的本机直连；测试用同源页面 Origin 激活脚本 Agent。
// 桌面端全流程测试主入口：隔离无头起核心 → 脚本 Agent → 密封配对 → 主链与能力面逐条断言。
// 不碰真模型、不碰模拟器、不碰真手机；产物落 tmp/desktop-full-flow/<时间>/。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pair, request, openStream } from './client.mjs';
import { runSweep } from './sweep.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const coreServer = path.join(root, 'dsh-desktop/core/src/server.js');
const scriptAgent = path.join(here, 'script-agent.js');
const scenarioFile = path.join(here, 'scenario.json');

function arg(name, fallback) {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const baseUrl = arg('base-url', '');
const port = Number(arg('port', '38711'));
const homeDir = path.resolve(arg('home', path.join(root, `tmp/desktop-full-flow/home-${Date.now()}`)));
const outDir = path.resolve(arg('out', path.join(root, `tmp/desktop-full-flow/run-${Date.now()}`)));
const workspaceDir = arg('workspace', path.join(outDir, 'workspace'));
fs.mkdirSync(outDir, { recursive: true });
if (!baseUrl) fs.mkdirSync(workspaceDir, { recursive: true });

let core = null;
let session = null;
const steps = [];

async function waitFor(fn, { label, timeoutMs = 20000, intervalMs = 250 } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`${label} 超时 (${timeoutMs}ms)${lastError ? `: ${lastError.message}` : ''}`);
}

async function step(name, fn) {
  const started = Date.now();
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok: !!ok, detail: String(detail) });
  let error = null;
  try {
    await fn(check);
  } catch (err) {
    error = err.message || String(err);
    check('步骤无异常', false, error);
  }
  const record = { name, startedAt: new Date(started).toISOString(), actionMs: Date.now() - started, checks, ok: checks.every((c) => c.ok) };
  steps.push(record);
  console.log(`${record.ok ? 'OK  ' : 'FAIL'} ${name} (${record.actionMs}ms)${error ? ` — ${error}` : ''}`);
  return record;
}

async function startCore() {
  if (baseUrl) return;
  fs.mkdirSync(homeDir, { recursive: true });
  core = spawn(process.execPath, [coreServer], {
    cwd: path.join(root, 'dsh-desktop'),
    env: {
      ...process.env,
      DSH_DESKTOP_HOME: homeDir,
      DSH_DESKTOP_PORT: String(port),
      DSH_DESKTOP_LAN_PORT: String(port + 1),
      DSH_DESKTOP_PLUGIN_HOST: '1',
      DSH_DESKTOP_PACKAGE: path.join(root, 'dsh-mobile-plugin'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = fs.createWriteStream(path.join(outDir, 'core.log'));
  core.stdout.pipe(log);
  core.stderr.pipe(log);
  await waitFor(async () => {
    const res = await fetch(`${url()}/api/health`);
    const body = await res.json();
    return body.ok === true;
  }, { label: '桌面核心启动' });
}

const url = () => baseUrl || `http://127.0.0.1:${port}`;

async function activateScriptAgent() {
  await fetch(`${url()}/api/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173' },
    body: JSON.stringify({ command: process.execPath, args: [scriptAgent, scenarioFile], cwd: root }),
  }).then(async (res) => {
    const body = await res.json();
    if (res.status !== 200 || body.ok !== true) throw new Error(`脚本 Agent 接入失败: ${JSON.stringify(body)}`);
  });
}

async function pollMessages(sessionId, predicate, label) {
  return waitFor(async () => {
    const r = await request(url(), session, 'GET', `/session/messages?sessionId=${encodeURIComponent(sessionId)}`);
    const list = Array.isArray(r.body?.items) ? r.body.items : (Array.isArray(r.body) ? r.body : []);
    return predicate(list) ? list : null;
  }, { label, timeoutMs: 15000 });
}

async function main() {
  await startCore();
  if (!process.argv.includes('--skip-agent')) await activateScriptAgent();
  session = await pair(url(), homeDir, 'full-flow-test');

  await step('01 握手与设备快照', async (check) => {
    const health = await request(url(), session, 'GET', '/health');
    check('匿名 health 200', health.status === 200 && health.body?.ok === true, JSON.stringify(health.body));
    const status = await request(url(), session, 'GET', '/status');
    check('加密 status 200', status.status === 200 && status.body?.ok === true, JSON.stringify(status.body?.error || ''));
    check('返回实例号与凭据', !!status.body?.instanceId && !!status.body?.credential);
  });

  let workspaceId = '';
  await step('02 工作区与目录', async (check) => {
    const roots = await request(url(), session, 'GET', '/directory/roots');
    check('目录根 200', roots.status === 200 && roots.body?.ok === true, JSON.stringify(roots.body?.error || ''));
    const created = await request(url(), session, 'POST', '/workspace/create', { path: workspaceDir });
    workspaceId = String(created.body?.workspace?.workspaceId || '');
    check('采纳工作区 200', created.status === 200 && created.body?.ok === true && !!workspaceId, JSON.stringify(created.body?.error || ''));
    const list = await request(url(), session, 'GET', '/workspaces');
    const rows = Array.isArray(list.body?.items) ? list.body.items : (Array.isArray(list.body?.workspaces) ? list.body.workspaces : []);
    check('工作区清单包含新目录', rows.some((w) => String(w.path || '').toLowerCase() === workspaceDir.toLowerCase()), JSON.stringify(rows));
    const dir = await request(url(), session, 'GET', `/directory/list?path=${encodeURIComponent(workspaceDir)}`);
    check('查看工作区目录 200', dir.status === 200 && dir.body?.ok === true, JSON.stringify(dir.body?.error || ''));
  });

  let firstSessionId = '';
  await step('03 新建会话、发消息与审批闭环', async (check) => {
    const created = await request(url(), session, 'POST', '/session/new', { cwd: workspaceDir });
    firstSessionId = String(created.body?.sessionId || '');
    check('新建会话拿到 sessionId', created.status === 200 && !!firstSessionId, JSON.stringify(created.body));
    const text = '全流程测试第一条';
  const expectedReply = arg('agent-reply', '第一条确定回复');
    // 真客户端的节奏：先订阅 SSE，发消息不等整轮跑完，审批卡到了就作答，再等本轮结束。
    const cards = [];
    const stream = await openStream(url(), session,
      `/session/stream?sessionId=${encodeURIComponent(firstSessionId)}`,
      (frame) => {
        const inner = frame.type === 'session/event' && frame.event ? frame.event : frame;
        if (inner.type === 'approval/requested' || inner.type === 'approval/asked') cards.push(inner);
      });
    const sendPromise = request(url(), session, 'POST', '/session/send', {
      sessionId: firstSessionId,
      clientMessageId: crypto.randomUUID(),
      content: [{ type: 'text', text }],
    });
    sendPromise.catch(() => {});
    const card = await waitFor(() => cards[0] || null, { label: '等待审批卡', timeoutMs: 10000 });
    const rpcId = String(card?.rpcId || card?.data?.rpcId || '');
    const approvalId = String(card?.approvalId || card?.data?.approvalId || rpcId);
    check('拿到审批卡 rpcId', !!rpcId, JSON.stringify(card).slice(0, 300));
    if (rpcId) {
      const res = await request(url(), session, 'POST', '/approval/respond', {
        rpcId, sessionId: firstSessionId, approvalId, outcome: 'allowed-once',
      });
      check('审批应答被接受', res.status === 200 && res.body?.accepted === true, JSON.stringify(res.body).slice(0, 300));
    }
    const sent = await sendPromise;
    stream.abort();
    check('发消息 200', sent.status === 200 && sent.body?.ok !== false, JSON.stringify(sent.body?.error || ''));
    const messages = await pollMessages(firstSessionId,
      (list) => list.some((m) => String(m.content || m.text || '').includes(expectedReply)),
      '等待 Agent 回复');
    check('收到确定回复', messages.some((m) => String(m.content || m.text || '').includes(expectedReply)));
  });

  await step('05 会话切换与停止', async (check) => {
    const created = await request(url(), session, 'POST', '/session/new', { cwd: workspaceDir });
    const secondId = String(created.body?.sessionId || '');
    check('第二个会话建立', created.status === 200 && !!secondId && secondId !== firstSessionId, JSON.stringify(created.body));
    const cards2 = [];
    const stream2 = await openStream(url(), session,
      `/session/stream?sessionId=${encodeURIComponent(secondId)}`,
      (frame) => {
        const inner = frame.type === 'session/event' && frame.event ? frame.event : frame;
        if (inner.type === 'approval/requested' || inner.type === 'approval/asked') cards2.push(inner);
      });
    const sentPromise = request(url(), session, 'POST', '/session/send', {
      sessionId: secondId,
      clientMessageId: crypto.randomUUID(),
      content: [{ type: 'text', text: '全流程测试第二条' }],
    });
    sentPromise.catch(() => {});
    const card2 = await waitFor(() => cards2[0] || null, { label: '等待第二个会话审批卡', timeoutMs: 5000 }).catch(() => null);
    if (card2) {
      const rpcId = String(card2.rpcId || card2.data?.rpcId || '');
      await request(url(), session, 'POST', '/approval/respond', {
        rpcId, sessionId: secondId, approvalId: String(card2.approvalId || rpcId), outcome: 'allowed-once',
      });
    }
    const sent = await sentPromise;
    stream2.abort();
    check('第二个会话发消息 200', sent.status === 200, JSON.stringify(sent.body?.error || ''));
    const list = await request(url(), session, 'GET', '/sessions');
    const rows = Array.isArray(list.body?.items) ? list.body.items : (Array.isArray(list.body?.sessions) ? list.body.sessions : []);
    check('会话清单含两条', rows.length >= 2, JSON.stringify(rows.length));
    const stopped = await request(url(), session, 'POST', '/session/stop', { sessionId: secondId });
    check('停止会话受理', stopped.status === 200, JSON.stringify(stopped.body));
  });

  await step('06 只读能力面抽查', async (check) => {
    const paths = [
      '/connection-info', '/sessions', '/monitor', '/commands', '/workspaces',
      `/skills?sessionId=${encodeURIComponent(firstSessionId)}`, '/plugins', '/stats/overview', '/paired-devices',
      '/inbox/status', '/voice/capabilities', '/llm/providers', '/agent-presets',
      '/session/models', '/history-key', '/host-notice',
    ];
    for (const p of paths) {
      const r = await request(url(), session, 'GET', p);
      const unavailable = r.body?.error?.code === 'backend-unavailable'
        || r.body?.error?.code === 'host-unavailable'
        || r.body?.error?.code === 'action-card-unavailable';
      check(`GET ${p}`, (r.status === 200 && (r.body?.ok !== false || unavailable)) || (r.status === 400 && unavailable), `HTTP ${r.status} ${JSON.stringify(r.body?.error || '').slice(0, 120)}`);
    }
  });

  if (process.argv.includes('--sweep')) {
    await step('07 全路由只读扫描', async (check) => {
      const results = await runSweep(url(), session, { sessionId: firstSessionId, workspaceDir, workspaceId, outDir });
      const bad = results.filter((r) => !r.ok);
      check('无 500 / 未捕获异常', bad.every((r) => r.status < 500 && r.status > 0),
        bad.filter((r) => r.status >= 500 || r.status < 0).map((r) => `${r.status} ${r.path}`).join(', '));
      check('全部路由有确定结论', bad.length === 0,
        bad.slice(0, 20).map((r) => `${r.status} ${r.path} ${r.code}`).join(', '));
    });
  }
}

function writeReport() {
  fs.writeFileSync(path.join(outDir, 'steps.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  const lines = ['# 桌面端全流程测试报告', '', `时间：${new Date().toISOString()}`, `核心：${url()}`, ''];
  for (const s of steps) {
    lines.push(`## ${s.ok ? '通过' : '失败'} · ${s.name} (${s.actionMs}ms)`);
    for (const c of s.checks) lines.push(`- ${c.ok ? '✔' : '✘'} ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
    lines.push('');
  }
  const total = steps.reduce((sum, s) => sum + s.checks.length, 0);
  const failed = steps.reduce((sum, s) => sum + s.checks.filter((c) => !c.ok).length, 0);
  lines.push(`合计 ${total} 条断言，失败 ${failed} 条。`);
  fs.writeFileSync(path.join(outDir, 'report.md'), `${lines.join('\n')}\n`, 'utf8');
  return failed === 0 && steps.length > 0;
}

main()
  .then(() => {
    const ok = writeReport();
    console.log(`报告：${path.join(outDir, 'report.md')}`);
    process.exitCode = ok ? 0 : 1;
  })
  .catch((error) => {
    console.error(error);
    writeReport();
    process.exitCode = 1;
  })
  .finally(() => {
    if (core && !core.killed) core.kill('SIGTERM');
  });
