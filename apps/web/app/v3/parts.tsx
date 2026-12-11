// Pieces shared by /v3 and /v3/pricing: a section in the home page's form, and the inline emphasis.

import type { ReactNode } from 'react';

export const strong = (t: ReactNode) => <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>{t}</strong>;

export const SECTION = 'px-6 sm:px-10 lg:px-14 py-16 pt-frame-t';
const H2 = 'text-[26px] sm:text-[34px] leading-[1.12] mb-5';
export const H2_STYLE = { color: 'var(--pt-100)', letterSpacing: '-0.015em' } as const;

/** A section in the home page's form: label band, headline, one line, then its content. */
export function Topic({ id, label, title, line, children }: { id: string; label: string; title: ReactNode; line?: ReactNode; children?: ReactNode }) {
  return (
    <section id={id} className={SECTION} style={{ scrollMarginTop: 60 }}>
      <div className="pt-band"><span className="pt-label">{label}</span></div>
      <h2 className={line ? H2 : H2.replace('mb-5', 'mb-10')} style={H2_STYLE}>{title}</h2>
      {line && <p className="text-[15px] leading-relaxed mb-9" style={{ color: 'var(--pt-300)', maxWidth: 660 }}>{line}</p>}
      {children}
    </section>
  );
}

