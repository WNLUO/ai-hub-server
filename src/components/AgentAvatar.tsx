// 2026-12-13：Agent 徽标优先显示 magpie 品牌图标，未识别的 Agent 沿用首字色块兜底。
type AgentAvatarProps = {
  seed?: string;
  id?: string;
  name: string;
  /** 同步清单里的图标名（magpie 的 icons），有就用真 logo。 */
  icon?: string;
  /** 只画 logo 本身：不加底色、不留内边距。 */
  plain?: boolean;
  className?: string;
};

const ICON_URLS = import.meta.glob('../assets/agent-icons/*.{svg,png,jpg,jpeg,webp}', {
  eager: true,
  query: '?url',
  import: 'default',
}) as Record<string, string>;
const ICON_BY_NAME = new Map(
  Object.entries(ICON_URLS).map(([path, url]) => [path.split('/').pop()!.replace(/\.[^.]+$/, ''), url]),
);

const COLORS = [
  'bg-primary-soft text-primary-strong',
  'bg-secondary-soft text-secondary-strong',
  'bg-success-soft text-success-strong',
  'bg-warning-soft text-warning-strong',
  'bg-info-soft text-info-strong',
  'bg-error-soft text-error-strong',
];

const ICON_RULES: ReadonlyArray<{ pattern: RegExp; icon: string }> = [
  { pattern: /\bdeepseek\b/, icon: '/agent-icons/deepseek-color.svg' },
  { pattern: /\bopencode\b|\bopen code\b/, icon: '/agent-icons/opencode.svg' },
  { pattern: /\bclaude code\b|\bclaudecode\b/, icon: '/agent-icons/claudecode-color.svg' },
  { pattern: /\bcodex\b/, icon: '/agent-icons/codex-color.svg' },
  { pattern: /\bclaude\b/, icon: '/agent-icons/claude-color.svg' },
  { pattern: /\bkimi\b/, icon: '/agent-icons/kimi.svg' },
  { pattern: /\bgoose\b/, icon: '/agent-icons/goose.svg' },
];

function iconOf(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    const value = (candidate ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!value) continue;
    const rule = ICON_RULES.find(({ pattern }) => pattern.test(value));
    if (rule) return rule.icon;
  }
  return undefined;
}

function hashOf(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

export function AgentAvatar({ seed, id, name, icon: iconName, plain = false, className = '' }: AgentAvatarProps) {
  const icon = (iconName ? ICON_BY_NAME.get(iconName) : undefined) ?? iconOf(seed, id, name);
  const value = (seed || id || name).trim();
  const [first = '?'] = Array.from(name.trim() || value);
  const color = COLORS[hashOf(value) % COLORS.length];

  if (icon) {
    return (
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg ${plain ? '' : 'bg-foreground/10 p-1'} ${className}`}
      >
        <img src={icon} alt="" aria-hidden className="size-full object-contain" />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-lg text-xs font-semibold uppercase ${color} ${className}`}
    >
      {first}
    </span>
  );
}
