// 2026-12-26：启动与后台卡：登录时自动启动与启动后只驻留菜单栏，改动以桌面接口返回值为准。
// 2026-12-26：轮询失败保留上次读数，并就地给错误与重试。
import { Button } from '@appica/ui-react/button';
import { Spinner } from '@appica/ui-react/spinner';
import { Switch } from '@appica/ui-react/switch';
import { useToastManager } from '@appica/ui-react/toast';
import { useDesktopStatus, type AutostartPatch } from '../hooks/useDesktopStatus';
import { Section } from './Section';

function messageOf(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '请稍后重试';
}

export function StartupCard() {
  const desktop = useDesktopStatus();
  const toast = useToastManager();
  const autostart = desktop.data?.autostart ?? null;
  const supported = autostart?.supported === true;
  const enabled = autostart?.enabled === true;
  const startHidden = autostart?.startHidden !== false;

  async function change(patch: AutostartPatch) {
    try {
      await desktop.updateAutostart(patch);
    } catch (cause) {
      toast.add({ title: '设置失败', description: messageOf(cause), priority: 'high' });
    }
  }

  return (
    <Section title="启动与后台">
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-muted-foreground">关掉窗口不会停止服务，点菜单栏图标可以随时回来。</p>

        {!autostart ? (
          desktop.error ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-xs text-error">读取启动设置失败：{desktop.error}</p>
              <Button variant="soft" size="sm" onClick={() => void desktop.refresh()}>重试</Button>
            </div>
          ) : desktop.loading ? (
            <p className="text-xs text-muted-foreground">正在读取启动设置…</p>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-xs text-muted-foreground">读不到登录自启设置</p>
              <Button variant="soft" size="sm" onClick={() => void desktop.refresh()}>重试</Button>
            </div>
          )
        ) : (
          <>
            {desktop.error ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 text-xs text-error">刷新启动设置失败：{desktop.error}</p>
                <Button variant="soft" size="sm" onClick={() => void desktop.refresh()}>重试</Button>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-4">
              <span className="text-foreground">登录时自动启动</span>
              <span className="flex shrink-0 items-center gap-2">
                {desktop.saving ? <Spinner /> : null}
                <Switch
                  size="md"
                  checked={enabled}
                  disabled={!supported || desktop.saving}
                  onCheckedChange={(next) => void change({ enabled: next })}
                  aria-label="登录时自动启动"
                />
              </span>
            </div>
            {!supported ? (
              <p className="text-xs text-muted-foreground">开发模式下不可用，装好的版本才有这个开关。</p>
            ) : null}
            {autostart.error ? <p className="text-xs text-error">{autostart.error}</p> : null}

            {supported && enabled ? (
              <div className="flex items-center justify-between gap-4">
                <span className="text-foreground">启动时只在菜单栏里运行</span>
                <Switch
                  size="md"
                  checked={startHidden}
                  disabled={desktop.saving}
                  onCheckedChange={(next) => void change({ startHidden: next })}
                  aria-label="启动时只在菜单栏里运行"
                />
              </div>
            ) : null}

            <p className="text-xs leading-5 text-muted-foreground">
              这是可选项。开启后系统的登录项里会出现它，随时可以回来关掉。
            </p>
          </>
        )}
      </div>
    </Section>
  );
}
