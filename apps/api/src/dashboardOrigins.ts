// Dashboard CORS allowlist, in its own module so BOTH the Hono CORS middleware
// and the pre-auth gate (which answers before Hono ever runs) can read the same
// list. A 429 returned without these headers is an opaque "failed to fetch" in
// the browser, i.e. the dashboard looks dead during exactly the incident the
// gate exists to survive.
//
// EXPLICIT allowlist via PT_DASHBOARD_ORIGINS — never trust the cookie domain
// alone, because *.sbx.<your-domain> is a sandbox preview URL serving untrusted
// user code. Origins are matched verbatim (scheme + host + optional :port).
// Read LAZILY on first use, not at module load.
//
// Capturing at import time makes the allowlist depend on whether the
// environment was populated before this module happened to be imported. When it
// is not, the list is permanently empty and every 429 loses its CORS headers —
// which the browser reports as an opaque "failed to fetch", i.e. the dashboard
// looks dead during exactly the incident this gate exists to survive. Memoized,
// so the hot path stays an array lookup.
let originsMemo: string[] | null = null;
function origins(): string[] {
  if (originsMemo === null) {
    originsMemo = (process.env.PT_DASHBOARD_ORIGINS ?? '')
      .split(',').map((s) => s.trim()).filter(Boolean);
  }
  return originsMemo;
}

/** Test-only: forget the memo so a suite can set PT_DASHBOARD_ORIGINS and re-read it. */
export function __resetDashboardOriginsForTests(): void { originsMemo = null; }

/**
 * The configured allowlist. A getter rather than a const so callers cannot
 * capture an empty array before the environment is loaded.
 */
export function dashboardOrigins(): string[] { return origins(); }

export function isDashboardOrigin(origin: string): boolean {
  const list = origins();
  if (!list.length) return false;
  return list.includes(origin);
}
