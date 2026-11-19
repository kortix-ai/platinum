// A build must not be sent to a host we have already cordoned.
//
// PROD 2026-08-06: node-4 was cordoned at 13:35:39 because its /dev had decayed
// to 10 entries (podman had lost /dev/null). A template build was queued to that
// exact host at 13:37:43 — TWO MINUTES LATER — while .121 and .125 sat healthy
// and uncordoned. It produced no output for 45 minutes and was terminalized to
// failed, which is a customer's build lost to a machine we already knew was sick.
//
// pickHealthyBuildHost had no cordon filter at all. That is the same blind spot
// scheduleOnHost() had for sandbox placement, fixed earlier the same day: a
// cordon that only some placement paths honour is not a cordon.
//
// PREFERENCE, NOT EXCLUSION — deliberately. Ordering cordoned hosts last fixes
// the observed bug (never pick a sick host while a healthy one exists) without
// inventing a new failure mode where a fleet-wide cordon makes every build 503.
// This path is already deliberately reluctant to fail the caller: it has a
// two-tier heartbeat tolerance for exactly that reason, because 6 hard 503s in
// 14 days were read by Kortix as "Platinum runs out of build capacity" when it
// was a liveness window failing closed.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from './test/integration';

const PG_URL = process.env.DATABASE_URL
  ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';

let pg: ReturnType<typeof postgres> | null = null;
const HEALTHY = 'host_bhc_healthy';
const CORDONED = 'host_bhc_cordoned';

// Verbatim ordering from pickHealthyBuildHost().
const pick = (p: any, withinSeconds: number) => p`
  SELECT id FROM hosts
   WHERE state = 'ready'
     AND id IN (${HEALTHY}, ${CORDONED})
     AND last_heartbeat > NOW() - (${withinSeconds} || ' seconds')::INTERVAL
   ORDER BY (COALESCE(metadata->>'cordoned','') = 'true') ASC,
            (SELECT count(*) FROM host_commands hc
              WHERE hc.host_id = hosts.id
                AND hc.status IN ('pending', 'in_progress')
                AND hc.op IN ('template.build_from_image', 'template.build_from_spec',
                              'template.build_from_context', 'template.build_from_git', 'template.patch')) ASC,
            last_heartbeat DESC
   LIMIT 1`;

async function host(id: string, opts: { cordoned?: boolean; hbAgeSec?: number } = {}) {
  const md = pg!.json(opts.cordoned
    ? { cordoned: 'true', cordonReason: 'host_reset' }
    : {} as any);
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                       last_heartbeat, created_at, metadata)
    VALUES (${id}, 'test-dc', 'tz', ${'203.0.113.' + (id === HEALTHY ? '97' : '98')}, 'ready',
            8, 16384, 1000, now() - ${`${opts.hbAgeSec ?? 0} seconds`}::interval, now(), ${md})
    ON CONFLICT (id) DO UPDATE
      SET state = 'ready',
          last_heartbeat = now() - ${`${opts.hbAgeSec ?? 0} seconds`}::interval,
          metadata = ${md}`;
}

beforeAll(async () => { if (DB_READY) pg = postgres(PG_URL, { max: 4, connect_timeout: 5 }); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN (${HEALTHY}, ${CORDONED})`;
  await pg`DELETE FROM hosts WHERE id IN (${HEALTHY}, ${CORDONED})`;
  await pg.end();
});

describe('build placement and the cordon', () => {
  dbTest('THE INCIDENT: a healthy host is chosen over a cordoned one', async () => {
    // The cordoned host is given the FRESHER heartbeat on purpose — under the
    // old `ORDER BY last_heartbeat DESC` that is exactly what made it win.
    await host(CORDONED, { cordoned: true, hbAgeSec: 0 });
    await host(HEALTHY, { hbAgeSec: 5 });
    const [row] = await pick(pg!, 60);
    expect(row.id).toBe(HEALTHY);
  });

  dbTest('a cordoned host is still usable when it is the ONLY one', async () => {
    // Preference, not exclusion: a fleet-wide cordon must not turn every build
    // into a 503. Better a build on a suspect host than no builds at all.
    await pg!`DELETE FROM hosts WHERE id = ${HEALTHY}`;
    await host(CORDONED, { cordoned: true });
    const [row] = await pick(pg!, 60);
    expect(row?.id).toBe(CORDONED);
  });

  dbTest('among two healthy hosts the freshest heartbeat still wins', async () => {
    // The original ordering must survive underneath the cordon preference.
    await host(CORDONED, { hbAgeSec: 30 });   // not cordoned here
    await host(HEALTHY, { hbAgeSec: 1 });
    const [row] = await pick(pg!, 60);
    expect(row.id).toBe(HEALTHY);
  });

  dbTest('among two CORDONED hosts the freshest still wins', async () => {
    await host(CORDONED, { cordoned: true, hbAgeSec: 1 });
    await host(HEALTHY, { cordoned: true, hbAgeSec: 30 });
    const [row] = await pick(pg!, 60);
    expect(row.id).toBe(CORDONED);
  });

  dbTest('the heartbeat window still excludes a silent host entirely', async () => {
    // The cordon preference must not accidentally resurrect a host that the
    // liveness tier already ruled out.
    await pg!`DELETE FROM hosts WHERE id IN (${HEALTHY}, ${CORDONED})`;
    await host(HEALTHY, { hbAgeSec: 600 });
    expect((await pick(pg!, 60)).length).toBe(0);
    // …and the tolerance tier is what rescues it, unchanged.
    expect((await pick(pg!, 900)).length).toBe(1);
  });

  dbTest('PROD 2026-10-24: a host with queued builds loses to an idle one', async () => {
    // The busy host has the fresher heartbeat — under heartbeat-only ordering it
    // took every new build and they queued behind each other for over an hour.
    await host(CORDONED, { hbAgeSec: 0 });   // not cordoned here: the BUSY host
    await host(HEALTHY, { hbAgeSec: 10 });   // the IDLE host
    for (const [i, status] of ['in_progress', 'in_progress', 'pending'].entries()) {
      await pg!`INSERT INTO host_commands (id, host_id, op, payload, status)
                VALUES (${`cmd_bhc_busy_${i}`}, ${CORDONED}, 'template.build_from_context', ${pg!.json({})}, ${status})`;
    }
    // A finished build is history, not load.
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status)
              VALUES ('cmd_bhc_done', ${HEALTHY}, 'template.build_from_context', ${pg!.json({})}, 'done')`;
    const [row] = await pick(pg!, 60);
    expect(row.id).toBe(HEALTHY);
    await pg!`DELETE FROM host_commands WHERE host_id IN (${HEALTHY}, ${CORDONED})`;
  });
});
