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
  // The server caps at 24*7 = 168h. Any larger option is a silent lie.
  const seg = webNext.match(/seg\(\[(\[\d+, '[^']*'\](?:,\s*)?)+\], hours, setHours\)/);
  expect(seg, 'profitability window selector not found').toBeTruthy();
  const offered = [...(seg?.[0] ?? '').matchAll(/\[(\d+),/g)].map((m) => Number(m[1]));
  expect(offered.length, 'expected at least two window options').toBeGreaterThan(1);
  for (const h of offered) {
    expect(h, `window option ${h}h exceeds the server cap of 168h and would be clamped`).toBeLessThanOrEqual(168);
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
