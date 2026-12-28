// 2026-12-26：桌面外壳状态与登录自启：30 秒轮询 /api/desktop/status，自启改动以接口返回值为准。
// 2026-12-27：同一条状态里带 Codex 桌面端自动接上开关，改动也以接口返回值为准。
// 2026-12-28：补手动释放本方 Codex 会话占用的动作。
import { useCallback, useState } from 'react';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import type {
  DesktopAutostartResult,
  DesktopAutostartView,
  DesktopCodexResult,
  DesktopCodexView,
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

  const updateCodex = useCallback(async (patch: { autoReconnect: boolean }): Promise<DesktopCodexView> => {
    setSaving(true);
    try {
      const result = await api.post<DesktopCodexResult>(endpoints.desktopCodex, patch);
      const next = result.codexDesktop;
      if (!next) throw new Error('接口没有返回 Codex 桌面端设置');
      setData((prev) => (prev ? { ...prev, codexDesktop: next } : prev));
      return next;
    } finally {
      setSaving(false);
    }
  }, [setData]);

  const releaseCodexSessions = useCallback(async (): Promise<number> => {
    setSaving(true);
    try {
      const result = await api.post<{ ok: boolean; released?: number }>(endpoints.desktopCodexRelease, {});
      return result.released ?? 0;
    } finally {
      setSaving(false);
    }
  }, []);

  return { data, error, loading, refresh, saving, updateAutostart, updateCodex, releaseCodexSessions };
}
