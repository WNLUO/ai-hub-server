// 2026-12-25：网络与中转收进「高级设置」，首屏不再让推广卡和线路字段抢位置。
// 菜单里的「网络配置…」会发 dsh-open-settings 事件（原生菜单只 eval 这一句），这里展开并滚到位。
// 2026-12-26：用 #settings 进来后清掉这个 hash，避免下次进入控制台又自动展开。
// 2026-12-27：整块改叫「网络配置」并移到页头下方；id / 菜单事件保持不变，内部跳转不用跟着改。
import { lazy, Suspense, useEffect, useState } from 'react';

// 网络配置体积不小，首屏用不到；展开高级设置时再加载，别拖慢配对页。
const PanelTop = lazy(() => import('../panel/PanelTop').then((m) => ({ default: m.PanelTop })));

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={`size-4 shrink-0 text-muted-foreground transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function SettingsSection() {
  const [open, setOpen] = useState(false);

  const scrollToSettings = () => {
    // 等 PanelTop 先挂上一帧再滚，避免它铺开内容时把平滑滚动打断在中途。
    window.setTimeout(() => {
      const node = document.getElementById('advanced-settings');
      if (node) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  useEffect(() => {
    const openIt = () => {
      setOpen(true);
      scrollToSettings();
    };
    const sync = () => {
      if (window.location.hash !== '#settings') return;
      openIt();
      try {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      } catch {
        /* 地址栏改不动不影响展开 */
      }
    };
    window.addEventListener('dsh-open-settings', openIt);
    window.addEventListener('hashchange', sync);
    sync();
    return () => {
      window.removeEventListener('dsh-open-settings', openIt);
      window.removeEventListener('hashchange', sync);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    scrollToSettings();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只按展开这一下滚，不跟着每次渲染跑
  }, [open]);

  return (
    <section id="advanced-settings" className="scroll-mt-4 rounded-xl border border-border bg-card shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 rounded-xl p-4 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span className="min-w-0">
          <span className="block text-base font-semibold text-foreground">网络配置</span>
          <span className="mt-1 block text-xs text-muted-foreground">
            网络线路、自建中转、FRP、端口与地址。平时不用改。
          </span>
        </span>
        <Chevron open={open} />
      </button>
      {open ? (
        <div className="border-t border-border p-4">
          <Suspense fallback={<p className="py-8 text-center text-sm text-muted-foreground">正在加载网络设置…</p>}>
            <PanelTop showHeader={false} />
          </Suspense>
        </div>
      ) : null}
    </section>
  );
}
