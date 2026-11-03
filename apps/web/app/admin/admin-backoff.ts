// Which responses make the WHOLE admin panel stop sending for a while.
//
// The panel's single fetch chokepoint (admin-app.tsx apiFetch) has a circuit
// breaker for the 2026-06-02 stale-tab flood: when the server or the edge says
// back off, every call pauses instead of sustaining a block. It used to trip on
// any 429, 403 or 503, so ONE slow endpoint answering 503 (prod 2026-11-03:
// top-orgs.json at the 30 s statement timeout, capacity.json at 35 s) or one
// forbidden read turned every other panel call into "panel backing off" for
// 20 s, the error banners included.
//
// A back-off is a rate limit: our API's 429, or the edge refusing the client
// (a Vercel firewall 403/503 is an HTML page, not our JSON). An application
// error from the API is JSON and belongs to the one request that got it.

export const PANEL_BACKOFF_MS = 20_000;

export function tripsPanelBackoff(status: number, contentType: string | null | undefined): boolean {
  if (status === 429) return true;
  if (status === 403 || status === 503) return !(contentType ?? '').toLowerCase().includes('application/json');
  return false;
}
