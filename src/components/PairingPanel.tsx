// 已授权设备面板：设备列表与吊销，数据由调用方传 usePairing 进来。
// 2026-12-17：去掉手机连接与二维码区块，只留设备；吊销后以回读结果为准。
// 2026-12-25：加手动刷新；空态提示去配对卡出码，不再说「左侧」。
// 2026-12-26：设备行补「有效期至」，和授权时间放在同一行元信息里，紧凑展示。
// 2026-12-26：凭据库按设备吊销，去掉「只吊销某个 Agent」的假入口，文案与动作都只承诺整台设备。
import { useEffect, useState } from 'react';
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
import type { PairDevice } from '../api/types';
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

export function AuthorizedDevicesSection({ pairing, devices: fallbackDevices }: {
  pairing: PairingApi;
  /** 轮询偶发失败时保留的上一次读数，别让设备列表整块消失。 */
  devices?: PairDevice[];
}) {
  const { status, revoke, revokingId } = pairing;
  const notify = useNotifier();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const devices = status.data?.devices ?? fallbackDevices ?? [];
  const pending = pendingId ? devices.find((device) => device.deviceId === pendingId) ?? null : null;

  // 吊销完最后一台设备（或它已消失）时，弹窗自己关掉。
  useEffect(() => {
    if (pendingId && !pending) setPendingId(null);
  }, [pendingId, pending]);

  async function handleRevoke() {
    if (!pending) return;
    const label = [pending.model, pending.platform].filter(Boolean).join(' · ') || pending.name || pending.deviceId;
    try {
      const result = await revoke(pending.deviceId);
      if (!result.ok) {
        notify('error', '吊销失败', result.error || '回读配对状态失败，请重试。');
        return;
      }
      notify('ok', `已吊销 ${label}`);
    } catch (cause) {
      notify('error', '吊销失败', cause instanceof Error ? cause.message : '请稍后重试');
    }
  }

  return (
    <Section
      title="已授权设备"
      actions={
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">{devices.length} 台</span>
          <Button variant="ghost" size="sm" onClick={() => void status.refresh()}>刷新</Button>
        </div>
      }
    >
      {status.loading && devices.length === 0 ? (
        <EmptyState title="正在读取设备列表…" />
      ) : status.error && devices.length === 0 ? (
        <EmptyState
          title="读取设备列表失败"
          error={status.error}
          action={<Button variant="outline" size="sm" onClick={() => void status.refresh()}>重试</Button>}
        />
      ) : devices.length === 0 ? (
        <EmptyState
          title="暂无已授权设备"
          error="在配对卡里生成二维码，用手机 App 扫码后就会出现在这里。"
        />
      ) : (
        <>
          {status.error ? (
            <p className="mb-2 text-xs text-error">刷新失败，显示的是上一次成功读数：{status.error}</p>
          ) : null}
          <ul className="divide-y divide-border">
          {devices.map((device) => (
            <li key={device.deviceId} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="truncate">{device.model || device.name || device.deviceId || '—'}</span>
                  <span className="shrink-0 text-muted-foreground/60" aria-hidden="true">·</span>
                  <span className="shrink-0">{device.platform || '—'}</span>
                </p>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  <span>授权 {formatTime(device.authorizedAt)}</span>
                  <span className="text-muted-foreground/60" aria-hidden="true">·</span>
                  <span>有效期至 {formatTime(device.expiresAt)}</span>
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
        </>
      )}

      <AlertDialog open={Boolean(pending)} onOpenChange={(open) => { if (!open) setPendingId(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>吊销配对授权</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block font-medium text-foreground">
                {pending ? [pending.model, pending.platform].filter(Boolean).join(' · ') || pending.deviceId : ''}
              </span>
              <span className="mt-1 block">吊销后这台设备的配对凭据立即失效，需要重新扫码才能再连接。</span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <div className="flex w-full justify-center gap-2">
              <AlertDialogClose render={<Button variant="soft">取消</Button>} />
              <Button
                variant="destructive"
                disabled={Boolean(revokingId)}
                focusableWhenDisabled
                onClick={() => void handleRevoke()}
              >
                吊销设备
              </Button>
            </div>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}
