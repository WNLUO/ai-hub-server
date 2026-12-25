// Agent 预设取数与写操作：写后以 refreshChecked 回读，只有回读成功才算成功。
// 2026-12-13：PresetRow 同步 Preset 的 version / connectedToApp，接入徽标只读后端字段。
// 2026-12-17：新增改由扫描本机完成，去掉手工新增预设。
import { useCallback } from 'react';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import type { Preset } from '../api/types';
import { useResource } from './useResource';

export type PresetRow = Preset & { source?: string; version?: string; connectedToApp?: boolean };

type PresetList = { presets?: PresetRow[]; agents?: PresetRow[] };

export function useAgents() {
  const list = useResource<PresetList>(() => api.get<PresetList>(endpoints.agentPresets));
  const { refreshChecked } = list;

  const scan = useCallback(async () => {
    await api.post<{ ok?: boolean; agents?: unknown[] }>(endpoints.agentCatalogRefresh, {});
    const readBack = await refreshChecked();
    return { data: readBack.data, ok: readBack.ok, error: readBack.error };
  }, [refreshChecked]);

  const activate = useCallback(async (id: string) => {
    const result = await api.post<{ ok?: boolean; agentInfo?: unknown }>(endpoints.agentPresetActivate, { id });
    const readBack = await refreshChecked();
    return { data: result, ok: readBack.ok, error: readBack.error };
  }, [refreshChecked]);

  const remove = useCallback(async (id: string) => {
    const result = await api.post<{ ok?: boolean }>(endpoints.agentPresetRemove(id), {});
    const readBack = await refreshChecked();
    return { data: result, ok: readBack.ok, error: readBack.error };
  }, [refreshChecked]);

  return { list, scan, activate, remove };
}
