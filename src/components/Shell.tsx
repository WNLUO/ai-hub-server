// 2026-12-26：外壳固定到窗口高度、页面在内部滚动，让引导页能把列表限制在可视高度内。
// 2026-12-27：滚动容器铺满整个窗口宽度（内容仍居中限宽），左右留白上滚轮也能滚；滚动条隐藏。
// 桌面外壳：页面内容铺在浅色底上，顶部不再摆导航条。
import type { ReactNode } from 'react';

type ShellProps = {
  children: ReactNode;
};

export function Shell({ children }: ShellProps) {
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background-muted text-foreground">
      <main className="shell-scroll h-full w-full overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto flex h-full w-full max-w-7xl flex-col">{children}</div>
      </main>
    </div>
  );
}
