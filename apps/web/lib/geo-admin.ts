// Admin → GEO: types and pure helpers for GET /internal/admin/geo.json (apps/api/src/adminGeo.ts).
// The view is app/admin/admin-geo.tsx.
//
// Each week is the document the platinum-geo agent's `pgeo weekly --push` sends (Company repo platinum-geo/bin/pgeo):
// the 26-question panel's answers by engine, Google Search Console for www.platinum.dev, the experiment pages, spend.
// The week in progress is pushed daily with complete=false; the finished week once more on Monday. So the tiles
// compare the newest COMPLETE week with the one before, and the running week shows apart as "this week so far".

import { pct, usd } from './growth-admin';

export { pct, usd };

export const GEO_PATH = '/internal/admin/geo.json';

/** The engines the panel asks, in the order the tables list them; any other id is listed after, by its id. */
export const GEO_ENGINES = ['chatgpt-ui', 'google-aio', 'anthropic', 'perplexity'] as const;
export const ENGINE_LABEL: Record<string, string> = {
  'chatgpt-ui': 'ChatGPT (chatgpt.com)',
  'google-aio': 'Google AI Overview',
  anthropic: 'Claude (web search)',
  perplexity: 'Perplexity',
};
export const engineLabel = (id: string) => ENGINE_LABEL[id] ?? id;

export interface GeoEngine { answers: number; named: number; cited: number; named_rate?: number | null }

export interface GeoWeek {
  week: string;
  from: string;
  to: string;
  complete: boolean;
  panel_size: number;
  ai: {
    engines: Record<string, GeoEngine>;
    named_questions: string[];
    rivals: [string, number][];
    answers: number;
    named: number;
  };
  search: {
    impressions: number;
    clicks: number;
    nonbrand_impressions: number;
    nonbrand_clicks: number;
    queries: Record<string, number>;
    clusters: Record<string, { impressions: number; clicks: number; position: number | null }>;
  };
  pages: {
    live: number;
    indexed: number;
    not_indexed: { slug: string; state: string; days_live: number }[];
    shipped: { slug: string; lever: string | null; status: string | null; pr: string | null }[];
    went_live: string[];
    judged: { slug: string; verdict: string | null }[];
  };
  spend_usd: number;
  needs_person: string[];
  month_usd?: number | null;
  cap_usd?: number | null;
  updated_at?: string;
  source?: string;
}

export interface GeoReport { weeks: GeoWeek[]; updated_at: string | null }

export function isGeoReport(v: unknown): v is GeoReport {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return Array.isArray(r.weeks) && (r.updated_at === null || typeof r.updated_at === 'string')
    && r.weeks.every((w) => !!w && typeof w === 'object' && typeof (w as GeoWeek).week === 'string'
      && !!(w as GeoWeek).ai && !!(w as GeoWeek).search && !!(w as GeoWeek).pages);
}

/**
 * The weeks the panel compares. `current` is the newest complete week and `previous` the complete week before it;
 * `running` is the week in progress when the newest row is not complete. Before the first week completes, current is
 * null and only the running week shows.
 */
export function pickWeeks(weeks: GeoWeek[]): { current: GeoWeek | null; previous: GeoWeek | null; running: GeoWeek | null } {
  const sorted = [...weeks].sort((a, b) => a.from.localeCompare(b.from));
  const newest = sorted[sorted.length - 1];
  const running = newest && !newest.complete ? newest : null;
  const complete = sorted.filter((w) => w.complete);
  return { current: complete[complete.length - 1] ?? null, previous: complete[complete.length - 2] ?? null, running };
}

/** cur - prev, or null when either side is missing. */
export function delta(cur: number | null | undefined, prev: number | null | undefined): number | null {
  return typeof cur === 'number' && typeof prev === 'number' ? cur - prev : null;
}

/** "+3", "−2", "=" or "" (nothing to compare with). */
export function deltaLabel(d: number | null, money = false): string {
  if (d === null) return '';
  if (d === 0) return '=';
  const v = money ? usd(Math.abs(d)) : String(Math.abs(Math.round(d * 10) / 10));
  return `${d > 0 ? '+' : '−'}${v}`;
}

export interface GeoKpi { id: string; label: string; value: string; delta: number | null; money?: boolean; sub: string; title?: string }

/** The five tiles, current week against the previous one. */
export function kpis(cur: GeoWeek, prev: GeoWeek | null): GeoKpi[] {
  const q = cur.ai.named_questions.length;
  return [
    {
      id: 'questions', label: 'questions where an AI named Platinum', value: `${q} / ${cur.panel_size}`,
      delta: delta(q, prev?.ai.named_questions.length), sub: `${cur.ai.named} of ${cur.ai.answers} answers named it`,
      title: 'panel questions (none names Platinum) with Platinum named in at least one answer, any engine',
    },
    {
      id: 'impressions', label: 'Google impressions, non-brand', value: String(cur.search.nonbrand_impressions),
      delta: delta(cur.search.nonbrand_impressions, prev?.search.nonbrand_impressions), sub: `all searches ${cur.search.impressions}`,
      title: 'Search Console impressions on www.platinum.dev for queries without "platinum"',
    },
    {
      id: 'clicks', label: 'Google clicks, non-brand', value: String(cur.search.nonbrand_clicks),
      delta: delta(cur.search.nonbrand_clicks, prev?.search.nonbrand_clicks), sub: `all searches ${cur.search.clicks}`,
    },
    {
      id: 'indexed', label: 'pages indexed by Google', value: `${cur.pages.indexed} / ${cur.pages.live}`,
      delta: delta(cur.pages.indexed, prev?.pages.indexed), sub: `${cur.pages.went_live.length} went live this week`,
      title: "the agent's live experiment pages Google's URL Inspection reports as indexed, as of the week's end",
    },
    {
      id: 'spend', label: 'agent spend', value: usd(cur.spend_usd), delta: delta(cur.spend_usd, prev?.spend_usd), money: true,
      sub: typeof cur.month_usd === 'number' && typeof cur.cap_usd === 'number' ? `month ${usd(cur.month_usd)} of ${usd(cur.cap_usd)} cap` : 'this week',
    },
  ];
}

/** Questions Platinum was named for this week and not the week before (won), and the reverse (lost). */
export function wonLost(cur: GeoWeek, prev: GeoWeek | null): { won: string[]; lost: string[] } {
  const now = new Set(cur.ai.named_questions);
  const before = new Set(prev?.ai.named_questions ?? []);
  return { won: [...now].filter((q) => !before.has(q)).sort(), lost: [...before].filter((q) => !now.has(q)).sort() };
}

/** Engine ids in table order: the known four first, then any other id alphabetically. */
export function engineOrder(ids: Iterable<string>): string[] {
  const all = new Set(ids);
  const known = GEO_ENGINES.filter((e) => all.has(e)) as string[];
  return [...known, ...[...all].filter((e) => !known.includes(e)).sort()];
}

export interface GeoEngineRow { id: string; label: string; answers: number; named: number; cited: number; prev: GeoEngine | null }

export function engineRows(cur: GeoWeek, prev: GeoWeek | null): GeoEngineRow[] {
  return engineOrder([...Object.keys(cur.ai.engines), ...Object.keys(prev?.ai.engines ?? {})]).map((id) => {
    const e = cur.ai.engines[id] ?? { answers: 0, named: 0, cited: 0 };
    return { id, label: engineLabel(id), answers: e.answers, named: e.named, cited: e.cited, prev: prev?.ai.engines[id] ?? null };
  });
}

/** Non-brand queries this week that the week before did not have, by impressions. */
export function newQueries(cur: GeoWeek, prev: GeoWeek | null, top = 8): [string, number][] {
  const before = prev?.search.queries ?? {};
  return Object.entries(cur.search.queries).filter(([q]) => !(q in before)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top);
}

export interface GeoTrendRow {
  week: string;
  label: string;
  partial: boolean;
  questions_named: number;
  nonbrand_impressions: number;
  nonbrand_clicks: number;
  clicks: number;
  indexed: number;
  live: number;
  /** Named rate per engine in percent (one decimal), null when that engine gave no answers that week. */
  [engine: string]: string | number | boolean | null;
}

/** One row per week, oldest first, the week in progress flagged partial. Named rates in percent. */
export function trendRows(weeks: GeoWeek[]): GeoTrendRow[] {
  return [...weeks].sort((a, b) => a.from.localeCompare(b.from)).map((w) => {
    const row: GeoTrendRow = {
      week: w.week, label: (w.week.split('-')[1] ?? w.week) + (w.complete ? '' : '*'), partial: !w.complete,
      questions_named: w.ai.named_questions.length, nonbrand_impressions: w.search.nonbrand_impressions,
      nonbrand_clicks: w.search.nonbrand_clicks, clicks: w.search.clicks, indexed: w.pages.indexed, live: w.pages.live,
    };
    for (const [id, e] of Object.entries(w.ai.engines)) row[id] = e.answers > 0 ? Math.round((1000 * e.named) / e.answers) / 10 : null;
    return row;
  });
}

/** Every engine that answered in any week, in table order: the trend chart's lines. */
export function trendEngines(weeks: GeoWeek[]): string[] {
  return engineOrder(weeks.flatMap((w) => Object.entries(w.ai.engines).filter(([, e]) => e.answers > 0).map(([id]) => id)));
}

/** "Nov 16 – Nov 22" for a week's from/to days, read in UTC. */
export function weekRange(w: Pick<GeoWeek, 'from' | 'to'>): string {
  const f = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${f(w.from)} – ${f(w.to)}`;
}
