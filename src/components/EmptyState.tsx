// 空状态：只渲染标题、一句具体错误与可选操作；description 仅为兼容旧调用保留，不渲染。
import type { ReactNode } from 'react';

type EmptyStateProps = {
  title: string;
  description?: string;
  error?: string;
  action?: ReactNode;
};

export function EmptyState({ title, error, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border px-6 py-8 text-center">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {error ? <p className="mt-1 text-sm text-muted-foreground">{error}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}
