// A CREATE WHOSE CONNECTION DROPS BEFORE COMMIT IS RE-RUN, NOT ANSWERED 503.
//
// Prod 2026-11-03 18:07:30: a dropped database connection (the PlanetScale
// idle close, ~10 an hour) inside the spawn transaction answered a Kortix
// create 503 'database connection reset, retry'. Before COMMIT is sent the
// server rolls such a transaction back, exactly as it does a deadlock, so the
// create re-runs it (withRetry), and the caller gets its sandbox.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import * as hostCommandPolicy from '../hostCommandPolicy';
import { sandboxesRoute } from './sandboxes';
import { K, setConfig } from '../config';
import { sql } from 'drizzle-orm';
import * as commandWake from '../commandWake';
import { apiOnError } from '../apiOnError';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_droprt', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const create = () => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const dropped = () => Object.assign(new Error('write CONNECTION_CLOSED eu-central-1.pg.psdb.cloud:5432'), { code: 'CONNECTION_CLOSED' });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
});

dbTest('a connection dropped inside the spawn transaction: the create is re-run and answers 201, one sandbox, one command', () => withCollapse(true, async () => {
  const sbxBefore = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const orig = hostCommandPolicy.enqueueHostCommand;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueHostCommand').mockImplementation(((...a: Parameters<typeof orig>) => {
    calls++;
    if (calls === 1) return Promise.reject(dropped());
    return orig(...a);
  }) as typeof orig);
  let res: Response;
  try { res = await create(); } finally { spy.mockRestore(); }
  expect(res.status, await res.clone().text()).toBe(201);
  expect(calls).toBe(2);
  const id = (await res.json() as any).id as string;
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n).toBe(sbxBefore + 1);
  const cmds = await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id}` as any[];
  expect(cmds.map((c) => c.op)).toEqual(['sandbox.create']);
}));

dbTest('any other error inside the spawn transaction is not re-run', () => withCollapse(true, async () => {
  const orig = hostCommandPolicy.enqueueHostCommand;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueHostCommand').mockImplementation(((..._a: Parameters<typeof orig>) => {
    calls++;
    return Promise.reject(new Error('host command policy refused the payload'));
  }) as typeof orig);
  let res: Response;
  try { res = await create(); } finally { spy.mockRestore(); }
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(calls).toBe(1);
}));

// Force the non-collapsed tail (mounted/secret creates use it regardless of
// this flag). Keep the original tests above exercising the collapsed path.
async function withCollapse(value: boolean, run: () => Promise<void>) {
  const before = await pg!`SELECT value FROM app_config WHERE key = ${K.COLLAPSE_SPAWN_TX}`;
  await setConfig(K.COLLAPSE_SPAWN_TX, value, 'spawn-tail-test');
  try { await run(); }
  finally {
    if (before.length) await setConfig(K.COLLAPSE_SPAWN_TX, before[0]!.value, 'spawn-tail-test');
    else {
      await setConfig(K.COLLAPSE_SPAWN_TX, true, 'spawn-tail-test');
      await pg!`DELETE FROM app_config WHERE key = ${K.COLLAPSE_SPAWN_TX}`;
    }
  }
}
const uncollapsed = (run: () => Promise<void>) => withCollapse(false, run);
const countSandboxes = async () => Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0]!.n);

for (const code of ['CONNECTION_CLOSED', '40P01']) {
  dbTest(`terminal spawn: ${code} before dispatch retries and commits exactly once`, () => uncollapsed(async () => {
    const before = await countSandboxes();
    const orig = hostCommandPolicy.enqueueSpawnAndCommit;
    let calls = 0;
    const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (...args) => {
      if (++calls === 1) throw Object.assign(new Error('before terminal dispatch'), { code });
      return orig(...args);
    });
    let res: Response;
    try { res = await create(); } finally { spy.mockRestore(); }
    expect(res.status, await res.clone().text()).toBe(201);
    expect(calls).toBe(2);
    expect(await countSandboxes()).toBe(before + 1);
    const { id } = await res.json() as any;
    expect([...(await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id}`)]).toEqual([{ op: 'sandbox.create' }]);
    expect(await pg!`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`).toHaveLength(1);
  }));
}

dbTest('terminal spawn: INSERT failure rolls back sandbox, command and watermark', () => uncollapsed(async () => {
  const before = await countSandboxes();
  const wmBefore = Number((await pg!`SELECT count(*)::int AS n FROM sandbox_billing_watermark w JOIN sandboxes s ON s.id = w.sandbox_id WHERE s.org_id = ${ORG}`)[0]!.n);
  const orig = hostCommandPolicy.enqueueSpawnAndCommit;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    calls++;
    const send = tx.send.bind(tx);
    tx.send = (queries, opts) => send([sql`SELECT 1/0`, ...queries], opts);
    return orig(args, tx, dispatched);
  });
  let res: Response;
  try { res = await create(); } finally { spy.mockRestore(); }
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(calls).toBe(1);
  expect(await countSandboxes()).toBe(before);
  expect(Number((await pg!`SELECT count(*)::int AS n FROM sandbox_billing_watermark w JOIN sandboxes s ON s.id = w.sandbox_id WHERE s.org_id = ${ORG}`)[0]!.n)).toBe(wmBefore);
}));

for (const landed of [false, true]) {
  dbTest(`terminal spawn: dispatched COMMIT, dropped answer, landed=${landed}: never retries`, () => uncollapsed(async () => {
    const before = await countSandboxes();
    const orig = hostCommandPolicy.enqueueSpawnAndCommit;
    let calls = 0;
    const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
      calls++;
      const send = tx.send.bind(tx);
      tx.send = async (queries, opts) => {
        if (landed) await send(queries, opts);
        throw dropped(); // the caller cannot distinguish these outcomes
      };
      return orig(args, tx, dispatched);
    });
    const wake = spyOn(commandWake, 'wakeHost').mockImplementation(() => {});
    let res: Response;
    try {
      res = await create();
      expect(wake).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); wake.mockRestore(); }
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(calls).toBe(1);
    expect(await countSandboxes()).toBe(before + (landed ? 1 : 0));
  }));
}


dbTest('terminal batch server serialization error rolls back, retries and commits exactly once', () => uncollapsed(async () => {
  const before = await countSandboxes();
  const orig = hostCommandPolicy.enqueueSpawnAndCommit;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    if (++calls === 1) {
      const send = tx.send.bind(tx);
      tx.send = (queries, opts) => send([sql`DO $$ BEGIN RAISE EXCEPTION 'retry terminal batch' USING ERRCODE = '40001'; END $$`, ...queries], opts);
    }
    return orig(args, tx, dispatched);
  });
  const wake = spyOn(commandWake, 'wakeHost').mockImplementation(() => {});
  let res: Response;
  try {
    res = await create();
    expect(res.status, await res.clone().text()).toBe(201);
    expect(calls).toBe(2);
    expect(await countSandboxes()).toBe(before + 1);
    const { id } = await res.json() as any;
    expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
    expect(wake.mock.calls.filter(([host]) => host === HOST)).toHaveLength(1);
  } finally { spy.mockRestore(); wake.mockRestore(); }
}));

// THE CALLER'S SIDE: the SDK against this handler and the API's own error handler.
// After withRetry's own attempts, a drop that came before COMMIT answers 503
// `retryable: true` (createCommit.ts), and the SDK sends the create again and gets
// its sandbox. A drop on COMMIT's acknowledgement answers the unmarked 503, and the
// SDK sends nothing more: the sandbox it may have made is the only one.
const errorApp = new Hono<{ Variables: { auth: any } }>();
errorApp.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_droprt', scopes: undefined }); await next(); });
errorApp.route('/v1/sandboxes', sandboxesRoute);
errorApp.onError(apiOnError);

async function sdkCreate(spec: Record<string, unknown> = { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }) {
  // By path, not by a literal specifier: the SDK is checked by its own tsconfig (its DOM types are not the API's).
  const sdk = '../../../../packages/sdk-ts/src';
  const { Platinum } = await import(`${sdk}/index`);
  const { retryRuntime } = await import(`${sdk}/retry`);
  const sleep = retryRuntime.sleep;
  retryRuntime.sleep = async () => true;
  let posts = 0;
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    if ((init?.method ?? 'GET') === 'POST') posts++;
    return errorApp.request(u.pathname + u.search, init);
  }) as typeof globalThis.fetch;
  try {
    const out = await new Platinum({ token: 'pt_live_test', apiUrl: 'http://local.test', fetch })
      .sandboxes.create(spec as any).then((s: any) => s, (e: any) => e);
    return { out, posts };
  } finally { retryRuntime.sleep = sleep; }
}

dbTest('SDK: a drop before COMMIT on every server attempt answers 503 retryable; the SDK sends it again and gets one sandbox', () => uncollapsed(async () => {
  const before = await countSandboxes();
  const orig = hostCommandPolicy.enqueueSpawnAndCommit;
  let calls = 0;
  // The server's own withRetry runs the transaction 3 times; all 3 drop before COMMIT.
  const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (...args) => {
    if (++calls <= 3) throw Object.assign(new Error('before terminal dispatch'), { code: 'CONNECTION_CLOSED' });
    return orig(...args);
  });
  const wake = spyOn(commandWake, 'wakeHost').mockImplementation(() => {});
  let r: Awaited<ReturnType<typeof sdkCreate>>;
  try { r = await sdkCreate(); } finally { spy.mockRestore(); wake.mockRestore(); }
  expect(r.out?.id, String(r.out)).toMatch(/^sbx_/);
  expect(r.posts).toBe(2);          // the 503 retryable, then the create that worked
  expect(calls).toBe(4);
  expect(await countSandboxes()).toBe(before + 1);
}));

for (const landed of [true, false]) {
  dbTest(`SDK: COMMIT dispatched, its answer dropped (landed=${landed}): 503 unmarked, the SDK sends it once`, () => uncollapsed(async () => {
    const before = await countSandboxes();
    const orig = hostCommandPolicy.enqueueSpawnAndCommit;
    const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
      const send = tx.send.bind(tx);
      tx.send = async (queries, opts) => {
        if (landed) await send(queries, opts);
        throw dropped();
      };
      return orig(args, tx, dispatched);
    });
    const wake = spyOn(commandWake, 'wakeHost').mockImplementation(() => {});
    let r: Awaited<ReturnType<typeof sdkCreate>>;
    try { r = await sdkCreate(); } finally { spy.mockRestore(); wake.mockRestore(); }
    expect(r.out?.status).toBe(503);
    expect(r.out?.code).toBe('unavailable');
    expect(r.out?.body?.retryable).toBeUndefined();
    expect(r.posts).toBe(1);
    expect(await countSandboxes()).toBe(before + (landed ? 1 : 0));
  }));
}

// `root_volume: true` makes and commits a volume before the spawn transaction (vol/rootVolume.ts
// createRootVolume). A database failure after it must not answer retryable: a re-send made another volume.
dbTest('SDK: root_volume: true, a database drop once its volume exists: 503 unmarked, one volume made', async () => {
  const rootVolume = await import('../vol/rootVolume');
  const s3 = ['PT_S3_BUCKET', 'PT_S3_ENDPOINT', 'PT_S3_ACCESS_KEY', 'PT_S3_SECRET_KEY'] as const;
  const savedEnv = s3.map((k) => process.env[k]);
  for (const k of s3) process.env[k] ||= `test-${k.toLowerCase()}`;          // volumes "available": nothing reaches S3 below
  const savedOverrides = (await pg!`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`)[0]?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...(savedOverrides as object), [ORG]: { ...((savedOverrides as any)[ORG] ?? {}), rootVolume: true } }, 'root-volume-drop-test');
  let made = 0;
  const spy = spyOn(rootVolume, 'prepareRootMount').mockImplementation((async () => {
    made++;                                                                   // the volume is committed here
    throw dropped();                                                          // then the connection drops
  }) as any);
  let r: Awaited<ReturnType<typeof sdkCreate>>;
  try { r = await sdkCreate({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, root_volume: true }); }
  finally {
    spy.mockRestore();
    await setConfig(K.ORG_OVERRIDES, savedOverrides, 'root-volume-drop-test');
    s3.forEach((k, i) => { if (savedEnv[i] === undefined) delete process.env[k]; else process.env[k] = savedEnv[i]; });
  }
  expect(made).toBe(1);
  expect(r.posts).toBe(1);
  expect(r.out?.status).toBe(503);
  expect(r.out?.body?.retryable).toBeUndefined();
});
