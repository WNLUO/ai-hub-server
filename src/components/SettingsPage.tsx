// 2026-12-28：独立设置页，承接首页移出的「启动与后台」与「Codex 桌面端」。
import { AppHeader } from './AppHeader';
import { CodexDesktopCard } from './CodexDesktopCard';
import { StartupCard } from './StartupCard';

export function SettingsPage({ onBack }: { onBack: () => void }) {
  return (
    <div className="flex flex-col gap-5">
      <AppHeader onBack={onBack} />
      <StartupCard />
      <CodexDesktopCard />
    </div>
  );
}
