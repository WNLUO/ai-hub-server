// Agent 预设取数与写操作：写后以 refreshChecked 回读，只有回读成功才算成功。
// 2026-12-13：PresetRow 同步 Preset 的 version / connectedToApp，接入徽标只读后端字段。
// 2026-12-17：新增改由扫描本机完成，去掉手工新增预设。
// 2026-12-26：扫描时注册表抓取失败仍算本机扫描成功（回读本机结果并带 warning）；去掉无人调用的 activate。
import { useCallback } from 'react';
import { api, ApiError } from '../api/client';
import { endpoints } from '../api/endpoints';
import type { Preset } from '../api/types';
import { useResource } from './useResource';

export type PresetRow = Preset & { source?: string; version?: string; connectedToApp?: boolean };

type PresetList = { presets?: PresetRow[]; agents?: PresetRow[] };

export function useAgents() {
  const list = useResource<PresetList>(() => api.get<PresetList>(endpoints.agentPresets));
  const { refreshChecked } = list;

  const scan = useCallback(async () => {
    let warning = '';
    try {
      await api.post<{ ok?: boolean; agents?: unknown[] }>(endpoints.agentCatalogRefresh, {});
    } catch (cause) {
      const payload = cause instanceof ApiError ? cause.payload : null;
      const partial = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as { agents?: unknown }).agents
        : null;
      // 注册表抓不到时后端仍会回本机清单；这不是整次扫描失败，回读后带提示即可。
      if (!Array.isArray(partial)) throw cause;
      warning = cause instanceof Error && cause.message ? cause.message : 'ACP 注册表暂时读不到';
    }
    const readBack = await refreshChecked();
    return { data: readBack.data, ok: readBack.ok, error: readBack.error, warning };
  }, [refreshChecked]);

  const remove = useCallback(async (id: string) => {
    const result = await api.post<{ ok?: boolean }>(endpoints.agentPresetRemove(id), {});
    const readBack = await refreshChecked();
    return { data: result, ok: readBack.ok, error: readBack.error };
  }, [refreshChecked]);

  return { list, scan, remove };
}
