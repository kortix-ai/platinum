// POST /v1/sandboxes/:id/restore-from-backup must reach the row it exists for.
//
// THE INCIDENT (2026-08-12 09:31:34). sbx_01KZP370WDB8DGYNAQM1B875VR, org
// org_01KVE121TXMT2H3JW4RAETZ3FV — 14 normal start/stop cycles and 9 completed
// backups over two days, cleanly parked by its owner at 08:03:51 — was
// tombstoned by the reconciler:
//
//   error_message = 'reconcile: stuck starting, guest dead'
//   backup_s3_key = prod/backups/sbx_01KZP370WDB8DGYNAQM1B875VR.tar.zst
//   backup_state  = 'completed'          4.87 GB, taken 07:48:13
//
// The object was still in S3 the next day. The endpoint whose entire purpose is
// "the host-side state is gone, bring this box back from its backup" opened with
//
//   if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', …)
//
// so 4.87 GB of intact customer data had NO API path to it. ?include_deleted on
// the GET did not help either — it was not honoured, and Kortix's own
// recoverInPlace GETs before it restores, which made their recovery branch dead
// code no matter what the POST allowed.
//
// The whole risk of relaxing that 404 is relaxing it too far, so these tests are
// mostly about what must STILL be refused:
//   • another org's tombstone — 404, unchanged, on both the GET and the POST
//   • a tombstone the USER made — 404: delete is not undo
//   • a backup that never finished uploading — 404
//   • a backup whose S3 object has since been purged — 410, loudly, and the row
//     stays a tombstone rather than being resurrected pointing at nothing
//   • an S3 we cannot reach — 503, not 410: "we don't know" is not "it's gone"
//
// Real Postgres, the real Hono route, the real Bun.S3Client signing real HEADs
// against a local stub (no mocks) — so "the object is missing" is answered by
// the same code path prod uses.
//
// Run: bun test src/restoreTombstoned.int.test.ts

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeCreditAccount, cleanupOrg } from './test/factories';

// ── a real S3 endpoint, on loopback ─────────────────────────────────────────
// Bun.S3Client talks path-style to a custom endpoint: HEAD /<bucket>/<key>.
// `PRESENT` is the set of keys this bucket holds; everything else 404s, which
// is exactly what reapS3Keys leaves behind 30 days after a tombstone.
const PRESENT = new Set<string>();
const s3stub = Bun.serve({
  port: 0,
  fetch(req) {
    const key = new URL(req.url).pathname.replace(/^\/[^/]+\//, '');
    return PRESENT.has(key)
      ? new Response(null, { status: 200, headers: { 'content-length': '4870000000' } })
      : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
  },
});
const S3_ENDPOINT = `http://127.0.0.1:${s3stub.port}`;
process.env.PT_S3_ENDPOINT   = S3_ENDPOINT;
process.env.PT_S3_BUCKET     = 'pt-test';
process.env.PT_S3_ACCESS_KEY = 'k';
process.env.PT_S3_SECRET_KEY = 's';
process.env.PT_VOLUME_S3_ENDPOINT = S3_ENDPOINT;
process.env.PT_VOLUME_S3_REGION = 'test-region';
process.env.PT_VOLUME_S3_BUCKET = 'pt-shared-test';
process.env.PT_VOLUME_S3_PREFIX = 'shared-volumes-test';
process.env.PT_VOLUME_S3_ACCESS_KEY = 'volume-k';
process.env.PT_VOLUME_S3_SECRET_KEY = 'volume-s';

const { sandboxesRoute } = await import('./api/sandboxes');
const { K, cfgJson, loadConfig, resetConfig, setConfig } = await import('./config');
const { configuredSharedVolumeFingerprint } = await import('./sharedVolumeHostCapability');

let pg: ReturnType<typeof postgres> | null = null;
const P = process.pid;
const PREFIX = `sbx_tombstone_${P}_`;
const VOLUME_PREFIX = `vol_tombstone_${P}_`;
const HOST_DEAD = `host_tombstone_${P}_dead`;
const HOST_LIVE = `host_tombstone_${P}_live`;
let ORG_A = '', ORG_B = '', TPL = '';
const originalConfig = new Map<string, { present: boolean; value: unknown }>();

// The caller. Role 'org' — NOT 'admin': orgScope() resolves to `true` for the
// bare ADMIN_TOKEN super-admin, which would make every cross-tenant assertion
// below pass for the wrong reason.
let ACTOR = { role: 'org' as const, orgId: '', apiKeyId: null, userId: 'u_test', scopes: undefined };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { ...ACTOR }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const restore = (id: string) => app.request(`/v1/sandboxes/${id}/restore-from-backup`, { method: 'POST' });
const get     = (id: string, q = '') => app.request(`/v1/sandboxes/${id}${q}`);

type Seed = {
  org?: string;
  /** null = never backed up; 'completed'|'pending' = backup_state */
  backup?: 'completed' | 'pending' | null;
  /** the system cause recorded on the row; '' / null = no system cause */
  err?: string | null;
  deleted?: boolean;
  /** put the object in the stub bucket */
  objectInS3?: boolean;
  name?: string | null;
};

async function seed(suffix: string, o: Seed = {}): Promise<string> {
  const { org = ORG_A, backup = 'completed', err = 'reconcile: stuck starting, guest dead',
          deleted = true, objectInS3 = true, name = null } = o;
  const id = PREFIX + suffix;
  const key = `prod/backups/${id}.tar.zst`;
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`
    INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                           region, name, error_message, backup_s3_key, backup_state,
                           backup_s3_bucket, last_backup_at, deleted_at, created_at)
    VALUES (${id}, ${org}, ${TPL}, ${HOST_DEAD}, ${deleted ? 'failed-start' : 'stopped'},
            1, 512, 2, 'test-dc', ${name}, ${err},
            ${backup ? key : null}, ${backup ?? 'none'}, ${backup ? 'pt-test' : null},
            ${backup === 'completed' ? pg!`NOW()` : null},
            ${deleted ? pg!`NOW()` : null}, NOW())`;
  if (objectInS3 && backup) PRESENT.add(key);
  return id;
}

const row = async (id: string) => {
  const [r] = await pg!`SELECT state, deleted_at, host_id, error_message FROM sandboxes WHERE id = ${id}`;
  return r as { state: string; deleted_at: Date | null; host_id: string | null; error_message: string | null };
};
const cmds = async (id: string) =>
  ((await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id}`) as any[]).map((r) => r.op);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await makeHost(pg, { id: HOST_DEAD, state: 'lost' });
  await makeHost(pg, { id: HOST_LIVE, state: 'ready' });
  // A genuinely SCHEDULABLE target, the shape scheduler.ramweight.int.test.ts
  // uses. Without real capacity the restore would bail at 'no capacity' before
  // touching deleted_at, and "refused the tombstone" and "would have restored
  // it" would be indistinguishable — every assertion below would pass vacuously.
  await pg`UPDATE hosts
              SET cpu_total = 240, ram_total_mb = 386303, disk_total_gb = 6000,
                  cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                  proxy_reachable = true, last_heartbeat = now(),
                  shared_volume_v = 1,
                  shared_volume_config_fingerprint = ${configuredSharedVolumeFingerprint()},
                  metadata = jsonb_build_object(
                    'cpu_used_pct', 1.0::float,
                    'diskUsage', jsonb_build_object(
                      'fsTotalBytes', 7450000000000::float,
                      'fsAvailBytes', 4000000000000::float))
            WHERE id = ${HOST_LIVE}`;
  await pg`UPDATE hosts SET state = 'lost' WHERE id <> ${HOST_LIVE} AND state NOT IN ('lost','gone')`;
  ORG_A = await makeOrg(pg, { id: `org_tombstone_${P}_a` });
  ORG_B = await makeOrg(pg, { id: `org_tombstone_${P}_b` });
  // This file exercises a real Shared Volume restore path. The private-beta
  // dispatcher intentionally refuses orgs without an explicit grant, so make
  // the test org eligible and restore the shared local DB config in afterAll.
  await loadConfig();
  for (const key of [K.VOLUMES_ENABLED, K.SHARED_VOLUMES_ENABLED, K.ORG_OVERRIDES]) {
    const rows = await pg`SELECT value FROM app_config WHERE key = ${key}` as any[];
    originalConfig.set(key, rows.length ? { present: true, value: rows[0].value } : { present: false, value: null });
  }
  await setConfig(K.VOLUMES_ENABLED, true, 'restoreTombstoned.int.test');
  await setConfig(K.SHARED_VOLUMES_ENABLED, true, 'restoreTombstoned.int.test');
  const overrides = { ...(cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {}) };
  overrides[ORG_A] = { ...(overrides[ORG_A] || {}), volumes: true, sharedVolumes: true };
  await setConfig(K.ORG_OVERRIDES, overrides, 'restoreTombstoned.int.test');
  await makeCreditAccount(pg, ORG_A, 10_000_000);
  await makeCreditAccount(pg, ORG_B, 10_000_000);
  TPL = await makeTemplate(pg, { id: `tpl_tombstone_${P}` });
});

afterAll(async () => {
  s3stub.stop(true);
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandbox_deletions WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM volumes WHERE id LIKE ${VOLUME_PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST_DEAD}, ${HOST_LIVE})`;
  for (const o of [ORG_A, ORG_B]) if (o) await cleanupOrg(pg, o).catch((e) => console.warn('[cleanup]', e?.message));
  for (const [key, original] of originalConfig) {
    if (original.present) await setConfig(key, original.value, 'restoreTombstoned.int.test.restore');
    else await resetConfig(key, 'restoreTombstoned.int.test.restore');
  }
  await pg.end();
});

beforeEach(async () => {
  ACTOR = { ...ACTOR, orgId: ORG_A };
  PRESENT.clear();
  if (pg) {
    await pg`DELETE FROM host_commands WHERE sandbox_id LIKE ${PREFIX + '%'}`;
    await pg`DELETE FROM sandbox_deletions WHERE sandbox_id LIKE ${PREFIX + '%'}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id LIKE ${PREFIX + '%'}`;
    await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
    await pg`DELETE FROM volumes WHERE id LIKE ${VOLUME_PREFIX + '%'}`;
  }
});

// ── the case that had no API path ───────────────────────────────────────────

dbTest('THE 4.87 GB: a system-destroyed sandbox with a completed backup restores', async () => {
  const id = await seed('incident');
  const res = await restore(id);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.state).toBe('restoring');
  expect(body.undeleted).toBe(true);
  expect(body.host_id).toBe(HOST_LIVE);

  const r = await row(id);
  expect(r.deleted_at).toBeNull();          // the tombstone is CLEARED
  expect(r.state).toBe('restoring');
  expect(r.host_id).toBe(HOST_LIVE);        // re-placed, off the dead host
  expect(r.error_message).toBeNull();

  // The work actually reached the host, carrying the real key.
  expect(await cmds(id)).toContain('sandbox.restore_from_backup');
  const [cmd] = await pg!`SELECT payload FROM host_commands
                           WHERE sandbox_id = ${id} AND op = 'sandbox.restore_from_backup'`;
  expect((cmd as any).payload.s3Key).toBe(`prod/backups/${id}.tar.zst`);
});

dbTest('restore pre-admits the stable Shared attachment identity before the host runs', async () => {
  const id = await seed('shared_manifest');
  const volumeId = `${VOLUME_PREFIX}shared_manifest`;
  const oldAttachmentId = `vatt_tombstone_${P}_old`;
  // Public read-write mounts remain hard-disabled until mounted writes pass
  // through quota-aware accounting. Restore must still preserve and pre-admit
  // the stable attachment identity for the supported read-only path.
  const manifest = [{ volumeId, type: 'shared', mountPath: '/mnt/project', subpath: 'alice', mode: 'ro' }];
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, size_gb, backing_type, state, storage_config_fingerprint)
    VALUES (${volumeId}, ${ORG_A}, ${`restore-shared-${P}`}, 'shared', 10, 'shared_s3', 'available', ${configuredSharedVolumeFingerprint()})
  `;
  await pg!`UPDATE sandboxes
              SET backup_volume_attachment_manifest = ${pg!.json(manifest as any)}
            WHERE id = ${id}`;
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state, attached_at)
    VALUES
      (${oldAttachmentId}, ${volumeId}, ${id}, ${HOST_DEAD}, '/mnt/project', 'alice', 'ro', 'attached', NOW())
  `;

  const res = await restore(id);
  expect(res.status).toBe(200);
  const attachments = await pg!`
    SELECT id, host_id, state, detached_at
      FROM volume_attachments
     WHERE volume_id = ${volumeId}
     ORDER BY created_at
  ` as any[];
  expect(attachments).toHaveLength(1);
  expect(attachments[0].id).toBe(oldAttachmentId);
  expect(attachments[0].host_id).toBe(HOST_LIVE);
  expect(attachments[0].state).toBe('pending');
  expect(attachments[0].detached_at).toBeNull();
  const [cmd] = await pg!`
    SELECT payload
      FROM host_commands
     WHERE sandbox_id = ${id} AND op = 'sandbox.restore_from_backup'
  ` as any[];
  expect(cmd.payload.volumeAttachmentsPreAdmitted).toBe(true);
  expect(cmd.payload.supersededAttachmentIds).toEqual([oldAttachmentId]);
});

dbTest('the recovered sandbox is BILLABLE again — its watermark is re-opened', async () => {
  // The delete flush stamps sandbox_billing_watermark.finalized_at, and the
  // sampler joins `ON w.finalized_at IS NULL`. Clear deleted_at without
  // clearing that and the box runs, and bills nothing, for the rest of its life.
  const id = await seed('billing');
  await pg!`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, finalized_at, updated_at)
            VALUES (${id}, NOW() - INTERVAL '9 days', NOW() - INTERVAL '9 days', NOW() - INTERVAL '9 days', NOW())
            ON CONFLICT (sandbox_id) DO UPDATE
              SET billed_through = EXCLUDED.billed_through,
                  storage_billed_through = EXCLUDED.storage_billed_through,
                  finalized_at = EXCLUDED.finalized_at`;
  expect((await restore(id)).status).toBe(200);
  const [w] = await pg!`SELECT finalized_at,
                               EXTRACT(epoch FROM (NOW() - billed_through))         AS compute_age,
                               EXTRACT(epoch FROM (NOW() - storage_billed_through)) AS storage_age
                          FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect((w as any).finalized_at).toBeNull();
  // Re-anchored to NOW, not left 9 days back: the box did not exist across the
  // gap, and the sampler would have walked that interval forward and billed it.
  expect(Number((w as any).compute_age)).toBeLessThan(60);
  expect(Number((w as any).storage_age)).toBeLessThan(60);
});

dbTest('GET ?include_deleted=true shows the recoverable row — Kortix GETs before it restores', async () => {
  const id = await seed('getvisible');
  expect((await get(id)).status).toBe(404);            // unchanged default
  const res = await get(id, '?include_deleted=true');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.id).toBe(id);
  expect(body.recoverable).toBe(true);
  expect(body.deleted_at).not.toBeNull();
});

// ── what must still be refused ──────────────────────────────────────────────

dbTest('DELETE IS NOT UNDO: a user-deleted sandbox with a completed backup stays 404', async () => {
  // Identical row except no system cause — which is precisely what separates
  // "the reconciler destroyed this" from "the customer pressed delete". Measured
  // on prod 2026-08-13: 51 tombstones carry a system cause and NONE of them
  // carry a sandbox.delete audit event; 137 carry that audit event and no cause.
  const id = await seed('userdelete', { err: null });
  const res = await restore(id);
  expect(res.status).toBe(404);
  expect((await row(id)).deleted_at).not.toBeNull();
  expect(await cmds(id)).toEqual([]);
  // …and it is not merely unrestorable, it is not even visible.
  expect((await get(id, '?include_deleted=true')).status).toBe(404);
});

dbTest('an empty error_message is not a system cause', async () => {
  // COALESCE/'' drift: a blank string is falsy in SQL terms and meaningless as
  // a cause, but truthy to a bare `!= null` check.
  const id = await seed('blankerr', { err: '   ' });
  expect((await restore(id)).status).toBe(404);
  expect((await row(id)).deleted_at).not.toBeNull();
});

dbTest('a tombstone with NO backup at all stays 404', async () => {
  const id = await seed('nobackup', { backup: null });
  expect((await restore(id)).status).toBe(404);
  expect((await row(id)).deleted_at).not.toBeNull();
  expect(await cmds(id)).toEqual([]);
});

dbTest('a backup that never finished uploading stays 404', async () => {
  // backup_s3_key is written when the backup is ENQUEUED. Only 'completed'
  // means the object landed — restoring a half-written key fails on the host.
  const id = await seed('pending', { backup: 'pending' });
  expect((await restore(id)).status).toBe(404);
  expect((await row(id)).deleted_at).not.toBeNull();
});

dbTest("a 'completed' backup with no key is not recoverable — GET and POST must agree", async () => {
  // api/hosts.ts writes backup_state='completed' and only copies backup_s3_key
  // `if (r.s3Key)`, so a completion reported without a key leaves exactly this
  // row. The POST would 409 at `if (!bkKey)`; if the predicate ignored the key
  // the GET would still advertise it as `recoverable: true`, and an operator
  // (or Kortix's recoverInPlace) would be told to retry something that can
  // never work. One predicate, one answer.
  const id = await seed('completednokey');
  await pg!`UPDATE sandboxes SET backup_s3_key = NULL WHERE id = ${id}`;
  expect((await get(id, '?include_deleted=true')).status).toBe(404);
  const res = await restore(id);
  expect(res.status).toBe(404);
  expect((await row(id)).deleted_at).not.toBeNull();
});

dbTest('CROSS-TENANT: another org cannot see or restore a recoverable tombstone', async () => {
  // Relaxing a 404 is exactly how tenant-isolation bugs ship. loadSbx is
  // org-scoped; this proves the widened branch did not step around it.
  const id = await seed('crossorg', { org: ORG_A });
  ACTOR = { ...ACTOR, orgId: ORG_B };
  expect((await restore(id)).status).toBe(404);
  expect((await get(id, '?include_deleted=true')).status).toBe(404);
  const r = await row(id);
  expect(r.deleted_at).not.toBeNull();
  expect(r.host_id).toBe(HOST_DEAD);        // not re-placed by the intruder
  expect(await cmds(id)).toEqual([]);
  // The owner can still recover it — the refusal above was about WHO asked.
  ACTOR = { ...ACTOR, orgId: ORG_A };
  expect((await restore(id)).status).toBe(200);
});

// ── proof before resurrection ───────────────────────────────────────────────

dbTest('a backup whose S3 object was purged fails LOUDLY and stays a tombstone', async () => {
  // 30 days after deleted_at, reapS3Keys deletes the object; the columns keep
  // claiming it forever. Un-deleting on that claim gives back a row pointing at
  // nothing, which fails three hosts later as a generic "restore failed".
  const id = await seed('purged', { objectInS3: false });
  const res = await restore(id);
  expect(res.status).toBe(410);
  const body = await res.json() as any;
  expect(body.code).toBe('backup_object_missing');
  expect(body.s3_key).toBe(`prod/backups/${id}.tar.zst`);
  const r = await row(id);
  expect(r.deleted_at).not.toBeNull();      // NOT resurrected
  expect(r.state).toBe('failed-start');
  expect(await cmds(id)).toEqual([]);       // and no host was asked to do anything
});

dbTest("an unreachable S3 is 503, not 410 — \"we don't know\" is not \"it's gone\"", async () => {
  const id = await seed('unverifiable');
  const saved = process.env.PT_S3_ENDPOINT;
  delete process.env.PT_S3_ENDPOINT;        // the CP cannot ask
  try {
    const res = await restore(id);
    expect(res.status).toBe(503);
    expect((await res.json() as any).code).toBe('backup_unverifiable');
  } finally { process.env.PT_S3_ENDPOINT = saved; }
  expect((await row(id)).deleted_at).not.toBeNull();
  expect(await cmds(id)).toEqual([]);
  // Fail-closed, not fail-dead: once S3 answers again the row is still there.
  expect((await restore(id)).status).toBe(200);
});

dbTest('a LIVE row is not gated on the S3 probe — only un-deleting demands proof', async () => {
  // Deliberate asymmetry. A live row stays live whatever the probe says, and
  // making every restore depend on a CP→S3 round trip is a behaviour change
  // this incident does not ask for.
  const id = await seed('live', { deleted: false, objectInS3: false });
  expect((await restore(id)).status).toBe(200);
  expect((await row(id)).deleted_at).toBeNull();
});

// ── deleted_at is cleared only on success ───────────────────────────────────

dbTest('a name the org has since reused is a 409, not a 500, and the row stays recoverable', async () => {
  // The tombstone FREED the name (sandboxes_org_name_uniq is partial on
  // deleted_at IS NULL), so clearing deleted_at can collide with a live box.
  const id = await seed('named', { name: `revive_${P}` });
  await seed('livetwin', { deleted: false, name: `revive_${P}` });
  const res = await restore(id);
  expect(res.status).toBe(409);
  expect((await res.json() as any).code).toBe('name_taken');
  const r = await row(id);
  expect(r.deleted_at).not.toBeNull();      // rolled back whole
  expect(r.state).toBe('failed-start');
});

// ── source guard ────────────────────────────────────────────────────────────

dbTest('nothing else in the sandbox API clears deleted_at', async () => {
  // The blast radius of this change is one statement. If a second `deletedAt:
  // null` appears — a bulk admin undelete, a convenience flag on PATCH — it
  // must arrive with its own tests rather than inheriting this one's licence.
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const hits = src.match(/deletedAt:\s*null/g) ?? [];
  expect(hits.length).toBe(1);
  // And it is inside the restore route, guarded by the un-delete decision.
  expect(src).toContain('...(undelete ? { deletedAt: null } : {}),');
});
