// AI-HUB Server 配置界面外壳：只有 Agent 一页（手机配对也在里面），按 hash 路由渲染。
// 页面内部只走本机 HTTP；这里不接 Tauri IPC，也不碰手机移动 API。
import { lazy, Suspense, useEffect, useMemo } from 'react';
import { Shell } from './components/Shell';
import { Section } from './components/Section';
import { EmptyState } from './components/EmptyState';
import { useHashRoute } from './hooks/useHashRoute';
import { watchShellTheme } from './panel/lib/shell-theme';

const AgentsPage = lazy(() => import('./pages/AgentsPage').then((m) => ({ default: m.AgentsPage })));

const GROUPS = [{ title: '导航', items: [{ path: '/agents', label: 'Agent' }] }];

function pageFor(path: string) {
  switch (path) {
    case '/agents': return <AgentsPage />;
    default:
      return (
        <Section title="页面不存在">
          <EmptyState title="没有这个页面" action={<a className="text-primary underline" href="#/agents">回到默认页面</a>} />
        </Section>
      );
  }
}

export function App() {
  const { path, navigate } = useHashRoute();

  useEffect(() => watchShellTheme(), []);

  const allowedPaths = useMemo(() => GROUPS.flatMap((group) => group.items.map((item) => item.path)), []);
  const knownPath = allowedPaths.some((item) => path === item || path.startsWith(`${item}/`));

  useEffect(() => {
    if (!knownPath) navigate('/agents');
  }, [knownPath, navigate]);

  return (
    <Shell>
      <Suspense fallback={<div className="py-12 text-center text-sm text-muted-foreground">正在加载页面…</div>}>
        {knownPath ? pageFor(path) : (
          <div className="py-12 text-center text-sm text-muted-foreground">正在跳转到可用页面…</div>
        )}
      </Suspense>
    </Shell>
  );
}
