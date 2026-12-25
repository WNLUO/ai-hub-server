// 2026-12-23：配对前启动这一行 Agent 的请求改走本机后端绝对地址——打包窗口从壳的协议加载，
// 相对的 /api 会打到壳上，按钮点下去只会报「启动 Agent 失败」，二维码出不来。
// 2026-12-18：二维码改由插件控制面出（和插件面板同一份码），不再用前端自己拼的样例。
// 之前那张样例码 App 扫了直接报「版本不受支持」，后来改成走核心配对管理器，又和旁车
// 缓存的票据对不上；现在统一用 /api/relay/pairing，出码与配对校验是同一个实例的状态。
import { useEffect, useState } from 'react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog';
import { Button } from '@appica/ui-react/button';
import { apiUrl } from '../api/client';
import { useToastManager } from '@appica/ui-react/toast';

function messageOf(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '请稍后重试';
}

type PairQr = {
  svg: string;
  code: string;
};

type PairDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentId?: string;
  agentName?: string;
};

export function PairDialog({ open, onOpenChange, agentId, agentName }: PairDialogProps) {
  const toast = useToastManager();
  const [qr, setQr] = useState<PairQr | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  /**
   * 配对前先把这一行的 Agent 起起来：手机连上来立刻要会话列表，ACP 没连的话
   * 列表接口会 500，用户看到的就是「扫上了但什么都没有」。激活是幂等的，已经连着
   * 的预设会直接复用，不会反复重启厂商进程。
   */
  async function activateAgent(): Promise<void> {
    if (!agentId) return;
    const response = await fetch(apiUrl('/api/agent-presets/activate'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: agentId }),
    });
    const data = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
    if (!response.ok || !data || data.ok === false) {
      throw new Error((data && data.error) || '启动 Agent 失败');
    }
  }

  async function loadQr(): Promise<void> {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(apiUrl('/api/relay/pairing'));
      const data = await response.json().catch(() => null) as
        | { ok?: boolean; svg?: string; text?: string; pairingCode?: string; error?: string }
        | null;
      // 只认 svg：文本字段是后加的，装的是稍早的服务版本时不会有，不能因此出不了码。
      if (!response.ok || !data || data.ok === false || !data.svg) {
        throw new Error((data && data.error) || '暂时拿不到二维码');
      }
      setQr({ svg: data.svg, code: String(data.pairingCode || '') });
    } catch (cause) {
      setQr(null);
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function refresh(): Promise<void> {
    setBusy(true);
    try {
      // 换码必须走控制面：它会把新票据一并下发到旁车，扫码才和配对校验是同一份。
      await fetch(apiUrl('/api/relay/regenerate'), { method: 'POST' });
    } catch (cause) {
      toast.add({ title: '刷新二维码失败', description: messageOf(cause), priority: 'high' });
    }
    await loadQr();
  }

  useEffect(() => {
    if (!open) return;
    void (async () => {
      setBusy(true);
      setError('');
      try {
        await activateAgent();
      } catch (cause) {
        setError(messageOf(cause));
        setBusy(false);
        return;
      }
      await loadQr();
    })();
    // 只在窗口打开时取一次；刷新交给按钮。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>配对{agentName ? `：${agentName}` : ''}</DialogTitle>
          <DialogDescription>用手机 App 扫码，配对后即可在这台设备上使用。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col items-center gap-3">
          {qr ? (
            <>
              <div className="rounded-lg bg-white p-3">
                <img
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}`}
                  alt="配对二维码"
                  width={220}
                  height={220}
                />
              </div>
              <p className="text-sm text-muted-foreground">配对码 {qr.code}</p>
            </>
          ) : (
            <p className={`py-10 text-sm ${error ? 'text-error-emphasis' : 'text-muted-foreground'}`}>
              {busy ? '正在生成二维码…' : (error || '暂时拿不到二维码')}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <div className="flex w-full justify-center gap-2">
            <Button variant="soft" onClick={() => void refresh()} disabled={busy}>刷新二维码</Button>
            <Button onClick={() => onOpenChange(false)}>完成</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
