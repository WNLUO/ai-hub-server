// 2026-12-26：桌面端首次引导是否看过，只记在本机浏览器里；配对成功或点过跳过都算看过。

const KEY = 'dsh-desktop-onboarding-done';

export function isOnboardingDone(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function markOnboardingDone(): void {
  try {
    localStorage.setItem(KEY, '1');
  } catch {
    /* 存不了就下次再看一遍，不影响使用。 */
  }
}
