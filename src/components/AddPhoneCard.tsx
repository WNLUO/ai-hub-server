// 2026-12-26：折叠的「添加设备」；措辞统一为「设备」，点开后承载同一张 PairingCard，关着时不占版面。
import type { ReactNode } from 'react';

type AddPhoneCardProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
};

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

export function AddPhoneCard({ open, onOpenChange, children }: AddPhoneCardProps) {
  return (
    <section className="rounded-xl border border-border bg-card shadow-sm">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="flex w-full items-center justify-between gap-3 rounded-xl p-4 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span className="min-w-0">
          <span className="block text-base font-semibold text-foreground">添加设备</span>
          <span className="mt-1 block text-xs text-muted-foreground">再添加一台设备</span>
        </span>
        <Chevron open={open} />
      </button>
      {open ? <div className="border-t border-border p-4">{children}</div> : null}
    </section>
  );
}
