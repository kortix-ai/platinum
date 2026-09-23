// Defect D4 — a Shared Volume delete parked for manual recovery was invisible
// to its owner, unrecoverable by an operator, and silently held one of the
// organization's volume slots. Three of them took 3 of 5 slots on the rig and
// had to be cleared with hand-written SQL.
//
// Every case below seeds the exact durable shape the rig produced: a `delete`
// operation `state='uncertain'` with `manual_required_at` set and
// `manual_resolution='namespace_mutation'`, over a volume stuck `deleting`
// with `deletion_error` NULL.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { cfgJson, K, loadConfig, setConfig } from '../config';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { juicefsRecoveryResolveRoute } from './juicefsRecoveryResolve';
import { publicVolume } from './volumeApiModels';
import { admitJuicefsVolumeCreate, JuicefsVolumeLimitError } from '../juicefsVolumeQuota';
import {
  refreshParkedJuicefsVolumeNotices,
  VOLUME_DELETE_ABANDONED,
  VOLUME_DELETE_AWAITING_RECOVERY,
} from '../juicefsParkedRecovery';
// The resolution lives in its own module so the volume-cap admission path can
// import the leaf above without pulling this graph; see that file's header.
import '../juicefsParkedResolution';
import type { AuthCtx } from '../auth';

let pg: ReturnType<typeof postgres> | null = null;
let originalOverrides: Record<string, unknown> = {};
const orgs: string[] = [];
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

/** Engine names that must never reach a customer-facing payload. */
const ENGINE_WORDS = ['juicefs', 'lix', 'virtiofs', 'object_fuse'];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  originalOverrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
});

afterAll(async () => {
  if (!pg) return;
  for (const orgId of orgs) {
    await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM juicefs_usage_evidence_watermarks WHERE org_id = ${orgId}`;
    await pg`DELETE FROM juicefs_volume_rate_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await setConfig(K.ORG_OVERRIDES, originalOverrides, 'juicefsRecoveryResolve.int.test.restore');
  await loadConfig();
  await pg.end();
});

async function org(): Promise<string> {
  const id = await makeOrg(pg!);
  orgs.push(id);
  return id;
}

/** A Shared Volume mid-delete, exactly as the API leaves it. */
async function deletingVolume(orgId: string, opts: { state?: string } = {}): Promise<string> {
  const id = uniq('vol_d4');
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, generation,
              inode_quota, storage_config_fingerprint, deletion_started_at, deletion_error)
            VALUES (${id}, ${orgId}, ${id}, 'shared', 'juicefs', 1, ${opts.state ?? 'deleting'}, 1,
              1000, ${'0'.repeat(64)}, now(), NULL)`;
  return id;
}

/** The park: attempts spent, outcome unknown, waiting for a human. */
async function parkedDelete(orgId: string, volumeId: string, opts: { state?: string; manual?: boolean } = {}): Promise<string> {
  const id = uniq('jfop_d4');
  await pg!`INSERT INTO juicefs_volume_operations
            (id, org_id, volume_id, kind, idempotency_key, request_hash, state, attempt,
             manual_required_at, manual_resolution, error, expected)
            VALUES (${id}, ${orgId}, ${volumeId}, 'delete', ${uniq('idem')}, ${'a'.repeat(64)},
              ${opts.state ?? 'uncertain'}, 4,
              ${opts.manual === false ? null : new Date()},
              ${opts.manual === false ? null : 'namespace_mutation'},
              'JuiceFS operation exhausted its bounded retries and requires manual recovery',
              ${pg!.json({ volumeId, volumeGeneration: 1, priorState: 'available' })})`;
  return id;
}

function call(path: string, opts: { role?: string; method?: string; body?: unknown } = {}) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId: 'org_admin', apiKeyId: 'admin-token', role: opts.role ?? 'admin' } as AuthCtx);
    await next();
  });
  app.route('/v1/admin', juicefsRecoveryResolveRoute);
  return app.request(`/v1/admin${path}`, {
    method: opts.method ?? 'GET',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

const resolve = (id: string, outcome: string, note?: string) =>
  call(`/juicefs/parked-operations/${id}/resolve`, { method: 'POST', body: { outcome, ...(note ? { note } : {}) } });

const volumeRow = async (id: string) =>
  (await pg!`SELECT state, deleted_at, deletion_completed_at, deletion_error, deletion_started_at
               FROM volumes WHERE id = ${id}`)[0] as any;

const opRow = async (id: string) =>
  (await pg!`SELECT state, error, manual_required_at, manual_resolution, completed_at
               FROM juicefs_volume_operations WHERE id = ${id}`)[0] as any;

// ── 1. it is findable ────────────────────────────────────────────────────────

dbTest('a parked delete is listed with the facts an operator triages on', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  const opId = await parkedDelete(orgId, volumeId);

  const res = await call('/juicefs/parked-operations?limit=200');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  const row = body.operations.find((o: any) => o.operation_id === opId);
  expect(row).toBeTruthy();
  expect(row).toMatchObject({
    kind: 'delete', state: 'uncertain', org_id: orgId, volume_id: volumeId,
    manual_resolution: 'namespace_mutation', attempt: 4,
    resolvable: true, holding_volume_slot: true, volume_state: 'deleting',
  });
  expect(typeof row.parked_age_seconds).toBe('number');
  expect(row.manual_required_at).toBeTruthy();
});

dbTest('the parked list is super-admin only', async () => {
  const res = await call('/juicefs/parked-operations', { role: 'user' });
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ code: 'forbidden' });
});

// ── 2. the owner is told ─────────────────────────────────────────────────────

dbTest('the tenant payload explains the parked delete and names no storage engine', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  await parkedDelete(orgId, volumeId);

  // BEFORE: `deleting` with no error — the shape measured on the rig.
  expect((await volumeRow(volumeId)).deletion_error).toBeNull();

  const swept = await refreshParkedJuicefsVolumeNotices();
  expect(swept.marked).toBeGreaterThanOrEqual(1);

  const row = await volumeRow(volumeId);
  expect(row.state).toBe('deleting');
  expect(row.deletion_error).toBe(VOLUME_DELETE_AWAITING_RECOVERY);

  // The public serializer is what a tenant actually receives.
  const payload = publicVolume({
    id: volumeId, name: volumeId, type: 'shared', driver: 'juicefs', sizeGb: 1,
    state: row.state, deletionError: row.deletion_error, deletionStartedAt: row.deletion_started_at,
  });
  expect(payload.deletion_error).toBe(VOLUME_DELETE_AWAITING_RECOVERY);
  for (const word of ENGINE_WORDS) {
    expect(String(payload.deletion_error).toLowerCase()).not.toContain(word);
  }
});

dbTest('the notice clears itself when the operation stops being parked', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  const opId = await parkedDelete(orgId, volumeId);
  await refreshParkedJuicefsVolumeNotices();
  expect((await volumeRow(volumeId)).deletion_error).toBe(VOLUME_DELETE_AWAITING_RECOVERY);

  // An operator resumed it: it is being re-driven again, so the tenant should
  // no longer be told a human is needed.
  await pg!`UPDATE juicefs_volume_operations SET state = 'dispatched', manual_required_at = NULL WHERE id = ${opId}`;
  const swept = await refreshParkedJuicefsVolumeNotices();
  expect(swept.cleared).toBeGreaterThanOrEqual(1);
  expect((await volumeRow(volumeId)).deletion_error).toBeNull();
});

dbTest('the sweep never overwrites a real failure message with the softer notice', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  await pg!`UPDATE volumes SET deletion_error = 'the real failure' WHERE id = ${volumeId}`;
  await parkedDelete(orgId, volumeId);
  await refreshParkedJuicefsVolumeNotices();
  expect((await volumeRow(volumeId)).deletion_error).toBe('the real failure');
});

// ── 3. an operator can end it, both ways ─────────────────────────────────────

dbTest('asserting the namespace is gone settles the delete and frees the slot', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  const opId = await parkedDelete(orgId, volumeId);
  await refreshParkedJuicefsVolumeNotices();

  const res = await resolve(opId, 'namespace_removed', 'checked the export on em-trusting-jang');
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    ok: true, applied: true, outcome: 'namespace_removed',
    volume_id: volumeId, volume_state: 'deleted', volume_slot_freed: true,
  });

  const volume = await volumeRow(volumeId);
  expect(volume.state).toBe('deleted');
  expect(volume.deleted_at).not.toBeNull();
  expect(volume.deletion_completed_at).not.toBeNull();
  expect(volume.deletion_error).toBeNull();

  const op = await opRow(opId);
  expect(op.state).toBe('succeeded');
  expect(op.manual_required_at).toBeNull();
  expect(op.completed_at).not.toBeNull();

  // The slot is back: nothing parked, nothing counted.
  const [held] = await pg!`SELECT count(*)::int AS count FROM volumes
    WHERE org_id = ${orgId} AND driver = 'juicefs' AND deleted_at IS NULL`;
  expect(held.count).toBe(0);

  // And the decision is on the audit trail with the operator's assertion.
  const [audited] = await pg!`SELECT action, resource_id, metadata FROM audit_events
    WHERE org_id = ${orgId} AND action = 'juicefs.parked_operation_resolved'`;
  expect(audited).toBeTruthy();
  expect(audited.resource_id).toBe(opId);
  expect(audited.metadata).toMatchObject({
    outcome: 'namespace_removed', volume_id: volumeId, volume_slot_freed: true,
    note: 'checked the export on em-trusting-jang',
  });
});

dbTest('asserting the namespace survives returns the volume to service', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  const opId = await parkedDelete(orgId, volumeId);
  await refreshParkedJuicefsVolumeNotices();

  const res = await resolve(opId, 'namespace_retained');
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    ok: true, applied: true, outcome: 'namespace_retained',
    volume_state: 'available', volume_slot_freed: false,
  });

  const volume = await volumeRow(volumeId);
  expect(volume.state).toBe('available');
  expect(volume.deleted_at).toBeNull();
  expect(volume.deletion_started_at).toBeNull();
  // Not silently alive: the tenant is told the delete did not happen.
  expect(volume.deletion_error).toBe(VOLUME_DELETE_ABANDONED);
  for (const word of ENGINE_WORDS) expect(VOLUME_DELETE_ABANDONED).not.toContain(word);

  const op = await opRow(opId);
  expect(op.state).toBe('cancelled');
  expect(op.manual_required_at).toBeNull();
  expect(op.error).toContain('operator asserted');
});

// ── 4. idempotence and refusal ───────────────────────────────────────────────

dbTest('a second resolution asserting the same outcome is idempotent', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  const opId = await parkedDelete(orgId, volumeId);

  const first = await resolve(opId, 'namespace_removed');
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ applied: true });

  const second = await resolve(opId, 'namespace_removed');
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({ applied: false, volume_state: 'deleted' });

  // Nothing moved on the replay: one tombstone, one completion.
  const volume = await volumeRow(volumeId);
  expect(volume.state).toBe('deleted');
  expect((await opRow(opId)).state).toBe('succeeded');
});

dbTest('asserting the opposite outcome on a resolved operation is a conflict, not a flip', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  const opId = await parkedDelete(orgId, volumeId);
  expect((await resolve(opId, 'namespace_removed')).status).toBe(200);

  const contradiction = await resolve(opId, 'namespace_retained');
  expect(contradiction.status).toBe(409);
  expect(await contradiction.json()).toMatchObject({ code: 'juicefs_operation_resolution_conflict' });
  expect((await volumeRow(volumeId)).state).toBe('deleted');
});

dbTest('an operation that is not parked is refused', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  // Still in flight: the host may yet answer, and resolving would race it.
  const opId = await parkedDelete(orgId, volumeId, { state: 'dispatched', manual: false });

  const res = await resolve(opId, 'namespace_removed');
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: 'juicefs_operation_not_parked' });
  expect((await volumeRow(volumeId)).state).toBe('deleting');
});

dbTest('an unknown operation is a 404 and an unknown outcome is a 400', async () => {
  expect((await resolve('jfop_does_not_exist', 'namespace_removed')).status).toBe(404);
  const bad = await resolve('jfop_does_not_exist', 'delete_it_probably');
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ code: 'bad_request' });
});

dbTest('a resolution whose volume moved generation loses its fence', async () => {
  const orgId = await org();
  const volumeId = await deletingVolume(orgId);
  const opId = await parkedDelete(orgId, volumeId);
  await pg!`UPDATE volumes SET generation = 2 WHERE id = ${volumeId}`;

  const res = await resolve(opId, 'namespace_removed');
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: 'juicefs_operation_resolution_fence_lost' });
  expect((await volumeRow(volumeId)).state).toBe('deleting');
  expect((await opRow(opId)).state).toBe('uncertain');
});

// ── 5. the cap explains itself ───────────────────────────────────────────────

dbTest('the volume cap says how many slots are held by a delete awaiting an operator', async () => {
  const orgId = await org();
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, {
    ...overrides,
    [orgId]: {
      tier: 't2', juicefsVolumeMaxCount: 2, juicefsVolumeMaxSizeGiB: 10,
      juicefsVolumeMaxTotalGiB: 100, juicefsVolumeMaxInodes: 100000,
      juicefsVolumeCreatePerMinute: 10, juicefsVolumeCreatePerHour: 100,
    },
  }, 'juicefsRecoveryResolve.int.test');
  await loadConfig();

  // Both of the org's two slots are held by parked deletes.
  for (let i = 0; i < 2; i += 1) {
    const volumeId = await deletingVolume(orgId);
    await parkedDelete(orgId, volumeId);
  }

  const create = () => admitJuicefsVolumeCreate({
    orgId, sizeGiB: 1, inodeQuota: 1000, insertPending: async () => { throw new Error('must not insert'); },
  });
  await expect(create()).rejects.toBeInstanceOf(JuicefsVolumeLimitError);
  const error = await create().then(() => null, (e: unknown) => e as JuicefsVolumeLimitError);
  expect(error).toBeInstanceOf(JuicefsVolumeLimitError);
  if (!error) throw new Error('unreachable');
  expect(error.code).toBe('juicefs_volume_max_count_manual_recovery');
  expect(error.message).toContain('2 of those');
  expect(error.message).toContain('awaiting operator attention');
  // The tenant reads this. It must not name the engine.
  for (const word of ENGINE_WORDS) expect(error.message.toLowerCase()).not.toContain(word);

  // Settle one, and the org can create again — the held-slot explanation is
  // not decoration, it names the action that actually unblocks them.
  const [parked] = await pg!`SELECT id FROM juicefs_volume_operations
    WHERE org_id = ${orgId} AND state = 'uncertain' LIMIT 1`;
  expect((await resolve(parked.id, 'namespace_removed')).status).toBe(200);

  let inserted = false;
  const admitted = await admitJuicefsVolumeCreate({
    orgId, sizeGiB: 1, inodeQuota: 1000, insertPending: async () => { inserted = true; },
  });
  expect(admitted.replayed).toBe(false);
  expect(inserted).toBe(true);
});
