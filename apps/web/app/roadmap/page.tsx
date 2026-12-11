// /roadmap: where each Platinum product stands, from the typed list in lib/roadmap.ts. A stage is a row like a
// changelog week: its name in a rail on the left, its products on the right, Available before Early access before
// Planned.
import '../_landing/landing.css';
import './roadmap.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SiteShell } from '../_site/site-chrome';
import { ROADMAP_STAGES, type RoadmapItem, type RoadmapStage } from '@/lib/roadmap';

export const metadata: Metadata = {
  title: 'Roadmap',   // layout.tsx template: "Roadmap — Platinum"
  description: 'Where Platinum is going: one self-hostable infrastructure cloud for every AI workload. What is available, what is in early access, and what is planned.',
  alternates: { canonical: '/roadmap' },
};

/** Text with `backticks` as inline code. */
function Inline({ text }: { text: string }) {
  const parts: ReactNode[] = text.split('`').map((t, i) => (i % 2 ? <code key={i}>{t}</code> : t));
  return <>{parts}</>;
}

const slug = (stage: RoadmapStage) => stage.toLowerCase().replace(/\s+/g, '-');

function Item({ item, stage }: { item: RoadmapItem; stage: RoadmapStage }) {
  return (
    <li className="pt-rm-item">
      <p className="pt-rm-tags">
        <span className="pt-rm-stage" data-stage={stage}><span aria-hidden className="pt-rm-sq" />{stage}</span>
        {item.flag ? <span>Switch <code>{item.flag}</code></span> : null}
      </p>
      <h3><Inline text={item.title} /></h3>
      <p className="pt-rm-body"><Inline text={item.body} /></p>
      {item.link ? <p className="pt-rm-foot"><a href={item.link.href}>{item.link.label}</a></p> : null}
    </li>
  );
}

export default function RoadmapPage() {
  return (
    <SiteShell current="roadmap">
      <div className="pt-site-wrap">
        <h1 className="pt-hero-h1 pt-metal pt-rm-h1">One cloud for every AI workload.</h1>
        <p className="pt-rm-lead">
          Platinum aims to be the entire infrastructure cloud for AI: sandboxes, storage, CI/CD, apps, workers, browsers,
          an AI Gateway and GPU compute. Run it on infrastructure you own, or use ours; either way, one control plane orchestrates all
          of it.
        </p>
        <p className="pt-rm-lead pt-rm-lead-2">
          The AI Gateway shows the direction. Today it routes requests to on-demand API providers. Next come GPU compute
          and inference: you add your own GPUs, deploy models on them, and split each model’s traffic between your compute
          and the providers.
        </p>
        <div className="pt-rm-stages">
          {ROADMAP_STAGES.map(({ stage, line, items }) => (
            <section key={stage} id={slug(stage)} className="pt-rm-row" aria-labelledby={`${slug(stage)}-h`}>
              <div className="pt-rm-when">
                <h2 id={`${slug(stage)}-h`}>
                  <a href={`#${slug(stage)}`} className="hit-area-y-3">{stage}</a>
                </h2>
                <p>{line}</p>
              </div>
              <ol className="pt-rm-list">
                {items.map((item) => <Item key={item.title} item={item} stage={stage} />)}
              </ol>
            </section>
          ))}
        </div>
      </div>
    </SiteShell>
  );
}
