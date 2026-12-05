// start_url: a create that names a URL hands the browser out with its start tab already there.
//
// The create runs one more guest step once everything else is in (the proxy, the restricted
// filter, a profile's cookies, the request signer): a Node script inside the guest connects to the
// guest's own CDP proxy (image.ts BROWSER_PORT), exactly as a client of the CDP URL would, attaches
// to the start tab and sends Page.navigate. So the fingerprint, the restricted filter and the
// proxy apply to the navigation as they apply to any client's, and no client has to open a CDP
// connection of its own just to navigate before it hands out a live link.
//
// What "opened" means: Chromium answers Page.navigate once the navigation COMMITTED: the server's
// response headers arrived and the tab holds the new document (measured against Chromium 145: the
// answer came with Page.frameNavigated, 3 s before DOMContentLoaded on a slow body). The page may
// still be loading when the create answers. A navigation Chromium ends with an error (DNS, refused
// connection, TLS, a download, a 204, a policy block) or one that does not commit within
// START_URL_TIMEOUT_MS fails the create; an HTTP error page (404, 500) commits like any page.

import { execInvm } from '../invmAgent';
import { BROWSER_PORT, CHROMIUM_START_URL } from './image';

/** Longest start_url a create takes, in characters. A sign-in URL with its return address and state fits. */
export const START_URL_MAX_LENGTH = 4096;
/** How long the start tab may take to commit start_url before the create fails. */
export const START_URL_TIMEOUT_MS = 30_000;
/** The exec's own allowance past the script's budget: node's start and the answer's trip back. */
const EXEC_SLACK_MS = 5_000;

type FilterRules = { publicHttp(u: URL): boolean };
// The restricted filter's own reading of "the public web" (guest/cdp-filter.cjs), so a create is
// refused exactly where the filter would refuse the client's Page.navigate.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const filter = require('./guest/cdp-filter.cjs') as FilterRules;

/**
 * Why a create may not open this URL, or null when it may. Only http and https, at most
 * START_URL_MAX_LENGTH characters. With restricted CDP, also only the public web: not a loopback,
 * private, link-local or guest address, not a localhost name and not Chromium's DevTools port on
 * any host, the rule the restricted filter applies to every navigation a client asks for.
 */
export function startUrlProblem(url: string, cdpAccess?: 'full' | 'restricted'): string | null {
  if (url.length > START_URL_MAX_LENGTH) return `start_url is ${url.length} characters, over the ${START_URL_MAX_LENGTH} it takes`;
  let u: URL;
  try { u = new URL(url); } catch { return 'start_url is not a URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `start_url must be http or https, not ${u.protocol.replace(/:$/, '')}`;
  if (cdpAccess === 'restricted' && !filter.publicHttp(u)) {
    return 'a browser with cdp_access "restricted" opens only the public web: start_url names a loopback, private, '
      + 'link-local or local address, or Chromium\'s DevTools port';
  }
  return null;
}

// The in-guest script. argv: the URL, the budget in ms. Prints one line, {"ok":true,"ms":n} or
// {"ok":false,"error":"..."}, and exits 0 or 1. The error is Chromium's net error (net::ERR_...)
// or a CDP refusal's message; it never carries anything from the page.
export const START_URL_SCRIPT = String.raw`
const [url, budgetArg] = process.argv.slice(1);
const budget = Number(budgetArg) || 30000;
const t0 = Date.now();
const end = t0 + budget;
const done = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(o.ok ? 0 : 1); };
setTimeout(() => done({ ok: false, error: 'the start tab did not commit start_url within ' + budget + ' ms' }), budget);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The guest's CDP proxy, as any client: it holds the upgrade until Chromium answers and the
// fingerprint's session is on, and a restricted browser's filter checks every call.
function open() {
  return new Promise((resolve) => {
    let w;
    try { w = new WebSocket('ws://127.0.0.1:${BROWSER_PORT}/'); } catch { return resolve(null); }
    w.onopen = () => resolve(w);
    w.onerror = w.onclose = () => resolve(null);
  });
}

(async () => {
  let w = null;
  while (!(w = await open())) {
    if (Date.now() > end - 200) done({ ok: false, error: 'the browser\'s CDP endpoint did not answer' });
    await sleep(100);
  }
  let seq = 0;
  const pending = new Map();
  w.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    const p = m.id && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(p.method + ': ' + (m.error.message || 'refused'))); else p.resolve(m.result || {});
  };
  w.onclose = () => done({ ok: false, error: 'the CDP connection closed before start_url committed' });
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, method });
    w.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });
  // The start tab: Chromium starts on ${CHROMIUM_START_URL} (image.ts CHROMIUM_START_URL).
  // Target.getTargets lists tabs in no creation order, so it is picked by that address; any tab
  // when none is there, and a new one when the browser has none.
  const { targetInfos = [] } = await call('Target.getTargets');
  const pages = targetInfos.filter((t) => t.type === 'page');
  let targetId = (pages.find((t) => t.url === '${CHROMIUM_START_URL}') || pages[0] || {}).targetId;
  if (!targetId) targetId = (await call('Target.createTarget', { url: 'about:blank' })).targetId;
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const nav = await call('Page.navigate', { url }, sessionId);
  if (nav.errorText) done({ ok: false, error: nav.errorText });
  done({ ok: true, ms: Date.now() - t0 });
})().catch((e) => done({ ok: false, error: String(e && e.message || e) }));
`;

/** argv for execInvm: open `url` in the browser's start tab, waiting at most `budgetMs` for the commit. */
export const startUrlCmd = (url: string, budgetMs = START_URL_TIMEOUT_MS): string[] =>
  ['node', '-e', START_URL_SCRIPT, url, String(budgetMs)];

/** The script's one-line answer, or why there is none. */
export function startUrlAnswer(r: { exit_code?: number; stdout?: string; error?: string } | null | undefined): { ok: true; ms: number } | { ok: false; error: string } {
  const line = (r?.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    const a = JSON.parse(line);
    if (a?.ok === true) return { ok: true, ms: Number(a.ms) || 0 };
    if (a?.ok === false && typeof a.error === 'string') return { ok: false, error: a.error.slice(0, 300) };
  } catch { /* not the script's answer */ }
  return { ok: false, error: r?.error ? `the browser could not run the step (${r.error})` : `the step exited ${r?.exit_code ?? 'without a status'}` };
}

/** Open `url` in the browser's start tab; resolves once the navigation committed. */
export async function openStartUrl(sandboxId: string, url: string, budgetMs = START_URL_TIMEOUT_MS): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  try { return startUrlAnswer(await execInvm(sandboxId, startUrlCmd(url, budgetMs), budgetMs + EXEC_SLACK_MS)); }
  catch (e) { return { ok: false, error: `the browser could not run the step (${(e as Error).message})` }; }
}
