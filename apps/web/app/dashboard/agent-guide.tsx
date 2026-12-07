'use client';
// The getting-started guide: a pixel cube in the bottom-right corner with one prompt to paste into a coding agent.
// It opens by itself for someone who has not connected anything yet, and on `/dashboard?new` or ⌘K for anyone.
// Hiding it is for good (per person, this browser). What it decides and the prompt itself: lib/agent-guide.ts.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X, Copy, Check } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { apiUrlForHost, buildAgentPrompt, guideHiddenKey, guideOpensOnLoad, guideProducts, type GuideFeatures } from '@/lib/agent-guide';
import './agent-guide.css';

// ── the cube ─────────────────────────────────────────────────────────────────
// 18 x 18 pixels: T top, e its lit front edges, L left, R right, o outline, h glint. Eyes are drawn on top so they can blink and smile.
const CUBE = [
  '.......oooo.......',
  '.....ooTTTToo.....',
  '...ooTTTTTTTToo...',
  '.ooTTThhTTTTTTToo.',
  'oeeTTTTTTTTTTTTeeo',
  'oLLeeTTTTTTTTeeRRo',
  'oLLLLeeTTTTeeRRRRo',
  'oLLLLLLeeeeRRRRRRo',
  'oLLLLLLLLRRRRRRRRo',
  'oLLLLLLLLRRRRRRRRo',
  'oLLLLLLLLRRRRRRRRo',
  'oLLLLLLLLRRRRRRRRo',
  'oLLLLLLLLRRRRRRRRo',
  'oLLLLLLLLRRRRRRRRo',
  '.ooLLLLLLRRRRRRoo.',
  '...ooLLLLRRRRoo...',
  '.....ooLLRRoo.....',
  '.......oooo.......',
];
const EYES_OPEN: Array<[number, number]> = [[5, 9], [5, 10], [12, 9], [12, 10]];
const EYES_HAPPY: Array<[number, number]> = [[4, 10], [5, 9], [6, 10], [11, 10], [12, 9], [13, 10]];

const pixels = (cells: Array<[number, number]>) => cells.map(([x, y]) => `M${x} ${y}h1v1h-1z`).join('');
const TONES = Object.fromEntries(['T', 'e', 'L', 'R', 'o', 'h'].map((t) => [t, pixels(
  CUBE.flatMap((row, y) => [...row].flatMap((c, x) => (c === t ? [[x, y] as [number, number]] : []))),
)]));

function Cube({ happy }: { happy: boolean }) {
  return (
    <svg className="pg-cube" viewBox="0 0 18 18" shapeRendering="crispEdges" aria-hidden>
      <path d={TONES.o} className="pg-o" />
      <path d={TONES.T} className="pg-t" />
      <path d={TONES.e} className="pg-e" />
      <path d={TONES.L} className="pg-l" />
      <path d={TONES.R} className="pg-r" />
      <path d={TONES.h} className="pg-h" />
      {happy
        ? <path d={pixels(EYES_HAPPY)} className="pg-eye" />
        : <path d={pixels(EYES_OPEN)} className="pg-eye pg-blink" />}
    </svg>
  );
}

// ── the guide ────────────────────────────────────────────────────────────────

type Me = {
  user?: { id?: string } | null;
  activeOrgId?: string | null;
  orgs?: Array<{ id: string; slug?: string | null }>;
  features?: GuideFeatures | null;
} | null;
type Api = { get: (path: string, opts?: { quiet?: boolean }) => Promise<unknown> };

const readHidden = (uid: string) => { try { return localStorage.getItem(guideHiddenKey(uid)) === '1'; } catch { return false; } };
const writeHidden = (uid: string, on: boolean) => {
  try { if (on) localStorage.setItem(guideHiddenKey(uid), '1'); else localStorage.removeItem(guideHiddenKey(uid)); } catch {}
};
/** `?new` opens the guide once; it is taken off the address so a reload does not reopen it. */
function takeNewParam(): boolean {
  if (typeof window === 'undefined') return false;
  const u = new URL(window.location.href);
  if (!u.searchParams.has('new')) return false;
  u.searchParams.delete('new');
  window.history.replaceState(window.history.state, '', u.toString());
  return true;
}

/** `summon` changes when ⌘K asks for the guide. */
export function AgentGuide({ api, me, summon }: { api: Api; me: Me; summon: number }) {
  const uid = me?.user?.id || '';
  const [shown, setShown] = useState(false);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const promptRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (!uid) return;
    let off = false;
    const summoned = takeNewParam();
    const show = () => { if (off) return; writeHidden(uid, false); setShown(true); setOpen(true); };
    if (summoned) { show(); return () => { off = true; }; }
    if (readHidden(uid)) return;
    api.get('/v1/auth/api-keys', { quiet: true })
      .then((keys) => {
        if (!off && guideOpensOnLoad({ summoned: false, hidden: false, keyCount: Array.isArray(keys) ? keys.length : null })) {
          setShown(true); setOpen(true);
        }
      })
      .catch(() => {});
    return () => { off = true; };
  }, [api, uid, me?.activeOrgId]);

  useEffect(() => {
    if (!summon || !uid) return;
    writeHidden(uid, false);
    setShown(true); setOpen(true);
  }, [summon, uid]);

  const orgs = me?.orgs ?? [];
  const prompt = useMemo(() => buildAgentPrompt({
    features: me?.features,
    orgSlug: orgs.find((o) => o.id === me?.activeOrgId)?.slug ?? null,
    orgCount: orgs.length,
    apiUrl: typeof window === 'undefined' ? null : apiUrlForHost(window.location.hostname),
  }), [me?.features, me?.activeOrgId, orgs]);
  const products = useMemo(() => guideProducts(me?.features), [me?.features]);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 2400);
    } catch {
      // No clipboard (an http origin, a refused permission): select the prompt so ⌘C / Ctrl+C takes it.
      const el = promptRef.current;
      if (el) window.getSelection()?.selectAllChildren(el);
      toast.info('Press Ctrl+C or ⌘C to copy the selected prompt.');
    }
  }, [prompt]);

  const hide = () => {
    writeHidden(uid, true);
    setShown(false);
    toast.info('Guide hidden. ⌘K → “Set up with your agent” brings it back.');
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!shown) return null;
  return (
    <div className="pg-root">
      {open && (
        <section className="pg-bubble" role="dialog" aria-labelledby="pg-title">
          <button type="button" className="pg-close" onClick={hide} aria-label="Hide the guide for good">
            <X size={14} weight="bold" aria-hidden />
          </button>
          <h2 id="pg-title" className="pg-title">Not sure where to start?</h2>
          <p className="pg-line">Give this prompt to Claude Code, Codex or Cursor. It sets up Platinum and finds where it helps your project.</p>
          <pre ref={promptRef} className="pg-prompt" tabIndex={0} aria-label="The prompt">{prompt}</pre>
          <Button variant="accent" className="pg-copy" onClick={copy}>
            {copied ? <Check size={15} weight="bold" aria-hidden /> : <Copy size={15} aria-hidden />}
            {copied ? 'Copied. Paste it into your agent' : 'Copy prompt'}
          </Button>
          <p className="pg-note">No API key inside: <code>pt login</code> asks you to approve in this browser.</p>
          <nav className="pg-docs" aria-label="Docs">
            {products.map((p) => <a key={p.key} href={p.doc} target="_blank" rel="noopener">{p.label}</a>)}
          </nav>
          <svg className="pg-tail" viewBox="0 0 15 15" shapeRendering="crispEdges" aria-hidden>
            <path className="pg-tail-edge" d="M0 0H15V15H12V12H9V9H6V6H3V3H0Z" />
            <path className="pg-tail-fill" d="M1 0H14V14H13V11H10V8H7V5H4V2H1Z" />
          </svg>
        </section>
      )}
      <button type="button" className="pg-mascot" onClick={() => setOpen((v) => !v)}
        aria-expanded={open} aria-label={open ? 'Fold the getting-started guide' : 'Open the getting-started guide'}>
        <Cube happy={copied} />
        <span className="pg-shadow" aria-hidden />
      </button>
    </div>
  );
}
