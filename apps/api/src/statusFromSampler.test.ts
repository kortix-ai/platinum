// A visitor to the status page gets the 60 s sampler's reading instead of paying
// for the reads. Prod 2026-11-06: /status.json was opened a few times an hour, so
// its 15 s cache had nearly always expired: p50 1.3 s, p95 4.4 s, max 8.9 s.
import { beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const statements: string[] = [];
const execute = async (q: any) => {
  let text = '';
  try { text = dialect.sqlToQuery(q).sql; } catch { /* a raw string */ }
  statements.push(text);
  if (text.includes('AS attempts')) return [{ attempts: 1, ok: 1 }];
  if (text.includes('AS placeable')) return [{ known: 1, ready: 1, placeable: 1 }];
  return [];
};
mock.module('./db/client', () => ({
  url: 'postgres://status-from-sampler-test',
  db: { execute },
  makeClient: () => ({ db: { execute } }),
}));
mock.module('./scheduler', () => ({ hostHealthGate: () => sql`true`, ramAllocRatioSql: () => sql`1`, cpuAllocRatioSql: () => sql`1` }));

const { getStatus, noteSampledComponents } = await import('./status');
const T0 = new Date('2026-11-06T19:00:00Z').getTime();
const outage = [{ key: 'api', name: 'Control plane API', status: 'operational', detail: 'operational' },
  { key: 'provisioning', name: 'Sandbox provisioning', status: 'partial_outage', detail: 'failing' },
  { key: 'compute', name: 'Compute', status: 'operational', detail: 'operational' }] as const;
const componentReads = () => statements.filter((q) => q.includes('AS placeable') || q.includes('AS attempts'));
const uptimeReads = () => statements.filter((q) => q.includes('FROM status_samples'));

beforeEach(() => { statements.length = 0; });

test('a visitor gets the sampler\'s reading, with no component or uptime read of its own', async () => {
  setSystemTime(T0);
  noteSampledComponents([...outage]);
  const first = await getStatus();           // loads the slow sections behind it
  await Bun.sleep(0);
  expect(first.overall).toBe('partial_outage');
  expect(componentReads()).toHaveLength(0);

  statements.length = 0;
  setSystemTime(T0 + 20_000);                // past the 15 s cache
  noteSampledComponents([...outage]);
  const next = await getStatus();
  expect(componentReads()).toHaveLength(0);
  expect(uptimeReads()).toHaveLength(0);
  expect(next.components.map((c: any) => c.key)).toEqual(['api', 'provisioning', 'compute']);
});

test('a sampler that stopped cannot freeze the page: past 90 s the page reads for itself', async () => {
  setSystemTime(T0 + 60_000);
  noteSampledComponents([...outage]);
  setSystemTime(T0 + 60_000 + 91_000);
  const r = await getStatus();
  expect(componentReads().length).toBeGreaterThan(0);
  expect(r.overall).not.toBe('partial_outage');
  setSystemTime();
});
