// How long the reads of an app's saved telemetry take, through the real routes, on a store of a busy organization.
// Run: PT_INT_TELEMETRY_URL=… DATABASE_URL=… NODE_ENV=test bun src/api/observe/observe.bench.ts [lines, in millions] [only those whose name has this]
import postgres from 'postgres';
import { Observed } from './fixture';
import { fromNow, sealLive } from './live';

const DAY = 86_400_000, millions = Number(process.argv[2] ?? 10), only = process.argv[3] ?? '';
const pg = postgres(process.env.DATABASE_URL!, { max: 2 });
const on = new Observed(pg as any);
await on.up();
try {
  const app = await on.app(), [org] = on.orgs, now = Date.now();
  // A week of one app at `millions` lines, evenly; one line in a million says `needle`.
  for (let i = 0; i < millions; i++) await on.store.owner(`INSERT INTO app_logs (org_id, app_id, ts, sandbox_id, boot, pos, release, level, line)
    SELECT '${org}', '${app}', fromUnixTimestamp64Milli(toInt64(${now - 60_000} - n * ${Math.floor((6.5 * DAY) / (millions * 1e6) * 1000)} / 1000), 'UTC'), concat('sbx_', toString(n % 4)), 'b', n * 120, 1,
      if(n % 50 = 0, 'error', 'info'), concat('GET /orders/', toString(cityHash64(n)), if(n % 1000000 = 999999, ' needle ', ' '), 'status=200 duration=', toString(n % 900), 'ms agent=Mozilla/5.0 ', hex(sipHash128(n)))
    FROM (SELECT number + ${i * 1e6} AS n FROM numbers(1000000))`);
  const [size] = await on.store.rows(`SELECT sum(rows) AS lines, round(sum(data_compressed_bytes) / 1048576) AS mib, round(sum(data_uncompressed_bytes) / 1048576) AS mib_raw FROM system.parts WHERE active AND database = currentDatabase() AND table = 'app_logs'`);
  console.log(JSON.stringify(size));
  const time = async (name: string, path: string, params: Record<string, string | number>, n = 15) => {
    if (!name.includes(only)) return;
    const ms: number[] = []; let last: any;
    for (let i = 0; i < n; i++) { const t = performance.now(); last = await on.get(`${app}/${path}`, params); ms.push(performance.now() - t); }
    ms.sort((a, b) => a - b);
    console.log(JSON.stringify({ name, n, p50: Math.round(ms[n >> 1]!), max: Math.round(ms.at(-1)!), status: last.status, lines: last.body.lines?.length, total: last.body.total?.requests ?? last.body.total, older: last.body.older === undefined ? undefined : !!last.body.older, searched_to: last.body.searched_to, code: last.body.code }));
  };
  const week = new Date(now - 6.6 * DAY).toISOString();
  await time('the last hour, newest 200', 'logs/search', {});
  await time('newest 1000', 'logs/search', { limit: 1000 });
  await time('errors of the last hour', 'logs/search', { level: 'error' });
  await time('a rare text, the whole week', 'logs/search', { since: week, q: 'needle' }, 5);
  await time('a text no line has, the whole week', 'logs/search', { since: week, q: 'nowhere' }, 5);
  await time('counts of the last hour', 'logs/summary', {}, 5);
  await time('counts of the whole week', 'logs/summary', { since: week }, 5);
  await time('counts of a rare text, the whole week', 'logs/summary', { since: week, q: 'needle' }, 5);
  await time('live, nothing new', 'logs/search', { tail: sealLive(next(fromNow(Date.now()), [], false, Date.now() + 3_600_000)) });
  await time('live, nothing new', 'logs/search', { tail: sealLive(fromNow(Date.now() + 40_000)) });
  await on.store.insert('logs', Array.from({ length: 500 }, (_, i) => ({ org_id: org!, app_id: app, ts: new Date().toISOString(), sandbox_id: 'sbx_0', boot: 'c', pos: i * 120, release: 1, line: `GET /orders/${i} status=200 duration=12ms agent=Mozilla/5.0` })));
  await time('live, 200 new lines', 'logs/search', { tail: sealLive(fromNow(Date.now())) });
  if (!only || only.startsWith('requests')) {
    // A month of an app with 10 VMs that answer 3 statuses, in one process that hands its counts over four times a minute.
    for (let day = 0; day < 30; day++) await on.store.owner(`INSERT INTO app_requests (org_id, app_id, minute, writer, flush, row, release, sandbox_id, status, requests, bytes_in, bytes_out, bucket, bucket_count)
      SELECT '${org}', '${app}', toDateTime(${Math.floor(now / 1000)} - ${day} * 86400 - intDiv(number, 120) * 60, 'UTC'), 'w', intDiv(number, 30) + ${day} * 5760, number % 30, 1, concat('sbx_', toString(number % 10)),
        [200, 404, 500][number % 3 + 1], 50, 5000, 500000, [10, 20, 30, 40, 50], [10, 10, 10, 10, 10] FROM numbers(172800)`);
    console.log(JSON.stringify((await on.store.rows(`SELECT sum(rows) AS request_rows, round(sum(data_compressed_bytes) / 1048576) AS mib FROM system.parts WHERE active AND database = currentDatabase() AND table = 'app_requests'`))[0]));
    for (const range of ['1h', '24h', '7d', '30d']) await time(`requests of ${range}`, 'requests', { range });
  }
  if (!only || only.startsWith('metrics')) {
    // A month of an app with 10 VMs.
    for (let day = 0; day < 30; day++) await on.store.owner(`INSERT INTO app_vm_samples (org_id, app_id, minute, sandbox_id, release, cpu_pct, mem_mb, mem_limit_mb, disk_used_mb, disk_total_mb)
      SELECT '${org}', '${app}', toStartOfMinute(toDateTime(${Math.floor(now / 1000)} - ${day} * 86400 - intDiv(number, 10) * 60, 'UTC')), concat('sbx_', toString(number % 10)), 1, number % 100, 200, 512, 500 + number % 10, 2000 FROM numbers(14400)`);
    console.log(JSON.stringify((await on.store.rows(`SELECT sum(rows) AS sample_rows, round(sum(data_compressed_bytes) / 1048576, 1) AS mib FROM system.parts WHERE active AND database = currentDatabase() AND table = 'app_vm_samples'`))[0]));
    for (const range of ['1h', '6h', '24h', '7d', '30d']) await time(`metrics of ${range}`, 'metrics', { range });
    await time('metrics of 30d, one VM', 'metrics', { range: '30d', vm: 'sbx_3' });
  }
} finally { await on.down(); await pg.end(); }
process.exit(0);
