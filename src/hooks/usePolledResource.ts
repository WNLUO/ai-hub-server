// 2026-12-26：桌面本机状态的轻量轮询（版本、启动与后台）：页面可见时按间隔刷新，
// 不可见时不请求，回到前台补读。
// 2026-12-26：轮询失败保留上一份数据，只把错误交给界面，不再把好读数打回加载态。
import { useCallback, useEffect, useRef, useState } from 'react';

export function usePolledResource<T>(loader: () => Promise<T>, intervalMs = 30_000) {
  const loaderRef = useRef(loader);
  const sequence = useRef(0);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => { loaderRef.current = loader; }, [loader]);

  const refresh = useCallback(async () => {
    const seq = ++sequence.current;
    try {
      const next = await loaderRef.current();
      if (seq !== sequence.current) return;
      setData(next);
      setError('');
    } catch (cause) {
      if (seq !== sequence.current) return;
      setError(cause instanceof Error && cause.message ? cause.message : '读取失败');
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const tick = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = window.setInterval(tick, intervalMs);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [intervalMs, refresh]);

  return { data, error, loading, refresh, setData };
}
