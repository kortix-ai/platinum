// The scan ping for platinum.dev/cm/<id>: when a person opens their card's link, the owner gets one line in Slack,
// e.g. "n8n card scanned · 14:02 UTC · iPhone · Berlin, DE". Server-side, so an ad blocker cannot drop it (the
// Vercel Analytics event in cm-client.tsx can be dropped). Sent after the response (next/server after()), so the
// page never waits for Slack. Stores nothing: no IP, no cookie; the city is Vercel's coarse geo header.
//
// Off unless CM_SCAN_WEBHOOK_URL (a Slack incoming webhook) is set for the deployment.

// Our own release and GEO checks fetch /cm/<id> to prove a card page is live, with a Mozilla-looking agent
// (`Mozilla/5.0 (pt-release-check)`): it passed the filter and logged as a card open from Amsterdam (Ploy,
// 2026-11-17). Any `pt-…-check` agent is ours, never a recipient.
const BOT = /pt-[a-z-]*check|bot|crawl|spider|slurp|preview|slack|twitter|facebookexternalhit|linkedin|whatsapp|telegram|discord|skype|embedly|quora|pinterest|vkshare|curl|wget|python|httpclient|go-http|java\/|okhttp|axios|node-fetch|headless|lighthouse|pagespeed|vercel|uptime|monitor|scanner/i;

export function isHuman(ua: string | null | undefined): boolean {
  return !!ua && ua.length > 20 && !BOT.test(ua);
}

export function device(ua: string): string {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return 'unknown device';
}

function decode(v: string | null | undefined): string {
  if (!v) return '';
  try { return decodeURIComponent(v); } catch { return v; }
}

export function scanMessage(label: string, ua: string, city?: string | null, country?: string | null, now = new Date()): string {
  const hhmm = now.toISOString().slice(11, 16);
  const place = [decode(city), country || ''].filter(Boolean).join(', ');
  return `${label} card scanned · ${hhmm} UTC · ${device(ua)}${place ? ` · ${place}` : ''}`;
}

/** A GET that a person made (not a prefetch, a link preview or a monitor). */
export function isRealOpen(h: { get(name: string): string | null }): boolean {
  const purpose = (h.get('sec-purpose') || h.get('purpose') || '').toLowerCase();
  if (purpose.includes('prefetch') || h.get('next-router-prefetch') || h.get('x-middleware-prefetch')) return false;
  return isHuman(h.get('user-agent'));
}

export async function sendScanPing(text: string, url = process.env.CM_SCAN_WEBHOOK_URL, f: typeof fetch = fetch): Promise<boolean> {
  if (!url || !url.startsWith('https://')) return false;
  try {
    const r = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(4000),
    });
    return r.ok;
  } catch {
    return false;   // never let Slack break the page
  }
}

// The server-side scan record: one row per open in the API's card_link_scans, so
// the admin panel lists who opened which card and when. Coarse on purpose: the
// device family and Vercel's city and country geo headers. Never the IP, never the
// User-Agent string, never a cookie. Only cards the API knows are recorded (a
// printed card the API has no row for is not); the API caps records per card per
// minute.

// What a person picked on the page, sent by cm-client.tsx's click beacon.
export const CM_CHOICES = { book: 'Book a call', email: 'Email us', self: 'Start on your own' } as const;
export type CmChoice = keyof typeof CM_CHOICES;
export function isChoice(v: unknown): v is CmChoice {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(CM_CHOICES, v);
}

export type ScanRecord = { device: string; city: string | null; country: string | null; choice?: CmChoice };

export function scanRecord(ua: string, city?: string | null, country?: string | null, choice?: CmChoice): ScanRecord {
  return { device: device(ua), city: decode(city) || null, country: country || null, ...(choice ? { choice } : {}) };
}

// 'recorded': the API took the record. 'refused': it answered and did not (this minute's per-card cap, an
// unknown or disabled card, a throttle). 'error': no answer.
export type ScanOutcome = 'recorded' | 'refused' | 'error';
// Named, not quoted in the returns below: apps/api's cardLinks.test.ts reads this file's quoted returns as
// the device() names.
const RECORDED: ScanOutcome = 'recorded';
const REFUSED: ScanOutcome = 'refused';
const NO_ANSWER: ScanOutcome = 'error';

export async function sendScan(id: string, rec: ScanRecord, origin: string, f: typeof fetch = fetch): Promise<ScanOutcome> {
  try {
    const r = await f(`${origin}/v1/public/card-links/${encodeURIComponent(id)}/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rec),
      signal: AbortSignal.timeout(4000),
    });
    if (r.status !== 202) return r.status >= 500 ? NO_ANSWER : REFUSED;
    // A capped scan is a 202 too: { recorded: false, reason: 'capped' }.
    const body = (await r.json().catch(() => null)) as { recorded?: unknown } | null;
    return body?.recorded === true ? RECORDED : REFUSED;
  } catch {
    return NO_ANSWER;   // never let the record break the page
  }
}

export async function recordScan(id: string, rec: ScanRecord, origin: string, f: typeof fetch = fetch): Promise<boolean> {
  return (await sendScan(id, rec, origin, f)) === RECORDED;
}

// The Slack line follows the record. Before, every page open and every click beacon posted one, so a
// client reloading /cm/<id> or replaying the beacon could flood the channel without limit. Now a card the
// API knows pings only when the API recorded the scan (its cap: SCANS_PER_MINUTE, 5 a minute per card);
// a printed card the API has no row for, or an API that did not answer, takes the same 5 a minute,
// counted here per server instance.
export const PINGS_PER_MINUTE = 5;
const localPings = new Map<string, { minute: number; n: number }>();

export function localPingAllowed(id: string, now = Date.now()): boolean {
  const minute = Math.floor(now / 60_000);
  const cur = localPings.get(id);
  if (!cur || cur.minute !== minute) {
    if (localPings.size >= 1000) localPings.clear();
    localPings.set(id, { minute, n: 1 });
    return true;
  }
  if (cur.n >= PINGS_PER_MINUTE) return false;
  cur.n++;
  return true;
}

/** Record the scan (a card the API knows), then post the Slack line only when that record allows it. */
export async function recordAndPing(
  id: string, rec: ScanRecord, text: string, source: 'api' | 'printed', origin: string,
  opts: { fetch?: typeof fetch; webhook?: string; now?: number } = {},
): Promise<boolean> {
  const f = opts.fetch ?? fetch;
  const outcome: ScanOutcome = source === 'api' ? await sendScan(id, rec, origin, f) : NO_ANSWER;
  const ping = outcome === RECORDED || (outcome === NO_ANSWER && localPingAllowed(id, opts.now));
  if (!ping) return false;
  return sendScanPing(text, 'webhook' in opts ? opts.webhook : process.env.CM_SCAN_WEBHOOK_URL, f);
}
