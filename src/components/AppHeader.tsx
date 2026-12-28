// 2026-12-28：右侧补设置按钮进独立设置页；设置页左侧给返回按钮与「设置」标题。
// 2026-12-26：标题栏只留应用标识、标题与日夜切换；状态条已撤，服务读数由版本卡与配对区各自呈现。
// 2026-12-25：桌面首屏的头不再摆 GitHub / 赞助 / 下载 APP 那一排。
import { Button } from '@appica/ui-react/button';
import logo from '../panel/assets/ai-hub-logo.png';
import logoDark from '../panel/assets/ai-hub-logo-dark.png';
import { ConsoleThemeToggle } from '../panel/components/ThemeToggle';

type AppHeaderProps = {
  onOpenSettings?: () => void;
  onBack?: () => void;
};

/** 齿轮：抄面板端口设置那颗，描边路径同一套画法。 */
function SettingsIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6h.09A1.7 1.7 0 0 0 10 3.05V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" />
    </svg>
  );
}

/** 返回：抄面板内页返回箭头，同一套描边画法。 */
function BackIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M19 12H5m6-6-6 6 6 6" />
    </svg>
  );
}

export function AppHeader({ onOpenSettings, onBack }: AppHeaderProps) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        {onBack ? (
          <Button
            variant="ghost"
            size="icon-md"
            className="pointer-events-auto"
            aria-label="返回"
            title="返回"
            onClick={onBack}
          >
            <BackIcon />
          </Button>
        ) : null}
        <img src={logo} alt="" className="size-9 rounded-lg dark:hidden" />
        <img src={logoDark} alt="" className="hidden size-9 dark:block" />
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold text-foreground">{onBack ? '设置' : 'AI-HUB Server'}</h1>
          <p className="truncate text-xs text-muted-foreground">
            {onBack ? '启动与后台、Codex 桌面端' : '手机远程控制台'}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-1">
        {onOpenSettings ? (
          <Button
            variant="ghost"
            size="icon-md"
            className="pointer-events-auto"
            aria-label="设置"
            title="设置"
            onClick={onOpenSettings}
          >
            <SettingsIcon />
          </Button>
        ) : null}
        <ConsoleThemeToggle />
      </div>
    </header>
  );
}
