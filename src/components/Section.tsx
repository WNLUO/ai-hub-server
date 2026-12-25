// 内容分区：description 仅为兼容旧调用保留，不再渲染；标题与操作区压紧。
import type { ReactNode } from 'react';

type SectionProps = {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
};

export function Section({ title, actions, children, className = '' }: SectionProps) {
  return (
    <section className={`rounded-xl border border-border bg-card p-4 shadow-sm ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 text-base font-semibold text-foreground">{title}</h2>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </header>
      <div className="mt-3 min-w-0">{children}</div>
    </section>
  );
}
