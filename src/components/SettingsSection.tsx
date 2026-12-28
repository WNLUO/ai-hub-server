// 2026-12-28：去掉「网络配置」的折叠壳，配置内容直接常显；菜单事件仍负责滚到位。
// 菜单里的「网络配置…」会发 dsh-open-settings 事件（原生菜单只 eval 这一句），这里滚到位。
// 2026-12-26：用 #settings 进来后清掉这个 hash，避免下次进入控制台又重复定位。
// 2026-12-27：整块改叫「网络配置」并移到页头下方；id / 菜单事件保持不变，内部跳转不用跟着改。
import { useEffect } from 'react';
import { PanelTop } from '../panel/PanelTop';

export function SettingsSection() {
  const scrollToSettings = () => {
    const node = document.getElementById('advanced-settings');
    if (node) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  useEffect(() => {
    const sync = () => {
      if (window.location.hash !== '#settings') return;
      scrollToSettings();
      try {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      } catch {
        /* 地址栏改不动不影响定位 */
      }
    };
    window.addEventListener('dsh-open-settings', scrollToSettings);
    window.addEventListener('hashchange', sync);
    sync();
    return () => {
      window.removeEventListener('dsh-open-settings', scrollToSettings);
      window.removeEventListener('hashchange', sync);
    };
  }, []);

  return (
    <div id="advanced-settings" className="scroll-mt-4">
      <PanelTop showHeader={false} />
    </div>
  );
}
