import { Badge } from '@appica/ui-react/badge';

type BadgeVariant = 'success' | 'warning' | 'error' | 'info' | 'outline';

const SUCCESS = new Set(['ok', 'ready', 'running', 'online', 'active', 'connected', 'paired', 'loaded', 'enabled', 'installed']);
const WARNING = new Set(['paused', 'pending', 'checking', 'installing', 'downloading', 'retryable', 'disabled']);
const ERROR = new Set(['error', 'failed', 'offline', 'blocked', 'unavailable', 'not_found']);

export function statusVariant(status: string): BadgeVariant {
  const value = status.trim().toLowerCase();
  if (SUCCESS.has(value)) return 'success';
  if (WARNING.has(value)) return 'warning';
  if (ERROR.has(value)) return 'error';
  if (value) return 'info';
  return 'outline';
}

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return <Badge variant={statusVariant(status)}>{label || status || '未知'}</Badge>;
}
