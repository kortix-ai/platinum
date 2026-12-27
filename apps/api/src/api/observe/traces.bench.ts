// How long the list of an app's traces takes, through the real route, on a store with a full week of a busy app.
// Run: PT_INT_TELEMETRY_URL=… DATABASE_URL=… NODE_ENV=test bun src/api/observe/traces.bench.ts [spans, in millions]
import postgres from 'postgres';
import { Observed } from './fixture';

const DAY = 86_400_000, millions = Number(process.argv[2] ?? 3);
const pg = postgres(process.env.DATABASE_URL!, { max: 2 });
const on = new Observed(pg as any);
await on.up();
try {
  const app = await on.app(), [org] = on.orgs, now = Date.now(), stepUs = Math.floor((6.5 * DAY) / (millions * 1e6) * 1000);
  // Eight spans a request, evenly over the week.
  for (let i = 0; i < millions; i++) await on.store.owner(`INSERT INTO app_spans (org_id, app_id, received, started, trace_id, span_id, parent_id, entry, name, kind, duration_us, error, route, status, sandbox_id, release, attributes)
    SELECT '${org}', '${app}', toDateTime(at, 'UTC'), at, lower(hex(sipHash128(intDiv(n, 8)))), lower(hex(n)), if(n % 8 = 0, '', lower(hex(n - n % 8))), n % 8 = 0, if(n % 8 = 0, 'GET /orders/:id', 'SELECT orders'), if(n % 8 = 0, 'server', 'client'),
      cityHash64(n) % 900000, cityHash64(n) % 100 = 0, if(n % 8 = 0, concat('GET /orders/', toString(n % 40), '/:id'), ''), if(n % 8 = 0, 200, 0), concat('sbx_', toString(n % 4)), 1, map('db.query.text', concat('SELECT * FROM orders WHERE id = ', toString(n)), 'server.address', 'db.internal', 'k', hex(sipHash128(n)))
    FROM (SELECT number + ${i * 1e6} AS n, fromUnixTimestamp64Micro(toInt64(${(now - 60_000) * 1000} - n * ${stepUs}), 'UTC') AS at FROM numbers(1000000))`);
  const [size] = await on.store.rows(`SELECT sum(rows) AS spans, round(sum(data_compressed_bytes) / 1048576) AS mib, round(sum(data_uncompressed_bytes) / 1048576) AS mib_raw FROM system.parts WHERE active AND database = currentDatabase() AND table = 'app_spans'`);
  console.log(JSON.stringify(size));
  const time = async (name: string, path: string, params: Record<string, string | number>, n = 15) => {
    const ms: number[] = []; let last: any;
    for (let i = 0; i < n; i++) { const t = performance.now(); last = await on.get(`${app}/${path}`, params); ms.push(performance.now() - t); }
    ms.sort((a, b) => a - b);
    console.log(JSON.stringify({ name, n, p50: Math.round(ms[n >> 1]!), max: Math.round(ms.at(-1)!), status: last.status, rows: last.body.traces?.length ?? last.body.spans?.length, code: last.body.code }));
    return last.body;
  };
  const week = { since: new Date(now - 6.6 * DAY).toISOString() };
  const { traces: [one] } = await time('the last hour, newest 50', 'traces', {});
  await time('one trace', `traces/${one.id}`, {});
  await time('the whole week, newest 100', 'traces', { ...week, limit: 100 });
  await time('the whole week, slowest 100', 'traces', { ...week, limit: 100, sort: 'slow' });
  await time('the whole week, errors of one route', 'traces', { ...week, errors: 'true', route: 'GET /orders/8/:id' });
} finally { await on.down(); await pg.end(); }
process.exit(0);
