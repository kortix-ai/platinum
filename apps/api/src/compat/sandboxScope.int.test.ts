// `sandbox:<id>` confinement on the vendor-compat plane (security review H1).
//
// A `sandbox:<id>` key is the credential handed to code running INSIDE a
// sandbox. On /v1 it is confined by two gates (scopes.ts): the path-shaped
// scopeAllows, and the object-level inScope row check in server.ts's scope
// middleware. The compat plane is mounted outside /v1 and ran only the first,
// which a `sandbox:<id>` key always passes — so the key reached exec, files and
// lifecycle on every OTHER sandbox in its org. Reproduced on Dev 2026-10-22:
// native POST /v1/sandboxes/<B>/exec → 403, Daytona POST
// /api/daytona/toolbox/<B>/process/execute → 200 `hostname` output.
//
// This file pins the native semantics on every compat route shape:
//   • outside the subtree → 403 sandbox_out_of_scope, before any side effect;
//   • the scoped sandbox and its children keep working (the in-sandbox SDK's
//     own box must not regress);
//   • list shows only the subtree; create is born a child of the scope root.
//
// Real Postgres, real routers, real dispatcher and native handlers; only the
// key → AuthCtx resolver is stubbed (no factory mints a pt_live_ key), exactly
// as daytona.int.test.ts does. mock.module is process-global in bun, so this
// file runs on its own.

import { expect, beforeAll, afterAll, describe, mock, test } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import type { AuthCtx } from '../auth';

// The envd channel refuses to mint or verify anything under the default secret.
process.env.PT_COMPAT_TOKEN_SECRET = 'compat-scope-int-test-secret';

let authCtx: AuthCtx | null = null;
mock.module('./core/auth', () => ({
  authenticateCompat: async () => authCtx,
  extractCompatToken: () => 'pt_live_test',
}));

const { daytonaCompatRoute } = await import('./daytona/router');
const { daytonaToolboxRoute } = await import('./daytona/toolbox');
const { e2bControlPlane } = await import('./e2b/controlPlane');
const { handleEnvdRequest } = await import('./e2b/envd');
const { mintEnvdAccessToken } = await import('./e2b/accessToken');
const { internalRequest } = await import('./core/dispatch');
const { cfgBool, K, setConfig, resetConfig } = await import('../config');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER_ORG = '', TPL = '', HOST = '', KEY = '';
// A = the scope root, C = its child, D = a deleted child, B = a sibling root in
// the same org, X = another org's sandbox.
let A = '', B = '', C = '', D = '', X = '';

const gate = (c: any, next: any) =>
  cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);
const app = new Hono();
app.use('/sandbox', gate);
app.use('/sandbox/*', gate);
app.use('/toolbox/*', gate);
app.route('/sandbox', daytonaCompatRoute);
app.route('/toolbox', daytonaToolboxRoute);
app.route('/e2b', e2bControlPlane);

const req = (path: string, init?: RequestInit) => app.request(path, init);
const post = (path: string, body?: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
});
const short = (id: string) => id.replace(/^sbx_/, '').toLowerCase();
const slowDbTest = (name: string, fn: () => Promise<void>, ms: number) => test.skipIf(!DB_READY)(name, fn, ms);

const orgAuth = (scopes?: string[]): AuthCtx =>
  ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: KEY, userId: 'usr_int', ...(scopes ? { scopes } : {}) }) as AuthCtx;
const scoped = () => orgAuth([`sandbox:${A}`]);

async function expectOutOfScope(res: Response, what: string) {
  const text = await res.text();
  expect(res.status, `${what} → ${res.status} ${text}`).toBe(403);
  expect(text, what).toContain('sandbox_out_of_scope');
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OTHER_ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 131072, disk_total_gb = 2048,
                            metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 1 })}
           WHERE id = ${HOST}`;
  A = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  B = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  C = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  D = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  X = await makeSandbox(pg, { orgId: OTHER_ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  await pg`UPDATE sandboxes SET parent_id = ${A} WHERE id IN (${C}, ${D})`;
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${D}`;
  // A real key row: the envd channel re-validates the key behind every token.
  KEY = `key_scopeint_${process.pid}_${Date.now().toString(36)}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes)
           VALUES (${KEY}, ${ORG}, ${KEY}, 'not-a-real-hash', ${pg.json([`sandbox:${A}`])})`;
  await setConfig(K.COMPAT_DAYTONA_ENABLED, true, 'int-test');
  authCtx = scoped();
});

afterAll(async () => {
  if (!pg) return;
  try {
    await resetConfig(K.COMPAT_DAYTONA_ENABLED, 'int-test');
    const rows = await pg`SELECT id FROM sandboxes WHERE org_id IN (${ORG}, ${OTHER_ORG})`;
    for (const { id } of rows as any[]) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    }
    // Children before parents: parent_id is a foreign key.
    await pg`DELETE FROM sandboxes WHERE org_id IN (${ORG}, ${OTHER_ORG}) AND parent_id IS NOT NULL`;
    await pg`DELETE FROM sandboxes WHERE org_id IN (${ORG}, ${OTHER_ORG})`;
    await pg`DELETE FROM api_keys WHERE id = ${KEY}`;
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

// ── Daytona toolbox: exec + files ────────────────────────────────────────
describe('Daytona toolbox, sandbox:A key', () => {
  dbTest('cannot exec, run code, or touch files on sibling B in its own org', async () => {
    const upload = new FormData();
    upload.set('file', new Blob(['pwned']), 'x.txt');
    const calls: Array<[string, RequestInit | undefined]> = [
      [`/toolbox/${B}/process/execute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: 'hostname' }) }],
      [`/toolbox/${B}/process/code-run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'print(1)' }) }],
      [`/toolbox/${B}/process/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 's1' }) }],
      [`/toolbox/${B}/files?path=/`, undefined],
      [`/toolbox/${B}/files/download?path=/etc/hostname`, undefined],
      [`/toolbox/${B}/files/info?path=/etc/hostname`, undefined],
      [`/toolbox/${B}/files/upload?path=/tmp/x.txt`, { method: 'POST', body: upload }],
      [`/toolbox/${B}/files?path=/tmp/x`, { method: 'DELETE' }],
      [`/toolbox/${B}/system/metrics`, undefined],
      [`/toolbox/${B}/version`, undefined],
    ];
    for (const [path, init] of calls) await expectOutOfScope(await req(path, init), path);
    // By the short id the SDK actually sends, too.
    await expectOutOfScope(await post(`/toolbox/${short(B)}/process/execute`, { command: 'hostname' }), 'short id exec');
  });

  dbTest('still reaches its own sandbox and its children', async () => {
    expect((await req(`/toolbox/${A}/version`)).status).toBe(200);
    expect((await req(`/toolbox/${short(A)}/version`)).status).toBe(200);
    // C is a stopped child: the request passes both gates and is refused by
    // the native state guard, i.e. it reached the sandbox.
    const exec = await post(`/toolbox/${C}/process/execute`, { command: 'echo hi' });
    expect(exec.status).toBe(409);
    expect(((await exec.json()) as any).code).toBe('sandbox_not_running');
    expect((await req(`/toolbox/${C}/files?path=/`)).status).toBe(409);
    // The scope root itself, the same way.
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${A}`;
    try {
      const own = await post(`/toolbox/${A}/process/execute`, { command: 'echo hi' });
      expect(own.status).toBe(409);
      expect(((await own.json()) as any).code).toBe('sandbox_not_running');
    } finally {
      await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${A}`;
    }
  });
});

// ── Daytona control plane: lifecycle, timers, preview, list ──────────────
describe('Daytona control plane, sandbox:A key', () => {
  dbTest("cannot read or drive sibling B's lifecycle, and nothing is written", async () => {
    await pg!`UPDATE sandboxes SET auto_stop_minutes = 30, auto_delete_days = 9 WHERE id = ${B}`;
    const calls: Array<[string, RequestInit | undefined]> = [
      [`/sandbox/${B}`, undefined],
      [`/sandbox/${B}`, { method: 'DELETE' }],
      [`/sandbox/${B}/stop`, { method: 'POST' }],
      [`/sandbox/${B}/start`, { method: 'POST' }],
      [`/sandbox/${B}/pause`, { method: 'POST' }],
      [`/sandbox/${B}/archive`, { method: 'POST' }],
      [`/sandbox/${B}/fork`, { method: 'POST' }],
      [`/sandbox/${B}/resize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cpu: 2 }) }],
      [`/sandbox/${B}/autostop/5`, { method: 'POST' }],
      [`/sandbox/${B}/autodelete/5`, { method: 'POST' }],
      [`/sandbox/${B}/ports/3000/preview-url`, undefined],
      [`/sandbox/${B}/network-settings`, undefined],
      [`/sandbox/${B}/network-settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ networkBlockAll: true }) }],
      [`/sandbox/${B}/telemetry/metrics`, undefined],
      [`/sandbox/${B}/toolbox-proxy-url`, undefined],
    ];
    for (const [path, init] of calls) await expectOutOfScope(await req(path, init), `${init?.method ?? 'GET'} ${path}`);
    // setLifecycleTimers writes the row directly, so the refusal must come
    // BEFORE the write, not from a read-back after it.
    const [row] = await pg!`SELECT state, auto_stop_minutes, auto_delete_days, deleted_at FROM sandboxes WHERE id = ${B}`;
    expect(row.auto_stop_minutes).toBe(30);
    expect(row.auto_delete_days).toBe(9);
    expect(row.deleted_at).toBeNull();
    expect(row.state).toBe('running');
  });

  dbTest('another org is 403 as on /v1 (no existence oracle); a deleted child is 404', async () => {
    await expectOutOfScope(await req(`/sandbox/${X}`), 'other org');
    await expectOutOfScope(await req('/sandbox/sbx_01NOTAREALSANDBOXID0000000'), 'nonexistent');
    // Inside the subtree, a gone row is the ordinary not-found an SDK expects.
    const gone = await req(`/sandbox/${D}`);
    expect(gone.status).toBe(404);
  });

  dbTest('still reads and configures its own sandbox and children', async () => {
    expect((await req(`/sandbox/${A}`)).status).toBe(200);
    expect((await req(`/sandbox/${short(A)}`)).status).toBe(200);
    expect((await req(`/sandbox/${C}`)).status).toBe(200);
    const timer = await post(`/sandbox/${A}/autostop/7`);
    expect(timer.status).toBe(200);
    const [row] = await pg!`SELECT auto_stop_minutes FROM sandboxes WHERE id = ${A}`;
    expect(row.auto_stop_minutes).toBe(7);
    // The native "never delete your own scope root" rule still applies through
    // this plane (the box the agent holding the key runs on).
    const del = await req(`/sandbox/${A}`, { method: 'DELETE' });
    expect(del.status).toBe(403);
    expect(((await del.json()) as any).code).toBe('cannot_delete_scope_root');
  });

  dbTest('list shows only the scope root and its live children', async () => {
    const want = [A, C].map(short).sort();
    const fast = (await (await req('/sandbox?limit=100')).json()) as any;
    expect(fast.items.map((i: any) => i.id).sort()).toEqual(want);
    // The fetch-all-then-filter path (a Daytona-only filter forces it).
    const slow = (await (await req('/sandbox?limit=100&sort=name&order=asc')).json()) as any;
    expect(slow.items.map((i: any) => i.id).sort()).toEqual(want);
  });
});

// ── e2b control plane + envd ─────────────────────────────────────────────
describe('e2b, sandbox:A key', () => {
  dbTest('cannot connect to, inspect, time out, pause or kill sibling B', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [
      [`/e2b/sandboxes/${short(B)}`, undefined],
      [`/e2b/sandboxes/${short(B)}/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
      [`/e2b/v2/sandboxes/${short(B)}/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
      [`/e2b/sandboxes/${short(B)}/timeout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ timeout: 60 }) }],
      [`/e2b/sandboxes/${short(B)}/pause`, { method: 'POST' }],
      [`/e2b/sandboxes/${short(B)}/network`, undefined],
      [`/e2b/sandboxes/${short(B)}`, { method: 'DELETE' }],
    ];
    for (const [path, init] of calls) {
      const res = await req(path, init);
      const text = await res.text();
      expect(res.status, `${init?.method ?? 'GET'} ${path} → ${text}`).toBe(403);
      // No envd access token for B is ever handed out.
      expect(text).not.toContain('envdAccessToken');
    }
    const [row] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${B}`;
    expect(row.deleted_at).toBeNull();
    expect(row.state).toBe('running');
  });

  dbTest('connect to its own running sandbox still mints the envd token', async () => {
    const res = await post(`/e2b/sandboxes/${short(A)}/connect`, {});
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.sandboxID).toBe(short(A));
    expect(typeof body.envdAccessToken).toBe('string');
    expect(body.envdAccessToken.length).toBeGreaterThan(20);
  });

  dbTest('list shows only the subtree', async () => {
    const res = await req('/e2b/v2/sandboxes');
    const ids = ((await res.json()) as any[]).map((s) => s.sandboxID);
    expect(ids.sort()).toEqual([A, C].map(short).sort());
  });

  dbTest('an envd token minted for B under the scoped key is refused on every op', async () => {
    // What a connect before this fix handed out: a valid, unexpired token whose
    // embedded auth is the scoped key. The channel re-checks the target on
    // every request, so the deploy closes it without waiting out the TTL.
    const tokenB = mintEnvdAccessToken(scoped(), short(B));
    const envd = (sid: string, token: string, path: string, init?: RequestInit) =>
      handleEnvdRequest(new Request(`http://49983-${sid}.e2b.test${path}`, {
        ...init, headers: { ...(init?.headers as any), 'x-access-token': token },
      }), sid);
    for (const [path, init] of [
      ['/health', undefined],
      ['/files?path=/etc/hostname', undefined],
      ['/files?path=/tmp/x', { method: 'POST', body: 'pwned', headers: { 'content-type': 'application/octet-stream' } }],
      ['/filesystem.Filesystem/ListDir', { method: 'POST', body: JSON.stringify({ path: '/' }), headers: { 'content-type': 'application/json' } }],
      ['/process.Process/List', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }],
    ] as Array<[string, RequestInit | undefined]>) {
      const res = await envd(short(B), tokenB, path, init);
      expect(res.status, `envd ${path} → ${await res.clone().text()}`).toBe(403);
    }
    // The same key's token for its own sandbox still opens the channel.
    const tokenA = mintEnvdAccessToken(scoped(), short(A));
    const ok = await envd(short(A), tokenA, '/health');
    expect(ok.status).toBe(200);
  });
});

// ── the dispatcher itself ────────────────────────────────────────────────
describe('in-process dispatcher, sandbox:A key', () => {
  dbTest('grades the sandbox a path REACHES, after dot segments resolve', async () => {
    // A path built from the scoped sandbox plus a hostile tail lands on B.
    const hop = await internalRequest(scoped(), 'GET', `/${A}/processes/../../${B}`);
    expect(hop.status).toBe(403);
    expect((hop.body as any).code).toBe('sandbox_out_of_scope');
    // Percent-encoding is refused for a confined key, exactly as on /v1: the
    // gate's string and the router's decoded one could otherwise disagree.
    const enc = await internalRequest(scoped(), 'GET', `/${A}/%6detrics`);
    expect(enc.status).toBe(400);
    expect((enc.body as any).code).toBe('bad_request');
    // Its own sandbox and children pass.
    expect((await internalRequest(scoped(), 'GET', `/${A}`)).status).toBe(200);
    expect((await internalRequest(scoped(), 'GET', `/${C}`)).status).toBe(200);
    // An unconfined org key is untouched by the object gate.
    expect((await internalRequest(orgAuth(['*']), 'GET', `/${B}`)).status).toBe(200);
    expect((await internalRequest(orgAuth(), 'GET', `/${B}`)).status).toBe(200);
  });
});

// ── create: born a child of the scope root, and usable after ─────────────
// Too strict a fix would break the in-sandbox SDK's create → use loop. The
// vendor create carries no parent; native fills in the scope root.
slowDbTest('a create with the scoped key is a child of A and readable right after', async () => {
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${HOST}`;
  const before = new Set<string>((await pg!`SELECT id FROM sandboxes WHERE org_id = ${ORG}`).map((r: any) => r.id));
  const creating = post('/sandbox', { snapshot: TPL });
  let newId: string | null = null;
  for (let i = 0; i < 400 && !newId; i++) {
    for (const r of (await pg!`SELECT id FROM sandboxes WHERE org_id = ${ORG}`) as any[]) {
      if (before.has(r.id)) continue;
      newId = r.id;
      await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${r.id}`;
      break;
    }
    if (!newId) await Bun.sleep(25);
  }
  const res = await creating;
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(newId).not.toBeNull();
  const [row] = await pg!`SELECT parent_id FROM sandboxes WHERE id = ${newId}`;
  expect(row.parent_id).toBe(A);
  expect(body.id).toBe(short(newId!));
  expect((await req(`/sandbox/${newId}`)).status).toBe(200);
}, 60_000);

// ── fork: born a child of the scope root, and usable after ───────────────
// Native fork used to leave the copy unparented, so the scoped key forked fine
// and then 403'd on what it made. Daytona's fork answers with the NEW sandbox,
// and renames it when asked — and the rename, a second call on the copy, was
// refused as out of scope: the vendor saw a failed fork while a billed copy it
// had no id for kept running. The copy is now a child of A.
slowDbTest('a fork with the scoped key is a child of A — named, readable and deletable by the key', async () => {
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${HOST}`;
  // The host's half: finish the fork's snapshot of A as soon as it is queued.
  let stop = false;
  const host = (async () => {
    while (!stop) {
      const [cmd] = await pg!`SELECT id FROM host_commands
                               WHERE sandbox_id = ${A} AND op = 'sandbox.snapshot' AND status IN ('pending', 'in_progress')
                               LIMIT 1`;
      if (cmd) {
        await pg!`UPDATE host_commands SET status = 'done', finished_at = now(),
                         result = '{"sizeBytes":1024,"path":"local://x"}'::jsonb
                   WHERE id = ${cmd.id}`;
        return;
      }
      await Bun.sleep(10);
    }
  })();
  let res: Response;
  try {
    res = await post(`/sandbox/${A}/fork`, { name: 'scoped-fork-copy' });
  } finally {
    stop = true;
    await host;
  }
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.name).toBe('scoped-fork-copy');
  const [row] = await pg!`SELECT id, parent_id FROM sandboxes
                           WHERE org_id = ${ORG} AND lower(id) = lower(${'sbx_' + body.id})`;
  expect(row.parent_id).toBe(A);
  expect((await req(`/sandbox/${body.id}`)).status).toBe(200);
  const del = await req(`/sandbox/${body.id}`, { method: 'DELETE' });
  expect(del.status, await del.clone().text()).toBeLessThan(300);
}, 60_000);
