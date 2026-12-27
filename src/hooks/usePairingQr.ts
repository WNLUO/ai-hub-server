// 2026-12-25：配对二维码的唯一实现：先把选中的 Agent 启动起来，再从插件控制面取码。
// 首屏、Agent 行和原来的弹窗都用这一份；刷新走控制面换码，别在页面里另拼一张码。
// 2026-12-26：请求加超时与并发闸；换码失败保留旧码，换码成功但取码失败才清；补 reload 给票面轮换时重取。
import { useCallback, useRef, useState } from 'react';
import { apiUrl } from '../api/client';
import { endpoints } from '../api/endpoints';

export type PairingQr = {
  svg: string;
  code: string;
};

const ACTIVATE_TIMEOUT_MS = 20_000;
const PAIRING_TIMEOUT_MS = 30_000;
const REGENERATE_TIMEOUT_MS = 20_000;

function friendly(message: string): string {
  const text = message.trim();
  // 插件宿主还没装载时，/api/relay/* 会先落成核心的 not found；别把英文原文直接甩给用户。
  return /^not found$/i.test(text) ? '本机服务还没就绪，请稍后重试' : text;
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return friendly(cause.message);
  if (typeof cause === 'string' && cause.trim()) return friendly(cause);
  if (cause && typeof cause === 'object') {
    const message = (cause as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return friendly(message);
  }
  return fallback;
}

async function fetchJson<T>(
  path: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; data: T | null }> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(apiUrl(path), { ...init, signal: controller.signal });
    const data = await response.json().catch(() => null) as T | null;
    return { response, data };
  } catch (cause) {
    if (controller.signal.aborted) throw new Error('操作超时，请稍后重试');
    throw cause;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * 配对前先把这一行的 Agent 起起来：手机连上来立刻要会话列表，ACP 没连的话
 * 列表接口会 500，用户看到的就是「扫上了但什么都没有」。激活是幂等的，已经连着
 * 的预设会直接复用，不会反复重启厂商进程。
 */
async function activateAgent(agentId: string): Promise<void> {
  const { response, data } = await fetchJson<{ ok?: boolean; error?: unknown }>(endpoints.agentPresetActivate, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: agentId }),
  }, ACTIVATE_TIMEOUT_MS);
  if (!response.ok || !data || data.ok === false) {
    throw new Error(messageOf(data && data.error, '启动 Agent 失败'));
  }
}

export function usePairingQr() {
  const [qr, setQr] = useState<PairingQr | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const busyRef = useRef(false);
  const seqRef = useRef(0);

  const begin = useCallback((): number => {
    if (busyRef.current) return 0;
    busyRef.current = true;
    const seq = ++seqRef.current;
    setBusy(true);
    setError('');
    return seq;
  }, []);

  const end = useCallback((seq: number): void => {
    if (seq !== seqRef.current) return;
    busyRef.current = false;
    setBusy(false);
  }, []);

  const load = useCallback(async (): Promise<PairingQr> => {
    const { response, data } = await fetchJson<{
      ok?: boolean;
      svg?: string;
      pairingCode?: string;
      error?: unknown;
    }>(endpoints.relayPairing, { method: 'GET' }, PAIRING_TIMEOUT_MS);
    // 只认 svg：文本字段是后加的，装的是稍早的服务版本时不会有，不能因此出不了码。
    if (!response.ok || !data || data.ok === false || !data.svg) {
      throw new Error(messageOf(data && data.error, '暂时拿不到二维码'));
    }
    return { svg: data.svg, code: String(data.pairingCode || '') };
  }, []);

  const start = useCallback(async (id: string): Promise<void> => {
    if (!id) return;
    const seq = begin();
    if (!seq) return;
    setQr(null);
    setAgentId(id);
    try {
      await activateAgent(id);
      const next = await load();
      if (seq === seqRef.current) setQr(next);
    } catch (cause) {
      if (seq === seqRef.current) {
        setQr(null);
        setError(messageOf(cause, '暂时拿不到二维码'));
      }
    } finally {
      end(seq);
    }
  }, [begin, end, load]);

  const refresh = useCallback(async (): Promise<void> => {
    const seq = begin();
    if (!seq) return;
    try {
      // 换码必须走控制面：它会把新票据一并下发到旁车，扫码才和配对校验是同一份。
      const { response, data } = await fetchJson<{ ok?: boolean; error?: unknown }>(
        endpoints.relayRegenerate,
        { method: 'POST' },
        REGENERATE_TIMEOUT_MS,
      );
      if (!response.ok || (data && data.ok === false)) {
        throw new Error(messageOf(data && data.error, '刷新二维码失败'));
      }
    } catch (cause) {
      // 换码请求没成功，旧码仍然有效，保留它只报错。
      if (seq === seqRef.current) setError(messageOf(cause, '刷新二维码失败'));
      end(seq);
      return;
    }
    try {
      const next = await load();
      if (seq === seqRef.current) setQr(next);
    } catch (cause) {
      // 换码已经成功，旧票作废，不能继续把旧码挂在屏幕上。
      if (seq === seqRef.current) {
        setQr(null);
        setError(messageOf(cause, '暂时拿不到二维码'));
      }
    } finally {
      end(seq);
    }
  }, [begin, end, load]);

  /** 只重取当前票面，不重新激活 Agent；票面轮换后用它把旧码换掉。 */
  const reload = useCallback(async (): Promise<void> => {
    const seq = begin();
    if (!seq) return;
    try {
      const next = await load();
      if (seq === seqRef.current) setQr(next);
    } catch (cause) {
      if (seq === seqRef.current) {
        setQr(null);
        setError(messageOf(cause, '暂时拿不到二维码'));
      }
    } finally {
      end(seq);
    }
  }, [begin, end, load]);

  const reset = useCallback(() => {
    // 作废还在途的取码请求，避免旧结果回来把二维码又设回屏幕上。
    seqRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    setQr(null);
    setAgentId(null);
    setError('');
  }, []);

  return { qr, agentId, busy, error, start, refresh, reload, reset };
}
