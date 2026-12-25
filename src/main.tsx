// 2026-12-23：直接渲染界面，不再探后端切演示样例；主题由 lib/shell-theme 自己管。
import { createRoot } from 'react-dom/client';
import { ToastProvider, Toaster } from '@appica/ui-react/toast';
import { App } from './App';
import './styles/index.css';

function start() {
  const root = document.getElementById('root');
  if (!root) throw new Error('missing #root');
  createRoot(root).render(
    <ToastProvider>
      <App />
      <Toaster position="bottom-right" />
    </ToastProvider>,
  );
}

start();
