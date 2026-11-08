// First integration test for the vendor-compat layer.
//
// The compat unit tests all stub the neutral services, so nothing until now
// proved that a vendor request reaches a REAL sandbox row: the routers, the
// in-process dispatcher, the native /v1/sandboxes handlers, and Postgres, in
// one line. That is what this file covers.
//
// What it can assert without a KVM host:
//   • the feature flag really gates the surface (a real app_config row),
//   • auth and API-key scopes are enforced on this plane, not just on /v1,
//   • a tenant cannot see another org's sandbox,
//   • every wired route EXISTS — it answers with its own error, never the
//     `not implemented yet` 501 catch-all,
//   • the vendor response shape carries every field the vendor's own model
//     declares non-null (its pydantic/zod models reject null on those),
//   • a guest operation on a non-running row is refused at the state guard,
//   • create reaches the native path and the row is queued before it runs.
//
// What it cannot: anything that needs a guest. Those live in verify/compat/.
//
// Real Postgres; owns its fixtures; cleaned after. mock.module is process-global
// in bun, so this file runs on its own (see the per-file loop in CLAUDE.md).

import { expect, beforeAll, afterAll, describe, mock, test } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import type { AuthCtx } from '../auth';

// ── auth stub ────────────────────────────────────────────────────────────
// There is no factory for a real pt_live_ key, so the compat resolver is
// stubbed exactly as the sibling unit tests do. `authCtx` is swapped per test
// to drive the 401 / cross-org / insufficient-scope paths.
let authCtx: AuthCtx | null = null;
mock.module('./core/auth', () => ({
  authenticateCompat: async () => authCtx,
  extractCompatToken: () => 'pt_live_test',
}));

const { daytonaCompatRoute } = await import('./daytona/router');
const { daytonaToolboxRoute } = await import('./daytona/toolbox');
const { cfgBool, K, setConfig, resetConfig } = await import('../config');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER_ORG = '', TPL = '', HOST = '';
const sbxIds: string[] = [];

// The mount from server.ts, minus the tombstone/suspension gate (a separate
// concern with its own coverage): flag gate → router.
const gate = (c: any, next: any) =>
  cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);

const app = new Hono();
app.use('/sandbox', gate);
app.use('/sandbox/*', gate);
app.use('/toolbox/*', gate);
app.route('/sandbox', daytonaCompatRoute);
app.route('/toolbox', daytonaToolboxRoute);

const req = (path: string, init?: RequestInit) => app.request(path, init);
const post = (path: string, body?: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });

/** dbTest with an explicit timeout — the blocking paths outlast bun's 5s default. */
const slowDbTest = (name: string, fn: () => Promise<void>, ms: number) => test.skipIf(!DB_READY)(name, fn, ms);

const orgAuth = (orgId: string, scopes?: string[]): AuthCtx =>
  ({ role: 'org', orgId, orgRole: 'owner', apiKeyId: 'key_int', userId: 'usr_int', ...(scopes ? { scopes } : {}) }) as AuthCtx;

/** A sandbox in ORG, tracked for cleanup. */
async function sbx(state: string, orgId = ORG): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: TPL, hostId: HOST }, { state });
  sbxIds.push(id);
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OTHER_ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  // makeHost seeds a 0-capacity row with no health metrics, which the scheduler
  // reads as saturated. Give it capacity and a cpu_used_pct so it can win a bid.
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 131072, disk_total_gb = 2048,
                            metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 1 })}
           WHERE id = ${HOST}`;
  await setConfig(K.COMPAT_DAYTONA_ENABLED, true, 'int-test');
  authCtx = orgAuth(ORG);
});

afterAll(async () => {
  if (!pg) return;
  try {
    await resetConfig(K.COMPAT_DAYTONA_ENABLED, 'int-test');
    // Sweep by org rather than trusting sbxIds: sandboxes.org_id is a NO-ACTION
    // FK, so one row this file failed to track makes cleanupOrg raise 23503 and
    // strands every fixture in the dev DB.
    const rows = await pg`SELECT id FROM sandboxes WHERE org_id IN (${ORG}, ${OTHER_ORG})`;
    for (const id of new Set([...sbxIds, ...(rows as any[]).map((r) => r.id)])) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM host_events   WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts         WHERE id = ${HOST}`;
    await pg`DELETE FROM templates     WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
    await cleanupOrg(pg, OTHER_ORG);
  } finally {
    await pg.end();
  }
});

// ── the flag really gates the surface ────────────────────────────────────
describe('feature flag', () => {
  dbTest('the whole surface 404s while flags.compat_daytona_enabled is off', async () => {
    await setConfig(K.COMPAT_DAYTONA_ENABLED, false, 'int-test');
    try {
      for (const path of ['/sandbox', '/sandbox/sbx_x', '/toolbox/sbx_x/files?path=/']) {
        const res = await req(path);
        expect(res.status).toBe(404);
        expect(((await res.json()) as any).code).toBe('not_found');
      }
    } finally {
      await setConfig(K.COMPAT_DAYTONA_ENABLED, true, 'int-test');
    }
    // …and comes back when the flag is flipped on, off the same config row.
    expect((await req('/sandbox')).status).toBe(200);
  });
});

// ── auth + scopes are enforced on this plane, not only on /v1 ────────────
describe('auth', () => {
  dbTest('no credential is 401 on both routers', async () => {
    authCtx = null;
    try {
      for (const path of ['/sandbox', '/toolbox/sbx_x/files?path=/']) {
        const res = await req(path);
        expect(res.status).toBe(401);
        expect(((await res.json()) as any).code).toBe('unauthorized');
      }
    } finally {
      authCtx = orgAuth(ORG);
    }
  });

  dbTest('a read-only key cannot create or set a timer', async () => {
    const id = await sbx('stopped');
    authCtx = orgAuth(ORG, ['sandboxes:read']);
    try {
      // Refused by the dispatcher's scope guard, ahead of the native handler.
      const created = await post('/sandbox', { snapshot: TPL });
      expect(created.status).toBe(403);
      expect(((await created.json()) as any).code).toBe('insufficient_scope');

      // Refused by setLifecycleTimers, which writes the columns directly and so
      // never passes through the dispatcher's guard.
      const timer = await post(`/sandbox/${id}/autostop/5`);
      expect(timer.status).toBe(403);
      expect(((await timer.json()) as any).code).toBe('insufficient_scope');

      // A read is still allowed with the same key.
      expect((await req(`/sandbox/${id}`)).status).toBe(200);
    } finally {
      authCtx = orgAuth(ORG);
    }
  });

  dbTest("another org's sandbox is 404, not 403", async () => {
    const theirs = await sbx('running', OTHER_ORG);
    const res = await req(`/sandbox/${theirs}`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).code).toBe('not_found');
    // And it is absent from the list, which is org-scoped at the DB.
    const list = (await (await req('/sandbox')).json()) as any;
    expect(list.items.map((i: any) => i.id)).not.toContain(theirs.replace(/^sbx_/, '').toLowerCase());
  });
});

// ── the vendor response shape ────────────────────────────────────────────
describe('response shape', () => {
  dbTest('get returns every field the vendor model declares non-null', async () => {
    const id = await sbx('stopped');
    const res = await req(`/sandbox/${id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    // The vendor client's Sandbox model rejects null on each of these.
    for (const key of ['id', 'name', 'organizationId', 'user', 'target', 'state', 'cpu', 'gpu',
                       'memory', 'disk', 'networkBlockAll', 'labels', 'env', 'public', 'toolboxProxyUrl']) {
      expect(body[key], `field ${key}`).not.toBeNull();
      expect(body[key], `field ${key}`).toBeDefined();
    }
    expect(body.organizationId).toBe(ORG);
    expect(body.state).toBe('stopped');            // vendor vocabulary
    expect(typeof body.labels).toBe('object');
    expect(body.toolboxProxyUrl).toMatch(/\/toolbox$/);
    // The id handed to the SDK is the DNS-safe short form.
    expect(body.id).toBe(id.replace(/^sbx_/, '').toLowerCase());
  });

  dbTest('a running row maps onto the vendor state vocabulary', async () => {
    const id = await sbx('running');
    const body = (await (await req(`/sandbox/${id}`)).json()) as any;
    expect(body.state).toBe('started');
  });

  dbTest('list returns { items, nextCursor, total } and paginates', async () => {
    // Label the pair so the page is scoped to this test's own rows: created_at
    // has second-level ties across fixtures, which makes an unscoped offset page
    // non-deterministic.
    const tag = `page-${Date.now()}`;
    const a = await sbx('stopped');
    const b = await sbx('stopped');
    await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ ct: tag })} WHERE id IN (${a}, ${b})`;
    const q = `labels=${encodeURIComponent(JSON.stringify({ ct: tag }))}`;

    const res = await req(`/sandbox?limit=1&${q}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.items.length).toBe(1);
    expect(body.total).toBe(2);                    // the label filter really narrows
    expect(typeof body.nextCursor).toBe('string');

    // The cursor advances rather than repeating the first page.
    const page2 = (await (await req(`/sandbox?limit=1&${q}&cursor=${encodeURIComponent(body.nextCursor)}`)).json()) as any;
    expect(page2.items.length).toBe(1);
    expect(page2.items[0].id).not.toBe(body.items[0].id);
    expect(page2.nextCursor).toBeNull();           // two rows, two pages
    expect([body.items[0].id, page2.items[0].id].sort())
      .toEqual([a, b].map((i) => i.replace(/^sbx_/, '').toLowerCase()).sort());
  });
});

// ── every wired route exists (never the 501 catch-all) ───────────────────
describe('routes are wired', () => {
  dbTest('guest routes answer with their own error, not `not implemented yet`', async () => {
    const id = await sbx('stopped');
    const upload = new FormData();
    upload.set('file', new Blob(['x']), 'x.txt');
    const bulk = new FormData();
    bulk.set('files[0].path', '/tmp/x.txt');
    bulk.set('files[0].file', new Blob(['x']), 'x.txt');
    const calls: Array<[string, RequestInit | undefined]> = [
      [`/toolbox/${id}/files?path=/`, undefined],
      [`/toolbox/${id}/files/info?path=/etc/hostname`, undefined],
      [`/toolbox/${id}/files/download?path=/etc/hostname`, undefined],
      [`/toolbox/${id}/files/find?path=/&pattern=x`, undefined],
      [`/toolbox/${id}/files?path=/tmp/x`, { method: 'DELETE' }],
      [`/toolbox/${id}/files/folder?path=/tmp/x`, { method: 'POST' }],
      [`/toolbox/${id}/files/upload?path=/tmp/x.txt`, { method: 'POST', body: upload }],
      [`/toolbox/${id}/files/bulk-upload`, { method: 'POST', body: bulk }],
      [`/toolbox/${id}/files/bulk-download`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: ['/etc/hostname'] }),
      }],
    ];
    for (const [path, init] of calls) {
      const res = await req(path, init);
      expect(res.status, `${path} → ${res.status}`).not.toBe(501);
      // Not every route answers JSON on every path, so read text and parse
      // defensively — the assertion is about the catch-all, not the body type.
      expect(await res.text(), path).not.toContain('not implemented yet');
    }
  });

  dbTest('an unrouted toolbox path still falls to the typed 501', async () => {
    const id = await sbx('stopped');
    const res = await post(`/toolbox/${id}/definitely-not-a-real-endpoint`);
    expect(res.status).toBe(501);
    const body = (await res.json()) as any;
    expect(body.code).toBe('not_implemented');
    expect(body.statusCode).toBe(501);
  });

  dbTest('toolbox-proxy-url resolves for a real sandbox and 404s for a fake one', async () => {
    const id = await sbx('stopped');
    const ok = await req(`/sandbox/${id}/toolbox-proxy-url`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).url).toMatch(/\/toolbox$/);
    expect((await req('/sandbox/sbx_01NOTAREALSANDBOXID0000000/toolbox-proxy-url')).status).toBe(404);
  });
});

// ── guest operations on a non-running row ────────────────────────────────
describe('guest operations', () => {
  dbTest('exec on a stopped sandbox is refused at the state guard', async () => {
    const id = await sbx('stopped');
    const res = await post(`/toolbox/${id}/process/execute`, { command: 'echo hi' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.code).toBe('sandbox_not_running');
    expect(body.statusCode).toBe(409);
  });

  dbTest('code-run on a stopped sandbox is refused the same way', async () => {
    const id = await sbx('stopped');
    const res = await post(`/toolbox/${id}/process/code-run`, { code: 'print(1)' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe('sandbox_not_running');
  });

  dbTest('a directory listing on a stopped sandbox is refused, not silently empty', async () => {
    const id = await sbx('stopped');
    const res = await req(`/toolbox/${id}/files?path=/`);
    expect(res.status).toBe(409);
    // The native status survives, but core/fileService collapses every native
    // error code into `file_error`, so only the message names the cause.
    const body = (await res.json()) as any;
    expect(String(body.message)).toMatch(/not running/i);
  });
});

// A row forced to `running` with no internalIp cannot be dialed, so exec falls
// to the queued path and returns a BOUNDED timeout rather than hanging. The
// vendor `timeout` is seconds; 0.1 keeps the wait short.
slowDbTest('exec on an undialable running row times out, bounded', async () => {
  const id = await sbx('running');
  const t0 = Date.now();
  const res = await post(`/toolbox/${id}/process/execute`, { command: 'echo hi', timeout: 0.1 });
  expect([408, 500, 502, 503, 504]).toContain(res.status);
  expect(Date.now() - t0).toBeLessThan(20_000);
}, 30_000);

// ── create reaches the native path ───────────────────────────────────────
// The vendor's create() blocks until the box is usable, so this layer always
// asks the native handler to wait. With no host agent the row would sit in
// `provisioning` until the 30s server-side wait elapsed, so the assertion runs
// the wait and the transition side by side: the row must exist, and be in a
// pre-running state, the moment create is still in flight.
slowDbTest('create enqueues the sandbox before it is running, then maps the final state', async () => {
  // The scheduler only bids for hosts whose heartbeat is under 30s old.
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${HOST}`;
  const seen: string[] = [];
  const before = new Set<string>(
    (await pg!`SELECT id FROM sandboxes WHERE org_id = ${ORG}`).map((r: any) => r.id),
  );

  const creating = post('/sandbox', { snapshot: TPL, labels: { ct: 'yes' } });

  // Race the blocking create: catch the new row while it is still pre-running,
  // then move it forward so the wait resolves instead of burning its full 30s.
  let newId: string | null = null;
  for (let i = 0; i < 400 && !newId; i++) {
    const rows = await pg!`SELECT id, state FROM sandboxes WHERE org_id = ${ORG}`;
    for (const r of rows as any[]) {
      if (before.has(r.id)) continue;
      newId = r.id;
      seen.push(r.state);
      sbxIds.push(r.id);
      await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${r.id}`;
      break;
    }
    if (!newId) await Bun.sleep(25);
  }

  const res = await creating;
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(newId).not.toBeNull();
  // The row was queued, not born running: create is not a synchronous boot.
  expect(seen[0]).not.toBe('running');
  expect(body.id).toBe(newId!.replace(/^sbx_/, '').toLowerCase());
  expect(body.state).toBe('started');
  expect(body.labels.ct).toBe('yes');
}, 60_000);

// Inline image builds stay refused — the one create input this layer rejects.
dbTest('create still refuses an inline image build', async () => {
  const res = await post('/sandbox', { buildInfo: { dockerfileContent: 'FROM alpine' } });
  expect(res.status).toBe(501);
  const body = (await res.json()) as any;
  expect(body.code).toBe('not_implemented');
});
