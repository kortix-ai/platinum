// Monochrome brand + language marks for the landing. All use currentColor so
// they inherit the surrounding text tone — keeps the strictly-monochrome
// platinum aesthetic instead of a collage of mismatched colored logos.
// These are simple, recognizable approximations, not official brand assets.

type P = { size?: number; className?: string; style?: React.CSSProperties };

// ── competitors (economics comparison) ──────────────────────────────────
export function LogoE2B({ size = 16, style }: P) {
  // pixel-block mark evoking E2B's square icon
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" style={style} aria-hidden>
      <rect x="3" y="3" width="8" height="8" />
      <rect x="13" y="3" width="8" height="8" opacity="0.55" />
      <rect x="3" y="13" width="8" height="8" opacity="0.55" />
      <rect x="13" y="13" width="8" height="8" />
    </svg>
  );
}

export function LogoDaytona({ size = 16, style }: P) {
  // two mirrored arcs — the "reflection" mark
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" style={style} aria-hidden>
      <path d="M4 20 A11 11 0 0 1 15 9" />
      <path d="M20 4 A11 11 0 0 0 9 15" />
    </svg>
  );
}

export function LogoModal({ size = 16, style }: P) {
  // isometric triangular prism, Modal's geometric mark
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" style={style} aria-hidden>
      <path d="M12 3 L21 19 L3 19 Z" opacity="0.55" />
      <path d="M12 3 L12 19 L3 19 Z" />
    </svg>
  );
}

export function LogoPlatinum({ size = 16, style }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" style={style} aria-hidden>
      <rect x="5" y="5" width="14" height="14" />
    </svg>
  );
}

// ── languages / runtimes (code block tabs) ───────────────────────────────
export function LogoTypeScript({ size = 15, style }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={style} aria-hidden>
      <rect x="1.5" y="1.5" width="21" height="21" rx="2.5" fill="currentColor" opacity="0.14" />
      <rect x="1.5" y="1.5" width="21" height="21" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.1" opacity="0.4" />
      <text x="12" y="16.5" textAnchor="middle" fontSize="9.5" fontWeight="700" fill="currentColor" fontFamily="var(--font-mono), monospace">TS</text>
    </svg>
  );
}

export function LogoPython({ size = 15, style }: P) {
  // simplified interlocking py mark
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" style={style} aria-hidden>
      <path d="M11.9 2c-2.7 0-4.5.4-4.5 2.7v2.1h4.6v.7H5.3C3.4 7.5 2.5 9 2.5 11.9s.9 4.4 2.8 4.4H7v-2.5c0-2 1.7-3.6 3.7-3.6h4.5c1.6 0 2.9-1.3 2.9-2.9V4.7C18.1 2.6 16.4 2 13.9 2h-2zM9.3 4.1c.5 0 .9.4.9.9s-.4.9-.9.9-.9-.4-.9-.9.4-.9.9-.9z" opacity="0.9" />
      <path d="M19 7.7v2.4c0 2.1-1.8 3.6-3.7 3.6H10.8c-1.6 0-2.9 1.3-2.9 2.9v3.7c0 2.1 1.8 3.3 3.7 3.3 2.3 0 4.6-.4 4.6-3.3v-2h-4.6v-.7h6.9c1.9 0 2.6-1.3 3-3.3.4-2.1 0-4.1 0-4.3-.4-2-1.1-2.3-3-2.3zm-4.5 12.4c.5 0 .9.4.9.9s-.4.9-.9.9-.9-.4-.9-.9.4-.9.9-.9z" opacity="0.55" />
    </svg>
  );
}

export function IconTerminal({ size = 15, style }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={style} aria-hidden>
      <path d="M5 8l3 3-3 3" />
      <path d="M11 15h5" />
    </svg>
  );
}
