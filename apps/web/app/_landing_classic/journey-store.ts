// Module-level pub-sub bridge between the scrollable right pane and the
// fixed left WebGL canvas. They're sibling client islands under a Server
// Component (page.tsx), so React Context isn't an option without dragging
// the whole static landing into the client bundle. A plain module singleton
// is the cleanest channel: the canvas reads getProgress() synchronously
// inside its RAF; the HUD/caption overlays subscribe() for React pushes.
//
// `progress` is the master scroll position p ∈ [0,1] across the right pane.
// `lenis` is shared so wheel-forwarder can route into the same eased scroll.

type ProgressSub = (p: number) => void;
type ScoreSub = (s: number) => void;

let progress = 0;
let lenis: { scrollTo: (t: number | string | HTMLElement, o?: unknown) => void; targetScroll: number } | null = null;
let score = 0;

const progressSubs = new Set<ProgressSub>();
const scoreSubs = new Set<ScoreSub>();

export function setProgress(p: number): void {
  const clamped = p < 0 ? 0 : p > 1 ? 1 : p;
  if (clamped === progress) return;
  progress = clamped;
  for (const fn of progressSubs) fn(progress);
}

export function getProgress(): number {
  return progress;
}

export function subscribeProgress(fn: ProgressSub): () => void {
  progressSubs.add(fn);
  fn(progress);
  return () => progressSubs.delete(fn);
}

export function setLenis(l: typeof lenis): void {
  lenis = l;
}

export function getLenis(): typeof lenis {
  return lenis;
}

// Scene 5 (quark pair production) increments this on each annihilation.
export function addScore(n: number): void {
  score += n;
  for (const fn of scoreSubs) fn(score);
}

export function getScore(): number {
  return score;
}

export function subscribeScore(fn: ScoreSub): () => void {
  scoreSubs.add(fn);
  fn(score);
  return () => scoreSubs.delete(fn);
}
