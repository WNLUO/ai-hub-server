// 2026-12-20：通用设备提示卡。文案、按钮与确认框全来自后端，这里不认具体是哪家应用。
import { useEffect, useState } from 'react';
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
import type { HostNotice } from '../api/types';

const TITLE_TONE: Record<HostNotice['tone'], string> = {
  error: 'text-error',
  warning: 'text-warning',
  info: 'text-foreground',
};

type HostNoticeCardProps = {
  notice: HostNotice;
  busy: boolean;
  onAction: (actionId: string) => Promise<HostNotice | null>;
};

export function HostNoticeCard({ notice, busy, onAction }: HostNoticeCardProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState('');
  const action = notice.action;
  const confirm = action?.confirm ?? null;

  // 换成下一条提示时旧错误不再成立，确认框也一并收起。
  useEffect(() => {
    setError('');
    setConfirmOpen(false);
  }, [notice.id]);

  async function run(actionId: string) {
    setError('');
    setConfirmOpen(false);
    try {
      await onAction(actionId);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '操作失败，请稍后重试');
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-4 shadow-sm">
      <h2 className={`text-sm font-semibold ${TITLE_TONE[notice.tone]}`}>{notice.title}</h2>
      <p className="mt-2 whitespace-pre-line text-sm leading-6 text-muted-foreground">{notice.body}</p>
      {action ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              if (confirm) setConfirmOpen(true);
              else void run(action.id);
            }}
          >
            {busy ? '处理中…' : action.label}
          </Button>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-xs text-error">{error}</p> : null}

      {confirm && action ? (
        <AlertDialog open={confirmOpen} onOpenChange={(next) => { if (!busy) setConfirmOpen(next); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirm.title}</AlertDialogTitle>
              <AlertDialogDescription>{confirm.body}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose disabled={busy} render={<Button variant="soft">取消</Button>} />
              <Button
                variant={confirm.destructive ? 'destructive' : 'primary'}
                disabled={busy}
                onClick={() => void run(action.id)}
              >
                {busy ? '处理中…' : confirm.confirmLabel}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </section>
  );
}
