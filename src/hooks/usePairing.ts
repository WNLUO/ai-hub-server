// 2026-12-13：配对取数与动作，只走本机配置面的 /api/pairing/*；写操作以 refreshChecked 回读确认。
// 2026-12-17：吊销走 refreshChecked 回读确认。
// 2026-12-26：凭据库按设备吊销，revoke 只带 deviceId；二维码统一走 usePairingQr，去掉上一代的 createCode。
import { useCallback, useState } from 'react';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import type { PairStatus } from '../api/types';
import { useResource } from './useResource';

type PairStatusResponse = PairStatus & { ok?: boolean };
type PairRevokeResponse = { ok?: boolean; revoked?: number };

export function usePairing() {
  const status = useResource<PairStatusResponse>(
    () => api.get<PairStatusResponse>(endpoints.pairingStatus),
    [],
  );
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const revoke = useCallback(async (deviceId: string) => {
    setRevokingId(deviceId);
    try {
      const result = await api.post<PairRevokeResponse>(endpoints.pairingRevoke, {
        deviceId,
      });
      const readBack = await status.refreshChecked();
      return { data: result, ok: readBack.ok, error: readBack.error };
    } finally {
      setRevokingId(null);
    }
  }, [status.refreshChecked]);

  return { status, revoke, revokingId };
}
