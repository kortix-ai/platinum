// Booting an EXISTING volume as a sandbox's root disk is a read and a write of
// that volume, so it needs the same `volumes:*` scope as mounting it.
//
// POST /v1/sandboxes graded `volumes: {"/data": {volume}}` against
// volumes:read/write (mountScopeAllowed), but `root_volume: {"volume": name}`
// against nothing beyond the sandboxes route gate. A key with no volumes scope
// at all — the `sandbox:<id>` credential handed to code inside a sandbox, or a
// plain `sandboxes:write` key — could boot any detached org volume as the root
// filesystem of a box it can exec in, and so read (and rewrite) every byte of
// it. The kept root disk of a deleted sandbox is exactly such a volume.
//
// Real Postgres, the real create and fork handlers. No host agent: the proof
// is what create commits — the new sandbox's root mount names the volume's
// head, and the host is told to boot it — which is all a guest needs to read
// it. The only stub is forkRootVolume's S3 copy (the fork case below), which
// hands back a volume made here instead.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let forkResult: { id: string } | null = null;
const actualRootVolume = { ...(await import('./rootVolume')) };
mock.module('./rootVolume', () => ({
  ...actualRootVolume,
  forkRootVolume: async () => {
    if (!forkResult) throw new Error('forkRootVolume stub: no volume prepared');
    return forkResult;
  },
}));

const { sandboxesRoute } = await import('../api/sandboxes');
const { K, setConfig, resetConfig } = await import('../config');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let ORG = '', HOST = '', TPL = '', A = '';
const vols: string[] = [];

let auth: any = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const keyAuth = (scopes: string[]) => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_rvscope', userId: null, scopes });

/** A detached volume with one init commit as its head. `root` marks it as the kept root disk of a sandbox. */
async function volume(root: boolean): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 2, 1,
             ${root ? '/' : null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, name: id.toLowerCase(), head };
}

async function create(body: Record<string, unknown>) {
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template: TPL, ...body }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 131072, disk_total_gb = 2048, last_heartbeat = now(),
                            metadata = ${pg.json({ cpu_used_pct: 1, volChunkV: 1 })},
                            vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg);
  A = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true } }, 'int-test');
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    await resetConfig(K.ORG_OVERRIDES, 'int-test');
    const sbx = (await pg`SELECT id FROM sandboxes WHERE org_id = ${ORG}`).map((r: any) => r.id);
    for (const v of vols) {
      await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    }
    for (const s of sbx) {
      await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG} AND parent_id IS NOT NULL`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    for (const v of vols) {
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a mount of the volume is refused to a key without volumes scope (the rule root_volume must match)', async () => {
  const v = await volume(false);
  for (const scopes of [[`sandbox:${A}`], ['sandboxes:write']]) {
    auth = keyAuth(scopes);
    const r = await create({ volumes: { '/data': { volume: v.name } } });
    expect(r.status, `${scopes} → ${JSON.stringify(r.body)}`).toBe(403);
    expect(r.body.code).toBe('insufficient_scope');
  }
});

dbTest('booting an existing volume as root is refused to a key without volumes:write, and nothing is created', async () => {
  for (const scopes of [[`sandbox:${A}`], ['sandboxes:write'], ['sandboxes:write', 'volumes:read']]) {
    const v = await volume(false);
    auth = keyAuth(scopes);
    const before = Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);
    const r = await create({ root_volume: { volume: v.name } });
    expect(r.status, `${scopes} → ${JSON.stringify(r.body)}`).toBe(403);
    expect(r.body.code).toBe('insufficient_scope');
    expect(r.body.required).toBe('volumes:write');
    // No sandbox row, no mount of the volume, no boot command naming it.
    const after = Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);
    expect(after).toBe(before);
    const [m] = await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE volume_id = ${v.id}`;
    expect(m.n).toBe(0);
  }
});

dbTest('a key that may write volumes still boots an existing volume as root', async () => {
  const v = await volume(false);
  auth = keyAuth([`sandbox:${A}`, 'volumes:write']);
  const r = await create({ root_volume: { volume: v.name } });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const [mount] = await pg`SELECT sandbox_id, mount_path, base_commit_id FROM volume_mounts WHERE volume_id = ${v.id}`;
  expect(mount.mount_path).toBe('/');
  expect(mount.base_commit_id).toBe(v.head);
  // Still confined: the box is a child of the key's sandbox.
  const [row] = await pg`SELECT parent_id FROM sandboxes WHERE id = ${mount.sandbox_id}`;
  expect(row.parent_id).toBe(A);
});

dbTest('the host is told to boot the named volume, which is what lets the guest read it', async () => {
  const v = await volume(false);
  auth = keyAuth([`sandbox:${A}`, 'volumes:write']);
  const r = await create({ root_volume: { volume: v.name } });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const cmds = await pg`SELECT op, payload FROM host_commands WHERE sandbox_id = ${r.body.id}`;
  const boot = cmds.find((c: any) => c.op === 'sandbox.create');
  expect(boot, JSON.stringify(cmds.map((c: any) => c.op))).toBeDefined();
  expect(JSON.stringify(boot!.payload)).toContain(v.head);
});

// Fork and clone of a root-volume sandbox boot the volume they just forked
// through this same create, on the caller's behalf. A key that may fork the
// sandbox (its own, for a sandbox-scoped key) must keep being able to, with no
// volumes scope: it copies a disk it can already read, nobody else's.
dbTest('forking its own root-volume sandbox still works for a sandbox-scoped key with no volumes scope', async () => {
  const src = await volume(true);
  const R = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${src.id}, ${ORG}, ${R}, ${HOST}, '/', '', false, 1, ${src.head}, ${src.head}, 'parked')`;
  const fork = await volume(true);
  forkResult = { id: fork.id };
  try {
    auth = keyAuth([`sandbox:${R}`]);
    for (const via of ['fork', 'clone']) {
      const res = await app.request(`/v1/sandboxes/${R}/${via}`, { method: 'POST' });
      const body = (await res.json().catch(() => null)) as any;
      expect(res.status, `${via} → ${JSON.stringify(body)}`).toBe(201);
      expect(body.root_volume_id).toBe(fork.id);
      // A child of R, so the key can read and delete the copy it made.
      const [row] = await pg`SELECT parent_id FROM sandboxes WHERE id = ${body.id}`;
      expect(row.parent_id, via).toBe(R);
      // The fork volume now belongs to the first copy, so the clone is refused
      // as in-use rather than as a scope error; release it for the next round.
      await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE volume_id = ${fork.id}`;
    }
  } finally {
    forkResult = null;
  }
});

// The copy is a child of the scope root it was copied from — the rule memory
// fork/clone follow (confinedCopyParent). The create this goes through fills an
// omitted parent with the key's FIRST root, so a key scoped to two sandboxes
// filed a copy of the second one under the first.
dbTest('a root-volume copy is a child of the sandbox it was copied from, for a key scoped to two', async () => {
  const src = await volume(true);
  const R = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${src.id}, ${ORG}, ${R}, ${HOST}, '/', '', false, 1, ${src.head}, ${src.head}, 'parked')`;
  const fork = await volume(true);
  forkResult = { id: fork.id };
  try {
    auth = keyAuth([`sandbox:${A}`, `sandbox:${R}`]);
    const res = await app.request(`/v1/sandboxes/${R}/fork`, { method: 'POST' });
    const body = (await res.json().catch(() => null)) as any;
    expect(res.status, JSON.stringify(body)).toBe(201);
    const [row] = await pg`SELECT parent_id FROM sandboxes WHERE id = ${body.id}`;
    expect(row.parent_id).toBe(R);
  } finally {
    forkResult = null;
  }
});

dbTest('the fork grant cannot be supplied by a client', async () => {
  const v = await volume(false);
  auth = keyAuth([`sandbox:${A}`]);
  const res = await app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'rootVolumeGrant': v.id, 'x-root-volume-grant': v.id },
    body: JSON.stringify({ template: TPL, root_volume: { volume: v.id }, rootVolumeGrant: v.id }),
  });
  expect(res.status).toBe(403);
  expect(((await res.json()) as any).code).toBe('insufficient_scope');
});

dbTest('root_volume: true (a NEW disk from the template) is unchanged for a sandbox-scoped key', async () => {
  auth = keyAuth([`sandbox:${A}`]);
  const r = await create({ root_volume: true });
  // Not a scope refusal: making a fresh disk reads nobody's data.
  expect(r.body?.code, JSON.stringify(r.body)).not.toBe('insufficient_scope');
  expect(r.status).not.toBe(403);
});
