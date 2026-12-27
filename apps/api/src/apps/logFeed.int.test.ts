// Which VMs the telemetry process is told to read, over a real Postgres: those of apps that run, under the org and
// release their rows name, and nothing of anybody else's.
import { afterAll, beforeAll, expect } from 'bun:test';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const pg = intPg(2);
let feed: typeof import('./logFeed');
let sealEnv: typeof import('./env').sealEnv;
const orgs: string[] = [];
let host = '';
beforeAll(async () => {
  if (!DB_READY) return;
  feed = await import('./logFeed');
  ({ sealEnv } = await import('./env'));
  host = await makeHost(pg);
  await pg`UPDATE hosts SET internal_ip = '10.9.8.7' WHERE id = ${host}`;
});
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM apps WHERE org_id = ANY(${orgs})`; await pg`DELETE FROM sandboxes WHERE org_id = ANY(${orgs})`; for (const o of orgs) await cleanupOrg(pg, o); await pg`DELETE FROM hosts WHERE id = ${host}`; } await pg.end(); });

let n = 0;
/** An app with a release and a VM of it. */
async function app(o: { org?: string; state?: string; env?: any; sandboxOrg?: string } = {}) {
  const org = o.org ?? await makeOrg(pg), id = `app_feed_${++n}_${process.pid}`, d = `dpl_feed_${n}_${process.pid}`;
  if (!orgs.includes(org)) orgs.push(org);
  const owner = o.sandboxOrg ?? org, template = await makeTemplate(pg);
  const vm = await makeSandbox(pg, { orgId: owner, templateId: template, hostId: host }, { state: o.state ?? 'running' });
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${id}, ${org}, ${`feed-${n}-${process.pid}`}, ${pg.json({ kind: 'image', image: 'web:1' })}, 8080)`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, status, source, env_snapshot) VALUES (${d}, ${id}, ${org}, ${40 + n}, 'live', ${pg.json({ kind: 'image', image: 'web:1' })}, ${pg.json(o.env ?? {})})`;
  await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${`avm_feed_${n}_${process.pid}`}, ${id}, ${d}, ${vm}, 'serving')`;
  return { org, id, d, vm, seq: 40 + n };
}

dbTest('the VMs of apps that run are told, under their own org, app and release, with the address of their host', async () => {
  const a = await app(), b = await app(), asleep = await app({ state: 'stopped' });
  const mine = (await feed.vmsToRead()).filter((v) => orgs.includes(v.org)).sort((x, y) => x.release - y.release);
  expect(mine).toEqual([a, b].map((x) => ({ sandbox: x.vm, org: x.org, app: x.id, release: x.seq, deployment: x.d, started: expect.any(String), leaving: false, host: 'https://10.9.8.7:18048' })));
  expect(mine.some((v) => v.sandbox === asleep.vm)).toBe(false);
  // A new start is another one, so the reader looks which boot it is.
  const was = mine[0]!.started;
  await pg`UPDATE sandboxes SET started_at = now() + interval '1 second' WHERE id = ${a.vm}`;
  expect((await feed.vmsToRead()).find((v) => v.sandbox === a.vm)!.started).not.toBe(was);
  // Its release was replaced: it is read more often until it goes.
  await pg`UPDATE app_vms SET state = 'draining' WHERE sandbox_id = ${b.vm}`;
  expect((await feed.vmsToRead()).find((v) => v.sandbox === b.vm)!.leaving).toBe(true);
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${b.vm}`;
  expect((await feed.vmsToRead()).some((v) => v.sandbox === b.vm)).toBe(false);
});

dbTest('a row that names a VM of another org is not read', async () => {
  const other = await makeOrg(pg);
  orgs.push(other);
  const x = await app({ sandboxOrg: other });
  expect((await feed.vmsToRead()).some((v) => v.sandbox === x.vm)).toBe(false);
});

dbTest('secrets go only for the releases that are asked for, and one that cannot be read is said to be so', async () => {
  const a = await app({ env: sealEnv({ TOKEN: { value: 'the-token-value', secret: true }, PLAIN: { value: 'plain' } }) });
  const broken = await app({ env: { TOKEN: { secret: 'v1.not.a.sealed.value' } } });
  const sent: any[] = [];
  await feed.feedLogs(async (f) => { sent.push(f); return { need: sent.length === 1 ? [a.d, broken.d] : [] }; });
  expect(sent).toHaveLength(2);
  expect(sent[0].secrets).toBeUndefined();
  expect(sent[1].secrets).toEqual({ [a.d]: ['the-token-value'], [broken.d]: null });
  expect(sent[1].vms).toEqual([]);
  // Nothing new: one message.
  await feed.feedLogs(async (f) => { sent.push(f); return { need: [] }; });
  expect(sent).toHaveLength(3);
});

dbTest('every VM of an app is told, however many there are, in parts that end', async () => {
  const a = await app(), N = 5_003;
  // As many more as the first, each in an app_vms row of its own.
  await pg`INSERT INTO sandboxes SELECT (jsonb_populate_record(s, jsonb_build_object('id', 'sbx_many_' || lpad(i::text, 6, '0') || '_' || ${process.pid}::text))).* FROM sandboxes s, generate_series(2, ${N}) i WHERE s.id = ${a.vm}`;
  await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) SELECT 'avm_many_' || i || '_' || ${process.pid}::text, ${a.id}, ${a.d}, 'sbx_many_' || lpad(i::text, 6, '0') || '_' || ${process.pid}::text, 'serving' FROM generate_series(2, ${N}) i`;
  const sent: any[] = [], t0 = Date.now();
  await feed.feedLogs(async (f) => { sent.push(f); return { need: [] }; });
  expect(Date.now() - t0).toBeLessThan(5_000);
  const told = sent.flatMap((f) => f.vms).filter((v) => v.app === a.id).map((v) => v.sandbox);
  expect(told.length).toBe(N);
  expect(new Set(told).size).toBe(N);
  expect(sent.map((f) => f.page)).toEqual(sent.map((_, i) => ({ first: i === 0, last: i === sent.length - 1 })));
  await pg`DELETE FROM app_vms WHERE app_id = ${a.id}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${`sbx_many_%_${process.pid}`}`;
}, 30_000);
