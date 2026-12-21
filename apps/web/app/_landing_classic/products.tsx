// MORE PRODUCTS — what is coming, early access and planned in one grid, each card tagged with its stage. The list
// is lib/coming.ts (shared with the site header's Products menu and the README).

import { COMING } from '@/lib/coming';

export default function Products() {
  return (
    <div className="grid sm:grid-cols-2 lg:grid-cols-3" style={{ borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
      {COMING.map((p) => (
        <div key={p.t} className="p-5 pt-frame-r pt-frame-b" style={{ background: 'var(--pt-950)' }}>
          <div className="flex items-center justify-between gap-3 mb-2">
            <span className="text-[15px]" style={{ color: 'var(--pt-100)' }}>{p.t}</span>
            <span className="mx-stage" data-stage={p.stage}>{p.stage}</span>
          </div>
          <div className="text-[13px] leading-relaxed" style={{ color: 'var(--pt-400)' }}>{p.d}</div>
        </div>
      ))}
    </div>
  );
}
