'use client';

// The interactive parts of /design-system: copy buttons, the logo grid's SVG/PNG switch, the table of contents
// scroll-spy, and the live component specimens (segmented control, slider, tabs). Everything else on the page is
// server-rendered.

import { useEffect, useState } from 'react';
import type { LogoAsset } from '@/lib/brand-kit';

export function Copy({ text, label, done = 'Copied', className = 'pt-ds-chip', title }: {
  text: string; label: React.ReactNode; done?: string; className?: string; title?: string;
}) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('ok');
    } catch {
      setState('fail');
    }
    window.setTimeout(() => setState('idle'), 1200);
  };
  return (
    <button type="button" className={className} onClick={copy} title={title ?? `Copy ${text.length > 40 ? 'to clipboard' : text}`} data-copied={state === 'ok' || undefined}>
      {state === 'ok' ? done : state === 'fail' ? 'Copy failed' : label}
    </button>
  );
}

export function LogoGrid({ logos, svgText }: { logos: LogoAsset[]; svgText: Record<string, string> }) {
  // Every format is one click away, no format switch: a hidden PNG link is a file nobody (and no check) finds.
  return (
    <>
      <p className="pt-ds-hint" style={{ margin: '0 0 16px' }}>Black and dark files go on light surfaces, white and light files on dark ones.</p>
      <div className="pt-ds-grid2">
        {logos.map((a) => (
          <figure key={a.id} className="pt-ds-tile" id={`logo-${a.id}`}>
            <div className={`pt-ds-art g-${a.ground} ${a.shape}`}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={a.svg} alt={`Platinum ${a.name.toLowerCase()}, ${a.variant.toLowerCase()}`} />
            </div>
            <figcaption className="pt-ds-cap">
              <span className="pt-ds-name">{a.name} <span>{a.variant}</span></span>
              <span className="pt-ds-acts">
                <Copy text={svgText[a.svg] ?? ''} label="Copy SVG" title="Copy the SVG markup" />
                <a className="pt-ds-chip" href={a.svg} download>SVG</a>
                {a.png.map((p) => (
                  <a key={p.href} className="pt-ds-chip" href={p.href} download title={`${p.w}×${p.h}`}>{p.label}</a>
                ))}
              </span>
            </figcaption>
          </figure>
        ))}
      </div>
    </>
  );
}

export function Toc({ items }: { items: { id: string; label: string }[] }) {
  const [active, setActive] = useState(items[0]?.id);
  useEffect(() => {
    const els = items.map((i) => document.getElementById(i.id)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver((entries) => {
      const seen = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (seen[0]) setActive(seen[0].target.id);
    }, { rootMargin: '0px 0px -70% 0px' });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [items]);
  return (
    <nav className="pt-ds-toc" aria-label="On this page">
      {items.map((i) => (
        <a key={i.id} href={`#${i.id}`} data-active={active === i.id || undefined}>{i.label}</a>
      ))}
    </nav>
  );
}

export function SegDemo() {
  const opts = [1, 2, 4, 8, 16];
  const [v, setV] = useState(4);
  return (
    <div className="pt-ds-segrow" role="group" aria-label="vCPU">
      {opts.map((o) => (
        <button key={o} type="button" className="pt-seg tabular-nums" data-on={v === o} aria-pressed={v === o} onClick={() => setV(o)}>
          {o}<span className="pt-seg-unit">vCPU</span>
        </button>
      ))}
    </div>
  );
}

export function RangeDemo() {
  const [v, setV] = useState(40);
  return (
    <div className="pt-ds-range">
      {/* The track exactly as economics.tsx draws it: the input's own background, filled to the value. */}
      <input
        type="range" min={0} max={100} value={v} aria-label="Sandboxes" className="pt-range"
        onChange={(e) => setV(Number(e.target.value))}
        style={{ backgroundImage: `linear-gradient(90deg, var(--pt-300) ${v}%, var(--pt-800) ${v}%)`,
          backgroundRepeat: 'no-repeat', backgroundSize: '100% 2px', backgroundPosition: 'center' }}
      />
      <span className="tabular-nums">{v} sandboxes</span>
    </div>
  );
}

export function TabsDemo() {
  const tabs = ['README', 'Use cases', 'Features', 'Pricing'];
  const [t, setT] = useState(tabs[0]);
  return (
    <div className="pt-ds-tabs" role="tablist" aria-label="Sections">
      {tabs.map((x) => (
        <button key={x} type="button" role="tab" aria-selected={t === x} className="pt-tab pt-frame-r" data-active={t === x} onClick={() => setT(x)}>{x}</button>
      ))}
    </div>
  );
}
