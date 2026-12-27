// 2026-12-27：「Agent 连没连上」的轮询取数。手机配对后只靠桌面端把 Agent 连着，
// 桌面重启 / Agent 自己退出都会断开，状态卡要能自己发现，不能只在开页时读一次。
import { useEffect } from 'react';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import type { AgentStatus } from '../api/types';
import { useResource } from './useResource';

export function useAgentStatus() {
  const status = useResource<AgentStatus>(() => api.get<AgentStatus>(endpoints.agentStatus));
  const { refresh } = status;

  // 页面不可见时停轮询；回到窗口立刻补读一次，避免看到过期的「连不上」。
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = window.setInterval(tick, 5000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refresh]);

  return status;
}
