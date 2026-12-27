// 2026-12-26：选 Agent 的下面说明会启动它；已配过设备的二维码旁提示可以继续再配；
// 2026-12-26：措辞统一为「设备」；嵌在「添加设备」卡片里时只渲染内容，不再套一层卡片。
// 2026-12-25：首屏的配对卡：选 Agent、生成一张大二维码、扫码后右侧设备列表自动刷新。
// 二维码逻辑在 usePairingQr 里，和 Agent 行的「配对」共用同一份，不再各写一套弹窗。
// 2026-12-27：Agent 列表整区撤掉后，扫描按钮跟着搬到选择行，装完新 Agent 不用重开窗口。
import { Badge } from '@appica/ui-react/badge';
import { Button } from '@appica/ui-react/button';
import { Spinner } from '@appica/ui-react/spinner';
import type { PresetRow } from '../hooks/useAgents';
import type { PairingQr } from '../hooks/usePairingQr';
import { AgentAvatar } from './AgentAvatar';
import { EmptyState } from './EmptyState';
import { Section } from './Section';

type PairingCardProps = {
  agents: PresetRow[];
  agentId: string;
  onAgentChange: (id: string) => void;
  qr: PairingQr | null;
  busy: boolean;
  error: string;
  pairedCount: number;
  scanning: boolean;
  onStart: () => void;
  onRefresh: () => void;
  onScan: () => void;
  /** 嵌在「添加设备」卡片里时使用，不再渲染 Section 外框。 */
  embedded?: boolean;
};

function QrGlyph() {
  return (
    <svg viewBox="0 0 48 48" className="size-10 text-foreground-muted" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2" />
      <rect x="29" y="5" width="14" height="14" rx="2" />
      <rect x="5" y="29" width="14" height="14" rx="2" />
      <path d="M29 29h4v4h-4zM37 29h6M29 37h4M37 37h6v6h-6z" />
    </svg>
  );
}

export function PairingCard({
  agents,
  agentId,
  onAgentChange,
  qr,
  busy,
  error,
  pairedCount,
  scanning,
  onStart,
  onRefresh,
  onScan,
  embedded = false,
}: PairingCardProps) {
  const selected = agents.find((agent) => agent.id === agentId) ?? agents[0] ?? null;
  const selectedId = selected ? selected.id : '';
  const badge = <Badge variant="outline">{pairedCount} 台已配对</Badge>;

  const content = agents.length === 0 ? (
    <EmptyState
      title="本机还没有可配对的 Agent"
      error="先扫描本机已安装的 Agent，再回来生成配对码。"
      action={
        <Button variant="soft" size="sm" disabled={scanning} onClick={onScan}>
          {scanning ? '扫描中…' : '扫描 Agent'}
        </Button>
      }
    />
  ) : (
    <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_260px] sm:items-center">
      <div className="flex min-w-0 flex-col gap-3">
        <p className="text-sm leading-6 text-muted-foreground">
          用手机 App 扫码，配对后手机里就能看到这个 Agent 的会话。
        </p>

        <div>
          <label htmlFor="pairing-agent" className="mb-1.5 block text-xs font-medium text-muted-foreground">
            选择 Agent
          </label>
          <div className="flex items-center gap-2">
            <AgentAvatar
              seed={selectedId}
              name={selected ? selected.name : ''}
              icon={selected ? selected.icon : undefined}
              plain
              className="size-8 shrink-0"
            />
            <select
              id="pairing-agent"
              value={selectedId}
              onChange={(event) => onAgentChange(event.target.value)}
              className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-3 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>{agent.name}</option>
              ))}
            </select>
            <Button variant="ghost" size="sm" onClick={onScan} disabled={scanning} title="重新扫描本机已安装的 Agent">
              {scanning ? '扫描中…' : '重新扫描'}
            </Button>
          </div>
          <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
            配对时会在这台设备上启动这个 Agent。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={onStart} disabled={busy || !selectedId}>
            {busy ? '正在生成…' : qr ? '重新生成二维码' : '生成配对二维码'}
          </Button>
          {qr ? (
            <Button variant="soft" onClick={onRefresh} disabled={busy}>
              刷新二维码
            </Button>
          ) : null}
        </div>

        {error ? <p className="text-xs text-error">{error}</p> : null}
        <p className="text-xs leading-5 text-muted-foreground">
          配对码只在这台设备上生成。手机和设备在同一局域网，或已经配好中转，就可以扫。
        </p>
      </div>

      <div className="flex min-h-[240px] items-center justify-center rounded-xl border border-dashed border-border bg-background-muted/40 p-4">
        {qr ? (
          <div className="flex flex-col items-center gap-2">
            <div className="rounded-lg bg-white p-3">
              <img
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}`}
                alt="配对二维码"
                width={220}
                height={220}
              />
            </div>
            {qr.code ? <p className="text-xs text-muted-foreground">配对码 {qr.code}</p> : null}
            {pairedCount > 0 ? (
              <p role="status" className="text-center text-xs leading-5 text-success-emphasis">
                 已配对 {pairedCount} 台。再配一台请重新生成二维码。
              </p>
            ) : null}
            <p className="text-center text-[11px] leading-4 text-muted-foreground">
              扫完码后，已授权设备会自动刷新
            </p>
          </div>
        ) : busy ? (
          <div className="flex flex-col items-center gap-2 text-center text-sm text-muted-foreground">
            <Spinner />
            启动 Agent 并生成配对码…
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 text-center text-sm text-muted-foreground">
            <QrGlyph />
            <p>选好 Agent 后生成二维码</p>
          </div>
        )}
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="min-w-0 text-base font-semibold text-foreground">配对设备</h3>
          {badge}
        </div>
        <div className="mt-3 min-w-0">{content}</div>
      </div>
    );
  }

  return (
    <Section title="配对设备" actions={badge}>
      {content}
    </Section>
  );
}
