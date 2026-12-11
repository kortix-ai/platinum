'use client';

// The /v2 Products menu: a full-width panel under the nav. A self-hosting card on the left, then three columns: the
// products (Sandboxes, Volumes, AI Gateway), early access, and planned, one short line each. Stages come from
// lib/roadmap.ts, so a product's Early access or Planned tag follows the roadmap. Every item opens sign-up. Opens on
// hover or click, closes on Escape, on leaving (after a short grace so the pointer can cross the gap to the panel),
// and on picking a link.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AppWindow, ArrowRight, Browser, CaretDown, Cpu, Cube, Database, GraphicsCard, Lightning, Sparkle, TreeStructure,
} from '@phosphor-icons/react';
import { ROADMAP_STAGES } from '@/lib/roadmap';
import { MATURITY } from './maturity';

const STAGE = new Map(ROADMAP_STAGES.flatMap((s) => s.items.map((i) => [i.title, s.stage] as const)));
const AUTH = '/dashboard#signup';

type Item = { title: string; line: string; icon: ReactNode };
// Products are the three things Platinum sells; templates and networking are features of a sandbox, not products.
const COLUMNS: { label: string; tags: boolean; items: Item[] }[] = [
  {
    label: 'Products',
    tags: false,
    items: [
      { title: 'Sandboxes', line: 'A micro-VM per agent, running in under a second, from any Docker image.', icon: <Cube size={20} /> },
      { title: 'Volumes', line: 'Versioned storage that outlives every sandbox.', icon: <Database size={20} /> },
      { title: 'AI Gateway', line: 'One OpenAI-compatible endpoint for open models.', icon: <Sparkle size={20} /> },
    ],
  },
  {
    label: 'Early access',
    tags: true,
    items: [
      { title: 'CI/CD Runners', line: 'GitHub Actions jobs in single-use micro-VMs.', icon: <TreeStructure size={20} /> },
      { title: 'Browsers', line: 'Stealth Chromium with residential exit IPs.', icon: <Browser size={20} /> },
      { title: 'Apps', line: 'Deploy from Git, blue-green.', icon: <AppWindow size={20} /> },
      { title: 'Workers', line: 'Cloudflare Workers projects on your own hosts.', icon: <Lightning size={20} /> },
    ],
  },
  {
    label: 'Planned',
    tags: true,
    items: [
      { title: 'GPU compute', line: 'Enroll GPU machines as capacity.', icon: <GraphicsCard size={20} /> },
      { title: 'Inference', line: 'Serve open models on your own GPUs.', icon: <Cpu size={20} /> },
    ],
  },
];


function Tag({ title }: { title: string }) {
  const stage = STAGE.get(title);
  const m = MATURITY[title];
  if (m) return <span className={`v2-tag ${m === 'Alpha' ? 'is-alpha' : 'is-early'}`}>{m}</span>;
  if (stage === 'Early access') return <span className="v2-tag is-early">Early</span>;
  if (stage === 'Planned') return <span className="v2-tag is-planned">Planned</span>;
  return null;
}

export default function MegaMenu() {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keep = () => { if (closeTimer.current) clearTimeout(closeTimer.current); };
  const show = () => { keep(); setOpen(true); };
  const hide = () => { keep(); closeTimer.current = setTimeout(() => setOpen(false), 160); };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  useEffect(() => keep, []);

  return (
    <div className="v2-mega-wrap v2-hide-md" onMouseEnter={show} onMouseLeave={hide}>
      <button type="button" className={`v2-chip${open ? ' is-open' : ''}`} aria-expanded={open} aria-controls="v2-mega" onClick={() => setOpen((o) => !o)}>
        Products <CaretDown size={12} className="v2-mega-caret" />
      </button>
      <div id="v2-mega" className={`v2-mega${open ? ' is-open' : ''}`} onMouseEnter={show}>
        <div className="v2-wrap v2-mega-grid">
          <a href="/docs/self-hosting" className="v2-mega-card" onClick={() => setOpen(false)}>
            <span className="v2-label">Self-host</span>
            <span className="v2-mega-card-t">The whole platform on machines you own, one control plane for every host.</span>
            <span className="v2-mega-card-l">Read the self-hosting guide <ArrowRight size={14} /></span>
          </a>
          {COLUMNS.map((col) => (
            <div key={col.label} className={`v2-mega-col${col.tags ? '' : ' is-core'}`}>
              <div className="v2-label is-mute">{col.label}</div>
              {col.items.map((it) => {
                const planned = STAGE.get(it.title) === 'Planned';
                return (
                  <a key={it.title} href={AUTH} className={`v2-mega-item${planned ? ' is-planned' : ''}`} onClick={() => setOpen(false)}>
                    <span className="v2-mega-icon">{it.icon}</span>
                    <span>
                      <span className="v2-mega-t">{it.title}{col.tags && <Tag title={it.title} />}</span>
                      <span className="v2-mega-d">{it.line}</span>
                    </span>
                  </a>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
