import { useEffect, useState } from 'react';

// 自带极简 hash 路由：Tauri 窗口与浏览器都能用，刷新不丢当前页，也不引入额外依赖。
export function readHashPath(): string {
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw) return '/';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

export function useHashRoute() {
  const [path, setPath] = useState(readHashPath);

  useEffect(() => {
    const onChange = () => setPath(readHashPath());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  const navigate = (next: string) => {
    const target = next.startsWith('/') ? next : `/${next}`;
    if (readHashPath() === target) setPath(target);
    else window.location.hash = target;
  };

  return { path, navigate };
}
