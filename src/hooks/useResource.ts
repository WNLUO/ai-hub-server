// 列表取数统一封装：refresh 吞错供首屏用，refreshChecked 返回结构化结果供手动操作用。
import { useCallback, useEffect, useRef, useState } from 'react';

type Resource<T> = { data: T | null; loading: boolean; error: string | null };
type CheckedResult<T> = { ok: boolean; data: T | null; error: string | null };

// 所有列表页共用的一种取数形状：loading/error/refetch 都一致，页面只管渲染。
export function useResource<T>(loader: () => Promise<T>, deps: unknown[] = []) {
  const loaderRef = useRef(loader);
  const tokenRef = useRef(0);
  const [state, setState] = useState<Resource<T>>({ data: null, loading: true, error: null });

  useEffect(() => { loaderRef.current = loader; }, [loader]);

  const run = useCallback(async (): Promise<CheckedResult<T>> => {
    const token = ++tokenRef.current;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const data = await loaderRef.current();
      if (token === tokenRef.current) {
        setState({ data, loading: false, error: null });
      }
      return { ok: true, data, error: null };
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : '读取失败';
      if (token === tokenRef.current) {
        setState({ data: null, loading: false, error });
      }
      return { ok: false, data: null, error };
    }
  // deps 由调用方显式给出，变化时重新取数。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const refresh = useCallback(async () => (await run()).data, [run]);
  const refreshChecked = useCallback(async () => run(), [run]);

  useEffect(() => { void refresh(); }, [refresh]);
  return { ...state, refresh, refreshChecked };
}
