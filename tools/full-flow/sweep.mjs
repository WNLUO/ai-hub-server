// 只读能力面扫描：按 App 实际会用的 GET 端点逐条打，找 500 / 未捕获异常 / 契约漂移。
// 可直接带 --base-url / --home 跑，也可由 run.mjs --sweep 在主链之后调用。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pair, request } from './client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');

// {session} 会在运行时换成真实会话号；其余按只读端点的最小合法参数给。
const GET_ROUTES = [
  '/status', '/connection-info', '/sessions', '/monitor', '/paired-devices',
  '/history-key', '/commands', '/workspaces', '/directory/roots', '/directory/list?path={workspace}',
  '/directory/listing?path={workspace}', '/file-references?{session}', '/session-references?{session}',
  '/session?{session}', '/session/messages?{session}', '/session/head?{session}',
  '/session/stats?{session}', '/session/turn-steps?{session}&turn=1',
  '/session/turn-outline?{session}', '/session/run-timeline?{session}', '/session/stop-summary?{session}',
  '/session/answer-sources?{session}', '/session/changes?{session}&turn=1', '/session/children?{session}',
  '/session/models?{session}', '/session/delivery?{session}&clientMessageId=none',
  '/session/search?query=test', '/subagents?{session}',
  '/stats/overview', '/agent-presets',
  '/llm/providers', '/llm/models', '/model-meta',
  '/skills?{session}', '/skill/list?{session}', '/plugins',
  '/host-settings', '/device-profile', '/learning-switches', '/narration',
  '/git/repo?workspaceId={workspaceId}', '/git/status?workspaceId={workspaceId}',
  '/git/diff?workspaceId={workspaceId}&path=README.md', '/git/log?workspaceId={workspaceId}',
  '/git/branches?workspaceId={workspaceId}', '/git/overview?workspaceId={workspaceId}',
  '/git/prs?workspaceId={workspaceId}', '/git/pr/checks?workspaceId={workspaceId}&pr=1',
  '/git/pr/comments?workspaceId={workspaceId}&pr=1', '/git/forge/capabilities', '/git/forge/state?{session}',
  '/git/worktree/state?{session}',
  '/schedule/catalog', '/schedule/list?{session}', '/schedule/history?id=none',
  '/plugin/self', '/plugin/update/status', '/plugin/market', '/plugin/market/registries',
  '/plugin/market/progress?requestId=none',
  '/extension/cards?{session}', '/extension/dev/packages', '/extension/catalog',
  '/inbox/status', '/voice/capabilities', '/voice/speak-capabilities',
  '/relay/config', '/relay/diagnostics', '/host-notice', '/host-web',
  '/network-setup', '/network-permissions', '/network-regions', '/network-account', '/network-traffic',
];

const DOCUMENTED_UNAVAILABLE = new Set([
  'backend-unavailable', 'host-unavailable', 'action-card-unavailable',
  'side-question-unsupported', 'jobs-unavailable', 'host-unsupported', 'not-supported',
  'not-found', 'no-data', 'unavailable', 'forge-unavailable', 'relay-control-unavailable',
]);
// 参数校验或业务上正常的「没有这条」：不是 500 / 挂死，扫描只验契约有确定回包。
const VALID_REJECTION = new Set([
  'bad-request', 'BAD_REQUEST', 'PATH_OUTSIDE', 'PR_NOT_FOUND', 'NOT_A_REPO', 'schedule_not_found',
  'invalid_selector', 'reference-error',
]);

function expand(route, { sessionId, workspaceDir, workspaceId }) {
  return route
    .replace('{session}', `sessionId=${encodeURIComponent(sessionId)}`)
    .replace('{workspaceId}', encodeURIComponent(workspaceId))
    .replace('{workspace}', encodeURIComponent(workspaceDir));
}

export async function runSweep(baseUrl, session, { sessionId = '', workspaceDir = '', workspaceId = '', outDir = '' } = {}) {
  const results = [];
  for (const raw of GET_ROUTES) {
    const p = expand(raw, { sessionId, workspaceDir, workspaceId });
    try {
      const slow = p.startsWith('/git/overview') || p.startsWith('/network-regions');
      const timeoutMs = p.startsWith('/plugin/catalog') ? 40000 : (slow ? 20000 : 5000);
      const r = await request(baseUrl, session, 'GET', p, undefined, timeoutMs);
      const code = typeof r.body?.error === 'string' ? 'text-unavailable' : (r.body?.error?.code || '');
      const envUnavailable = code === 'cli-missing' || r.body?.code === 'cli-missing'
        || (Array.isArray(r.body?.checks) && r.body.checks.length > 0
          && r.body.checks.every((c) => c && c.code === 'cli-missing'));
      const ok = (r.status === 200 && (r.body?.ok !== false || DOCUMENTED_UNAVAILABLE.has(code) || code === 'text-unavailable' || envUnavailable))
        || (r.status === 400 && (DOCUMENTED_UNAVAILABLE.has(code) || VALID_REJECTION.has(code)))
        || (r.status === 404 && VALID_REJECTION.has(code)) || (r.status === 503 && DOCUMENTED_UNAVAILABLE.has(code));
      results.push({ path: p, status: r.status, code, ok, error: r.body?.error || null, body: ok ? undefined : JSON.stringify(r.body).slice(0, 240) });
    } catch (e) {
      results.push({ path: p, status: -1, code: 'network-error', ok: false, error: { message: e.message } });
    }
  }
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'sweep.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  }
  return results;
}

async function main() {
  const arg = (name, fallback) => {
    const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
  };
  const baseUrl = arg('base-url', 'http://127.0.0.1:37811');
  const homeDir = path.resolve(arg('home', ''));
  const outDir = path.resolve(arg('out', path.join(root, `tmp/desktop-sweep-${Date.now()}`)));
  const sessionId = arg('session-id', '');
  const workspaceDir = arg('workspace', '');
  const session = pair(baseUrl, homeDir, 'full-flow-sweep');
  const results = await runSweep(baseUrl, session, { sessionId, workspaceDir, outDir });
  const bad = results.filter((r) => !r.ok);
  console.log(`扫描 ${results.length} 条 GET 端点，异常 ${bad.length} 条；产物 ${outDir}`);
  for (const r of bad) console.log(`  ${r.status} ${r.path} ${r.code || ''} ${r.error?.message || ''}`);
  process.exitCode = bad.some((r) => r.status >= 500 || r.status < 0) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
