import type { GeoWeek } from '../adminGeo';

/** A week shaped like the agent's real 2026-W47 push (pgeo weekly), trimmed. */
export function geoWeekFixture(week = '2026-W47', from = '2026-11-16', over: Partial<GeoWeek> = {}): GeoWeek {
  const to = new Date(new Date(`${from}T00:00:00Z`).getTime() + 6 * 86_400_000).toISOString().slice(0, 10);
  return {
    week, from, to, complete: true, panel_size: 26,
    ai: {
      engines: {
        'chatgpt-ui': { answers: 278, named: 3, cited: 1, named_rate: 0.011 },
        anthropic: { answers: 231, named: 8, cited: 0, named_rate: 0.035 },
      },
      named_questions: ['Which sandbox providers use microVMs instead of containers for AI agents?'],
      rivals: [['Firecracker', 713], ['E2B', 708]],
      answers: 509, named: 11,
    },
    search: {
      impressions: 26, clicks: 2, nonbrand_impressions: 10, nonbrand_clicks: 0,
      queries: { 'cloud hypervisor vs firecracker': 6 },
      clusters: { 'isolation-tech': { impressions: 9, clicks: 0, position: 5.1 } },
    },
    pages: {
      live: 18, indexed: 4,
      not_indexed: [{ slug: 'e2b-alternative', state: 'URL is unknown to Google', days_live: 5 }],
      shipped: [{ slug: 'nvidia-openshell-alternatives', lever: 'blog-post', status: 'live', pr: 'https://github.com/kortix-ai/platinum/pull/3651' }],
      went_live: ['nvidia-openshell-alternatives'],
      judged: [],
    },
    spend_usd: 32.96,
    needs_person: ['Google AI Overview: 91 answers failed this week'],
    month_usd: 60.96, cap_usd: 150,
    ...over,
  };
}
