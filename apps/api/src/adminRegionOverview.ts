import { mergeRows, type RegionReply } from './regionFanout';

type Row = Record<string, any>;
export type RegionalOverview = {
  hosts: Row[];
  sandboxes: Row[];
  templates: Row[];
  commands: Row[];
  stats: Record<string, number>;
  sourceVersion: string;
  hostSourceVersions: string[];
  now: string;
};

// A malformed successful response is an unavailable region, never an empty one.
export function pickRegionalOverview(body: any): RegionalOverview[] {
  if (!body || !['hosts', 'sandboxes', 'templates', 'commands'].every(k =>
    Array.isArray(body[k]) && body[k].every((r: any) => r && typeof r.id === 'string'))
    || !body.stats || typeof body.stats !== 'object' || Array.isArray(body.stats)
    || !Object.values(body.stats).every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) {
    throw new Error('invalid regional overview');
  }
  return [body];
}

/** Regional tables are merged; the global template catalogue stays local.
 * Keep list limits, stable host ordering and full (including warm-pool) totals.
 */
export function mergeRegionalOverview(local: RegionalOverview, replies: RegionReply[]) {
  const successful = replies.filter(r => r.ok);
  const rows = (key: 'hosts' | 'sandboxes' | 'commands', limit?: number) => mergeRows(
    local[key], successful.map(r => ({ ...r, rows: (r.rows[0] as RegionalOverview)[key] })),
    { sortKey: 'createdAt', limit },
  ).rows;
  const stats = { ...local.stats };
  for (const r of successful) {
    for (const [state, n] of Object.entries((r.rows[0] as RegionalOverview).stats)) {
      stats[state] = (stats[state] ?? 0) + n;
    }
  }
  return {
    ...local,
    hosts: rows('hosts').sort((a, b) => {
      for (const key of ['region', 'zone', 'id']) {
        const cmp = String(a[key] ?? '').localeCompare(String(b[key] ?? ''));
        if (cmp) return cmp;
      }
      return 0;
    }),
    sandboxes: rows('sandboxes', 200),
    commands: rows('commands', 50),
    stats,
    unavailableRegions: replies.filter(r => !r.ok).map(r => ({ region: r.region, error: r.error ?? 'unknown' })),
  };
}
