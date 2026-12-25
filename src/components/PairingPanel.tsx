// 已授权设备面板：设备列表与吊销，数据由调用方传 usePairing 进来。
// 2026-12-17：去掉手机连接与二维码区块，只留设备；吊销后以回读结果为准。
import { Fragment, useEffect, useState } from 'react';
import { CircleCheckFilled, CircleXFilled } from '@appica/icons-react';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@appica/ui-react/alert-dialog';
import { Button } from '@appica/ui-react/button';
import { useToastManager } from '@appica/ui-react/toast';
import type { usePairing } from '../hooks/usePairing';
import { AgentAvatar } from './AgentAvatar';
import { EmptyState } from './EmptyState';
import { Section } from './Section';

type PairingApi = ReturnType<typeof usePairing>;

function formatTime(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function useNotifier() {
  const toast = useToastManager();
  return (kind: 'ok' | 'error', title: string, description?: string) => {
    toast.add({
      title,
      description,
      data: {
        icon:
          kind === 'ok'
            ? <CircleCheckFilled className="size-5 text-success-emphasis" />
            : <CircleXFilled className="size-5 text-error-emphasis" />,
      },
      timeout: kind === 'error' ? 8000 : 4000,
      priority: kind === 'error' ? 'high' : 'low',
    });
  };
}

export function AuthorizedDevicesSection({ pairing }: { pairing: PairingApi }) {
  const { status, revoke, revokingId } = pairing;
  const notify = useNotifier();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const devices = status.data?.devices ?? [];
  const pending = pendingId ? devices.find((device) => device.deviceId === pendingId) ?? null : null;

  // 吊销完最后一台设备（或它已消失）时，弹窗自己关掉。
  useEffect(() => {
    if (pendingId && !pending) setPendingId(null);
  }, [pendingId, pending]);

  async function handleRevoke(agentId?: string) {
    if (!pending) return;
    const label = [pending.model, pending.platform].filter(Boolean).join(' · ') || pending.name || pending.deviceId;
    const agentName = agentId
      ? (pending.agents ?? []).find((agent) => agent.id === agentId)?.name || agentId
      : '';
    try {
      const result = await revoke(pending.deviceId, agentId);
      if (!result.ok) {
        notify('error', '吊销失败', result.error || '回读配对状态失败，请重试。');
        return;
      }
      notify('ok', agentName ? `已吊销 ${label} 上的 ${agentName}` : `已吊销 ${label}`);
    } catch (cause) {
      notify('error', '吊销失败', cause instanceof Error ? cause.message : '请稍后重试');
    }
  }

  return (
    <Section title="已授权设备" actions={<span className="text-xs text-muted-foreground">{devices.length} 台</span>}>
      {status.loading && !status.data ? (
        <EmptyState title="正在读取设备列表…" />
      ) : status.error ? (
        <EmptyState
          title="读取设备列表失败"
          error={status.error}
          action={<Button variant="outline" size="sm" onClick={() => void status.refresh()}>重试</Button>}
        />
      ) : devices.length === 0 ? (
        <EmptyState title="暂无已授权设备" />
      ) : (
        <ul className="divide-y divide-border">
          {devices.map((device) => (
            <li key={device.deviceId} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="truncate">{device.model || device.name || device.deviceId || '—'}</span>
                  <span className="shrink-0 text-muted-foreground/60" aria-hidden="true">·</span>
                  <span className="shrink-0">{device.platform || '—'}</span>
                  <span className="shrink-0 text-muted-foreground/60" aria-hidden="true">·</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {(device.agents ?? []).map((agent, index) => (
                      <Fragment key={agent.id}>
                        {index > 0 ? <span className="text-muted-foreground/60" aria-hidden="true">·</span> : null}
                        <AgentAvatar
                          seed={agent.id}
                          name={agent.name || agent.id}
                          icon={agent.icon}
                          plain
                          className="size-3 shrink-0"
                        />
                      </Fragment>
                    ))}
                  </span>
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  授权 {formatTime(device.authorizedAt)}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={Boolean(revokingId)}
                onClick={() => setPendingId(device.deviceId)}
              >
                {revokingId === device.deviceId ? '吊销中…' : '吊销'}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <AlertDialog open={Boolean(pending)} onOpenChange={(open) => { if (!open) setPendingId(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>吊销配对授权</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block font-medium text-foreground">
                {pending ? [pending.model, pending.platform].filter(Boolean).join(' · ') || pending.deviceId : ''}
              </span>
              <span className="mt-1 block">可以只吊销某个 Agent，也可以吊销整台设备。</span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="mt-1 border-t border-border">
            {(pending?.agents ?? []).map((agent) => (
              <div key={agent.id} className="flex items-center justify-between gap-3 border-b border-border px-6 py-2.5 last:border-b-0">
                <span className="flex min-w-0 items-center gap-2 text-sm">
                  <AgentAvatar
                    seed={agent.id}
                    name={agent.name || agent.id}
                    icon={agent.icon}
                    plain
                    className="size-4 shrink-0"
                  />
                  <span className="truncate">{agent.name || agent.id}</span>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={Boolean(revokingId)}
                  onClick={() => void handleRevoke(agent.id)}
                >
                  吊销
                </Button>
              </div>
            ))}
            {(pending?.agents ?? []).length === 0 ? (
              <p className="px-6 py-2.5 text-sm text-muted-foreground">这台设备没有单独的 Agent 记录，只能整台吊销。</p>
            ) : null}
          </div>
          <AlertDialogFooter>
            <div className="flex w-full justify-center gap-2">
              <AlertDialogClose render={<Button variant="soft">取消</Button>} />
              <Button
                variant="destructive"
                disabled={Boolean(revokingId)}
                focusableWhenDisabled
                onClick={() => void handleRevoke()}
              >
                吊销整台设备
              </Button>
            </div>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}
