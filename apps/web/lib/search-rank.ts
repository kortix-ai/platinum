// Docs search ranking (the ⌘K box, app/api/search/route.ts). Fumadocs' Orama index groups hits by page and orders
// the pages by their best-scoring row, and BM25 favours short rows over the page's title. On 2026-11-16 prod ranked
// the page named for the query below other pages: "snapshot" put Snapshots & persistence 10th, under the TypeScript
// SDK's one-line `restore({ snapshotId? })` row; "billing" put CLI and Audit log above Billing; "webhook" put Billing
// above Webhooks; "api key" put Audit log above API keys & auth. A guide whose title holds every query word now
// leads. Every other result keeps the index's order, and each row stays under its page.

export type SearchItem = {
  id: string;
  type: 'page' | 'heading' | 'text';
  content: string;
  url: string;
  breadcrumbs?: string[];
};

const words = (s: string) =>
  s.toLowerCase().replace(/<\/?mark>/g, '').split(/[^a-z0-9]+/).filter(Boolean);

/** A query word matches a title word it begins ("key" → "keys"); a plural also matches its singular. */
function matches(term: string, title: string[]) {
  const forms = [term, term.replace(/s$/, ''), term.replace(/es$/, '')].filter((f) => f.length >= 2);
  return title.some((w) => forms.some((f) => w.startsWith(f)));
}

/** Share of the title the query covers: "Billing" (1/1) leads "Billing alerts" (1/2). */
function cover(terms: string[], title: string[]) {
  return title.filter((w) => terms.some((t) => matches(t, [w]))).length / title.length;
}

export function rankSearch(query: string, items: SearchItem[]): SearchItem[] {
  const terms = words(query).filter((t) => t.length >= 2);
  if (terms.length === 0) return items;
  const groups: SearchItem[][] = [];
  for (const item of items) {
    if (item.type === 'page' || groups.length === 0) groups.push([item]);
    else groups[groups.length - 1].push(item);
  }
  // Guides only: an API reference title is its route ("GET /v1/webhooks"), so it would match nearly every query.
  const lead = groups
    .map((g) => ({ g, title: words(g[0].content) }))
    .filter(({ g, title }) =>
      g[0].type === 'page' && !g[0].url.startsWith('/docs/api/') && title.length > 0
      && terms.every((t) => matches(t, title)))
    .map(({ g, title }) => ({ g, c: cover(terms, title) }))
    .sort((a, b) => b.c - a.c);   // stable: equal cover keeps the index's order
  const led = new Set(lead.map(({ g }) => g));
  return [...lead.map(({ g }) => g), ...groups.filter((g) => !led.has(g))].flat();
}

/** Wraps the Fumadocs search GET so its JSON comes back ranked; everything else passes through. */
export function rankedSearchGET(base: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    const res = await base(request);
    const query = new URL(request.url).searchParams.get('query');
    if (!res.ok || !query) return res;
    return Response.json(rankSearch(query, (await res.json()) as SearchItem[]));
  };
}
