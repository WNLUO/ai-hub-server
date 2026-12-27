// 2026-12-25：桌面外壳只有一张页，不再用 hash 路由——那会和面板自己的网络分页抢同一个 hash。
// 外链统一交给本机核心转系统浏览器；面板语言固定简中，避免桌面外框与面板半中半英。
import { lazy, Suspense, useEffect } from 'react';
import { useToastManager } from '@appica/ui-react/toast';
import { apiUrl } from './api/client';
import { Shell } from './components/Shell';
import { setPanelLanguagePreference } from './panel/lib/i18n/core';
import { watchShellTheme } from './panel/lib/shell-theme';

const AgentsPage = lazy(() => import('./pages/AgentsPage').then((m) => ({ default: m.AgentsPage })));

// 桌面页的外框是简中；面板跟着固定简中，等外框也接完 i18n 再放开语言菜单。
setPanelLanguagePreference('zh-Hans');

export function App() {
  const toast = useToastManager();

  useEffect(() => watchShellTheme(), []);

  // 面板里的外链都是新窗口链接，桌面壳默认不允许开新窗口；统一交给本机核心用系统浏览器打开。
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = anchor.href;
      if (!/^https?:\/\//i.test(href)) return;
      event.preventDefault();
      void fetch(apiUrl('/api/open-external'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: href }),
      }).then((response) => {
        if (!response.ok) throw new Error('open failed');
      }).catch(() => {
        toast.add({
          title: '打开链接失败',
          description: '可以复制地址后在浏览器打开。',
          priority: 'high',
        });
      });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [toast]);

  return (
    <Shell>
      <Suspense fallback={<div className="py-12 text-center text-sm text-muted-foreground">正在加载页面…</div>}>
        <AgentsPage />
      </Suspense>
    </Shell>
  );
}
