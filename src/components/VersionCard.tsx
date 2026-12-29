// 2026-12-26：版本与更新卡：核心/外壳版本与立即检查更新；去掉上次检查信息和稳定版/测试版渠道概念。
// 2026-12-26：核心状态读不到时把错误和重试摆出来，不再只显示一个破折号。
// 2026-12-29：检查中显示当前阶段与已等待秒数；后台正在检查时手点复用同一轮结果，不再被挡回去。
import { useEffect, useState } from 'react';
import { Button } from '@appica/ui-react/button';
import { useToastManager } from '@appica/ui-react/toast';
import { useDesktopStatus } from '../hooks/useDesktopStatus';
import { useHealth } from '../hooks/useHealth';
import { useUpdateStatus } from '../hooks/useUpdateStatus';
import { Section } from './Section';

function messageOf(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '请稍后重试';
}

export function VersionCard() {
  const health = useHealth();
  const desktop = useDesktopStatus();
  const update = useUpdateStatus();
  const toast = useToastManager();
  const [checking, setChecking] = useState(false);

  const coreVersion = health.health?.generation?.version || '';
  const shellVersion = desktop.data?.shellVersion || '';
  const host = desktop.data?.pluginHost;
  const hostProblem = desktop.data
    ? (host === null
      ? '本机插件宿主未启用，配对与网络配置不可用'
      : host && host.state === 'failed'
        ? `本机插件宿主装载失败：${host.error || '未知错误'}`
        : '')
    : '';
  const auto = update.auto.data;
  const lastError = auto?.lastError || '';
  const running = auto?.running === true;
  const stage = auto?.stage || '';
  const startedAt = auto?.startedAt || 0;
  const busy = checking || running;
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!busy) { setElapsed(0); return; }
    const tick = () => setElapsed(startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0);
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [busy, startedAt]);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => { void update.auto.refresh(); }, 2000);
    return () => window.clearInterval(timer);
  }, [busy, update.auto.refresh]);

  async function checkNow() {
    if (checking) return;
    setChecking(true);
    try {
      // 后台检查正在跑时后端直接复用那一轮，不会重复请求也不会报「没有可更新的服务」。
      const result = await update.check();
      if (result.upToDate === true) {
        toast.add({ title: '已是最新', description: '当前使用的就是最新版本' });
      } else if (result.version) {
        toast.add({
          title: `发现新版本 v${result.version}`,
          description: '新版本会在后台静默生效，不用重装',
        });
      } else {
        toast.add({ title: '检查完成' });
      }
    } catch (cause) {
      toast.add({ title: '检查更新失败', description: messageOf(cause), priority: 'high' });
    } finally {
      setChecking(false);
    }
  }

  return (
    <Section
      title="版本与更新"
      actions={(
        <Button variant="soft" size="sm" disabled={checking} onClick={() => void checkNow()}>
          {checking ? '检查中…' : '检查更新'}
        </Button>
      )}
    >
      <div className="flex flex-col gap-3 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
          <span className="text-muted-foreground">
            核心服务 <span className="font-mono text-xs text-foreground">{coreVersion ? `v${coreVersion}` : '—'}</span>
          </span>
          {shellVersion ? (
            <span className="text-muted-foreground">
              外壳 <span className="font-mono text-xs text-foreground">v{shellVersion}</span>
            </span>
          ) : null}
        </div>

        <div className="flex flex-col gap-1">
          {desktop.error ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-error">
              <span className="min-w-0">读取桌面状态失败：{desktop.error}</span>
              <Button variant="ghost" size="sm" onClick={() => void desktop.refresh()}>重试</Button>
            </div>
          ) : null}
          {hostProblem ? <p className="text-xs text-error">{hostProblem}</p> : null}
          {health.error ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-error">
              <span className="min-w-0">读取核心状态失败：{health.error}</span>
              <Button variant="ghost" size="sm" onClick={() => void health.refresh()}>重试</Button>
            </div>
          ) : null}
          {lastError ? <p className="text-xs text-error">上次检查失败：{lastError}</p> : null}
          {busy ? (
            <p className="text-xs text-muted-foreground">
              {stage || '正在检查更新'}（已用 {elapsed} 秒）
              {running && !checking ? ' · 后台自动检查中' : ''}
            </p>
          ) : null}
          {update.auto.error ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-error">
              <span className="min-w-0">读取更新状态失败：{update.auto.error}</span>
              <Button variant="ghost" size="sm" onClick={() => void update.auto.refresh()}>重试</Button>
            </div>
          ) : null}
        </div>
      </div>
    </Section>
  );
}
