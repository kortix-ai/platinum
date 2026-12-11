'use client';

// The /v2 page's interactive bits: the copy-prompt and copy-code buttons, the gradient band's shader, the sticky
// section index and the price picker. Everything else on the page is server-rendered.

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';
import { Moon, Sun } from '@phosphor-icons/react';
import { Button, Segmented } from '@/components/ui/button';
import { AGENT_PROMPT } from '../_landing_classic/copy-prompt';
import WebGLOnly from '../_landing_classic/webgl-only';
import { prefersReducedMotion } from '../_landing_classic/motion';
import { PROVIDERS, monthly } from '../_landing_classic/economics';

function useCopied(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = (text: string) => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    });
  };
  return [copied, copy];
}

// The agent prompt has one copied state for the whole page: a click on any Copy prompt button, or the C key, copies it
// and every Copy prompt button says so (as on loopmaxxing.sh).
const promptCopiedSubs = new Set<() => void>();
function copyPrompt() {
  navigator.clipboard?.writeText(AGENT_PROMPT).then(() => promptCopiedSubs.forEach((f) => f()));
}
function usePromptCopied(): boolean {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const on = () => { setCopied(true); clearTimeout(timer); timer = setTimeout(() => setCopied(false), 1600); };
    promptCopiedSubs.add(on);
    return () => { promptCopiedSubs.delete(on); clearTimeout(timer); };
  }, []);
  return copied;
}

/** C copies the agent prompt, unless the visitor is typing or holds a modifier. While C is down, <html> carries
 *  data-copy-key="down" so the buttons can show the press. Mounted once, by the header. */
export function CopyKey() {
  useEffect(() => {
    const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const down = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'c' || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      document.documentElement.dataset.copyKey = 'down';
      if (!e.repeat) copyPrompt();
    };
    const up = () => { delete document.documentElement.dataset.copyKey; };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', up); up(); };
  }, []);
  return null;
}

const Kbd = () => <kbd className="v2-kbd" aria-hidden>C</kbd>;

export function CopyPromptButton({ tone = 'is-dark', className = '' }: { tone?: string; className?: string }) {
  const copied = usePromptCopied();
  return (
    <Button variant="primary" className={`v2-btn v2-copy-btn ${tone} ${className}`} onClick={copyPrompt} aria-keyshortcuts="C" aria-live="polite">
      {copied ? '✓ Copied' : 'Copy prompt'} <Kbd />
    </Button>
  );
}

export function CopyCode({ text }: { text: string }) {
  const [copied, copy] = useCopied();
  return (
    <button type="button" className="v2-copy" onClick={() => copy(text)}>{copied ? '✓ Copied' : 'Copy'}</button>
  );
}

const MeshGradient = dynamic(() => import('@paper-design/shaders-react').then((m) => m.MeshGradient), { ssr: false });

/** The band's moving mesh of brand violets. Without WebGL, or with reduced motion, the band keeps its CSS gradient. */
export function BandShader() {
  const [moving, setMoving] = useState<boolean | null>(null);
  useEffect(() => setMoving(!prefersReducedMotion()), []);
  const still = (
    <div style={{ position: 'absolute', inset: 0, background: 'radial-gradient(120% 90% at 20% 80%, #7c5cff 0%, transparent 55%), radial-gradient(90% 80% at 80% 20%, #3b2a8f 0%, transparent 60%), linear-gradient(135deg, #2a1f6b, #120d2e)' }} />
  );
  if (!moving) return still;
  return (
    <WebGLOnly fallback={still}>
      <MeshGradient
        style={{ position: 'absolute', inset: 0 }}
        colors={['#120d2e', '#4b36b8', '#8b72ff', '#2a1f6b', '#c4b5fd']}
        distortion={0.9}
        swirl={0.35}
        grainOverlay={0.18}
        speed={0.25}
      />
    </WebGLOnly>
  );
}

/** The left index: marks the panel nearest the top of the viewport. */
export function SectionIndex({ items }: { items: { id: string; label: string }[] }) {
  const [on, setOn] = useState(items[0]?.id);
  useEffect(() => {
    const els = items.map((i) => document.getElementById(i.id)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (hit) setOn(hit.target.id);
      },
      { rootMargin: '-120px 0px -55% 0px' },
    );
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [items]);
  return (
    <nav className="v2-index" aria-label="Sections">
      {items.map((i) => (
        <a key={i.id} href={`#${i.id}`} className={on === i.id ? 'is-on' : undefined}>{i.label}</a>
      ))}
    </nav>
  );
}

// Pricing. The rates are docs/billing.md (apps/api/src/config.ts pricing.* defaults); the comparison reuses the
// landing's verified competitor table and billing model (app/_landing/economics.tsx, held to the vendors' pricing
// pages by test/pricing-rates.test.ts), for one sandbox running one hour with 10 GB of disk.
const SIZES = [
  { cpu: 1, ram: 2 },
  { cpu: 2, ram: 4 },
  { cpu: 4, ram: 8 },
  { cpu: 8, ram: 16 },
];
const DISK_GB = 10;

export function PriceCompare() {
  const [size, setSize] = useState(1);
  const s = SIZES[size];
  const rows = PROVIDERS.map((p) => ({ ...p, hour: monthly(p.rates, s.cpu, s.ram, DISK_GB, 1, 1) })).sort((a, b) => a.hour - b.hour);
  const ours = rows.find((r) => r.hero)!;
  const max = rows[rows.length - 1].hour;
  const cheapest = rows.find((r) => !r.hero)!;
  return (
    <div className="v2-cmp">
      <div className="v2-cmp-side">
        <div className="v2-label">One sandbox, per hour</div>
        <Segmented
          name="v2-size"
          label="Sandbox size"
          className="v2-seg"
          value={String(size)}
          onChange={(v) => setSize(Number(v))}
          options={SIZES.map((z, i) => ({ value: String(i), label: `${z.cpu} vCPU · ${z.ram} GiB` }))}
        />
        <div className="v2-cmp-big">${ours.hour.toFixed(3)}<span>/h</span></div>
        <div className="v2-cmp-save">{Math.round((1 - ours.hour / cheapest.hour) * 100)}% less than {cheapest.name}, the cheapest alternative</div>
      </div>
      <div className="v2-cmp-rows">
        {rows.map((r) => (
          <div key={r.name} className={`v2-cmp-row${r.hero ? ' is-us' : ''}`}>
            <span className="n">{r.url ? <a href={r.url} target="_blank" rel="noopener noreferrer">{r.name}</a> : r.name}</span>
            <span className="bar"><i style={{ width: `${(r.hour / max) * 100}%` }} /></span>
            <span className="v">${r.hour.toFixed(3)}</span>
            <span className="x">{r.hero ? '' : `${(r.hour / ours.hour).toFixed(1)}×`}</span>
          </div>
        ))}
        <p className="v2-cmp-note">Published list rates, {DISK_GB} GB disk, billed per running hour on every provider.</p>
      </div>
    </div>
  );
}

/** Light/dark, on the same `pt-theme` key and `data-pt-theme` attribute as the rest of the site (layout.tsx restores it pre-paint). */
export function ThemeButton() {
  const [light, setLight] = useState(false);
  useEffect(() => { setLight(document.documentElement.getAttribute('data-pt-theme') === 'light'); }, []);
  const toggle = () => {
    const next = !light;
    setLight(next);
    if (next) document.documentElement.setAttribute('data-pt-theme', 'light');
    else document.documentElement.removeAttribute('data-pt-theme');
    try { localStorage.setItem('pt-theme', next ? 'light' : 'dark'); } catch { /* private mode */ }
  };
  const label = light ? 'Switch to dark mode' : 'Switch to light mode';
  return (
    <Button variant="ghost" size="sm" icon className="v2-theme" onClick={toggle} aria-label={label} title={label}>
      {light ? <Moon size={16} /> : <Sun size={16} />}
    </Button>
  );
}

/** The footer's big left half: copies the agent prompt, and says so. */
export function CopyPromptBig() {
  const copied = usePromptCopied();
  return (
    <button type="button" className="v2-foot-cta v2-copy-btn" onClick={copyPrompt} aria-keyshortcuts="C" aria-live="polite">
      <span className="k">{copied ? 'Copied: paste it into your coding agent' : <>For Claude Code, Codex or any coding agent · press <Kbd /></>}</span>
      <span className="t">{copied ? 'Copied' : 'Copy prompt'} <span className="arr" aria-hidden>→</span></span>
    </button>
  );
}
