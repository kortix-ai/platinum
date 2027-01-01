// THE Platinum logo — the landing-header mark, extracted as the one shared
// component. Flat square + PLATINUM in JetBrains Mono, 12px, 0.22em tracking,
// weight 400. Used by the landing, docs, dashboard, admin, cli-auth, and
// legal pages — never hand-roll a wordmark again; import this. The square and
// the wordmark both draw in `currentColor`, so the mark always matches its
// text — correct in every theme and on every surface, with no per-surface CSS
// flips to keep in sync (a white square no longer survives onto a white bg).

export default function PtLogo({ suffix }: { suffix?: string }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
      <span aria-hidden style={{ width: 12, height: 12, flexShrink: 0, display: 'block', background: 'currentColor' }} />
      <span
        style={{
          fontFamily: "var(--font-jetbrains), var(--font-mono), 'JetBrains Mono', ui-monospace, Menlo, monospace",
          fontSize: 12,
          letterSpacing: '0.22em',
          fontWeight: 400,
          lineHeight: 1,
          color: 'inherit',
          whiteSpace: 'nowrap',
        }}
      >
        PLATINUM{suffix ? ` ${suffix}` : ''}
      </span>
    </span>
  );
}
