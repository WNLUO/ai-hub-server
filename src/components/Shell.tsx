// 桌面外壳：页面内容铺在浅色底上，顶部不再摆导航条。
import type { ReactNode } from 'react';

type ShellProps = {
  children: ReactNode;
};

export function Shell({ children }: ShellProps) {
  return (
    <div className="min-h-screen bg-background-muted text-foreground">
      <main className="mx-auto w-full max-w-7xl px-4 py-5 sm:px-6">
        <div className="space-y-4">{children}</div>
      </main>
    </div>
  );
}
