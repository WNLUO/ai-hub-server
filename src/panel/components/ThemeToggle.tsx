/**
 * 桌面端的日夜按钮：日间 / 夜间两档。
 *
 * 这一页是普通网页，不跟随 DSH 父窗口，也没有「跟随」这一档：点一下就从当前切到另一档，
 * 选择存在本机，下次打开沿用；没选过时跟随系统偏好（见 lib/shell-theme.ts）。
 *
 * 图标手画：库里没有图标集，`Button` 基类那条
 * `[&_svg:not([class*='stroke-'])]:stroke-[1.85]` 会补描边宽度，所以 `fill="none"`。
 * 渲染的是「点下去会变成什么」，图标本身就是下一步的预告，配同样意思的 `aria-label`。
 */

import { Button } from '@appica/ui-react/button'
import { t } from '../lib/i18n/index.ts'
import { setTheme, useShellTheme } from '../lib/shell-theme.ts'

function SunIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
  )
}

function MoonIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z" />
    </svg>
  )
}

export function ConsoleThemeToggle() {
  const theme = useShellTheme()
  const next = theme === 'dark' ? 'light' : 'dark'
  const label = next === 'light' ? t('panel.theme.toDay') : t('panel.theme.toNight')

  return (
    <Button
      variant="ghost"
      size="icon-md"
      className="pointer-events-auto"
      aria-label={label}
      title={label}
      onClick={() => setTheme(next)}
    >
      {next === 'light' ? <SunIcon /> : <MoonIcon />}
    </Button>
  )
}
