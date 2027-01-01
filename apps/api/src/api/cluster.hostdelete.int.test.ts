// DELETE /v1/cluster/hosts/:id — decommission must take the CREDENTIAL, not
// just the registry row.
//
// api_keys has no FK to hosts (deliberate: db/schema.ts, so a key on a box that
// outlives its row still resolves to a host id), which meant the delete removed
// the row and left the `host:*` key on the decommissioned machine fully live.
// The agent there is still running; its next POST /internal/hosts/register
// re-inserts the row it is bound to and the host walks back into the fleet,
// schedulable, minutes after an operator removed it.
//
// Integration rather than unit because the claim under test is a database fact
// plus a real credential check: the revoke and the delete land in ONE
// transaction, and the key must stop passing authenticate() — including through
// the 30 s auth cache, which is warm in production precisely because the agent
// has been polling with that key. A mocked db would assert neither.
//
// The route tree is mounted behind a stub auth middleware — this exercises the
// handler's guards and its SQL, not the credential plumbing that builds AuthCtx.
//
// Run: bun test src/api/cluster.hostdelete.int.test.ts

import { expect, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeHost, makeTemplate, makeSandbox } from '../test/factories';
import { clusterRoute } from './cluster';
import { authenticate } from '../auth';
import { sha256Hex } from '../crypto';
import { __clearAuthCacheForTests } from '../authCache';
import { flushAudit, stopAuditFlush } from '../audit';
import type { AuthCtx } from '../auth';

const pg = intPg(2);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

const made = { orgs: [] as string[], hosts: [] as string[], tpls: [] as string[] };

async function org(): Promise<string> {
  const id = await makeOrg(pg);
  made.orgs.push(id);
  return id;
}
async function host(state = 'ready'): Promise<string> {
  const id = await makeHost(pg, { state });
  made.hosts.push(id);
  return id;
}

/**
 * Mint a credential the way /internal/hosts/register does: a real
 * `pt_live_<pub>_<sec>` token whose sha256 is stored, so authenticate() has
 * something it can actually verify rather than a fixture-shaped placeholder.
 */
async function mintKey(orgId: string, opts: {
  hostId?: string | null;
  name?: string | null;
  scopes?: string[];
}): Promise<{ token: string; prefix: string; id: string }> {
  const id = uniq('key_hostdel');
  const pub = id.replace(/[^a-z0-9]/g, '');
  const prefix = `pt_live_${pub}`;
  const token = `${prefix}_${'s'.repeat(8)}${pub}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name, host_id, created_at)
           VALUES (${id}, ${orgId}, NULL, ${prefix}, ${await sha256Hex(token)},
                   ${pg.json(opts.scopes ?? ['host:*'])}, ${opts.name ?? null},
                   ${opts.hostId ?? null}, now())`;
  return { token, prefix, id };
}

const revokedAt = async (keyId: string): Promise<Date | null> => {
  const [r] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${keyId}`;
  return (r?.revoked_at as Date | null) ?? null;
};
const hostRows = async (id: string): Promise<number> => {
  const [r] = await pg`SELECT count(*)::int AS n FROM hosts WHERE id = ${id}`;
  return r.n as number;
};

// Mount the real route behind a stub super-admin credential.
function del(id: string, orgId: string) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId, apiKeyId: null, role: 'admin' } as AuthCtx);
    await next();
  });
  app.route('/v1/cluster', clusterRoute);
  return app.request(`/v1/cluster/hosts/${id}`, { method: 'DELETE' });
}

afterAll(async () => {
  if (DB_READY) {
    // Audit rows are buffered; flush before the org goes or the late write hits
    // an FK violation and leaks the fixture into the dev DB.
    await flushAudit();
    stopAuditFlush();
    for (const id of made.hosts) {
      await pg`DELETE FROM sandboxes WHERE host_id = ${id}`;
      await pg`DELETE FROM hosts     WHERE id      = ${id}`;
    }
    // BEFORE the templates go. A host delete that SUCCEEDS nulls
    // sandboxes.host_id (the FK is onDelete: 'set null'), so the by-host sweep
    // above cannot see those rows and the template delete then trips
    // sandboxes_template_id_templates_id_fk. Same reasoning the volume sweep
    // below already carries, one table earlier.
    for (const id of made.orgs) await pg`DELETE FROM sandboxes WHERE org_id = ${id}`;
    for (const id of made.tpls) await pg`DELETE FROM templates WHERE id = ${id}`;
    for (const id of made.orgs) {
      // By org, not by host: hosts.id ON DELETE SET NULL means a volume whose
      // host was removed mid-test no longer names it. The same is now true of
      // SANDBOXES — a host delete that succeeds nulls sandboxes.host_id, so the
      // by-host sweep above misses the row and the template delete then trips
      // sandboxes_template_id_templates_id_fk.
      await pg`DELETE FROM volumes  WHERE org_id = ${id}`;
      await pg`DELETE FROM api_keys WHERE org_id = ${id}`;
      await cleanupOrg(pg, id);
    }
  }
  await pg.end();
});

describe('DELETE /v1/cluster/hosts/:id', () => {
  dbTest('the deleted host\'s key can no longer authenticate — even from a warm auth cache', async () => {
    const orgId = await org();
    const hostId = await host();
    const key = await mintKey(orgId, { hostId, name: `host:${hostId}`, scopes: ['host:*'] });

    // Warm the cache the way the live agent does: it has been polling with this
    // key, so the api_keys row is cached under its prefix for 30 s. A revoke
    // that forgets to evict leaves the credential working for that whole
    // window, which is ~30 command polls.
    const before = await authenticate(key.token, 'internal');
    expect(before?.role).toBe('host');
    expect(before?.hostId).toBe(hostId);

    const res = await del(hostId, orgId);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, id: hostId, revoked_api_keys: 1 });

    expect(await hostRows(hostId)).toBe(0);
    expect(await revokedAt(key.id)).not.toBeNull();
    // The claim that matters: the decommissioned box's credential is dead, so
    // its next /register cannot re-create the host row.
    expect(await authenticate(key.token, 'internal')).toBeNull();
    // And dead on every OTHER control-plane process too: the revoke wrote the
    // row they poll in the same transaction (authInvalidation.ts).
    const told = await pg`SELECT 1 FROM auth_invalidations WHERE cache_key = ${'apikey:' + key.prefix}`;
    expect(told.length).toBe(1);
    await pg`DELETE FROM auth_invalidations WHERE cache_key = ${'apikey:' + key.prefix}`;
  });

  dbTest('the revoke is durable, not just cache-deep', async () => {
    const orgId = await org();
    const hostId = await host();
    const key = await mintKey(orgId, { hostId, scopes: ['host:*'] });

    expect((await authenticate(key.token, 'internal'))?.role).toBe('host');
    expect((await del(hostId, orgId)).status).toBe(200);

    // A CP that restarts (or a second CP that never saw the eviction) reads the
    // row cold. If the revoke had only been an in-process eviction, this is
    // where the credential would come back to life.
    __clearAuthCacheForTests();
    expect(await authenticate(key.token, 'internal')).toBeNull();
  });

  dbTest('a host with no key deletes cleanly (revoked_api_keys = 0)', async () => {
    const orgId = await org();
    const hostId = await host();
    const res = await del(hostId, orgId);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, revoked_api_keys: 0 });
    expect(await hostRows(hostId)).toBe(0);
  });

  dbTest('a live sandbox still 409s — and the key is NOT revoked', async () => {
    const orgId = await org();
    const hostId = await host();
    const tplId = await makeTemplate(pg, {});
    made.tpls.push(tplId);
    await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
    const key = await mintKey(orgId, { hostId, scopes: ['host:*'] });

    const res = await del(hostId, orgId);
    expect(res.status).toBe(409);

    // The refusal must be total. This host is still carrying a tenant's VM and
    // has to keep heartbeating, reporting state and draining its command queue —
    // revoking here would strand the sandbox on a box that can no longer talk to
    // the CP.
    expect(await hostRows(hostId)).toBe(1);
    expect(await revokedAt(key.id)).toBeNull();
    expect((await authenticate(key.token, 'internal'))?.hostId).toBe(hostId);
  });

  dbTest('a live volume still 409s — and the key is NOT revoked', async () => {
    const orgId = await org();
    const hostId = await host();
    const key = await mintKey(orgId, { hostId, scopes: ['host:*'] });
    const volumeId = uniq('vol_hostdel');
    await pg`INSERT INTO volumes (id, name, org_id, host_id, size_gb, state, created_at)
             VALUES (${volumeId}, ${volumeId}, ${orgId}, ${hostId}, 1, 'available', now())`;

    const res = await del(hostId, orgId);
    expect(res.status).toBe(409);
    expect(await hostRows(hostId)).toBe(1);
    expect(await revokedAt(key.id)).toBeNull();
  });

  dbTest('a soft-deleted volume does not block, and the delete still revokes', async () => {
    const orgId = await org();
    const hostId = await host();
    const key = await mintKey(orgId, { hostId, scopes: ['host:*'] });
    const volumeId = uniq('vol_hostdel');
    await pg`INSERT INTO volumes (id, name, org_id, host_id, size_gb, state, created_at, deleted_at)
             VALUES (${volumeId}, ${volumeId}, ${orgId}, ${hostId}, 1, 'deleted', now(), now())`;

    expect((await del(hostId, orgId)).status).toBe(200);
    expect(await revokedAt(key.id)).not.toBeNull();
  });

  dbTest('an archived sandbox does not block — and it is STILL RESTORABLE afterwards', async () => {
    const orgId = await org();
    const hostId = await host();
    const tplId = await makeTemplate(pg, {});
    made.tpls.push(tplId);
    const sbxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'archived' });
    await pg`UPDATE sandboxes SET archive_s3_key = ${'archives/' + sbxId + '.tar.zst'},
                                  archive_s3_bucket = 'pt-archives'
              WHERE id = ${sbxId}`;
    const key = await mintKey(orgId, { hostId, scopes: ['host:*'] });

    expect((await del(hostId, orgId)).status).toBe(200);
    expect(await hostRows(hostId)).toBe(0);
    expect(await revokedAt(key.id)).not.toBeNull();

    // THE PROPERTY THAT MATTERS TO A USER. Retiring the box must not cost them
    // the archive. The row survives, still archived, still pointing at its
    // object-storage copy — and host_id is NULL because the FK is
    // `onDelete: 'set null'`, which is exactly what unarchive overwrites when
    // it re-places the sandbox through the scheduler.
    const [row] = await pg`SELECT state, host_id, archive_s3_key, archive_s3_bucket, deleted_at
                             FROM sandboxes WHERE id = ${sbxId}`;
    expect(row).toBeTruthy();
    expect(row.state).toBe('archived');
    expect(row.deleted_at).toBeNull();
    expect(row.host_id).toBeNull();
    expect(row.archive_s3_key).toBe('archives/' + sbxId + '.tar.zst');
    expect(row.archive_s3_bucket).toBe('pt-archives');
  });

  dbTest('a stopped sandbox still 409s — its local stop-snap may be the only copy', async () => {
    const orgId = await org();
    const hostId = await host();
    const tplId = await makeTemplate(pg, {});
    made.tpls.push(tplId);
    await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'stopped' });
    const key = await mintKey(orgId, { hostId, scopes: ['host:*'] });

    // Deliberately NOT excluded alongside archived. A stopped box can be
    // re-placed from S3, but only with complete snap_refs; without them the
    // jaildir on this host is the only copy and the resume is a failed-start.
    const res = await del(hostId, orgId);
    expect(res.status).toBe(409);
    expect(await hostRows(hostId)).toBe(1);
    expect(await revokedAt(key.id)).toBeNull();
  });

  dbTest('revokes a legacy name-bound key, leaves a lookalike org key alone', async () => {
    const orgId = await org();
    const hostId = await host();
    // Minted before api_keys.host_id existed and never reached by the backfill:
    // the only binding is the `host:<id>` name plus the host scope.
    const legacy = await mintKey(orgId, { hostId: null, name: `host:${hostId}`, scopes: ['host:*'] });
    // An ordinary org key a user happened to NAME after the host. It carries no
    // host scope, so it is not a machine credential and must survive — otherwise
    // deleting a host silently kills a tenant's key.
    const lookalike = await mintKey(orgId, { hostId: null, name: `host:${hostId}`, scopes: ['*'] });

    const res = await del(hostId, orgId);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ revoked_api_keys: 1 });

    expect(await revokedAt(legacy.id)).not.toBeNull();
    expect(await authenticate(legacy.token, 'internal')).toBeNull();
    expect(await revokedAt(lookalike.id)).toBeNull();
    expect((await authenticate(lookalike.token, 'internal'))?.role).toBe('org');
  });

  dbTest('another host\'s credential is untouched', async () => {
    const orgId = await org();
    const doomed = await host();
    const survivor = await host();
    const doomedKey   = await mintKey(orgId, { hostId: doomed,   scopes: ['host:*'] });
    const survivorKey = await mintKey(orgId, { hostId: survivor, scopes: ['host:*'] });

    expect((await del(doomed, orgId)).status).toBe(200);

    expect(await revokedAt(doomedKey.id)).not.toBeNull();
    expect(await revokedAt(survivorKey.id)).toBeNull();
    expect((await authenticate(survivorKey.token, 'internal'))?.hostId).toBe(survivor);
    expect(await hostRows(survivor)).toBe(1);
  });

  dbTest('an already-revoked key is not re-stamped, and an absent host is a plain 404', async () => {
    const orgId = await org();
    const hostId = await host();
    const key = await mintKey(orgId, { hostId, scopes: ['host:*'] });
    const stamped = new Date(Date.now() - 86_400_000);
    await pg`UPDATE api_keys SET revoked_at = ${stamped} WHERE id = ${key.id}`;

    expect((await del(hostId, orgId)).status).toBe(200);
    // Revoking an already-revoked key must not move its timestamp — revoked_at
    // is when the credential died, and forensics read it.
    expect((await revokedAt(key.id))?.getTime()).toBe(stamped.getTime());

    // Second delete: the row is gone, so there is nothing to remove.
    const again = await del(hostId, orgId);
    expect(again.status).toBe(404);
  });

  // Security re-review of #4309: the delete answered before its DNS record was removed, so an
  // operator could not tell a host whose name still pointed at its released address.
  dbTest('a host with a direct-routing name: the answer waits for its DNS removal and says how it went', async () => {
    const orgId = await org();
    const plain = await host();
    expect(await (await del(plain, orgId)).json()).toMatchObject({ ok: true, direct_dns: 'none' });
    // A host id with a usable direct label (apps/edge/src/directRouting.ts directHostLabel).
    const named = await makeHost(pg, { id: `host_01kdel${process.pid.toString(36)}${Date.now().toString(36)}`, state: 'ready' });
    made.hosts.push(named);
    const key = `edge.direct.cert.${named}`;
    await pg`INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${key}, ${pg.json({ name: '*.x.h.direct-int.example', status: 'issued', spki: 'x', ip: '203.0.113.9', started_at: new Date().toISOString(), orders: [] } as any)}, 'test', now())`;
    const saved = process.env.PT_DIRECT_SUFFIX;
    delete process.env.PT_DIRECT_SUFFIX;
    try {
      // No DNS configuration here: the record cannot be removed, so the row stays for the reconciler.
      const res = await del(named, orgId);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, id: named, direct_dns: 'kept' });
      expect((await pg`SELECT 1 FROM region_state WHERE key = ${key}`).length).toBe(1);
    } finally {
      if (saved !== undefined) process.env.PT_DIRECT_SUFFIX = saved;
      await pg`DELETE FROM region_state WHERE key = ${key}`;
    }
  });
});
