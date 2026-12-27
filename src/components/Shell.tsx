// 2026-12-26：外壳固定到窗口高度、页面在内部滚动，让引导页能把列表限制在可视高度内。
// 桌面外壳：页面内容铺在浅色底上，顶部不再摆导航条。
import type { ReactNode } from 'react';

type ShellProps = {
  children: ReactNode;
};

export function Shell({ children }: ShellProps) {
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background-muted text-foreground">
      <main className="mx-auto h-full w-full max-w-7xl overflow-y-auto px-4 py-5 sm:px-6">
        <div className="flex h-full flex-col">{children}</div>
      </main>
    </div>
  );
}
