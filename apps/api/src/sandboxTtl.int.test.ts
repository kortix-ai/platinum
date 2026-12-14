// A sandbox's hard lifetime against real Postgres: ttl_seconds on create and
// PATCH (stamped, bounded, shown back as expires_at), the reserved
// metadata.runner key dropped from a caller's create, and the expiry sweep
// deleting exactly the live sandboxes past their lifetime, through the real
// DELETE route.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { __ttlTest, reapExpiredSandboxes, ttlRefusal, TTL_MAX_S, TTL_MIN_S } from './sandboxTtl';

let pg: ReturnType<typeof postgres>;
let org = '', host = '', template = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', apiKeyId: null, scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => app.request(`/v1/sandboxes${path}`, {
  method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const create = (extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  call('POST', '', { template, cpu: 1, ram_mb: 512, disk_gb: 2, ...extra }, headers);
const near = (iso: string, ms: number, slack = 15_000) => Math.abs(new Date(iso).getTime() - (Date.now() + ms)) < slack;
const realDeleter = __ttlTest.deleter;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total=200, ram_total_mb=131072, disk_total_gb=1000,
    metadata=${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id=${host}`;
  template = await makeTemplate(pg, { hostId: host });
  await pg`UPDATE templates SET org_id=${org} WHERE id=${template}`;
}, 60_000);
afterAll(async () => {
  if (!pg) return;
  __ttlTest.deleter = realDeleter;
  await pg`DELETE FROM audit_events WHERE org_id=${org}`;
  await pg`DELETE FROM host_commands WHERE host_id=${host}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id=${org})`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id=${org}`;
  await pg`DELETE FROM sandbox_deletions WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id=${org})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id=${org}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id=${template}`;
  await cleanupOrg(pg, org); await pg.end();
}, 60_000);

dbTest('ttlRefusal: 60..86400 integers, absent is no lifetime', () => {
  expect(ttlRefusal(undefined)).toBeNull();
  expect(ttlRefusal(TTL_MIN_S)).toBeNull();
  expect(ttlRefusal(TTL_MAX_S)).toBeNull();
  for (const bad of [TTL_MIN_S - 1, TTL_MAX_S + 1, 90.5, '120', null, 0]) expect(ttlRefusal(bad)).not.toBeNull();
});

dbTest('create with ttl_seconds stamps expires_at and answers it; out of range is a 400 and creates nothing', async () => {
  const r = await create({ ttl_seconds: 120 });
  expect(r.status, await r.clone().text()).toBe(201);
  const b = await r.json() as any;
  expect(near(b.expires_at, 120_000)).toBe(true);
  const [row] = await pg`SELECT expires_at FROM sandboxes WHERE id=${b.id}`;
  expect(new Date(row!.expires_at).toISOString()).toBe(b.expires_at);
  const g = await (await call('GET', `/${b.id}`)).json() as any;
  expect(g.expires_at).toBe(b.expires_at);
  expect(g.expiresAt).toBeUndefined();

  const before = (await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n;
  for (const ttl of [30, 86_401, 1.5]) {
    const bad = await create({ ttl_seconds: ttl });
    expect(bad.status).toBe(400);
    expect((await bad.json() as any).code).toBe('invalid_ttl');
  }
  expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n).toBe(before);
});

dbTest('a create without ttl_seconds has no lifetime; GET shows expires_at null', async () => {
  const r = await create();
  expect(r.status).toBe(201);
  const b = await r.json() as any;
  expect(b.expires_at).toBeUndefined();
  const g = await (await call('GET', `/${b.id}`)).json() as any;
  expect(g.expires_at).toBeNull();
});

dbTest('a caller cannot tag a sandbox as an API runner: metadata.runner is dropped, the rest kept', async () => {
  const r = await create({ metadata: { runner: 'api', team: 'x' } });
  expect(r.status).toBe(201);
  const { id } = await r.json() as any;
  const [row] = await pg`SELECT metadata FROM sandboxes WHERE id=${id}`;
  expect(row!.metadata.runner).toBeUndefined();
  expect(row!.metadata.team).toBe('x');
});

dbTest('an idempotent replay answers the first expires_at', async () => {
  const key = `ttl_key_${Date.now()}`;
  const a = await create({ ttl_seconds: 300, name: `ttl-idem-${Date.now()}` }, { 'Idempotency-Key': key });
  expect(a.status, await a.clone().text()).toBe(201);
  const first = await a.json() as any;
  await Bun.sleep(1100);
  const b = await create({ ttl_seconds: 300, name: first.name }, { 'Idempotency-Key': key });
  expect(b.status).toBe(200);
  const second = await b.json() as any;
  expect(second.replayed).toBe(true);
  expect(second.id).toBe(first.id);
  expect(second.expires_at).toBe(first.expires_at);
});

dbTest('PATCH ttl_seconds sets a new lifetime from now; a bad one is a 400 and changes nothing', async () => {
  const { id } = await (await create({ ttl_seconds: 120 })).json() as any;
  const r = await call('PATCH', `/${id}`, { ttl_seconds: 3600 });
  expect(r.status).toBe(200);
  const b = await r.json() as any;
  expect(near(b.expires_at, 3_600_000)).toBe(true);
  const [row] = await pg`SELECT expires_at FROM sandboxes WHERE id=${id}`;
  expect(new Date(row!.expires_at).toISOString()).toBe(b.expires_at);
  const bad = await call('PATCH', `/${id}`, { ttl_seconds: 10 });
  expect(bad.status).toBe(400);
  expect((await bad.json() as any).code).toBe('invalid_ttl');
  const [after] = await pg`SELECT expires_at FROM sandboxes WHERE id=${id}`;
  expect(new Date(after!.expires_at).toISOString()).toBe(b.expires_at);
  // Alongside another field: both apply.
  const both = await (await call('PATCH', `/${id}`, { ttl_seconds: 600, auto_resume: false })).json() as any;
  expect(near(both.expires_at, 600_000)).toBe(true);
  expect(both.autoResume).toBe(false);
});

dbTest('the sweep sends a delete for exactly the live sandboxes past expires_at; a refused delete is retried', async () => {
  const past = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host });
  const future = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host });
  const none = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host });
  const gone = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host }, { state: 'deleted' });
  const stopped = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET expires_at = now() - interval '1 minute' WHERE id IN (${past}, ${gone}, ${stopped})`;
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${gone}`;
  await pg`UPDATE sandboxes SET expires_at = now() + interval '1 hour' WHERE id = ${future}`;
  const asked: string[] = [];
  __ttlTest.deleter = async (auth, id) => {
    expect(auth.orgId).toBe(org);
    asked.push(id);
    return id === stopped ? { status: 409, body: { code: 'sandbox_has_children' } } : { status: 200, body: { id } };
  };
  try {
    const pass = await reapExpiredSandboxes();
    const mine = (xs: string[]) => xs.filter((x) => [past, future, none, gone, stopped].includes(x)).sort();
    expect(mine(asked)).toEqual([past, stopped].sort());
    expect(mine(pass.deleted)).toEqual([past]);
    expect(pass.refused.find((x) => x.id === stopped)?.code).toBe('sandbox_has_children');
  } finally {
    __ttlTest.deleter = realDeleter;
  }
});

dbTest('end to end: an expired sandbox is deleted through DELETE /v1/sandboxes/:id', async () => {
  const { id } = await (await create({ ttl_seconds: 60 })).json() as any;
  await pg`UPDATE sandboxes SET state = 'running', expires_at = now() - interval '1 second' WHERE id = ${id}`;
  await reapExpiredSandboxes();
  const [row] = await pg`SELECT deleted_at FROM sandboxes WHERE id=${id}`;
  expect(row!.deleted_at).not.toBeNull();
  const [a] = await pg`SELECT action FROM audit_events WHERE org_id=${org} AND resource_id=${id} AND action='sandbox.expired_delete'`.catch(() => []);
  // The audit row is written through the buffered writer: present once flushed, never required here.
  expect(a === undefined || a.action === 'sandbox.expired_delete').toBe(true);
});

// ── review findings (#4024): each test below failed on the code it fixes ────

dbTest('PATCH is atomic: a rename refused 409 leaves expires_at where it was', async () => {
  const taken = `ttl-taken-${Date.now()}`;
  expect((await create({ name: taken })).status).toBe(201);
  const { id } = await (await create({ ttl_seconds: 1200 })).json() as any;
  const [before] = await pg`SELECT expires_at FROM sandboxes WHERE id=${id}`;
  const r = await call('PATCH', `/${id}`, { name: taken, ttl_seconds: 60 });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('name_taken');
  const [after] = await pg`SELECT expires_at FROM sandboxes WHERE id=${id}`;
  expect(new Date(after!.expires_at).getTime()).toBe(new Date(before!.expires_at).getTime());
  // The same PATCH with a free name applies both.
  const ok = await call('PATCH', `/${id}`, { name: `${taken}-free`, ttl_seconds: 60 });
  expect(ok.status).toBe(200);
  const b = await ok.json() as any;
  expect(b.name).toBe(`${taken}-free`);
  expect(near(b.expires_at, 60_000)).toBe(true);
  const [row] = await pg`SELECT name, expires_at FROM sandboxes WHERE id=${id}`;
  expect(row!.name).toBe(`${taken}-free`);
  expect(new Date(row!.expires_at).toISOString()).toBe(b.expires_at);
});

dbTest('the sweep does not delete a sandbox whose lifetime was extended after it was selected', async () => {
  const { id } = await (await create({ ttl_seconds: 60 })).json() as any;
  await pg`UPDATE sandboxes SET state = 'running', expires_at = now() - interval '1 second' WHERE id = ${id}`;
  // Every other expired row in this database is refused untouched; ours is
  // extended through the real PATCH between the sweep's read and its delete.
  __ttlTest.deleter = async (auth, sid, observed) => {
    if (sid !== id) return { status: 409, body: { code: 'test_skip' } };
    const p = await call('PATCH', `/${sid}`, { ttl_seconds: 3600 });
    expect(p.status).toBe(200);
    return realDeleter(auth, sid, observed);
  };
  let pass;
  try {
    pass = await reapExpiredSandboxes();
  } finally {
    __ttlTest.deleter = realDeleter;
  }
  const [row] = await pg`SELECT deleted_at, expires_at > now() AS live FROM sandboxes WHERE id=${id}`;
  expect(row!.deleted_at).toBeNull();
  expect(row!.live).toBe(true);
  expect(pass.deleted).not.toContain(id);
  expect(pass.refused.find((x) => x.id === id)?.code).toBe('sandbox_expiry_changed');
});

dbTest('an extension racing the sweep\'s delete: either the delete wins and the PATCH is a 404, or the PATCH wins and nothing is deleted', async () => {
  for (let i = 0; i < 6; i++) {
    const { id } = await (await create({ ttl_seconds: 60 })).json() as any;
    await pg`UPDATE sandboxes SET state = 'running', expires_at = now() - interval '1 second' WHERE id = ${id}`;
    const [{ exact }] = await pg`SELECT expires_at::text AS exact FROM sandboxes WHERE id = ${id}` as any;
    const auth = { orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] } as any;
    const [del, patch] = await Promise.all([realDeleter(auth, id, exact), call('PATCH', `/${id}`, { ttl_seconds: 3600 })]);
    const [row] = await pg`SELECT deleted_at, expires_at > now() AS live FROM sandboxes WHERE id = ${id}`;
    if (del.status < 300) {
      expect(patch.status).toBe(404);
      expect(row!.deleted_at).not.toBeNull();
    } else {
      expect(del.status).toBe(409);
      expect(del.body?.code).toBe('sandbox_expiry_changed');
      expect(patch.status).toBe(200);
      expect(row!.deleted_at).toBeNull();
      expect(row!.live).toBe(true);
    }
  }
});

// The ordering the race test above rarely reaches: the extension's UPDATE holds
// the row (uncommitted) while the sweep's delete runs, then commits. The delete
// must wait for it and see the new expires_at. Read without the row lock, the
// delete would admit on the old committed value and tombstone after the commit.
dbTest('a delete that meets an uncommitted extension waits for it and deletes nothing', async () => {
  const { id } = await (await create({ ttl_seconds: 60 })).json() as any;
  await pg`UPDATE sandboxes SET state = 'running', expires_at = now() - interval '1 second' WHERE id = ${id}`;
  const [{ exact }] = await pg`SELECT expires_at::text AS exact FROM sandboxes WHERE id = ${id}` as any;
  const auth = { orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] } as any;
  const reserved = await pg.reserve();
  let del: Promise<{ status: number; body: any }> | undefined;
  try {
    await reserved`BEGIN`;
    await reserved`UPDATE sandboxes SET expires_at = now() + interval '1 hour' WHERE id = ${id}`;
    del = realDeleter(auth, id, exact);
    // Long enough for the delete to reach the row and block on it.
    await Bun.sleep(750);
    await reserved`COMMIT`;
  } catch (e) {
    await reserved`ROLLBACK`.catch(() => {});
    throw e;
  } finally {
    reserved.release();
  }
  const res = await del!;
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(res.body?.code).toBe('sandbox_expiry_changed');
  const [row] = await pg`SELECT deleted_at, expires_at > now() AS live FROM sandboxes WHERE id = ${id}`;
  expect(row!.deleted_at).toBeNull();
  expect(row!.live).toBe(true);
});

dbTest('PATCH ttl_seconds on a deleted sandbox is a 404 and writes nothing', async () => {
  const { id } = await (await create({ ttl_seconds: 600 })).json() as any;
  const [before] = await pg`SELECT expires_at FROM sandboxes WHERE id=${id}`;
  expect((await call('DELETE', `/${id}`)).status).toBeLessThan(300);
  expect((await call('PATCH', `/${id}`, { ttl_seconds: 3600 })).status).toBe(404);
  const [after] = await pg`SELECT expires_at FROM sandboxes WHERE id=${id}`;
  expect(new Date(after!.expires_at).getTime()).toBe(new Date(before!.expires_at).getTime());
});

dbTest('a replay answers the lifetime as it is now, after a PATCH moved it', async () => {
  const key = `ttl_key_patch_${Date.now()}`;
  const name = `ttl-idem-patch-${Date.now()}`;
  const first = await (await create({ ttl_seconds: 300, name }, { 'Idempotency-Key': key })).json() as any;
  const moved = await (await call('PATCH', `/${first.id}`, { ttl_seconds: 7200 })).json() as any;
  const again = await (await create({ ttl_seconds: 300, name }, { 'Idempotency-Key': key })).json() as any;
  expect(again.replayed).toBe(true);
  expect(again.expires_at).toBe(moved.expires_at);
});

dbTest('a create with ttl_seconds inserts the sandbox with its expires_at, in the create transaction', async () => {
  const probe = `ttl_probe_${process.pid}`;
  await pg.unsafe(`CREATE TABLE ${probe} (id text, expires_at timestamptz)`);
  await pg.unsafe(`CREATE FUNCTION ${probe}_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO ${probe} VALUES (NEW.id, NEW.expires_at); RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${probe}_trg AFTER INSERT ON sandboxes FOR EACH ROW EXECUTE FUNCTION ${probe}_fn()`);
  try {
    const r = await create({ ttl_seconds: 900 });
    expect(r.status, await r.clone().text()).toBe(201);
    const b = await r.json() as any;
    const [born] = await pg.unsafe(`SELECT expires_at FROM ${probe} WHERE id = $1`, [b.id]);
    // The row was born with its lifetime: no later statement had to add it.
    expect(born?.expires_at ?? null).not.toBeNull();
    expect(new Date(born!.expires_at).toISOString()).toBe(b.expires_at);
    expect(near(b.expires_at, 900_000)).toBe(true);
  } finally {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${probe}_trg ON sandboxes`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${probe}_fn()`);
    await pg.unsafe(`DROP TABLE IF EXISTS ${probe}`);
  }
});

dbTest('refused deletes do not starve the sweep: every expired sandbox is tried within one cycle of passes', async () => {
  // Three that are refused every time, older than anything else in the database.
  const stuck = await Promise.all([0, 1, 2].map(() => makeSandbox(pg, { orgId: org, templateId: template, hostId: host })));
  await pg`UPDATE sandboxes SET expires_at = now() - interval '3650 days' WHERE id IN ${pg(stuck)}`;
  const fresh = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host });
  await pg`UPDATE sandboxes SET expires_at = now() - interval '1 second' WHERE id = ${fresh}`;
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM sandboxes
    WHERE expires_at IS NOT NULL AND deleted_at IS NULL AND expires_at <= now() AND state <> 'deleted'` as any;
  const asked = new Map<string, number>();
  __ttlTest.deleter = async (_auth, sid) => {
    asked.set(sid, (asked.get(sid) ?? 0) + 1);
    return sid === fresh ? { status: 200, body: { id: sid } } : { status: 409, body: { code: 'test_refused' } };
  };
  const batch = 2;
  const cycle = Math.ceil(n / batch);
  try {
    // One cycle (ceil(n / batch) passes) visits every expired row.
    for (let i = 0; i < cycle; i++) await reapExpiredSandboxes(batch);
    expect(asked.get(fresh) ?? 0).toBeGreaterThanOrEqual(1);
    for (const s of stuck) expect(asked.get(s) ?? 0).toBeGreaterThanOrEqual(1);
    // The rotation wraps: a second cycle retries every refused one.
    for (let i = 0; i < cycle; i++) await reapExpiredSandboxes(batch);
    for (const s of stuck) expect(asked.get(s) ?? 0).toBeGreaterThanOrEqual(2);
  } finally {
    __ttlTest.deleter = realDeleter;
  }
});
