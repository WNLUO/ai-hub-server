// 2026-12-25：桌面首屏的健康读数：服务在不在、Agent 接没接、局域网和配对各自什么状态。
// 只在页面里轮询本机 HTTP，不接 Tauri IPC；核心换代后版本一变就整页刷新。
// 2026-12-26：状态条撤掉后只剩版本卡用它取核心版本，读失败由版本卡就地报错与重试。
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';

const CORE_ORIGIN = 'http://127.0.0.1:37811';
const SHELL_ORIGINS = new Set(['http://tauri.localhost', 'tauri://localhost']);

export type HealthView = {
  ok?: boolean;
  healthy?: boolean;
  summary?: string;
  generation?: { version?: string; loaded?: boolean; id?: string };
  services?: {
    agent?: { healthy?: boolean; connected?: boolean; agentId?: string };
    generation?: { healthy?: boolean; loaded?: boolean; version?: string };
    lan?: { healthy?: boolean; port?: string | number; hasAddress?: boolean };
    pairing?: { healthy?: boolean; paired?: boolean; deviceCount?: number };
  };
};

function healthErrorText(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '无法连接本机服务';
}

export function useHealth(intervalMs = 15_000) {
  const [health, setHealth] = useState<HealthView | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const lastVersion = useRef('');

  const read = useCallback(async () => {
    try {
      const body = await api.get<HealthView>('/api/health');
      setHealth(body);
      setError('');
      const version = body.generation && typeof body.generation.version === 'string'
        ? body.generation.version
        : '';
      // 壳里的启动页只负责把窗口接到核心；真正的界面始终由核心那侧提供。
      if (SHELL_ORIGINS.has(window.location.origin)) {
        window.location.replace(`${CORE_ORIGIN}/`);
        return;
      }
      if (lastVersion.current && version && lastVersion.current !== version
        && window.location.origin === CORE_ORIGIN) {
        window.location.reload();
        return;
      }
      lastVersion.current = version;
    } catch (cause) {
      setHealth(null);
      setError(healthErrorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void read();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void read();
    }, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void read();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [intervalMs, read]);

  return { health, error, loading, refresh: read };
}
