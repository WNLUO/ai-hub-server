// 2026-12-17：桌面端是普通网页，日夜只认本页的选择与系统偏好，不再跟随 DSH 父窗口。
// 只写 <html> 上的 class 与 color-scheme：颜色全在 Appica 的 token 上，切主题不用重画组件。
import { useEffect, useState } from 'react'

export type ShellTheme = 'light' | 'dark'

const STORAGE_KEY = 'dsh-desktop-theme'

/** 系统偏好（matchMedia 不可用时按浅色）。 */
function systemTheme(): ShellTheme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/** 用户手动选过的主题；没选过是 null（继续跟系统）。 */
export function storedTheme(): ShellTheme | null {
  try {
    const value = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY)
    return value === 'dark' || value === 'light' ? value : null
  } catch {
    return null
  }
}

/** 当下这一档：选过就听选的，没选过跟系统。 */
export function resolveTheme(): ShellTheme {
  return storedTheme() ?? systemTheme()
}

/** 把这一档挂到 <html> 上（两档互斥，color-scheme 一起给）。 */
export function applyTheme(theme: ShellTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.remove('light', 'dark')
  root.classList.add(theme)
  root.style.colorScheme = theme
}

const listeners = new Set<() => void>()

/** 手动切换并当场应用；存盘失败只影响下次记不记得。 */
export function setTheme(theme: ShellTheme): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    /* 存不住不影响这一次。 */
  }
  applyTheme(theme)
  for (const listener of listeners) listener()
}

/**
 * 应用当前主题；用户没手动选过时，跟着系统偏好变化。
 *
 * 返回撤销函数。
 */
export function watchShellTheme(): () => void {
  const apply = () => {
    applyTheme(resolveTheme())
    for (const listener of listeners) listener()
  }
  apply()

  try {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      if (storedTheme()) return
      apply()
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  } catch {
    return () => {}
  }
}

export function useShellTheme(): ShellTheme {
  const [theme, setLocal] = useState<ShellTheme>(() => resolveTheme())
  useEffect(() => {
    const listener = () => setLocal(resolveTheme())
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, [])
  return theme
}
