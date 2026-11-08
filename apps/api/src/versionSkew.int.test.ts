// A deploy in progress must never page.
//
// PROD 2026-08-06: template.materialize shipped in the CP before the hosts were
// rolled. The CP deploys automatically and hosts roll manually, so the CP
// legitimately LEADS the fleet — deploy-cp.yml states the contract outright:
// "CP↔host-agent are kept backward-compatible across a deploy, so the CP can
// lead the hosts safely". A brand-new OP is the one thing that breaks it: the
// un-rolled agent answers `unknown op: template.materialize`, and a reconciler
// pass that re-enqueues every cycle turns one missing optimisation into a
// failure storm.
//
// Result: ~40 "host command(s) failed in the last 5m" alerts, every 2 minutes,
// for half an hour. Nothing was broken. Every sandbox worked. The only
// consequence of the missing op was that the first create on a host stayed slow.
//
// Two independent things had to be wrong for that to page, and both are pinned
// here:
//   1. the failure was not classified benign, and
//   2. the alert counted raw status='failed', so even the EXISTING benign
//      classification bought nothing.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from './test/integration';
import { isBenignCommandFailure } from './buildRetry';

const PG_URL = process.env.DATABASE_URL
  ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_skew_test';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = postgres(PG_URL, { max: 4, connect_timeout: 5 });
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.95', 'ready', 8, 16384, 1000, now(), now(), '{"volChunkV":3}'::jsonb)
           ON CONFLICT (id) DO UPDATE SET state = 'ready'`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('classifying version skew', () => {
  dbTest('THE INCIDENT: an un-rolled host rejecting a new optimisation op is benign', async () => {
    expect(isBenignCommandFailure('template.materialize', 'unknown op: template.materialize')).toBe(true);
  });

  dbTest('an unknown op on a USER-FACING path is still a real error', async () => {
    // A user's request genuinely did not happen. Only optimisation ops get the
    // benign treatment — being generous here would hide real breakage.
    for (const op of ['sandbox.create', 'sandbox.exec', 'sandbox.start', 'template.build_from_image']) {
      expect(isBenignCommandFailure(op, 'unknown op: ' + op)).toBe(false);
    }
  });

  dbTest('a REAL materialize failure still pages', async () => {
    // Only the "you don't know this op" answer is benign. Running out of disk
    // while assembling is a genuine fault.
    expect(isBenignCommandFailure('template.materialize', 'no space left on device')).toBe(false);
    expect(isBenignCommandFailure('template.materialize', 'manifest read: context canceled')).toBe(false);
  });

  dbTest('the previously-classified races are untouched', async () => {
    expect(isBenignCommandFailure('sandbox.backup', 'sandbox not running on this host')).toBe(true);
    expect(isBenignCommandFailure('sandbox.create',
      'grow rootfs resize2fs 40G: open: No such file or directory while opening /var/platinum/data/vms/sbx_abc/rootfs.ext4')).toBe(true);
    expect(isBenignCommandFailure('sandbox.exec', 'command timed out')).toBe(false);
  });
});

describe('the failed_commands alert counts only REAL failures', () => {
  // Verbatim from alert-cron.ts.
  const alertCount = (p: any) => p`
    SELECT count(*)::int AS n FROM host_commands c
     WHERE c.status = 'failed' AND c.finished_at > now() - make_interval(mins => 5)
       AND c.host_id = ${HOST}
       AND NOT EXISTS (
         SELECT 1 FROM host_events e
          WHERE e.kind = 'cmd_failed_benign'
            AND e.context->>'commandId' = c.id
       )`;

  let seq = 0;
  async function failedCommand(op: string, benign: boolean) {
    const id = `cmd_skew_${Date.now()}_${seq++}`;
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, error_message, created_at, finished_at)
              VALUES (${id}, ${HOST}, ${op}, '{}'::jsonb, 'failed', 'test', now(), now())`;
    if (benign) {
      await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, context, ts)
                VALUES (${'he_' + id}, ${HOST}, 'cmd_failed_benign', 'warn', 'test',
                        ${pg!.json({ commandId: id })}, now())`;
    }
    return id;
  }

  dbTest('a benign failure does not page', async () => {
    await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await failedCommand('template.materialize', true);
    expect(Number((await alertCount(pg!))[0].n)).toBe(0);
  });

  dbTest('a real failure still pages', async () => {
    await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await failedCommand('sandbox.exec', false);
    expect(Number((await alertCount(pg!))[0].n)).toBe(1);
  });

  dbTest('THE INCIDENT SHAPE: 40 benign failures stay silent, one real one still speaks', async () => {
    await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    for (let i = 0; i < 40; i++) await failedCommand('template.materialize', true);
    expect(Number((await alertCount(pg!))[0].n)).toBe(0);
    await failedCommand('sandbox.create', false);
    expect(Number((await alertCount(pg!))[0].n)).toBe(1);
  });

  dbTest('an OLD failure outside the window is not counted', async () => {
    await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    const id = `cmd_skew_old_${Date.now()}`;
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, error_message, created_at, finished_at)
              VALUES (${id}, ${HOST}, 'sandbox.exec', '{}'::jsonb, 'failed', 'test',
                      now() - interval '1 hour', now() - interval '1 hour')`;
    expect(Number((await alertCount(pg!))[0].n)).toBe(0);
  });
});
