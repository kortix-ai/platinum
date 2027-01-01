#!/usr/bin/env bun
// Run on Development against TWO disposable loopback PostgreSQL clusters with
// wal_level=logical. Never connects to the Development app DB or a production DB.
import { strict as assert } from 'node:assert';
import postgres from '../apps/api/node_modules/postgres';
import { drizzle } from '../apps/api/node_modules/drizzle-orm/postgres-js';
import { createReplicationHealthReader, replicationHealthLines } from '../apps/api/src/replicationHealth';

assert.equal(process.env.PT_API_URL, 'https://api-dev.platinum.dev', 'Development only');
function fixtureUrl(key: string) {
  const url = new URL(process.env[key] ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(/^pt_repl_qa_[a-z]+$/.test(url.pathname.slice(1)), 'disposable replication database required');
  assert.ok(Number(url.port) >= 55000, 'dedicated high-port cluster required');
  return url;
}
const pu = fixtureUrl('PT_REPLICATION_TEST_PUBLISHER_URL'), su = fixtureUrl('PT_REPLICATION_TEST_SUBSCRIBER_URL');
assert.notEqual(pu.port, su.port, 'separate fixture clusters required');
const options = { max: 1, prepare: false, connect_timeout: 2, onnotice: () => {} };
const publisher = postgres(pu.toString(), options), subscriber = postgres(su.toString(), options);
const readers: ReturnType<typeof postgres>[] = [];
const run = `qa-replication-health-${Date.now()}`;
const receipt: any = { run, startedAt: new Date().toISOString(), checks: [] };
function pass(name: string, details: object = {}) { receipt.checks.push({ name, ...details }); console.log('PASS ' + name + ' ' + JSON.stringify(details)); }
async function until(fn: () => Promise<boolean>, message: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await Bun.sleep(500); }
  throw Error(message);
}
let subscriptionCreated = false;
try {
  for (const db of [publisher, subscriber]) {
    assert.equal((await db`SHOW wal_level`)[0].wal_level, 'logical');
    assert.equal((await db`SELECT count(*)::int AS n FROM pg_subscription`)[0].n, 0);
    await db`CREATE ROLE pt_health_monitor LOGIN`;
    await db`CREATE TABLE health_probe (id integer PRIMARY KEY, marker text NOT NULL)`;
  }
  await publisher`CREATE PUBLICATION pt_global FOR TABLE health_probe`;
  // A non-superuser reads the same catalogue columns as the serving app role.
  const reader = (url: URL) => {
    const u = new URL(url); u.username = 'pt_health_monitor'; u.password = '';
    const client = postgres(u.toString(), options); readers.push(client); return drizzle(client);
  };
  const regional = reader(su), global = reader(pu);
  const read = createReplicationHealthReader({ regional: (q) => regional.execute(q), global: (q) => global.execute(q), cacheMs: 0 });
  const absent = await read();
  assert.equal(absent.replicationSubscriptionCount, 0); assert.equal(absent.replicationHealthy, 0);
  pass('missing subscription reports unhealthy under unprivileged reader');
  // URLs are strictly loopback fixtures; this contains no production credential.
  await subscriber.unsafe(`CREATE SUBSCRIPTION pt_health_qa CONNECTION 'host=127.0.0.1 port=${pu.port} dbname=${pu.pathname.slice(1)} user=${pu.username}' PUBLICATION pt_global WITH (copy_data=false)`);
  subscriptionCreated = true;
  await publisher`INSERT INTO health_probe VALUES (1, 'first')`;
  await until(async () => (await subscriber`SELECT marker FROM health_probe WHERE id=1`)[0]?.marker === 'first', 'first replicated row missing');
  await until(async () => (await read()).replicationHealthy === 1, 'healthy replication never observed');
  pass('real logical replication advances, copies marker and reports healthy');

  await subscriber`ALTER SUBSCRIPTION pt_health_qa DISABLE`;
  await until(async () => (await read()).replicationWorkerUp === 0, 'worker did not stop');
  assert.equal((await read()).replicationHealthy, 0);
  pass('disabled subscription reports unhealthy');
  await subscriber`ALTER SUBSCRIPTION pt_health_qa ENABLE`;
  await until(async () => (await read()).replicationHealthy === 1, 'reenabled subscription never recovered');

  // Recreate a real apply-error restart loop without touching any shared table.
  await subscriber`ALTER TABLE health_probe ADD CONSTRAINT reject_fixture CHECK (marker <> 'blocked')`;
  await publisher`INSERT INTO health_probe VALUES (2, 'blocked')`;
  await until(async () => ((await read()).replicationApplyErrorsTotal ?? 0) > 0, 'apply error was not exposed');
  await until(async () => (await read()).replicationProgressAgeS >= 60, 'confirmed-flush stall was not exposed', 85_000);
  const stalled = await read();
  assert.equal(stalled.replicationHealthy, 0);
  assert.ok(stalled.replicationLagBytes > 0);
  assert.ok((stalled.replicationApplyErrorsTotal ?? 0) > 0);
  assert.equal((await subscriber`SELECT count(*)::int AS n FROM health_probe WHERE id=2`)[0].n, 0);
  pass('real apply-error restart loop exposes errors, backlog and 60-second stalled confirmation', stalled);

  await subscriber`ALTER TABLE health_probe DROP CONSTRAINT reject_fixture`;
  await until(async () => (await subscriber`SELECT marker FROM health_probe WHERE id=2`)[0]?.marker === 'blocked', 'repaired replication did not apply blocked row');
  await until(async () => (await read()).replicationHealthy === 1, 'repaired replication never became healthy');
  const recovered = await read();
  assert.ok((recovered.replicationApplyErrorsTotal ?? 0) > 0);
  pass('schema repair restores progress without erasing historical errors', recovered);

  const deadUrl = new URL(pu); deadUrl.port = '1';
  const deadClient = postgres(deadUrl.toString(), options); readers.push(deadClient);
  const deadDb = drizzle(deadClient);
  const outage = createReplicationHealthReader({ regional: (q) => regional.execute(q), global: (q) => deadDb.execute(q) });
  const start = Date.now(), offline = await outage(), elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 3000); assert.equal(offline.replicationHealthy, 0); assert.equal(offline.replicationLagBytes, -1);
  assert.ok(replicationHealthLines(offline).includes('platinum_global_replication_healthy 0'));
  pass('unreachable publisher yields bounded unhealthy metrics, not zero lag', { elapsedMs });
  receipt.completedAt = new Date().toISOString();
} catch (e: any) { receipt.error = e.message; process.exitCode = 1; }
finally {
  // Provisioning wrapper also stops/removes the entire dedicated clusters.
  try {
    if (subscriptionCreated) await subscriber`DROP SUBSCRIPTION pt_health_qa`;
    assert.equal((await publisher`SELECT count(*)::int AS n FROM pg_replication_slots`)[0].n, 0);
    receipt.cleanup = { subscriptionRemoved: true, publisherSlots: 0 };
  } catch { receipt.cleanup = { failed: true }; process.exitCode = 1; }
  await Promise.all([...readers, publisher, subscriber].map((db) => db.end({ timeout: 2 })));
  console.log(JSON.stringify(receipt, null, 2));
}
