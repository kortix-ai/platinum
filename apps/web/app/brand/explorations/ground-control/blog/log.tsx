'use client';

// The Ground Control flight log: the blog index in the shared skeleton —
// filter chips on the left, big title cover cards in a two-column grid.
// Every entry is a real merged change to Platinum (source in `from`).

import { useState } from 'react';
import { C, Cover, type CoverKind } from '../art';
import { AnnounceBar, Footer, Header } from '../chrome';

type Post = { kind: CoverKind; title: [string, string?]; full: string; tag: string; date: string; from: string; accent: string };

const POSTS: Post[] = [
  { kind: 'inference', title: ['Every inference', 'request, recorded'], full: 'Every inference request, recorded: metrics and capacity-first routing for our own GPUs', tag: 'Inference', date: 'Oct 21, 2026', from: '#1844', accent: C.mission },
  { kind: 'billing', title: ['Billing a stream', 'cut short'], full: 'Billing a stream the caller walked away from', tag: 'Inference', date: 'Oct 21, 2026', from: '#1843', accent: C.signal },
  { kind: 'memory', title: ['How far a host can', 'promise memory'], full: 'Per-pool RAM allocation ratios: how far a host can promise memory', tag: 'Infrastructure', date: 'Oct 21, 2026', from: '#1814', accent: C.signal },
  { kind: 'fence', title: ['Hosts that fence a', 'stranded mount'], full: 'A host stranded by two restores fences its old data mount instead of paging forever', tag: 'Infrastructure', date: 'Oct 20, 2026', from: '#1641', accent: C.caution },
  { kind: 'secret', title: ['A secret bound to', 'one sandbox'], full: 'A secret bound to a running sandbox is trusted by the commands it runs', tag: 'Sandboxes', date: 'Oct 20, 2026', from: '#1640', accent: C.signal },
  { kind: 'terminal', title: ['The first keystroke', 'reaches the shell'], full: 'Keystrokes typed the instant a terminal opens reach the shell — and a large paste arrives whole', tag: 'Sandboxes', date: 'Oct 19, 2026', from: '#1639', accent: C.signal },
  { kind: 'allowlist', title: ['Allow-lists on hosts', 'with no input chain'], full: 'Domain allowlists and cell storage start on hosts with no input chain', tag: 'Sandboxes', date: 'Oct 19, 2026', from: '#1629', accent: C.signal },
  { kind: 'volumes', title: ['One volume type:', 'commit, pull, read'], full: 'One volume type with commit/pull, per-file last-writer-wins and file access with no sandbox', tag: 'Volumes', date: 'Oct 2, 2026', from: '#1268', accent: C.signal },
  { kind: 'fork', title: ['Snapshot & fork'], full: 'Snapshot & fork: one state, a hundred identical runs', tag: 'Sandboxes', date: 'Guide', from: 'docs/cli.md', accent: C.mission },
  { kind: 'cold', title: ['Cold start in 400 ms'], full: 'Cold start in 400 ms: where the time goes between create and running', tag: 'Sandboxes', date: 'Guide', from: 'platinum.dev', accent: C.signal },
  { kind: 'swarm', title: ['One agent,', 'one box, a fleet'], full: 'One agent, one box: running a fleet of agents from one snapshot', tag: 'Swarms', date: 'Guide', from: 'docs/cli.md', accent: C.signal },
];

const TAGS = ['All', 'Sandboxes', 'Volumes', 'Inference', 'Swarms', 'Infrastructure'];

export default function Log() {
  const [tag, setTag] = useState('All');
  const shown = POSTS.filter((p) => tag === 'All' || p.tag === tag);
  return (
    <div className="gc">
      <AnnounceBar />
      <Header active="Log" />
      <section className="wrap" style={{ paddingTop: 64 }}>
        <div className="k" style={{ marginBottom: 18 }}>Flight log</div>
        <h1 className="h" style={{ fontSize: 'clamp(40px, 5.6vw, 80px)' }}>Notes from the launch pad.<br /><span style={{ color: C.mute }}>Real changes to Platinum, and guides.</span></h1>
        <div style={{ borderTop: `3px solid ${C.ink}`, marginTop: 40 }} />
      </section>
      <section className="wrap gc-log" style={{ display: 'grid', gridTemplateColumns: '200px minmax(0, 1fr)', gap: 32, paddingTop: 32 }}>
        <nav style={{ display: 'flex', flexDirection: 'column', gap: 6, alignSelf: 'start', position: 'sticky', top: 120 }} className="gc-log-nav">
          {TAGS.map((t) => {
            const n = t === 'All' ? POSTS.length : POSTS.filter((p) => p.tag === t).length;
            return (
              <button key={t} type="button" onClick={() => setTag(t)} className="chip"
                style={{ textAlign: 'left', cursor: 'pointer', padding: '7px 10px', background: tag === t ? C.ink : 'transparent', color: tag === t ? C.paper : C.ink, display: 'flex', justifyContent: 'space-between' }}>
                <span>{t}</span><span style={{ opacity: 0.6 }}>{n}</span>
              </button>
            );
          })}
        </nav>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 400px), 1fr))' }}>
          {shown.map((p, i) => (
            <article key={p.full} id={p.kind}>
              <Cover kind={p.kind} title={p.title} n={51 - POSTS.indexOf(p)} tag={p.tag} accent={p.accent} />
              <div style={{ padding: '14px 16px 22px', borderTop: `1px solid ${C.ink}52` }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}><span className="chip">{p.tag}</span><span className="k k-mute">{p.date}</span></div>
                <div style={{ fontSize: 16, marginTop: 12, lineHeight: 1.4, fontWeight: 500 }}>{p.full}</div>
                <div className="k k-mute" style={{ marginTop: 10, fontSize: 10 }}>Source {p.from}{i === 0 && tag === 'All' ? ' · latest' : ''}</div>
              </div>
            </article>
          ))}
        </div>
      </section>
      <Footer />
      <style>{`@media (max-width: 860px){ .gc .gc-log{grid-template-columns:1fr!important} .gc .gc-log-nav{position:static!important; flex-direction:row!important; flex-wrap:wrap} }`}</style>
    </div>
  );
}
