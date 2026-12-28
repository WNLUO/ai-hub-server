// 2026-12-27：Codex 桌面端「手动打开时自动接上」开关。文案与动作都由后端给，这里只负责显示与写回。
// 2026-12-28：加手动释放本方会话占用的按钮，供 Codex 窗口报「已在另一个应用中打开」时用。
import { Button } from '@appica/ui-react/button';
import { Spinner } from '@appica/ui-react/spinner';
import { Switch } from '@appica/ui-react/switch';
import { useToastManager } from '@appica/ui-react/toast';
import { useDesktopStatus } from '../hooks/useDesktopStatus';
import { Section } from './Section';

function messageOf(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '请稍后重试';
}

export function CodexDesktopCard() {
  const desktop = useDesktopStatus();
  const toast = useToastManager();
  const codex = desktop.data?.codexDesktop ?? null;
  const supported = codex?.supported === true;
  const enabled = codex?.autoReconnect === true;

  // 旧核心没有这个字段：不铺一条「读不到」常驻在设置里，静默隐藏即可。
  if (desktop.data && !codex) return null;

  async function change(next: boolean) {
    try {
      await desktop.updateCodex({ autoReconnect: next });
    } catch (cause) {
      toast.add({ title: '设置失败', description: messageOf(cause), priority: 'high' });
    }
  }

  async function release() {
    try {
      await desktop.releaseCodexSessions();
      toast.add({ title: '已释放这边占着的会话', description: '回到 Codex 桌面窗口点「重试」即可。' });
    } catch (cause) {
      toast.add({ title: '释放失败', description: messageOf(cause), priority: 'high' });
    }
  }

  return (
    <Section title="Codex 桌面端">
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-muted-foreground">
          你自己打开 Codex 桌面端时，让它自动接上这边正在用的会话。
        </p>

        {!codex ? (
          desktop.error ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-xs text-error">读取 Codex 桌面端设置失败：{desktop.error}</p>
              <Button variant="soft" size="sm" onClick={() => void desktop.refresh()}>重试</Button>
            </div>
          ) : desktop.loading ? (
            <p className="text-xs text-muted-foreground">正在读取 Codex 桌面端设置…</p>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-xs text-muted-foreground">读不到 Codex 桌面端设置</p>
              <Button variant="soft" size="sm" onClick={() => void desktop.refresh()}>重试</Button>
            </div>
          )
        ) : (
          <>
            {desktop.error ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 text-xs text-error">刷新 Codex 桌面端设置失败：{desktop.error}</p>
                <Button variant="soft" size="sm" onClick={() => void desktop.refresh()}>重试</Button>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-4">
              <span className="text-foreground">手动打开时自动接上</span>
              <span className="flex shrink-0 items-center gap-2">
                {desktop.saving ? <Spinner /> : null}
                <Switch
                  size="md"
                  checked={enabled}
                  disabled={!supported || desktop.saving}
                  onCheckedChange={(next) => void change(next)}
                  aria-label="手动打开 Codex 桌面端时自动接上"
                />
              </span>
            </div>
            {!supported ? (
              <p className="text-xs text-muted-foreground">只在 macOS 和 Windows 上可用。</p>
            ) : null}
            <p className="text-xs leading-5 text-muted-foreground">
              开启后，检测到你手动打开 Codex 桌面端，会带当前服务的地址把它重开一次，
              两边看到同一批会话，不用再回 App 点按钮。重开会中断那个窗口里正在跑的任务，默认关闭。
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">桌面窗口提示「已在另一个应用中打开」时释放这边会话</span>
              <Button variant="soft" size="sm" disabled={desktop.saving} onClick={() => void release()}>释放这边会话</Button>
            </div>
          </>
        )}
      </div>
    </Section>
  );
}
