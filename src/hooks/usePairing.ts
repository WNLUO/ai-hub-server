// 2026-12-13：配对取数与动作，只走本机配置面的 /api/pairing/*；写操作以 refreshChecked 回读确认。
// 2026-12-17：Agent 行上的配对按钮用这里的配对码；吊销仍走 refreshChecked 回读。
import { useCallback, useState } from 'react';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import type { PairCode, PairStatus } from '../api/types';
import { useResource } from './useResource';

type PairStatusResponse = PairStatus & { ok?: boolean };
type PairCodeResponse = PairCode & { ok?: boolean; hasAddress?: boolean };
type PairRevokeResponse = { ok?: boolean; revoked?: number };

export function usePairing() {
  const status = useResource<PairStatusResponse>(
    () => api.get<PairStatusResponse>(endpoints.pairingStatus),
    [],
  );
  const [code, setCode] = useState<PairCodeResponse | null>(null);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const createCode = useCallback(async () => {
    setCreating(true);
    try {
      const result = await api.post<PairCodeResponse>(endpoints.pairingCode, {});
      setCode(result);
      const readBack = await status.refreshChecked();
      return { data: result, ok: readBack.ok, error: readBack.error };
    } finally {
      setCreating(false);
    }
  }, [status.refreshChecked]);

  const clearCode = useCallback(() => setCode(null), []);

  const revoke = useCallback(async (deviceId: string, agentId?: string) => {
    setRevokingId(deviceId);
    try {
      const result = await api.post<PairRevokeResponse>(endpoints.pairingRevoke, {
        deviceId,
        ...(agentId ? { agentId } : {}),
      });
      const readBack = await status.refreshChecked();
      return { data: result, ok: readBack.ok, error: readBack.error };
    } finally {
      setRevokingId(null);
    }
  }, [status.refreshChecked]);

  return { status, code, createCode, clearCode, creating, revoke, revokingId };
}
