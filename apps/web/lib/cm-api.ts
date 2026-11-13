// Where platinum.dev/cm/<id> gets its card: the API first (cards an admin made in
// /_admin → card links, GET /v1/public/card-links/:id), the printed table second
// (lib/cm-links.ts CM_LINKS). A printed card never 404s: when the API has no row
// for it, answers an error, or cannot be reached in time, the page uses the
// printed text. An id the API does not know and nobody printed is the 404.
//
// Server-side only, signed out, never cached (no-store): a card made or disabled
// in the admin panel shows on the next open.

import { CM_ID_RE, cmLink, type CmLink } from './cm-links';

export const API_ORIGIN = process.env.NEXT_PUBLIC_API_ORIGIN ?? 'https://api.platinum.dev';
const READ_TIMEOUT_MS = 2500;

export type CardSource = 'api' | 'printed';
export type ResolvedCard = { link: CmLink; source: CardSource };

type Opts = { origin?: string; fetch?: typeof fetch; timeoutMs?: number };

function isCard(v: unknown): v is CmLink {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.label === 'string' && o.label !== '' && typeof o.offer === 'string' && o.offer !== ''
    && typeof o.subject === 'string' && typeof o.body === 'string';
}

/** The API's card: the link, `null` when the API says there is none (404), `undefined` when it could not answer. */
export async function fetchCardLink(id: string, opts: Opts = {}): Promise<CmLink | null | undefined> {
  if (!CM_ID_RE.test(id)) return null;
  const f = opts.fetch ?? fetch;
  try {
    const r = await f(`${opts.origin ?? API_ORIGIN}/v1/public/card-links/${id}`, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? READ_TIMEOUT_MS),
    });
    if (r.status === 404) return null;
    if (!r.ok) return undefined;
    const j: unknown = await r.json();
    if (!isCard(j)) return undefined;
    return { label: j.label, offer: j.offer, subject: j.subject, body: j.body };
  } catch {
    return undefined;   // unreachable or slow: the printed table answers
  }
}

export async function resolveCmLink(id: string, opts: Opts = {}): Promise<ResolvedCard | null> {
  if (!CM_ID_RE.test(id)) return null;
  const api = await fetchCardLink(id, opts);
  const printed = cmLink(id);
  // The API row has no headline: a printed card keeps the headline its front carries (lib/cm-links.ts).
  if (api) return { link: printed?.headline ? { ...api, headline: printed.headline } : api, source: 'api' };
  return printed ? { link: printed, source: 'printed' } : null;
}
