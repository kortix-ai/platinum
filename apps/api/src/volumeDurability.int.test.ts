// The durability barrier and the sync surface, against a real database and
// the real routes.
//
// What is actually being defended here is honesty. The barrier has no staging
// queue to drain — an acknowledged close()/fsync() on this deployment is
// already accepted by the durable store — so every failure mode this feature
// can have is a failure of CLAIM, not of plumbing:
//
//   • a receipt that quietly grows to cover writes it never saw;
//   • a timeout reported as success, or as failure;
//   • "verified" surviving a restore that replaced the volume's contents;
//   • a second receipt minted because a retry lost its answer; and
//   • a storage implementation name leaking into a customer's payload.
//
// Each of those has a test below, and each asserts the observable payload
// rather than an internal function's return value.
//
// Run: `DATABASE_URL=postgres://…/pt_uv_barrier bun test src/volumeDurability.int.test.ts`
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { volumesRoute } from './api/volumes';
import { reconcileVolumeBarriers } from './volumeDurability';

let pg: ReturnType<typeof postgres>;
let orgId: string, otherOrgId: string, hostId: string, staleHostId: string;
let sandboxId: string, secondSandboxId: string, templateId: string;

let sequence = 0;
const unique = (kind: string) => `vbar_${kind}_${process.pid}_${sequence++}`;
const fingerprint = 'd'.repeat(64), bootstrapHash = 'e'.repeat(64);
const priorEnv = {
  PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT,
};

/** Mount the route behind an injectable auth context, exactly as server.ts does. */
const appAs = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/v1/volumes', volumesRoute as any);
  return app;
};
const asOrg = (org: string) => appAs({ orgId: org, role: 'user', userId: `user_${org}` });
const json = async (r: Response) => ({ status: r.status, body: await r.json() as any });

const post = (org: string, path: string, key?: string) => asOrg(org).request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
  body: '{}',
});
const get = (org: string, path: string) => asOrg(org).request(path);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  otherOrgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  staleHostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
  secondSandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
  Object.assign(process.env, {
    PT_JUICEFS_ENVIRONMENT: 'development',
    PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev',
    PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrapHash,
  });
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development'`;
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrapHash}, ${fingerprint}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
});

async function clean() {
  await pg`DELETE FROM volume_barriers WHERE org_id IN (${orgId}, ${otherOrgId})`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id IN (${sandboxId}, ${secondSandboxId})`;
  await pg`DELETE FROM volumes WHERE org_id IN (${orgId}, ${otherOrgId})`;
  await pg`DELETE FROM audit_events WHERE org_id IN (${orgId}, ${otherOrgId})`;
}

beforeEach(async () => {
  if (!pg) return;
  await clean();
  // A machine that is up and reporting the same storage binding the control
  // plane holds. Everything below that expects `settled` depends on this being
  // real machine-reported state, not an assumption.
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${fingerprint}, last_heartbeat = now()
            WHERE id = ${hostId}`;
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${fingerprint},
                            last_heartbeat = now() - interval '10 minutes' WHERE id = ${staleHostId}`;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await clean();
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${sandboxId}, ${secondSandboxId})`;
  await pg`DELETE FROM sandboxes WHERE id IN (${sandboxId}, ${secondSandboxId})`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await cleanupOrg(pg, otherOrgId);
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${staleHostId})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${fingerprint}`;
  await pg.end();
});

async function makeVolume(opts: { org?: string; driver?: string; generation?: number } = {}): Promise<string> {
  const id = unique('vol');
  const driver = opts.driver ?? 'juicefs';
  await pg`INSERT INTO volumes (id, org_id, size_gb, name, type, driver, kind, state, generation, storage_config_fingerprint, mount_path)
           VALUES (${id}, ${opts.org ?? orgId}, 1, ${id}, ${driver === 'local' ? 'local' : 'shared'}, ${driver},
                   'volume', 'available', ${opts.generation ?? 1},
                   ${driver === 'local' ? null : fingerprint}, '/mnt/data')`;
  return id;
}

async function attach(volumeId: string, opts: { sandbox?: string; host?: string; mount?: string; mode?: string } = {}): Promise<string> {
  const id = unique('att');
  await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch)
           VALUES (${id}, ${volumeId}, ${opts.sandbox ?? sandboxId}, ${opts.host ?? hostId},
                   ${opts.mount ?? `/mnt/${id}`}, ${opts.mode ?? 'rw'}, 'attached', 'juicefs', 1)`;
  return id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Coverage semantics: the receipt must never grow.
// ─────────────────────────────────────────────────────────────────────────────

dbTest('a receipt names what it covers, and nothing closed after it is ever added', async () => {
  const volumeId = await makeVolume();
  const first = await attach(volumeId);

  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'cover-key-0001'));
  expect(taken.status).toBe(201);
  expect(taken.body.state).toBe('settled');
  expect(taken.body.generation).toBe(1);
  expect(taken.body.covers.writes).toBe('closed-or-fsynced-before-accepted-at');
  expect(taken.body.attachments_at_barrier.map((a: any) => a.attachment_id)).toEqual([first]);

  // A second writer arrives AFTER the barrier was accepted and writes. The
  // receipt is re-read and must be byte-identical: a receipt that silently
  // widened would report two attachments here, and a caller acting on it would
  // believe work it never covered was verified.
  await Bun.sleep(5);
  const later = await attach(volumeId, { sandbox: secondSandboxId });
  // Re-drive settling too — the path a restart takes — to prove that neither
  // the poll nor the reconciler can widen a receipt.
  await reconcileVolumeBarriers();

  const reread = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`));
  expect(reread.status).toBe(200);
  expect(reread.body.attachments_at_barrier.map((a: any) => a.attachment_id)).toEqual([first]);
  expect(reread.body.covers).toEqual(taken.body.covers);
  expect(reread.body.settled_at).toBe(taken.body.settled_at);

  // A NEW barrier, taken now, covers a strictly later instant and sees both.
  const second = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'cover-key-0002'));
  expect(second.status).toBe(201);
  expect(new Date(second.body.covers.accepted_at).getTime())
    .toBeGreaterThan(new Date(taken.body.covers.accepted_at).getTime());
  expect(second.body.attachments_at_barrier.map((a: any) => a.attachment_id).sort()).toEqual([first, later].sort());
});

dbTest('the receipt says out loud what it does not cover', async () => {
  const volumeId = await makeVolume();
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'excludes-key-001'));
  const covers = taken.body.covers;
  // Bytes still in a sandbox's page cache, and anything closed later, are
  // named on the RECEIPT — not left to documentation a caller never reads.
  expect(covers.excludes.join(' ')).toContain('not yet closed');
  expect(covers.excludes.join(' ')).toContain('closed after accepted_at');
  expect(covers.durability).toEqual({ buffered: 'not-observable', durable: 'on-close', replicated: 'unavailable' });
  // The three things a receipt like this is most often mistaken for.
  expect(covers.not_implied.join(' ')).toContain('not a capture of every write');
  expect(covers.not_implied.join(' ')).toContain('atomic multi-file snapshot');
  expect(covers.not_implied.join(' ')).toContain('crash-safe');
  // And it does not overstate how it was checked.
  expect(covers.verified_by).toContain('no file contents were read back');
});

dbTest('taking a barrier blocks no writer and takes no lease', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId);
  const before = await pg`SELECT write_locked FROM volumes WHERE id = ${volumeId}`;

  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'nolock-key-0001'));
  expect(taken.status).toBe(201);

  const [after] = await pg`SELECT write_locked FROM volumes WHERE id = ${volumeId}`;
  expect(after.write_locked).toBe(before[0]!.write_locked);
  const [leases] = await pg`SELECT count(*)::int AS n FROM volume_write_leases WHERE volume_id = ${volumeId}`;
  expect(leases.n).toBe(0);
  // A second attachment can still be created and a second barrier taken while
  // the first exists: nothing serialises on a barrier.
  await attach(volumeId, { sandbox: secondSandboxId });
  expect((await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'nolock-key-0002'))).status).toBe(201);
});

// ─────────────────────────────────────────────────────────────────────────────
// Idempotency.
// ─────────────────────────────────────────────────────────────────────────────

dbTest('the same key returns the same receipt and never a second one', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId);
  const first = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'replay-key-00001'));
  const replay = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'replay-key-00001'));

  expect(first.status).toBe(201);
  // A replay is not a creation: it answers 200 with the SAME receipt, same
  // covered instant, same settled_at.
  expect(replay.status).toBe(200);
  expect(replay.body.barrier_id).toBe(first.body.barrier_id);
  expect(replay.body.covers.accepted_at).toBe(first.body.covers.accepted_at);
  expect(replay.body.settled_at).toBe(first.body.settled_at);
  const [rows] = await pg`SELECT count(*)::int AS n FROM volume_barriers WHERE volume_id = ${volumeId}`;
  expect(rows.n).toBe(1);
});

dbTest('a missing or malformed Idempotency-Key is refused before anything is written', async () => {
  const volumeId = await makeVolume();
  const missing = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`));
  expect(missing.status).toBe(400);
  expect(missing.body.code).toBe('idempotency_key_required');

  const short = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'ab'));
  expect(short.status).toBe(400);
  expect(short.body.code).toBe('idempotency_key_invalid');

  const [rows] = await pg`SELECT count(*)::int AS n FROM volume_barriers WHERE volume_id = ${volumeId}`;
  expect(rows.n).toBe(0);
});

dbTest('the same key on a different volume is a conflict, not a silent second receipt', async () => {
  const a = await makeVolume(), b = await makeVolume();
  expect((await json(await post(orgId, `/v1/volumes/${a}/barriers`, 'crosskey-000001'))).status).toBe(201);
  const collision = await json(await post(orgId, `/v1/volumes/${b}/barriers`, 'crosskey-000001'));
  expect(collision.status).toBe(409);
  expect(collision.body.code).toBe('idempotency_key_reused');
  const [rows] = await pg`SELECT count(*)::int AS n FROM volume_barriers WHERE volume_id = ${b}`;
  expect(rows.n).toBe(0);
});

dbTest('a key older than the replay window is refused rather than answered with a stale receipt', async () => {
  const volumeId = await makeVolume();
  const first = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'ageing-key-0001'));
  await pg`UPDATE volume_barriers SET accepted_at = now() - interval '25 hours', created_at = now() - interval '25 hours'
            WHERE id = ${first.body.barrier_id}`;

  const late = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'ageing-key-0001'));
  // Handing back a day-old receipt for a request made now would be the exact
  // dishonesty this surface exists to prevent — and so would minting a second
  // barrier under a key the caller thinks identifies the first.
  expect(late.status).toBe(409);
  expect(late.body.code).toBe('idempotency_key_expired');
  const [rows] = await pg`SELECT count(*)::int AS n FROM volume_barriers WHERE volume_id = ${volumeId}`;
  expect(rows.n).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────
// Restart, timeout, and the states that must never be invented.
// ─────────────────────────────────────────────────────────────────────────────

dbTest('a control-plane restart re-drives a receipt left pending', async () => {
  const volumeId = await makeVolume();
  const attachmentId = await attach(volumeId);
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'redrive-key-0001'));

  // Exactly the row a process that died between committing the receipt and
  // answering would leave behind.
  await pg`UPDATE volume_barriers SET state = 'pending', settled_at = NULL, reason = NULL
            WHERE id = ${taken.body.barrier_id}`;
  expect((await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`))).body.state)
    .not.toBe('settled');

  await reconcileVolumeBarriers();

  const settled = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`));
  expect(settled.body.state).toBe('settled');
  expect(settled.body.settled_at).not.toBeNull();
  expect(settled.body.attachments_at_barrier[0]).toMatchObject({ attachment_id: attachmentId, verification: 'confirmed' });
});

dbTest('a check that cannot be completed times out to uncertain — never failed, never settled', async () => {
  const volumeId = await makeVolume();
  // The machine serving the covered attachment has stopped reporting.
  await attach(volumeId, { host: staleHostId });

  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'timeout-key-0001'));
  // Inside the window it is still pending: we have not concluded anything.
  expect(taken.status).toBe(201);
  expect(taken.body.state).toBe('pending');
  expect(taken.body.settled_at).toBeNull();
  expect(taken.body.poll_after_ms).toBe(500);

  await pg`UPDATE volume_barriers SET settle_deadline_at = now() - interval '1 second' WHERE id = ${taken.body.barrier_id}`;
  await reconcileVolumeBarriers();

  const after = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`));
  expect(after.body.state).toBe('uncertain');
  expect(after.body.reason).toBe('machine_unreachable');
  // The distinction the whole feature rests on: we do not know, and we say so.
  expect(after.body.state).not.toBe('failed');
  expect(after.body.settled_at).toBeNull();
});

dbTest('a machine bound to different storage cannot confirm anything', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId);
  await pg`UPDATE hosts SET juicefs_config_fingerprint = ${'f'.repeat(64)} WHERE id = ${hostId}`;

  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'binding-key-0001'));
  expect(taken.body.state).toBe('pending');
  await pg`UPDATE volume_barriers SET settle_deadline_at = now() - interval '1 second' WHERE id = ${taken.body.barrier_id}`;
  await reconcileVolumeBarriers();

  const after = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`));
  expect(after.body.state).toBe('uncertain');
  expect(after.body.reason).toBe('storage_binding_unconfirmed');
});

dbTest('a restore under a pending receipt fails it — what it would have covered is gone', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId, { host: staleHostId });
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'genfail-key-0001'));
  expect(taken.body.state).toBe('pending');

  await pg`UPDATE volumes SET generation = 2 WHERE id = ${volumeId}`;
  await reconcileVolumeBarriers();

  const after = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`));
  // Positive evidence that the claim can never be made is `failed`. It is a
  // different statement from "we could not check", which is `uncertain`.
  expect(after.body.state).toBe('failed');
  expect(after.body.reason).toBe('generation_advanced');
});

dbTest('a fleet-wide storage recovery makes coverage unattestable, not failed', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId);
  // Every machine is healthy and bound. The reason the claim cannot be made is
  // that the filesystem as a whole is mid-incident, and a receipt issued now
  // would be a statement about a state nobody can vouch for.
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs (namespace, incident_id, source_host_id, lease_id, state)
           VALUES ('development', ${unique('inc')}, ${hostId}, ${unique('lease')}, 'repairing')`;
  try {
    const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'recovery-key-0001'));
    expect(taken.body.state).toBe('pending');
    await pg`UPDATE volume_barriers SET settle_deadline_at = now() - interval '1 second' WHERE id = ${taken.body.barrier_id}`;
    await reconcileVolumeBarriers();
    const after = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`));
    expect(after.body.state).toBe('uncertain');
    expect(after.body.reason).toBe('storage_recovery_in_progress');
  } finally {
    await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  }
});

dbTest('a volume deleted under a pending receipt fails it', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId, { host: staleHostId });
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'deleted-key-0001'));
  expect(taken.body.state).toBe('pending');

  await pg`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${volumeId}`;
  await reconcileVolumeBarriers();

  const [row] = await pg`SELECT state, reason FROM volume_barriers WHERE id = ${taken.body.barrier_id}`;
  // There is no longer anything the receipt could describe. That is positive
  // evidence, so it is `failed` — not `uncertain`, which would invite a retry.
  expect(row).toMatchObject({ state: 'failed', reason: 'volume_deleted' });
});

dbTest('a poll may long-poll, and says when to come back', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId, { host: staleHostId });
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'longpoll-key-001'));
  const started = Date.now();
  const polled = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}?wait_ms=200`));
  expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  expect(polled.body.state).toBe('pending');
  expect(polled.body.poll_after_ms).toBe(500);
});

// ─────────────────────────────────────────────────────────────────────────────
// The sync surface.
// ─────────────────────────────────────────────────────────────────────────────

dbTest('sync never reports verified without a current-generation receipt', async () => {
  const volumeId = await makeVolume();
  const attachmentId = await attach(volumeId);

  const fresh = await json(await get(orgId, `/v1/volumes/${volumeId}/sync`));
  expect(fresh.status).toBe(200);
  // A healthy, confirmed attachment is NOT proof. Only a receipt is.
  expect(fresh.body.attachments[0]).toMatchObject({ attachment_id: attachmentId, verification: 'confirmed' });
  expect(fresh.body.state).toBe('unverified');
  expect(fresh.body.verified_through).toBeNull();
  expect(fresh.body.last_settled_barrier).toBeNull();

  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'syncstate-key-01'));
  expect(taken.body.state).toBe('settled');

  const verified = await json(await get(orgId, `/v1/volumes/${volumeId}/sync`));
  expect(verified.body.state).toBe('verified');
  expect(verified.body.verified_through).toBe(taken.body.covers.accepted_at);
  expect(verified.body.last_settled_barrier).toMatchObject({ barrier_id: taken.body.barrier_id, generation: 1, current: true });
});

dbTest('a generation bump invalidates a settled receipt', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId);
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'stale-key-000001'));
  expect((await json(await get(orgId, `/v1/volumes/${volumeId}/sync`))).body.state).toBe('verified');

  // A restore replaced the contents. The old receipt is still a true statement
  // about a generation that no longer exists — and proves nothing about now.
  await pg`UPDATE volumes SET generation = 2 WHERE id = ${volumeId}`;

  const after = await json(await get(orgId, `/v1/volumes/${volumeId}/sync`));
  expect(after.body.generation).toBe(2);
  expect(after.body.state).toBe('unverified');
  expect(after.body.verified_through).toBeNull();
  expect(after.body.last_settled_barrier).toMatchObject({ barrier_id: taken.body.barrier_id, generation: 1, current: false });
  // And the receipt itself is untouched: it still says what it always said.
  const receipt = await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`));
  expect(receipt.body.state).toBe('settled');
  expect(receipt.body.generation).toBe(1);
});

dbTest('sync reports an unconfirmed attachment as unconfirmed, not as durable', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId, { host: staleHostId });
  const body = (await json(await get(orgId, `/v1/volumes/${volumeId}/sync`))).body;
  expect(body.attachments[0].writes).toEqual({ buffered: 'not-observable', durable: 'unconfirmed', replicated: 'unavailable' });
  expect(body.attachments[0].reason).toBe('machine_unreachable');
  expect(body.state).toBe('unverified');
});

dbTest('sync surfaces the last error without ever calling it verified', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId, { host: staleHostId });
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'syncerr-key-0001'));
  await pg`UPDATE volume_barriers SET settle_deadline_at = now() - interval '1 second' WHERE id = ${taken.body.barrier_id}`;
  await reconcileVolumeBarriers();

  const body = (await json(await get(orgId, `/v1/volumes/${volumeId}/sync`))).body;
  expect(body.state).toBe('uncertain');
  expect(body.error).toMatchObject({ code: 'machine_unreachable', barrier_id: taken.body.barrier_id, state: 'uncertain' });
  expect(body.verified_through).toBeNull();
});

dbTest('a volume with no remote durable store is refused a barrier, with a code', async () => {
  const volumeId = await makeVolume({ driver: 'local' });
  const refused = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'localvol-key-001'));
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('volume_barrier_unsupported');
  // The refusal carries the reason rather than a bare error: the volume's
  // bytes live on one machine's disk, so there is nothing to attest.
  expect(refused.body.durability).toMatchObject({ class: 'single-machine-disk', barrier_supported: false, replicated: 'unavailable' });

  const sync = await json(await get(orgId, `/v1/volumes/${volumeId}/sync`));
  expect(sync.body.state).toBe('unverifiable');
  expect(sync.body.durability.verification).toBe('unavailable');
});

// ─────────────────────────────────────────────────────────────────────────────
// Tenancy and vocabulary.
// ─────────────────────────────────────────────────────────────────────────────

dbTest('every barrier surface is org-scoped', async () => {
  const volumeId = await makeVolume();
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'tenancy-key-0001'));

  expect((await post(otherOrgId, `/v1/volumes/${volumeId}/barriers`, 'tenancy-key-0002')).status).toBe(404);
  expect((await get(otherOrgId, `/v1/volumes/${volumeId}/barriers/${taken.body.barrier_id}`)).status).toBe(404);
  expect((await get(otherOrgId, `/v1/volumes/${volumeId}/sync`)).status).toBe(404);
  // A receipt id is not a bearer token for another tenant's volume either.
  const theirs = await makeVolume({ org: otherOrgId });
  expect((await get(otherOrgId, `/v1/volumes/${theirs}/barriers/${taken.body.barrier_id}`)).status).toBe(404);
});

dbTest('no storage implementation name reaches a customer payload', async () => {
  const volumeId = await makeVolume();
  await attach(volumeId, { host: staleHostId });
  const local = await makeVolume({ driver: 'local' });

  const payloads = [
    await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'vocab-key-000001')),
    await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`)),                       // 400
    await json(await post(orgId, `/v1/volumes/${local}/barriers`, 'vocab-key-000002')),      // 409
    await json(await get(orgId, `/v1/volumes/${volumeId}/sync`)),
    await json(await get(orgId, `/v1/volumes/${local}/sync`)),
  ];
  const barrierId = payloads[0]!.body.barrier_id;
  payloads.push(await json(await get(orgId, `/v1/volumes/${volumeId}/barriers/${barrierId}`)));

  // A tenant never chose the storage implementation and cannot act on its
  // name. Leaking one turns a durability answer into an invitation to search
  // the internet for someone else's failure modes.
  for (const payload of payloads) {
    const text = JSON.stringify(payload.body).toLowerCase();
    for (const banned of ['juicefs', 'lix', 'virtiofs', 'object_fuse']) {
      expect(text.includes(banned), `${banned} leaked into ${text.slice(0, 200)}`).toBe(false);
    }
    // And no "synced"/"in sync" wording either: this surface reports what a
    // receipt proved, and those words claim something it never proved. The
    // word boundary matters — `fsynced` is the mechanism and is allowed.
    expect(/\bsynced\b/.test(text), `"synced" in ${text.slice(0, 200)}`).toBe(false);
    expect(text).not.toContain('in_sync');
    expect(text).not.toContain('up_to_date');
  }
});

dbTest('taking a barrier is audited against the volume', async () => {
  const volumeId = await makeVolume();
  const taken = await json(await post(orgId, `/v1/volumes/${volumeId}/barriers`, 'audit-key-000001'));
  const [row] = await pg`SELECT action, resource_type, resource_id, metadata FROM audit_events
                          WHERE org_id = ${orgId} AND resource_id = ${volumeId} ORDER BY created_at DESC LIMIT 1`;
  expect(row).toMatchObject({ action: 'volume.barrier', resource_type: 'volume', resource_id: volumeId });
  expect((row!.metadata as any).barrier_id).toBe(taken.body.barrier_id);
});
