// A `sandbox:<id>` key's fork or clone must be something that key can see.
//
// The key is the credential handed to code running INSIDE a sandbox, confined to
// that sandbox and its children (sandboxScope.ts). POST /v1/sandboxes already
// makes whatever such a key creates a child of its sandbox, so the agent can
// manage what it spawned. Fork and clone did not: they inserted the new row with
// no parent_id, so a key could copy its own sandbox into a NEW billed sandbox
// that sat outside its scope — 201, then 403 on every GET, stop and DELETE of
// the id it had just been handed. The org paid for a box that the code which
// made it could neither see nor delete (noted on #1863 / #1868, where the compat
// plane had to grow a receipt fallback to report such a fork at all).
//
// Asserted through the WHOLE server with real pt_live_ keys: the readable /
// deletable half is decided by the /v1 scope middleware (server.ts), not by the
// handler, so a route-level harness would be asserting a gate it stubbed.
// The host is a stand-in on the command queue: it finishes the fork's snapshot.
import { beforeAll, afterAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeCreditAccount, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

process.env.PORT = '0';
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
let ORG = '', TPL = '', HOST = '';
// A = the scope root (running), C = its running child, B = an unrelated sandbox
// in the same org.
let A = '', B = '', C = '';
let SCOPED = '', FULL = '';
const keyIds: string[] = [];
const privTpls: string[] = [];
let cid = 0;

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function mintKey(scopes: string[], tag: string): Promise<string> {
  const pub = `sf${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  const id = 'key_' + pub; keyIds.push(id);
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
            VALUES (${id}, ${ORG}, ${'pt_live_' + pub}, ${await sha256Hex(token)}, ${pg!.json(scopes)}, ${'scoped-fork ' + tag})`;
  return token;
}

const call = (token: string, method: string, path: string) =>
  fetch(`http://127.0.0.1:${srv!.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });

/** A RUNNING sandbox with the fields fork/clone copy, plus a snapshot to clone from. */
async function runningBox(parentId: string | null = null): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  await pg!`UPDATE sandboxes SET internal_ip = ${'10.42.7.' + (10 + cid)}, vsock_cid = ${910_000 + cid++},
              region = 'test-dc', parent_id = ${parentId}
            WHERE id = ${id}`;
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, created_at)
            VALUES (${'snap_sf_' + id}, ${id}, ${`local://${id}/snap`}, 'unsigned-v1', 0, 0, now())`;
  return id;
}

/** The host's half of a fork: finish the source's snapshot the moment it is queued. */
function completeForkSnapshot(sourceId: string) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const [cmd] = await pg!`SELECT id FROM host_commands
                               WHERE sandbox_id = ${sourceId} AND op = 'sandbox.snapshot'
                                 AND status IN ('pending', 'in_progress') LIMIT 1`;
      if (cmd) {
        // No manifestHash: the 'unsigned-v1' branch, as in
        // sandboxes.delete-during-unarchive.int.test.ts — snapshotSig is a
        // server-boot concern unrelated to who the copy belongs to.
        await pg!`UPDATE host_commands SET status = 'done', finished_at = now(),
                         result = '{"sizeBytes":1024,"path":"local://x"}'::jsonb
                   WHERE id = ${cmd.id}`;
        return;
      }
      await Bun.sleep(10);
    }
  })();
  return async () => { stop = true; await loop; };
}

/** Fork or clone `src` as `token`; returns the new sandbox id. */
async function copy(token: string, src: string, via: 'fork' | 'clone'): Promise<string> {
  const settle = via === 'fork' ? completeForkSnapshot(src) : null;
  try {
    const res = await call(token, 'POST', `/v1/sandboxes/${src}/${via}`);
    const body = await res.json() as any;
    expect(res.status, `${via} ${src} → ${JSON.stringify(body)}`).toBe(201);
    expect(typeof body.id).toBe('string');
    return body.id as string;
  } finally {
    await settle?.();
  }
}

const parentOf = async (id: string) =>
  ((await pg!`SELECT parent_id FROM sandboxes WHERE id = ${id}`)[0] as any)?.parent_id ?? null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 500_000_000);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  // cpu_used_pct is load-bearing: reserveCapacity treats a missing one as 100
  // and refuses every clone as "host saturated".
  await pg`UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`scoped-fork-${process.pid}`}, region = 'test-dc', secret_policy_v = 0,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${HOST}`;
  A = await runningBox();
  B = await runningBox();
  C = await runningBox(A);
  SCOPED = await mintKey([`sandbox:${A}`], 's');
  FULL = await mintKey(['*'], 'f');
  srv = (await import('../server')).default as any;
});

afterAll(async () => {
  if (!pg) return;
  try { srv?.stop?.(true); } catch {}
  try {
    const ids = ((await pg`SELECT id FROM sandboxes WHERE org_id = ${ORG}`) as any[]).map((r) => r.id);
    if (ids.length) {
      await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${ids}::text[])`;
      await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${ids}::text[])`;
      await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ANY(${ids}::text[])`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids}::text[])`;
    }
    // Children before parents: parent_id is a foreign key.
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG} AND parent_id IS NOT NULL`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM api_keys WHERE id = ANY(${keyIds}::text[])`;
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ANY(${[TPL, ...privTpls]}::text[])`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

describe('a sandbox:<id> key', () => {
  dbTest('its CLONE of its own sandbox is born a child of it — readable, listed and deletable by the same key', async () => {
    const n = await copy(SCOPED, A, 'clone');
    // Before the fix: 403 sandbox_out_of_scope, on the id the 201 just returned.
    const get = await call(SCOPED, 'GET', `/v1/sandboxes/${n}`);
    expect(get.status, await get.clone().text()).toBe(200);
    expect(await parentOf(n)).toBe(A);
    const list = await (await call(SCOPED, 'GET', '/v1/sandboxes')).json() as any;
    const rows: any[] = Array.isArray(list) ? list : (list.rows ?? list.sandboxes ?? list.data ?? []);
    expect(rows.map((r) => r.id)).toContain(n);

    // And it can be cleaned up by the code that made it, which is the point:
    // a billed box nobody in the sandbox can delete is what this closes.
    const del = await call(SCOPED, 'DELETE', `/v1/sandboxes/${n}`);
    expect(del.status, await del.clone().text()).toBe(200);
    const [row] = await pg!`SELECT deleted_at FROM sandboxes WHERE id = ${n}`;
    expect(row.deleted_at).not.toBeNull();
  });

  dbTest('its FORK of its own sandbox is born a child of it and readable by it', async () => {
    const n = await copy(SCOPED, A, 'fork');
    const get = await call(SCOPED, 'GET', `/v1/sandboxes/${n}`);
    expect(get.status, await get.clone().text()).toBe(200);
    expect(await parentOf(n)).toBe(A);
  });

  dbTest('a copy of one of its CHILDREN is a child of the scope root, not a grandchild it could not reach', async () => {
    // Membership is one level (sandboxScope.int.test.ts pins the grandchild as
    // OUT of scope), so parenting the copy to C would strand it exactly as no
    // parent did. Same answer as a create: a direct child of the key's sandbox.
    for (const via of ['clone', 'fork'] as const) {
      const n = await copy(SCOPED, C, via);
      expect(await parentOf(n), via).toBe(A);
      const get = await call(SCOPED, 'GET', `/v1/sandboxes/${n}`);
      expect(get.status, `${via}: ${await get.clone().text()}`).toBe(200);
      // The lineage of what it was copied from is still recorded.
      const [row] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${n}`;
      expect((row.metadata as any)[via === 'fork' ? 'forkedFrom' : 'clonedFrom']).toBe(C);
    }
  });

  dbTest('scoped to two sandboxes, its copy is a child of the one it was copied from', async () => {
    // Not the key's first root: a copy of R filed under A would be in scope,
    // but would block A's delete and be missing from R's children.
    const R = await runningBox();
    const Rc = await runningBox(R);
    const twoRoots = await mintKey([`sandbox:${A}`, `sandbox:${R}`], 'm');
    for (const via of ['clone', 'fork'] as const) {
      expect(await parentOf(await copy(twoRoots, R, via)), `${via} R`).toBe(R);
      // And of R's child: the source row's own parent decides it.
      expect(await parentOf(await copy(twoRoots, Rc, via)), `${via} R's child`).toBe(R);
    }
  });

  dbTest('still cannot fork or clone a sandbox outside its subtree, and nothing is created', async () => {
    const before = Number(((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0] as any).n);
    for (const via of ['clone', 'fork']) {
      const res = await call(SCOPED, 'POST', `/v1/sandboxes/${B}/${via}`);
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).code).toBe('sandbox_out_of_scope');
    }
    const after = Number(((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0] as any).n);
    expect(after).toBe(before);
  });
});

describe('unconfined callers are unchanged', () => {
  dbTest("a full-access key's clone and fork of the same sandbox still have no parent", async () => {
    for (const via of ['clone', 'fork'] as const) {
      const n = await copy(FULL, A, via);
      expect(await parentOf(n), via).toBeNull();
    }
  });

  // Sessions and the operator credential never reach the server through a
  // pt_live_ key, so they are driven at the route with the AuthCtx the auth
  // middleware builds for them: no `scopes` at all for a session, role 'admin'
  // for ADMIN_TOKEN.
  dbTest('a session and an operator copy with no parent, as before', async () => {
    for (const actor of [
      { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null },
      { role: 'admin', orgId: ORG, apiKeyId: null },
    ]) {
      const app = new Hono<{ Variables: { auth: any } }>();
      app.use('*', async (c, next) => { c.set('auth', actor); await next(); });
      app.route('/v1/sandboxes', sandboxesRoute);
      for (const via of ['clone', 'fork'] as const) {
        const settle = via === 'fork' ? completeForkSnapshot(C) : null;
        const res = await app.request(`/v1/sandboxes/${C}/${via}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        });
        await settle?.();
        const body = await res.json() as any;
        expect(res.status, `${actor.role} ${via} → ${JSON.stringify(body)}`).toBe(201);
        expect(await parentOf(body.id), `${actor.role} ${via}`).toBeNull();
      }
    }
  });
});

// ── template confinement ────────────────────────────────────────────────────
// The key is handed to code inside one sandbox. Before this it could boot any
// of the org's private templates as a child and read what each one bakes in
// (files, capture env). A child may use a global template, an image it
// specified (the default included) or its parent's own template.

/** A ready template owned by ORG. */
async function privateTemplate(): Promise<string> {
  const id = await makeTemplate(pg!);
  await pg!`UPDATE templates SET org_id = ${ORG} WHERE id = ${id}`;
  privTpls.push(id);
  return id;
}

/** POST /v1/sandboxes as `token`; a row it inserts is marked running so the create returns. */
async function createAs(token: string, body: Record<string, unknown>): Promise<{ status: number; body: any; newId: string | null }> {
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${HOST}`;
  const before = new Set<string>(((await pg!`SELECT id FROM sandboxes WHERE org_id = ${ORG}`) as any[]).map((r) => r.id));
  let done = false;
  const creating = fetch(`http://127.0.0.1:${srv!.port}/v1/sandboxes`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).finally(() => { done = true; });
  let newId: string | null = null;
  for (let i = 0; i < 400 && !newId && !done; i++) {
    for (const r of (await pg!`SELECT id FROM sandboxes WHERE org_id = ${ORG}`) as any[]) {
      if (before.has(r.id)) continue;
      newId = r.id;
      await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${r.id}`;
      break;
    }
    if (!newId && !done) await Bun.sleep(25);
  }
  const res = await creating;
  const out = await res.json() as any;
  return { status: res.status, body: out, newId: newId ?? (typeof out?.id === 'string' ? out.id : null) };
}

describe('a sandbox:<id> key and templates', () => {
  dbTest("cannot boot another private org template as a child: 403, nothing created", async () => {
    const other = await privateTemplate();
    const before = Number(((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0] as any).n);
    const r = await createAs(SCOPED, { template: other });
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(r.body.code).toBe('template_out_of_scope');
    const after = Number(((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0] as any).n);
    expect(after).toBe(before);
  });

  dbTest("may boot its parent's own private template and a global one", async () => {
    const own = await privateTemplate();
    const root = await runningBox();
    await pg!`UPDATE sandboxes SET template_id = ${own} WHERE id = ${root}`;
    const key = await mintKey([`sandbox:${root}`], 'o');
    for (const template of [own, TPL]) {
      const r = await createAs(key, { template });
      expect(r.status, `${template}: ${JSON.stringify(r.body)}`).toBe(201);
      expect(await parentOf(r.newId!)).toBe(root);
    }
  }, 60_000);

  dbTest('a full-access key still boots any org template', async () => {
    const other = await privateTemplate();
    const r = await createAs(FULL, { template: other });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }, 60_000);
});
