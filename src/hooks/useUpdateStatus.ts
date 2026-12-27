// 2026-12-26：版本与更新卡的数据：/api/update/auto 30 秒轮询与立即检查。
// 更新渠道已从桌面界面撤掉，这里不再读 /api/update/channel。
import { useCallback } from 'react';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import type {
  UpdateAutoView,
  UpdateCheckResult,
} from '../api/types';
import { usePolledResource } from './usePolledResource';

export function useUpdateStatus(intervalMs = 30_000) {
  const auto = usePolledResource<UpdateAutoView>(
    () => api.get<UpdateAutoView>(endpoints.updateAuto),
    intervalMs,
  );
  const { refresh: refreshAuto } = auto;

  const check = useCallback(async (): Promise<UpdateCheckResult> => {
    try {
      return await api.post<UpdateCheckResult>(endpoints.updateCheck, {});
    } finally {
      // 无论检查成功还是失败，都把最新的 lastCheckedAt / lastResult / lastError 读回来。
      await refreshAuto();
    }
  }, [refreshAuto]);

  return { auto, check };
}
