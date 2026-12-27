// 2026-12-27：手机已经配对、但电脑上的 Agent 没在跑时，桌面窗口里先说清楚再给一键启动。
// 这条状态以前只在手机上报 500（ACP 客户端未连接），桌面上看不出来，重启后必然踩到。
// 2026-12-27：页尾 Agent 列表已撤，没选过 Agent 时的引导改成「添加设备」里选。
import { useEffect, useState } from 'react';
import { Button } from '@appica/ui-react/button';
import type { AgentStatus } from '../api/types';

type AgentNotRunningCardProps = {
  status: AgentStatus;
  busy: boolean;
  onStart: () => Promise<void>;
};

export function AgentNotRunningCard({ status, busy, onStart }: AgentNotRunningCardProps) {
  const [error, setError] = useState('');
  const target = status.lastAgentName || status.lastAgentId;

  // 换了一台 Agent 或已经连上，上一条错误不再成立。
  useEffect(() => { setError(''); }, [status.lastAgentId, status.connected]);

  async function start() {
    setError('');
    try {
      await onStart();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '启动失败，请稍后重试');
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-warning">手机现在连不上这台电脑</h2>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        {target
          ? `电脑上的「${target}」没有在运行，手机上打开会话会直接失败。点下面的按钮把它启动起来。`
          : '电脑上还没有启动过 Agent，手机上的会话请求会直接失败。展开下面的「添加设备」，选好要用的 Agent 生成配对二维码即可。'}
      </p>
      {target ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy} onClick={() => { void start(); }}>
            {busy ? '启动中…' : `启动 ${target}`}
          </Button>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-xs text-error">{error}</p> : null}
    </section>
  );
}
