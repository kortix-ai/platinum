// A person's window (flags.browser_fit_window): while a person holds a handoff, the page they see sends the
// size of its visible area (liveRelay.ts Platinum.fitWindow), and the browser's window is resized to it for
// real by the guest's CDP proxy (guest/cdp-proxy.cjs part 10), so the page renders 1:1 with no bars. The
// window's own size goes back when the handoff ends (live.ts endHandoff, before the end lets the agent act),
// and by the guest itself just before a handoff times out.
//
// Both go to the guest as root, through the sandbox's exec (image.ts fitWindowCmd: a request file only root
// writes, and SIGUSR2), never over a CDP connection: no client of the browser can ask (an agent's, or a live
// link's, whose Platinum.* calls the relay answers itself), a restricted browser's filter and a
// console_events browser's byte-for-byte relay are not in the way, and any control-plane process can put a
// window back, whether or not it holds a connection to the browser. A restore is true only when the guest says
// every window is back; the guest keeps what it owes in its runtime directory, so a proxy started again still
// owes it, and tries again by itself until it is back.
//
// The sizing policy (decided 2026-12-07): watching, following the agent and view-only links never change the
// browser's size (the page is scaled to fit); a person in control gets the window sized to their area,
// clamped to the screen's work area (screen.* never moves) and a viewport of at most VIEWPORT_LIMITS' largest,
// never below FIT_MIN_WINDOW; when the area does not fit, the page is scaled to fit as before.

import { randomBytes } from 'node:crypto';
import { execInvm } from '../invmAgent';
import { VIEWPORT_LIMITS } from './fingerprint';
import { fitWindowCmd } from './image';

/** The smallest window a fit makes. */
export const FIT_MIN_WINDOW = { width: 800, height: 600 } as const;
/** The largest viewport a fit makes: the largest a create may ask for (the software renderer's cost per frame). */
export const FIT_MAX_VIEWPORT = { width: VIEWPORT_LIMITS.maxWidth, height: VIEWPORT_LIMITS.maxHeight } as const;
/** How long the guest's proxy has to answer a fit (its own reads and the resize take well under a second). */
export const FIT_WAIT_MS = 4000;
/** How long a handoff's end waits for its windows to go back before it ends anyway (live.ts endHandoff). */
export const RESTORE_WAIT_MS = 3000;
/** Between two tries of a restore the guest refused (a window it could not put back yet). */
export const RESTORE_RETRY_MS = 250;

export type FitAsk = { handoff: string; ms: number; targetId: string; width: number; height: number };
export type Fitted = { viewport: { width: number; height: number }; window: { width: number; height: number } };

const HANDOFF_ID = /^hnd_\w{1,64}$/;
const TARGET_ID = /^[\w-]{1,64}$/;

/** Why the guest did not answer, by the command's exit (image.ts fitWindowCmd). */
const EXITS: Record<number, string> = {
  3: 'the request could not be written in the browser',
  4: 'the browser\'s CDP proxy is not running',
  8: 'the browser\'s CDP proxy did not answer',
  9: 'this browser\'s guest predates window fitting (a browser created from a newer template has it)',
};

/** A run of the command in the guest: exec by default (tests: a local shell). */
export type FitExec = (sandboxId: string, cmd: string[], timeoutMs: number) => Promise<{ exit_code?: number; stdout?: string }>;
let exec: FitExec = (sandboxId, cmd, timeoutMs) => execInvm(sandboxId, cmd, timeoutMs);

/** One request to the guest: its answer line, or why there is none. */
async function ask(sandboxId: string, request: object, waitMs: number): Promise<{ line: string } | { refused: string; code?: number }> {
  const nonce = randomBytes(8).toString('hex');
  const r = await exec(sandboxId, fitWindowCmd(nonce, JSON.stringify(request), waitMs), waitMs + 2000);
  const code = r?.exit_code ?? 1;
  const line = String(r?.stdout ?? '').trim().split('\n').pop() ?? '';
  if (code === 0) return { line };
  if (code === 7) return { refused: line.replace(/^.*?fit [0-9a-f]+ refused: /, '') || 'the browser refused it', code };
  return { refused: EXITS[code] ?? `the browser's window could not be fitted (exit ${code})`, code };
}

/** The answer line of a fit: `fit <nonce>: viewport WxH window WxH (asked WxH)`. */
export function parseFitted(line: string): Fitted | null {
  const m = /: viewport (\d+)x(\d+) window (\d+)x(\d+)/.exec(line);
  return m ? { viewport: { width: Number(m[1]), height: Number(m[2]) }, window: { width: Number(m[3]), height: Number(m[4]) } } : null;
}

/**
 * Sizes the window of tab `targetId` so its page's viewport is the person's area (CSS pixels), within the
 * policy's bounds, for handoff `handoff`, which ends in `ms`. The guest keeps the window's own bounds from the
 * handoff's first fit of it, puts them back at the handoff's end, and refuses a fit once that end is past.
 */
export async function fitWindow(sandboxId: string, a: FitAsk): Promise<Fitted | { refused: string }> {
  if (!HANDOFF_ID.test(a.handoff) || !TARGET_ID.test(a.targetId)) return { refused: 'not a handoff and a tab' };
  const out = await ask(sandboxId, {
    op: 'fit', handoff: a.handoff, ms: Math.max(0, Math.floor(a.ms)), target: a.targetId, width: a.width, height: a.height,
    min: [FIT_MIN_WINDOW.width, FIT_MIN_WINDOW.height], max: [FIT_MAX_VIEWPORT.width, FIT_MAX_VIEWPORT.height],
  }, FIT_WAIT_MS);
  if ('refused' in out) return out;
  return parseFitted(out.line) ?? { refused: `the browser answered ${JSON.stringify(out.line.slice(0, 120))}` };
}

/**
 * Puts back every window handoff `handoffId` fitted, and closes it to fits, within `ms` at most. True only when
 * the guest said every window is back (or gone), or when its guest predates window fitting (exit 9: it never
 * fitted one, so the end does not wait on it): a refusal (a window Chromium would not size, no session yet) is
 * asked again every RESTORE_RETRY_MS while `ms` lasts. Never throws: false (logged) when the guest did not say so in
 * time; the guest keeps trying by itself (cdp-proxy.cjs FIT_RETRY_MS), and puts them back before the handoff's own
 * end either way.
 */
export async function restoreFittedWindows(sandboxId: string, handoffId: string, ms = RESTORE_WAIT_MS): Promise<boolean> {
  if (!HANDOFF_ID.test(handoffId)) return false;
  const t0 = Date.now(), end = t0 + ms;
  let why = 'not asked', tries = 0;
  while (Date.now() < end) {
    tries++;
    const left = end - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ refused: string }>((r) => { timer = setTimeout(() => r({ refused: `no answer in ${left} ms` }), left); });
    try {
      const out = await Promise.race([ask(sandboxId, { op: 'restore', handoff: handoffId }, Math.max(0, left - 500)), late])
        .catch((e) => ({ refused: (e as Error).message }));
      if (!('refused' in out)) {
        console.log(`[browsers] ${sandboxId}: handoff ${handoffId}: ${out.line.replace(/^.*?fit [0-9a-f]+: /, '')} in ${Date.now() - t0} ms (${tries} tries)`);
        return true;
      }
      // A guest from before window fitting (exit 9) never fitted a window: nothing to put back, and no wait.
      if ('code' in out && out.code === 9) return true;
      why = out.refused;
    } finally { clearTimeout(timer); }
    if (end - Date.now() <= RESTORE_RETRY_MS) break;
    await new Promise((r) => setTimeout(r, RESTORE_RETRY_MS));
  }
  console.warn(`[browsers] ${sandboxId}: handoff ${handoffId}'s window was not put back (${Date.now() - t0} ms, ${tries} tries): ${why}`);
  return false;
}

/** Tests: the guest's command run elsewhere (a local shell against a local proxy); null: exec. */
export const _test = {
  setExec(f: FitExec | null) { exec = f ?? ((sandboxId, cmd, timeoutMs) => execInvm(sandboxId, cmd, timeoutMs)); },
};
