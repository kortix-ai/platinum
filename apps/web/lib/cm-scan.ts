// The scan ping for platinum.dev/cm/<id>: when a person opens their card's link, the owner gets one line in Slack,
// e.g. "n8n card scanned · 14:02 UTC · iPhone · Berlin, DE". Server-side, so an ad blocker cannot drop it (the
// Vercel Analytics event in cm-client.tsx can be dropped). Sent after the response (next/server after()), so the
// page never waits for Slack. Stores nothing: no IP, no cookie; the city is Vercel's coarse geo header.
//
// Off unless CM_SCAN_WEBHOOK_URL (a Slack incoming webhook) is set for the deployment.

const BOT = /bot|crawl|spider|slurp|preview|slack|twitter|facebookexternalhit|linkedin|whatsapp|telegram|discord|skype|embedly|quora|pinterest|vkshare|curl|wget|python|httpclient|go-http|java\/|okhttp|axios|node-fetch|headless|lighthouse|pagespeed|vercel|uptime|monitor|scanner/i;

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
