// A DELETE that lands while /start is waiting on an unarchive must win.
//
// PROD 2026-09-02. Two production Error pages, and they were the ONLY two
// failed_start/cmd_failed errors in fourteen days. Both are this race, and the
// command rows show it exactly:
//
//   sbx_01KZD21DP1MC5N9BP4S5V789PC
//     05:09:32.296  sandbox.unarchive   enqueued
//     05:09:41.573  sandbox.delete      enqueued      ← inside the inline wait
//     05:10:07.271  sandbox.unarchive   done
//     05:10:07.538  sandbox.start       enqueued      ← 267 ms later, anyway
//     05:10:11.735  sandbox.delete      done
//     05:10:27.741  sandbox.start       FAILED
//       read stop-meta: open …/sbx_01KZD21…/stop-snap/stop-meta.json: ENOENT
//
//   sbx_01M164AYM2VQ9H67DFQNZQGHVB
//     06:57:47.385  sandbox.unarchive   enqueued
//     06:58:02.267  sandbox.delete      enqueued      ← inside the inline wait
//     06:58:23.592  sandbox.unarchive   done
//     06:58:23.874  sandbox.start       enqueued      ← 282 ms later, anyway
//     06:58:27.790  sandbox.delete      done
//     06:58:56.679  sandbox.start       FAILED
//       guest IP 10.42.2.26 is already reserved on this host — refusing to
//       double-allocate
//
// Same bug, two faces. WHICH error comes out is a coin-toss on what the delete
// had already torn down when the start ran: the jaildir (so the stop-meta is
// gone) or only the address reservation (so the resume refuses). Chasing either
// message on its own leads nowhere — the defect is that the start was queued at
// all, against a sandbox whose owner had asked for it to be destroyed.
//
// THE HOLE: /start's atomic claim takes `deleted_at IS NULL`, and then the
// handler WAITS — up to UNARCHIVE_INLINE_WAIT_MS (45 s) on sandbox.unarchive,
// and again on sandbox.fetch_snap. Real unarchives took 35 s and 36 s here. The
// final `SET state='starting'` was unconditional, so it overwrote the delete's
// own tombstone (state='stopping', deleted_at=now()) and enqueued on top of it.
//
// Both routes that wait are covered: /start and its alias /resume.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const post = (id: string, path: string) =>
  app.request(`/v1/sandboxes/${id}/${path}`, { method: 'POST' });
const del = (id: string) =>
  app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });

async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
      gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`del-unarch-${process.pid}-${seq++}`}, region = 'test-dc',
      secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      )
    WHERE id = ${id}`;
  return id;
}

/** An ARCHIVED sandbox: bytes in S3, no local snap — the /start path that waits. */
async function archived(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'archived' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes SET
      state = 'archived', archive_s3_key = ${`archive/${id}.tar.zst`},
      internal_ip = '10.42.2.26', vsock_cid = ${800_000 + sbxIds.length},
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      stopped_at = now() - interval '1 day'
    WHERE id = ${id}`;
  return id;
}

/**
 * The delete, fired from inside the inline unarchive wait — the way it happened.
 *
 * Driven off the real command queue rather than a sleep: the DELETE goes in the
 * instant the host-agent stand-in sees the unarchive, which is precisely the
 * window prod hit (9 s and 15 s into a 35 s wait). A timing-based version of
 * this test would pass on a fast machine for the wrong reason.
 */
function deleteWhenUnarchiveAppears(id: string) {
  let stop = false;
  let deleted: Response | null = null;
  const loop = (async () => {
    while (!stop) {
      const [cmd] = await pg!`SELECT id FROM host_commands
                               WHERE sandbox_id = ${id} AND op = 'sandbox.unarchive'
                                 AND status IN ('pending', 'in_progress') LIMIT 1`;
      if (cmd) {
        // The owner asks for the box to be destroyed, mid-unarchive.
        deleted = await del(id);
        // Then the host finishes the unarchive it was already running — it has
        // no idea a delete was queued behind it, exactly as on prod.
        await pg!`UPDATE host_commands SET status = 'done', finished_at = now()
                   WHERE id = ${cmd.id}`;
        return;
      }
      await Bun.sleep(5);
    }
  })();
  return async () => { stop = true; await loop; return deleted; };
}

const row = async (id: string) =>
  (await pg!`SELECT state, deleted_at, host_id FROM sandboxes WHERE id = ${id}`)[0] as any;

const ops = async (id: string) =>
  (await pg!`SELECT op, status FROM host_commands WHERE sandbox_id = ${id} ORDER BY created_at`)
    .map((r: any) => r.op as string);

const alloc = async (hostId: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk
               FROM hosts WHERE id = ${hostId}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${id}`;
    await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('POST /:id/start — a delete during the unarchive wait', () => {
  dbTest('does not enqueue sandbox.start behind the delete', async () => {
    const h = await host();
    const id = await archived(h);
    const settle = deleteWhenUnarchiveAppears(id);

    const res = await post(id, 'start');
    await settle();

    // THE ASSERTION THIS FILE EXISTS FOR. On prod this list was
    // [unarchive, delete, start] and the start failed on the host with
    // "read stop-meta: ENOENT" — a production Error page for a sandbox the
    // user had deliberately destroyed.
    expect(await ops(id)).not.toContain('sandbox.start');
    expect(await ops(id)).toEqual(['sandbox.unarchive', 'sandbox.delete']);
    // 404: the sandbox is gone, which is the truth and what the top of the
    // route already returns for a tombstoned row.
    expect(res.status).toBe(404);
  });

  dbTest('leaves the tombstone alone — the delete owns the row now', async () => {
    const h = await host();
    const id = await archived(h);
    const settle = deleteWhenUnarchiveAppears(id);
    await post(id, 'start');
    await settle();

    const r = await row(id);
    // Not 'starting' (that was the bug: the unconditional UPDATE overwrote the
    // tombstone) and not 'stopped' either — writing 'stopped' over a tombstone
    // would resurrect a sandbox the user destroyed, which is worse than the
    // alert. 'stopping' is what DELETE set and what must survive.
    expect(r.state).toBe('stopping');
    expect(r.deleted_at).not.toBeNull();
  });

  dbTest('gives the capacity back — a refused start must not shave the host', async () => {
    const h = await host();
    const before = await alloc(h);
    const id = await archived(h);
    const settle = deleteWhenUnarchiveAppears(id);
    await post(id, 'start');
    await settle();

    // Every exit that does not run the VM has to return what it booked, or a
    // healthy host walks down to "no capacity" one refused start at a time.
    const after = await alloc(h);
    expect(after.cpu).toBe(before.cpu);
    expect(after.ram).toBe(before.ram);
    expect(after.disk).toBe(before.disk);
  });
});

describe('POST /:id/resume — the same wait, the same hole', () => {
  dbTest('does not enqueue sandbox.start behind the delete', async () => {
    // /resume is documented as an alias for /start and the E2B SDK calls it, so
    // a fix on one route only would leave the race reachable through the door
    // most SDK users actually use.
    const h = await host();
    const id = await archived(h);
    const settle = deleteWhenUnarchiveAppears(id);

    const res = await post(id, 'resume');
    await settle();

    expect(await ops(id)).not.toContain('sandbox.start');
    expect(res.status).toBe(404);
  });

  dbTest('leaves the tombstone alone', async () => {
    const h = await host();
    const id = await archived(h);
    const settle = deleteWhenUnarchiveAppears(id);
    await post(id, 'resume');
    await settle();

    const r = await row(id);
    expect(r.state).toBe('stopping');
    expect(r.deleted_at).not.toBeNull();
  });
});

describe('the ordinary path is untouched', () => {
  dbTest('an archived start with NO delete still enqueues sandbox.start', async () => {
    // The guard matches ('starting', 'unarchiving') because the atomic claim
    // lands an archived box on 'unarchiving' and sandbox.unarchive completes
    // with a result and NO sandboxStateUpdate — nothing moves it to 'starting'
    // before the final claim. Matching only 'starting' would have refused every
    // archived start, i.e. broken the exact path this fix is about.
    const h = await host();
    const id = await archived(h);

    let stop = false;
    const finisher = (async () => {
      while (!stop) {
        await pg!`UPDATE host_commands SET status = 'done', finished_at = now()
                   WHERE sandbox_id = ${id} AND op = 'sandbox.unarchive'
                     AND status IN ('pending', 'in_progress')`;
        await Bun.sleep(5);
      }
    })();
    const res = await post(id, 'start');
    stop = true; await finisher;

    expect(await ops(id)).toContain('sandbox.start');
    expect(res.status).toBe(200);
    expect((await row(id)).state).toBe('starting');
  });
});
