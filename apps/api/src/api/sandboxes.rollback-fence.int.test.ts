// A /start, /resize or /resume that gives its claim back must give back only
// THAT claim. Their refusal branches used to write the old state with
// `WHERE id = $1` and nothing else, so a DELETE that landed between the claim
// and the refusal was overwritten: the row came out 'stopped' (or 'archived')
// with deleted_at set, the "stopped+deleted zombie" api/hosts.ts names as a prod
// drift source, which auto-stop and the reconciler then targeted. The /start
// relocation branch had the same bug in prod on 2026-10-13 and got
// dropStartClaim; these are the siblings it left behind.
//
// HOW THE RACE IS DRIVEN. A trigger, installed for this file only, tombstones a
// named row the instant the route's claim moves it (exactly what DELETE writes:
// state 'stopping' and deleted_at). Every route statement after the claim then
// sees what a request that lost that race sees. The real route, a real Hono
// app, real Postgres; the assertions read the row the route left.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const post = (path: string, body?: unknown) => app.request(path, {
  method: 'POST',
  ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
});

async function host(o: { alive?: boolean; cpuTotal?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = ${o.cpuTotal ?? 64}, ram_total_mb = 262144, disk_total_gb = 2000,
      gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`fence-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      last_heartbeat = ${o.alive === false ? pg!`now() - interval '10 minutes'` : pg!`now()`},
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${id}`;
  return id;
}

async function box(hostId: string, state = 'stopped', o: { error?: string | null; refs?: boolean } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes SET state = ${state}, internal_ip = '10.42.7.7', error_message = ${o.error ?? null},
           vsock_cid = ${710_000 + sbxIds.length}, cpu = 1, ram_mb = 512, disk_gb = 2,
           started_at = now() - interval '2 hours', stopped_at = now() - interval '1 hour', region = 'test-dc'
     WHERE id = ${id}`;
  // A local stop-snap: what sends /start down its resident path.
  if (o.refs) {
    await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = ${`snapshots/vms/${id}/rootfs.manifest`},
                                   snap_refs_mem_key = ${`snapshots/vms/${id}/memory.manifest`}
               WHERE id = ${id}`;
  }
  return id;
}

/** The DELETE that lands right after the route's claim. */
const deleteAfterClaim = (id: string) => pg!`INSERT INTO pt_test_delete_after_claim (id) VALUES (${id})`;

const row = async (id: string) =>
  (await pg!`SELECT state, deleted_at, cpu FROM sandboxes WHERE id = ${id}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  await pg`CREATE TABLE IF NOT EXISTS pt_test_delete_after_claim (id text PRIMARY KEY)`;
  await pg.unsafe(`
    CREATE OR REPLACE FUNCTION pt_test_delete_after_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM pt_test_delete_after_claim WHERE id = NEW.id;
      IF FOUND THEN
        UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = NEW.id;
      END IF;
      RETURN NULL;
    END $$`);
  await pg.unsafe(`
    CREATE OR REPLACE TRIGGER pt_test_delete_after_claim AFTER UPDATE OF state ON sandboxes
      FOR EACH ROW WHEN (NEW.state IN ('starting', 'unarchiving') AND OLD.state IS DISTINCT FROM NEW.state)
      EXECUTE FUNCTION pt_test_delete_after_claim()`);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DROP TRIGGER IF EXISTS pt_test_delete_after_claim ON sandboxes`;
  await pg`DROP FUNCTION IF EXISTS pt_test_delete_after_claim()`;
  await pg`DROP TABLE IF EXISTS pt_test_delete_after_claim`;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${id}`;
    await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

const STALE_IP_REFUSAL = 'guest IP 10.42.7.7 is already reserved on this host — refusing to double-allocate';

/** Three distinct hosts this box started on in the last 10 minutes: the flap guard's trip wire. */
async function hoppedThreeHosts(id: string) {
  for (let i = 0; i < 3; i++) {
    await makeHostCommand(pg!, { hostId: await host(), sandboxId: id }, { op: 'sandbox.start', status: 'done' });
  }
}

describe('a claim given back never overwrites a DELETE that landed after it', () => {
  dbTest('/start: the flap guard hold', async () => {
    const src = await host();
    const id = await box(src, 'stopped', { error: STALE_IP_REFUSAL, refs: true });
    await hoppedThreeHosts(id);
    await deleteAfterClaim(id);
    const res = await post(`/v1/sandboxes/${id}/start`);
    expect((await res.json() as any).code).toBe('resume_flap_guard');
    const r = await row(id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.state).toBe('stopping');
  });

  dbTest('/resize: the capacity refusal', async () => {
    const src = await host({ cpuTotal: 1 });
    const id = await box(src);
    await deleteAfterClaim(id);
    const res = await post(`/v1/sandboxes/${id}/resize`, { cpu: 2 });
    expect(res.status).toBe(503);
    const r = await row(id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.state).toBe('stopping');
  });

  dbTest('/resume: the flap guard hold', async () => {
    const src = await host();
    const id = await box(src, 'stopped', { error: STALE_IP_REFUSAL });
    await hoppedThreeHosts(id);
    await deleteAfterClaim(id);
    const res = await post(`/v1/sandboxes/${id}/resume`);
    expect((await res.json() as any).code).toBe('resume_flap_guard');
    const r = await row(id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.state).toBe('stopping');
  });

  dbTest('/resume: a dead source with no off-host snapshot', async () => {
    const src = await host({ alive: false });
    const id = await box(src);
    await deleteAfterClaim(id);
    const res = await post(`/v1/sandboxes/${id}/resume`);
    expect((await res.json() as any).code).toBe('relocation_snapshot_unavailable');
    const r = await row(id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.state).toBe('stopping');
  });
});

describe('a claim given back returns the row to where it was', () => {
  dbTest('/resize of a failed-start box that is refused capacity stays failed-start', async () => {
    const src = await host({ cpuTotal: 1 });
    const id = await box(src, 'failed-start');
    const res = await post(`/v1/sandboxes/${id}/resize`, { cpu: 2 });
    expect(res.status).toBe(503);
    expect(await row(id)).toMatchObject({ state: 'failed-start', deleted_at: null, cpu: 1 });
  });

  dbTest('/resume: the refusal still releases an undisturbed claim', async () => {
    const src = await host({ alive: false });
    const id = await box(src);
    const res = await post(`/v1/sandboxes/${id}/resume`);
    expect((await res.json() as any).code).toBe('relocation_snapshot_unavailable');
    expect(await row(id)).toMatchObject({ state: 'stopped', deleted_at: null });
  });
});
