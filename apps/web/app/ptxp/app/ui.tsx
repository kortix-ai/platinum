'use client';

// PTXP's own small kit: a sheet (modal), a confirm, a copyable command,
// loaders and line glyphs. Sharp edges, hairlines, platinum on near-black — the
// landing's machined look at the dashboard's density. Colours come from the
// --x-* tokens set on the page root (page.tsx).

import React, { useEffect, useRef, useState } from 'react';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

export function Label({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cx('text-[10px] uppercase tracking-[0.24em] text-[var(--x-mut)]', className)}>{children}</div>;
}

export function Dots({ label }: { label?: string }) {
  return (
    <div className="flex items-center gap-3 text-[11px] uppercase tracking-[0.2em] text-[var(--x-mut)]" role="status">
      <span className="flex gap-1">
        {[0, 1, 2].map((i) => (
          <span key={i} className="h-1.5 w-1.5 animate-pulse bg-[var(--x-dim)]" style={{ animationDelay: `${i * 160}ms`, animationDuration: '1s' }} />
        ))}
      </span>
      {label}
    </div>
  );
}

export function ErrorLine({ children, onRetry }: { children: React.ReactNode; onRetry?: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 border border-red-900/60 bg-red-950/20 px-3 py-2 text-[12px] text-red-300" role="alert">
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {onRetry && <button className="btn-ghost text-[12px]" onClick={onRetry}>Retry</button>}
    </div>
  );
}

/** A one-line command with a copy button. The command is the payload, verbatim. */
export function CopyCmd({ cmd, className }: { cmd: string; className?: string }) {
  const [done, setDone] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (t.current) clearTimeout(t.current); }, []);
  const copy = () => {
    navigator.clipboard?.writeText(cmd).then(() => {
      setDone(true);
      if (t.current) clearTimeout(t.current);
      t.current = setTimeout(() => setDone(false), 1600);
    }).catch(() => {});
  };
  return (
    <div className={cx('flex min-w-0 items-stretch border border-[var(--x-line)] bg-[var(--x-sunk)]', className)}>
      <span className="select-none px-3 py-2.5 text-[13px] text-[var(--x-mut)]">$</span>
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-2.5 pr-3 text-[13px] text-[var(--x-fg)]" style={{ scrollbarWidth: 'none' }}>{cmd}</code>
      <button onClick={copy} className="shrink-0 border-l border-[var(--x-line)] px-3 text-[10px] uppercase tracking-[0.2em] text-[var(--x-dim)] hover:text-[var(--x-fg)]" aria-label="Copy command">
        {done ? 'copied' : 'copy'}
      </button>
    </div>
  );
}

/** A centred sheet; a bottom sheet on a phone. Esc and the backdrop close it. */
export function Sheet({ title, subtitle, onClose, children, footer, wide }: {
  title: React.ReactNode; subtitle?: React.ReactNode; onClose: () => void;
  children: React.ReactNode; footer?: React.ReactNode; wide?: boolean;
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/70 backdrop-blur-[2px] sm:items-center sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true"
        className={cx('flex max-h-[92dvh] w-full flex-col border border-[var(--x-line)] bg-[var(--x-panel)] shadow-2xl', wide ? 'sm:max-w-4xl' : 'sm:max-w-md')}>
        <div className="flex items-start gap-3 border-b border-[var(--x-line)] px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[14px] text-[var(--x-fg)]">{title}</div>
            {subtitle && <div className="mt-0.5 truncate text-[11px] text-[var(--x-mut)]">{subtitle}</div>}
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--x-line)] px-5 py-3" style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}>{footer}</div>}
      </div>
    </div>
  );
}

/**
 * Confirm with an optional text input. `action` runs inside the sheet so its
 * error shows there and the sheet stays open; resolve = the sheet closes.
 */
export function Confirm({ title, body, confirmLabel, danger, input, action, onClose }: {
  title: string; body?: React.ReactNode; confirmLabel: string; danger?: boolean;
  input?: { label: string; placeholder?: string; initial?: string; validate?: (s: string) => string | null; prefix?: string };
  action: (value: string) => Promise<void>; onClose: () => void;
}) {
  const [v, setV] = useState(input?.initial ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const invalid = input?.validate ? input.validate(v) : null;
  const go = async () => {
    if (busy || (input && invalid)) return;
    setBusy(true); setErr('');
    try { await action(v.trim()); onClose(); } catch (e: any) { setErr(String(e?.message || e)); setBusy(false); }
  };
  return (
    <Sheet title={title} onClose={() => { if (!busy) onClose(); }}
      footer={<>
        <button className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        <button className={danger ? 'btn-secondary !border-red-900 !text-red-300 hover:!text-red-200' : 'btn-primary'} onClick={go} disabled={busy || (!!input && !!invalid)}>
          {busy ? 'Working…' : confirmLabel}
        </button>
      </>}>
      {body && <div className="whitespace-pre-line text-[13px] leading-relaxed text-[var(--x-dim)]">{body}</div>}
      {input && (
        <label className={cx('block', body ? 'mt-4' : '')}>
          <Label className="mb-1.5">{input.label}</Label>
          <div className="flex items-stretch border border-[var(--x-line)] bg-[var(--x-sunk)] focus-within:border-[var(--x-dim)]">
            {input.prefix && <span className="select-none py-2 pl-3 text-[13px] text-[var(--x-mut)]">{input.prefix}</span>}
            <input autoFocus value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') go(); }}
              placeholder={input.placeholder} spellCheck={false} autoCapitalize="off" autoCorrect="off"
              className="min-w-0 flex-1 bg-transparent px-2 py-2 text-[13px] text-[var(--x-fg)] outline-none focus:outline-none" style={{ outline: 'none' }} />
          </div>
          {v && invalid && <div className="mt-1.5 text-[11px] text-amber-300/90">{invalid}</div>}
        </label>
      )}
      {err && <div className="mt-4"><ErrorLine>{err}</ErrorLine></div>}
    </Sheet>
  );
}

// ── glyphs (24-grid line icons, currentColor) ─────────────────────────────────
const G = ({ d, size = 16, sw = 1.5 }: { d: React.ReactNode; size?: number; sw?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={sw} strokeLinecap="square" strokeLinejoin="miter" aria-hidden>{d}</svg>
);
export const Glyph = {
  play: (s?: number) => <G size={s} d={<path d="M7 5l11 7-11 7z" />} />,
  stop: (s?: number) => <G size={s} d={<rect x="6" y="6" width="12" height="12" />} />,
  term: (s?: number) => <G size={s} d={<><rect x="3" y="4" width="18" height="16" /><path d="M7 9l3 3-3 3M12 15h5" /></>} />,
  pencil: (s?: number) => <G size={s} d={<path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4" />} />,
  fork: (s?: number) => <G size={s} d={<><circle cx="6" cy="5" r="2" /><circle cx="18" cy="5" r="2" /><circle cx="12" cy="19" r="2" /><path d="M6 7v2a3 3 0 003 3h6a3 3 0 003-3V7M12 12v5" /></>} />,
  resize: (s?: number) => <G size={s} d={<><path d="M4 9V4h5M20 15v5h-5M4 4l6 6M20 20l-6-6" /></>} />,
  trash: (s?: number) => <G size={s} d={<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />} />,
  external: (s?: number) => <G size={s} d={<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />} />,
  folder: (s?: number) => <G size={s} sw={1.2} d={<path d="M3 6h7l2 2h9v11H3z" />} />,
  file: (s?: number) => <G size={s} sw={1.2} d={<><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4" /></>} />,
  image: (s?: number) => <G size={s} sw={1.2} d={<><rect x="3" y="5" width="18" height="14" /><circle cx="9" cy="10" r="1.6" /><path d="M21 16l-5-5-8 8" /></>} />,
  text: (s?: number) => <G size={s} sw={1.2} d={<><path d="M6 3h8l4 4v14H6z" /><path d="M9 11h6M9 14h6M9 17h4" /></>} />,
  link: (s?: number) => <G size={s} sw={1.2} d={<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1" />} />,
  up: (s?: number) => <G size={s} d={<path d="M12 19V5M6 11l6-6 6 6" />} />,
  download: (s?: number) => <G size={s} d={<path d="M12 4v11M7 10l5 5 5-5M5 20h14" />} />,
  upload: (s?: number) => <G size={s} d={<path d="M12 16V5M7 10l5-5 5 5M5 20h14" />} />,
  plus: (s?: number) => <G size={s} d={<path d="M12 5v14M5 12h14" />} />,
  refresh: (s?: number) => <G size={s} d={<path d="M20 11a8 8 0 10-2.3 5.7M20 5v6h-6" />} />,
  eye: (s?: number) => <G size={s} d={<><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>} />,
};
