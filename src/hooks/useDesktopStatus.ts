// 2026-12-26：桌面外壳状态与登录自启：30 秒轮询 /api/desktop/status，自启改动以接口返回值为准。
import { useCallback, useState } from 'react';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import type {
  DesktopAutostartResult,
  DesktopAutostartView,
  DesktopStatusView,
} from '../api/types';
import { usePolledResource } from './usePolledResource';

export type AutostartPatch = {
  enabled?: boolean;
  startHidden?: boolean;
};

export function useDesktopStatus(intervalMs = 30_000) {
  const { data, error, loading, refresh, setData } = usePolledResource<DesktopStatusView>(
    () => api.get<DesktopStatusView>(endpoints.desktopStatus),
    intervalMs,
  );
  const [saving, setSaving] = useState(false);

  const updateAutostart = useCallback(async (patch: AutostartPatch): Promise<DesktopAutostartView> => {
    setSaving(true);
    try {
      const result = await api.post<DesktopAutostartResult>(endpoints.desktopAutostart, patch);
      const next = result.autostart;
      if (!next) throw new Error('接口没有返回自启状态');
      setData((prev) => (prev ? { ...prev, autostart: next } : prev));
      return next;
    } finally {
      setSaving(false);
    }
  }, [setData]);

  return { data, error, loading, refresh, saving, updateAutostart };
}
