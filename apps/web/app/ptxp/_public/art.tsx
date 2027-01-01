// Monospace diagrams that stay aligned whatever font draws them. The web
// font has no box-drawing glyphs, and a fallback's advance differs, so each
// character sits in its own 1ch cell. Rows are written as plain strings with
// `{s:…}` (strong), `{a:…}` (accent) and `{f:…}` (faint) runs.

const RUN = /\{([saf]):([^}]*)\}/g;

function segments(row: string): [string, string][] {
  const out: [string, string][] = [];
  let at = 0;
  for (const m of row.matchAll(RUN)) {
    if (m.index! > at) out.push(['', row.slice(at, m.index)]);
    out.push([m[1], m[2]]);
    at = m.index! + m[0].length;
  }
  if (at < row.length) out.push(['', row.slice(at)]);
  return out;
}

export default function Art({ rows, label, className = '' }: { rows: string[]; label?: string; className?: string }) {
  return (
    <div className={`ptxp-art ${className}`} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {rows.map((row, y) => (
        <div key={y} className="ptxp-art-row">
          {row === '' ? ' ' : segments(row).map(([cls, text], i) => (
            <span key={i} className={cls || undefined}>
              {Array.from(text).map((c, j) => <i key={j}>{c === ' ' ? ' ' : c}</i>)}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}
