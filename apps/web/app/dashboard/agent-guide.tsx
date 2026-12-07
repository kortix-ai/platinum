'use client';
// The getting-started guide: a pixel cube in the bottom-right corner that says one line and copies one prompt for
// the person's coding agent. It opens by itself for someone who has not connected anything yet, and on
// `/dashboard?new` or ⌘K for anyone. "Don't show again" is for good (per person, this browser); the cube and Escape
// only fold it. What it decides and the prompt itself: lib/agent-guide.ts.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Check, X } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { apiUrlForHost, buildAgentPrompt, guideHiddenKey, guideOpensOnLoad, type GuideFeatures } from '@/lib/agent-guide';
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

/** `summon` changes when ⌘K asks for the guide; only a change after mount opens it (it survives a sign-out in App). */
export function AgentGuide({ api, me, summon }: { api: Api; me: Me; summon: number }) {
  const uid = me?.user?.id || '';
  const [shown, setShown] = useState(false);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [intro, setIntro] = useState(true);   // the first opening waits for the cube to land
  const copyRef = useRef<HTMLButtonElement>(null);
  const cubeRef = useRef<HTMLButtonElement>(null);
  const seenSummon = useRef(summon);
  const [focusAsk, setFocusAsk] = useState(0);   // bumped when ⌘K asks: the Copy button takes focus

  useEffect(() => {
    if (!uid) return;
    let off = false;
    if (takeNewParam()) { writeHidden(uid, false); setShown(true); setOpen(true); return; }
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
    if (summon === seenSummon.current || !uid) return;
    seenSummon.current = summon;
    writeHidden(uid, false);
    setShown(true); setOpen(true); setIntro(false);
    setFocusAsk((n) => n + 1);
  }, [summon, uid]);

  // Asked for from the keyboard (⌘K): the Copy button takes focus. Otherwise focus stays where the person is.
  // ⌘K's dialog hands focus back to where it was when it unmounts, after this effect: wait until it is gone
  // (at most a second), then a frame more, so the Copy button keeps the focus.
  useEffect(() => {
    if (!focusAsk) return;
    const t0 = performance.now();
    let raf = 0;
    const tick = (settled: number) => {
      if (document.querySelector('.dx-cmd') && performance.now() - t0 < 1000) { raf = requestAnimationFrame(() => tick(0)); return; }
      if (settled < 1) { raf = requestAnimationFrame(() => tick(settled + 1)); return; }
      copyRef.current?.focus({ preventScroll: true });
    };
    raf = requestAnimationFrame(() => tick(0));
    return () => cancelAnimationFrame(raf);
  }, [focusAsk]);

  const orgs = me?.orgs ?? [];
  const activeSlug = orgs.find((o) => o.id === me?.activeOrgId)?.slug ?? null;
  const prompt = useMemo(() => buildAgentPrompt({
    features: me?.features,
    orgSlug: activeSlug,
    orgCount: orgs.length,
    apiUrl: typeof window === 'undefined' ? null : apiUrlForHost(window.location.hostname),
  }), [me?.features, activeSlug, orgs.length]);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 2400);
    } catch {
      // No clipboard (an http origin, a refused permission): say so rather than pretend.
      toast.error('Could not copy. Allow clipboard access for this site and try again.');
    }
  }, [prompt]);

  const fold = () => { setOpen(false); setIntro(false); cubeRef.current?.focus({ preventScroll: true }); };
  const hide = () => {
    writeHidden(uid, true);
    setShown(false); setOpen(false);
    toast.info('Hidden. ⌘K → Set up with your agent brings it back.');
  };

  if (!shown) return null;
  return (
    <div className={'pg-root' + (intro ? ' is-intro' : '')}
      onKeyDown={(e) => { if (e.key === 'Escape' && open && !e.defaultPrevented) { e.stopPropagation(); fold(); } }}>
      {open && (
        <aside className="pg-bubble" aria-labelledby="pg-title">
          <button type="button" className="pg-close" onClick={fold} aria-label="Fold the setup tip">
            <X size={13} weight="bold" aria-hidden />
          </button>
          <p id="pg-title" className="pg-title">Lost? Let your agent set it up.</p>
          <p className="pg-line">Copy one prompt into Claude Code, Codex or Cursor. It does the rest.</p>
          <div className="pg-actions">
            <Button ref={copyRef} variant="primary" onClick={copy}>
              {copied ? <Check size={15} weight="bold" aria-hidden /> : <Copy size={15} aria-hidden />}
              {copied ? 'Copied' : 'Copy prompt'}
            </Button>
            <button type="button" className="pg-hide" onClick={hide}>Don’t show again</button>
          </div>
          <span className="sr-only" aria-live="polite">{copied ? 'Prompt copied' : ''}</span>
          <svg className="pg-tail" viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden>
            <path className="pg-tail-edge" d="M0 0H12V12H9V9H6V6H3V3H0Z" />
            <path className="pg-tail-fill" d="M1 0H11V11H10V8H7V5H4V2H1Z" />
          </svg>
        </aside>
      )}
      <button ref={cubeRef} type="button" className="pg-mascot" onClick={() => (open ? fold() : (setOpen(true), setIntro(false)))}
        aria-expanded={open} aria-label={open ? 'Fold the setup tip' : 'Open the setup tip'}>
        <Cube happy={copied} />
        <span className="pg-shadow" aria-hidden />
      </button>
    </div>
  );
}
