// FAA regression guard (2026-06-18 bring-up incident). The prod DB runs behind
// PlanetScale's PgBouncer *transaction* pooler, which only tracks a fixed set of
// libpq startup parameters and REJECTS any other GUC sent in the connection
// startup packet ("unsupported startup parameter: X"). That failure mode is
// nasty: it fails EVERY pooled connection, yet the CP still binds :3000 and only
// logs a non-fatal leader tick error — i.e. it silently runs as a DB-less
// follower (no reconciler / GC / host-probe / billing). `statement_timeout` lived
// in db/client.ts's connection{} block and caused exactly this on first contact
// with a real pooler (dev used local Postgres, so it was never exercised).
//
// This source-level guard (the panels-style assertion — see admin-ui-guards.test.ts)
// fails CI if db/client.ts ever again sends a pooler-incompatible startup param or
// drops prepare:false. Per-session GUCs like statement_timeout must be set
// server-side (ALTER ROLE/DATABASE … SET …), not as connection parameters.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'db/client.ts'), 'utf8');
const MIGRATE_SRC = readFileSync(join(import.meta.dir, 'db/migrate.ts'), 'utf8');
// alert-cron builds its OWN client. It was outside this guard and shipped
// `connection: { options: '-c statement_timeout=10000' }`, which the prod
// transaction pooler rejects on EVERY connection — so the domain alerting could
// never query prod at all. Any new pg client must be added here.
const ALERT_CRON_SRC = readFileSync(join(import.meta.dir, '../scripts/alert-cron.ts'), 'utf8');

// PgBouncer's hardcoded tracked startup parameters — the only ones safe to send
// in the startup packet through a transaction pooler. `options` is included
// because some setups route GUCs through it, but anything else (statement_timeout,
// search_path, lock_timeout, idle_in_transaction_session_timeout, …) is rejected.
const POOLER_SAFE = new Set([
  'application_name',
  'client_encoding',
  'datestyle',
  'timezone',
  'standard_conforming_strings',
  'extra_float_digits',
  // NOT 'options': it is a passthrough, so `options: '-c statement_timeout=…'`
  // sails past a key-name check and is then rejected by the pooler at connect
  // time — exactly how alert-cron shipped broken. Proven on prod 2026-07-25:
  // "unsupported startup parameter in options: statement_timeout".
]);

// Pull the keys of EVERY `connection: { ... } as any` object literal passed to
// postgres(). There is more than one client now (the request pool and the
// reserved control-loop pool), and a guard that only checked the first would
// let the second drift back into the incident. Comment lines are skipped so
// prose cannot masquerade as a key.
function connectionKeys(src: string): string[] {
  const blocks = [...src.matchAll(/connection:\s*\{([\s\S]*?)\}\s*as any/g)];
  expect(blocks.length, 'file must pass a connection:{} block to postgres()').toBeGreaterThan(0);
  return blocks.flatMap((m) =>
    m[1]
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .flatMap((l) => [...l.matchAll(/(?:^|,|\{)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g)].map((x) => x[1])),
  );
}

test('db/client.ts sends only PgBouncer-tracked startup parameters', () => {
  const keys = connectionKeys(SRC);
  expect(keys.length, 'no keys parsed from connection{} — check the regex/format').toBeGreaterThan(0);
  for (const k of keys) {
    expect(
      POOLER_SAFE.has(k),
      `db/client.ts connection.${k} is NOT a PgBouncer-tracked startup parameter — the prod ` +
        `transaction pooler will reject it ("unsupported startup parameter: ${k}"), failing every ` +
        `pooled connection and silently degrading the CP to a DB-less follower. Set ${k} server-side ` +
        `via ALTER ROLE/DATABASE … SET ${k} instead of passing it as a connection parameter.`,
    ).toBe(true);
  }
});

// Every other file that constructs its own postgres() client. The guard used to
// cover db/client.ts and db/migrate.ts only, and alert-cron.ts promptly drifted
// in with a raw statement_timeout that prod's pooler rejects. Enumerated rather
// than globbed so adding a client is a deliberate act that shows up in review.
const OTHER_CLIENTS: Array<[string, string]> = [
  ['scripts/alert-cron.ts', readFileSync(join(import.meta.dir, '../scripts/alert-cron.ts'), 'utf8')],
];

test('every other postgres() client sends only PgBouncer-tracked startup parameters', () => {
  for (const [name, src] of OTHER_CLIENTS) {
    for (const k of connectionKeys(src)) {
      expect(
        POOLER_SAFE.has(k),
        `${name} connection.${k} is NOT a PgBouncer-tracked startup parameter. The prod transaction ` +
          `pooler rejects it ("unsupported startup parameter: ${k}") and this client will never connect. ` +
          `Use options: '-c ${k}=...' (tracked) or SET LOCAL inside a transaction instead.`,
      ).toBe(true);
    }
  }
});

test('db/migrate.ts sends only PgBouncer-tracked startup parameters', () => {
  const keys = connectionKeys(MIGRATE_SRC);
  expect(keys.length, 'no keys parsed from db/migrate.ts connection{}').toBeGreaterThan(0);
  for (const k of keys) {
    expect(
      POOLER_SAFE.has(k),
      `db/migrate.ts connection.${k} is NOT a PgBouncer-tracked startup parameter. The prod transaction ` +
        `pooler rejects it ("unsupported startup parameter: ${k}") and every migrate run fails. In ` +
        `particular lock_timeout must stay a SET LOCAL inside the migration transaction, never a startup ` +
        `parameter: that is the 2026-06-18 incident shape.`,
    ).toBe(true);
  }
});

test('db/migrate.ts keeps the migration transaction lock-bounded', () => {
  expect(
    /set local lock_timeout/i.test(MIGRATE_SRC),
    'db/migrate.ts must issue `set local lock_timeout` as the first statement of the migration ' +
      'transaction. Without it a DDL statement waits forever for its lock and every conflicting query ' +
      'queues behind the migrator mid-deploy.',
  ).toBe(true);
});

test('db/client.ts keeps a reserved control-loop pool the request path cannot starve', () => {
  expect(
    /export const sqlControl = withReadOnlyRetry\((?:withPreparedStatements\()?postgres\(/.test(SRC) && /export const dbControl = drizzle\(sqlControl/.test(SRC),
    'db/client.ts must export sqlControl/dbControl — the timer-driven control loops (reconciler, ' +
      'leader lease, host probe) need connections that a request flood cannot queue behind, or a ' +
      'flood delays heartbeat processing until hosts are marked lost.',
  ).toBe(true);
  expect(
    /CONTROL_POOL = `platinum-cp-ctl-vms-crons-\$\{process\.pid\}`/.test(SRC),
    'the control pool must carry its own application_name so pg_stat_activity shows the split.',
  ).toBe(true);
});

test('EVERY pool db/client.ts exports goes through the read-only retry', () => {
  // The 2026-08-11 incident was a retry that existed and was not reached:
  // withWriteRetry() guarded 1 of 306 write statements because callers had to
  // opt in. The retry now lives on the client, so the thing to protect is that
  // no pool is constructed AROUND it — a third pool, or an unwrapped one, is
  // silently unprotected and looks completely normal in review.
  // The window admits withReadOnlyRetry(withPreparedStatements( — db/prepare.ts sits INSIDE the retry.
  const pools = [...SRC.matchAll(/export const (\w+) = ([\s\S]{0,64}?)postgres\(/g)];
  expect(pools.length, 'no exported postgres() pools found in db/client.ts — has it been restructured?')
    .toBeGreaterThan(0);
  for (const [, name, between] of pools) {
    expect(
      between.includes('withReadOnlyRetry('),
      `db/client.ts exports "${name}" as a RAW postgres() client. Every pool must be wrapped in ` +
        `withReadOnlyRetry(...) or the writes that use it fail hard when the transaction pooler hands ` +
        `out a read-only backend, which is the 2026-08-11 incident (500+ SQLSTATE 25006 in 15 minutes).`,
    ).toBe(true);
  }
});

test('db/client.ts decides prepared statements per endpoint: on for a direct endpoint, off behind PgBouncer', async () => {
  // prepare:false used to be unconditional "for the pooler". It cost a Describe
  // round trip on EVERY parameterized statement (db/prepare.ts has the
  // measurement). The rule now lives in dbPrepareFor and the client must use it
  // for the pool options AND forward it into drizzle's unsafe() calls, which
  // postgres.js otherwise runs unprepared whatever the client option says.
  expect(/prepare:\s*dbPrepare\b/.test(SRC), 'db/client.ts must set prepare: dbPrepare (db/prepare.ts)').toBe(true);
  expect(/withPreparedStatements\(postgres\(/.test(SRC), 'every pool must be wrapped in withPreparedStatements(...) so drizzle\'s unsafe() calls are prepared too').toBe(true);
  const { dbPrepareFor } = await import('./db/prepare');
  expect(dbPrepareFor('postgres://u:p@h:6432/db', undefined), 'PgBouncer (6432) must never prepare').toBe(false);
  expect(dbPrepareFor('postgres://u:p@h:5432/db', undefined), 'a direct endpoint prepares').toBe(true);
});

test('db/client.ts exposes a fail-loud boot preflight', () => {
  expect(
    /export async function preflightDB/.test(SRC),
    'db/client.ts must export preflightDB() — the boot gate that crashes the CP loud when the DB is ' +
      'unreachable/misconfigured, instead of silently binding :3000 as a DB-less follower.',
  ).toBe(true);
});


// Every client, not just the two in db/. A guard that covers some of the
// process's connections lets the rest drift back into the incident — which is
// precisely what happened to alert-cron.
test('alert-cron sends no pooler-hostile startup parameters', () => {
  for (const k of connectionKeys(ALERT_CRON_SRC)) {
    expect(POOLER_SAFE.has(k),
      `alert-cron.ts sends startup parameter "${k}"; the prod transaction pooler rejects ` +
      `anything outside PgBouncer's tracked set, so EVERY connection fails and the domain ` +
      `alerting goes blind. Set per-query caps server-side instead.`).toBe(true);
  }
});

// max_lifetime tracks the CONNECTION ARCHITECTURE, not a fixed policy.
//
// 2026-08-13: prod paged cp.memory.pressure roughly every 12 hours — rss
// 5.58 GB against heapUsed 0.72 GB, 93% of a 6 GB cgroup limit, cleared to
// 0.12 GB by a restart. Live objects were never the issue; the gap is freed
// pages the allocator has not returned, driven by connection churn.
//
// That churn came from max_lifetime:120, a MITIGATION for a POOLER failure:
// behind PlanetScale's pooler a connection could land on a read-only backend
// and stay poisoned, and nothing evicts a poisoned connection. #615 moved prod
// to the DIRECT endpoint, deleting that failure mode — but the mitigation kept
// running at ~8 reconnects a minute, forever, for nothing.
test('max_lifetime is the plan-cache value, not the obsolete pooler mitigation', () => {
  expect(SRC).toContain('max_lifetime: 1800');
  expect(SRC).not.toContain('max_lifetime: 120,');
});

test('the comment records what would make 120 correct again', () => {
  // If prod ever returns to :6432 the mitigation is right again. That condition
  // must be written down, or the next person re-derives it from an outage.
  const i = SRC.indexOf('max_lifetime: 1800');
  const note = SRC.slice(Math.max(0, i - 1600), i);
  expect(note).toMatch(/6432/);
  expect(note).toMatch(/pooler/i);
});
