// 2026-12-26：标题栏只留应用标识、标题与日夜切换；状态条已撤，服务读数由版本卡与配对区各自呈现。
// 2026-12-25：桌面首屏的头不再摆 GitHub / 赞助 / 下载 APP 那一排。
import logo from '../panel/assets/ai-hub-logo.png';
import logoDark from '../panel/assets/ai-hub-logo-dark.png';
import { ConsoleThemeToggle } from '../panel/components/ThemeToggle';

export function AppHeader() {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <img src={logo} alt="" className="size-9 rounded-lg dark:hidden" />
        <img src={logoDark} alt="" className="hidden size-9 dark:block" />
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold text-foreground">AI-HUB Server</h1>
          <p className="truncate text-xs text-muted-foreground">手机远程控制台</p>
        </div>
      </div>
      <ConsoleThemeToggle />
    </header>
  );
}
