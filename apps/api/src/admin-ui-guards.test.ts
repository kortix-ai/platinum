// Regression guards for two admin-panel footguns that broke prod twice
// (2026-06-02). These are source-level assertions — the panels are @ts-nocheck
// htm files that tsc can't catch — so this test fails CI if either class of
// bug is reintroduced. Run: `bun test src/admin-ui-guards.test.ts`.
//
//   Class 1 — flood: useFetch(path, token, 0) → useInterval did
//     setInterval(fn, 0) with no guard → hammered the API until the browser
//     hit ERR_INSUFFICIENT_RESOURCES. The primitive must reject non-positive ms.
//   Class 2 — wrong fetch: web has no `API` const and uses cookie auth, so
//     `fetch(API + ...)` + Bearer threw "API is not defined". All admin
//     mutations must go through apiFetch/apiJSON (relative + credentials).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WEB_ADMIN = join(import.meta.dir, '../../web/app/admin/admin-app.tsx');
const webNext = readFileSync(WEB_ADMIN, 'utf8');

// Class 1: useInterval in the admin panel must guard a non-positive/non-finite ms.
test('useInterval guards against ms<=0 (no setInterval flood)', () => {
  for (const [name, src] of [['web', webNext]] as const) {
    expect(src.indexOf('const useInterval'), `${name}: useInterval not found`).toBeGreaterThan(-1);
    // `Number.isFinite(ms)` only appears in the useInterval ms-guard, so its
    // presence proves the guard exists (window-independent).
    expect(src.includes('Number.isFinite(ms)'), `${name}: useInterval must guard ms (Number.isFinite(ms) && ms>0) or it floods`).toBe(true);
  }
});

// Class 2: the live web panel must never use the non-existent `API` const
// or Bearer headers — all calls go through apiFetch (relative + cookie auth).
test('web admin uses no `fetch(API + ...)` and no Bearer auth', () => {
  expect(/fetch\(\s*API\s*\+/.test(webNext), 'web: `fetch(API + ...)` — API is not defined here; use apiFetch').toBe(false);
  expect(/['"]Bearer ['"]\s*\+/.test(webNext), "web: Bearer auth — this panel uses cookie auth via apiFetch").toBe(false);
});

// Class 3 (the 2026-06-02 flood→IP-block→stuck incident): apiFetch must keep
// its two chokepoint defenses — in-flight GET dedup + a circuit breaker that
// backs off on 429/403/503 — so no bug can flood the backend and a rate-limited
// client self-heals instead of hammering.
test('web apiFetch keeps flood guards (dedup + circuit breaker)', () => {
  expect(webNext.includes('_apiInflight'), 'apiFetch must dedup in-flight GETs (_apiInflight) to cap floods').toBe(true);
  expect(webNext.includes('_apiBackoffUntil'), 'apiFetch must have a circuit breaker (_apiBackoffUntil) that backs off on 429/403/503').toBe(true);
});

// Class 4 (caught in review, 2026-08-09): a clamped window must never be
// labelled with the window that was REQUESTED. /admin/profitability.json caps
// its window server-side (four aggregations over the raw billing_events table),
// so a UI offering "30d" and printing "30d" would present seven days of revenue
// as thirty — a confidently wrong number, which is the one thing a finance panel
// must not produce. The label has to come from the server's echoed window_hours.
test('profitability labels the window the server SERVED, not the one requested', () => {
  expect(webNext.includes('data?.window_hours'),
    'winLabel must derive from the served window (data.window_hours), not the requested hours').toBe(true);
  expect(/winLabel\s*=\s*hours\s*===/.test(webNext),
    'winLabel must not be computed from the requested `hours` — it is clamped server-side').toBe(false);
});

test('profitability offers no window the server will clamp', () => {
  // Any option past the server's cap is a silent lie. The cap is read from the
  // handler itself (30 days since the hourly rollup, adminRollups.ts; 7 before).
  const admin = readFileSync(join(import.meta.dir, 'api', 'admin.ts'), 'utf8');
  const handler = admin.slice(admin.indexOf(".get('/profitability.json'"));
  const m = handler.match(/Math\.min\(24 \* (\d+), parseInt\(c\.req\.query\('hours'\)/);
  expect(m, 'profitability window cap not found in the handler').toBeTruthy();
  const cap = 24 * Number(m![1]);
  const view = webNext.slice(webNext.indexOf('const ProfitabilityView'));
  const seg = view.match(/seg\(\[(\[\d+, '[^']*'\](?:,\s*)?)+\], hours, setHours\)/);
  expect(seg, 'profitability window selector not found').toBeTruthy();
  const offered = [...(seg?.[0] ?? '').matchAll(/\[(\d+),/g)].map((m) => Number(m[1]));
  expect(offered.length, 'expected at least two window options').toBeGreaterThan(1);
  for (const h of offered) {
    expect(h, `window option ${h}h exceeds the server cap of ${cap}h and would be clamped`).toBeLessThanOrEqual(cap);
  }
});

// Class 5: the pager's next button must follow has_more (an over-fetch on the
// server), never the total. A capped total cannot answer "is there another
// page", and deriving it from one made the button live forever.
test('pager treats a missing/capped total as unknown rather than as zero pages', () => {
  expect(webNext.includes('const known = total !== null'),
    'Pager must handle a null total (filtered requests compute none)').toBe(true);
  expect(/pages\s*=\s*known && totalExact/.test(webNext),
    'Pager must only claim a page count when the total is known AND exact').toBe(true);
});

// Class 6 (deploy-safety, 2026-08-09): the admin panel ships on a different
// pipeline from the API, so a tab held open across a control-plane roll runs the
// OLD bundle against the NEW API. Two invariants keep that survivable.
//
// (a) The server must never put `null` in `total`. The deployed bundle renders
//     `total.toLocaleString()` guarded only by `total === 0`, and apps/web has
//     NO error boundary — no error.tsx, no global-error.tsx, no
//     componentDidCatch — so one null throws during render and Next's root
//     handler replaces the whole document. Typing one character into the audit
//     search box would white-screen the panel.
test('boundedCount never returns a null total (old admin bundles throw on it)', () => {
  const api = readFileSync(join(import.meta.dir, 'api/admin.ts'), 'utf8');
  const fn = api.slice(api.indexOf('export async function boundedCount'));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  expect(body.length, 'boundedCount not found').toBeGreaterThan(0);
  expect(/total:\s*null/.test(body),
    'boundedCount must not return total:null — an admin bundle from before this change ' +
    'renders total.toLocaleString() and apps/web has no error boundary').toBe(false);
  expect(body.includes('atLeast'),
    'boundedCount must fall back to an `atLeast` floor instead of null').toBe(true);
});

// (b) Every Pager call site must pass `rows`, or an empty list reads
//     "1–50 of 0" instead of "no rows". The component defends against this too,
//     but the prop is what makes the range end honest on a short final page.
test('every Pager call site passes rows', () => {
  const sites = [...webNext.matchAll(/<\$\{Pager\}[\s\S]{0,400}?\/>/g)].map((m) => m[0]);
  expect(sites.length, 'expected several Pager call sites').toBeGreaterThan(3);
  const missing = sites.filter((s) => !/\brows=/.test(s));
  expect(missing.length,
    `${missing.length} Pager call site(s) omit rows= — an empty list will render "1-50 of 0" ` +
    `instead of "no rows". First: ${missing[0]?.slice(0, 90)}`).toBe(0);
});

test('expensive substring searches never poll automatically', () => {
  expect(webNext.includes("{ limit, offset, q: dq }, dq ? 0 : 30000"),
    'audit substring searches must load once instead of rescanning on a timer').toBe(true);
  expect(webNext.includes('dq ? 0 : 5000'),
    'filtered command searches must load once instead of rescanning on a timer').toBe(true);
});

test('pager renders a zero-row page as empty at every offset', () => {
  expect(webNext.includes('const empty = onPage === 0 ||'),
    'a stale nonzero offset with zero rows must not render an inverted range').toBe(true);
});

// The measured RAM gate's read surface. When placement is refused on memory the
// admin panel is where an operator looks, and two things there are easy to get
// wrong in ways nothing else catches:
//
//   - a missing metric rendered as 0%. Every host reports nothing until its
//     agent rolls, and "0% used" reads as an idle host — the exact misreading
//     the MemAvailable-based metric was chosen to avoid.
//   - a hardcoded 90 for the refuse line. overcommit.host_ram_refuse_pct is
//     live-tunable, so a literal here goes wrong the first time it is retuned
//     and the bar stops meaning "the scheduler is refusing this host".
test('admin surfaces measured host memory against the LIVE refuse threshold', () => {
  expect(webNext.includes('h.memUsedPct'), 'the capacity host bars must read memUsedPct').toBe(true);
  expect(webNext.includes('h.metadata?.mem_used_pct'), 'the host card must read mem_used_pct').toBe(true);
  // NULL renders as n/a, never as a 0% bar.
  expect(/const realMem = typeof h\.memUsedPct === 'number' \? h\.memUsedPct : null/.test(webNext),
    'an unreported memUsedPct must become null, not 0').toBe(true);
  // The threshold comes from the server (cluster.mem_refuse_pct), not a literal.
  expect(webNext.includes('memRefusePct=${cc.mem_refuse_pct}'),
    'the refuse threshold must be plumbed from capacity.json, not hardcoded').toBe(true);
  expect(webNext.includes('const memGate = h.memRefusePct ?? memRefusePct'),
    'the host-specific regional threshold must take precedence over the cluster fallback').toBe(true);
  expect(/realMem >= memGate/.test(webNext),
    'the "refused" state must compare against the resolved live regional threshold').toBe(true);
});

// The templates tab (2026-11-09): it polled topology.json every 3 s, 260 kB
// gzipped each time, and answered each template's per-host presence by scanning
// every host's presence list three times per render (~40M comparisons with 1,413
// templates × 7 hosts × up to 1,286 entries).
test('the templates tab polls topology.json no faster than its 30 s server cache', () => {
  const m = webNext.match(/useFetch\('\/internal\/admin\/topology\.json', token, (\d+)\)/);
  expect(m, 'TopologyView must fetch topology.json through useFetch').not.toBeNull();
  expect(Number(m![1])).toBeGreaterThanOrEqual(30000);
});

test('template presence comes from a per-response index, not a scan per template and host', () => {
  const fn = webNext.slice(webNext.indexOf('const templatePresenceByHost'), webNext.indexOf('const ageStr2'));
  expect(fn).toContain('presenceIndex(hosts)');
  expect(fn).not.toContain('.some(');
  expect(webNext).toContain('const _presenceIndexes = new WeakMap();');
});
