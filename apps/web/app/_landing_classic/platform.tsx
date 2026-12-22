// PLATFORM — what every product shares, as numbered cards (Modal-style). Every claim maps to the README or docs.

import Figure from './art/figure';
import type { FigureId } from './art/figure-canvas';

const CARDS: { art: FigureId; t: string; d: string; href: string; cta: string }[] = [
  {
    art: 'machines',
    t: 'Your machines, or ours',
    d: 'Run the whole platform on Linux machines with KVM that you own, in one region or many. Or use the hosted cloud at platinum.dev.',
    href: '/docs/self-hosting',
    cta: 'Self-hosting',
  },
  {
    art: 'isolated',
    t: 'Isolated by the hypervisor',
    d: 'Every sandbox, browser and runner job is a Cloud Hypervisor micro-VM with its own kernel. No kernel is shared between tenants.',
    href: '/docs/sandboxes',
    cta: 'How sandboxes work',
  },
  {
    art: 'surfaces',
    t: 'One API, every surface',
    d: 'TypeScript and Python SDKs, the pt CLI, the HTTP API, an MCP server and the dashboard all drive the same platform.',
    href: '/docs',
    cta: 'Read the docs',
  },
];

export default function Platform() {
  return (
    <div className="grid lg:grid-cols-3" style={{ borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
      {CARDS.map((c, i) => (
        <a key={c.t} href={c.href} className="block p-6 pt-frame-r pt-frame-b mx-num-card">
          <div className="mx-num tabular-nums">{String(i + 1).padStart(2, '0')}</div>
          <Figure id={c.art} />
          <div className="mx-feature-t mt-6">{c.t}</div>
          <div className="mx-feature-d mt-2">{c.d}</div>
          <div className="mx-link mt-6">{c.cta} <span aria-hidden>→</span></div>
        </a>
      ))}
    </div>
  );
}
