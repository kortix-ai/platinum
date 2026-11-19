// A BY-REFERENCE ENV WHOSE BIG VALUES THE CONTROL PLANE HAS SEEN COMES BACK AS HASHES.
//
// Prod 2026-11-08: one tenant's starts waited 90 ms p50 (n=64) between the claim
// and the host's receipt of the command, against 13-16 ms for every other tenant,
// though a start carries a 2 KB payload: the poll read the sandbox's 117-204 KB
// env back from PlanetScale over a new socket, 4-5 round trips. Its two big values
// repeat across boxes. So a big string value is read as its sha256 and filled from
// the control plane's cache; only a hash it has not seen fetches its value, once,
// checked against the hash (hostCommandEnv.ts).
import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                            proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

// Kortix's shape: two incompressible base64 values of ~98 and ~81 KB, plus small per-box values.
const big = (kb: number) => randomBytes(kb * 768).toString('base64');
const V0 = big(98), V1 = big(81);

const create = async (envVars: Record<string, string>) => {
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, envVars }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as any).id as string;
};

/** The host's side of /commands/poll, as the route runs it, with the bytes the env read brought back. */
const deliver = async (id: string, op = 'sandbox.create') => {
  const { claimHostCommands } = await import('./hostCommandClaim');
  const { attachArchiveRefs } = await import('./archiveTarballReap');
  const { attachEnvByRef } = await import('./hostCommandEnv');
  const { db } = await import('./db/client');
  const claimed = await attachArchiveRefs(await claimHostCommands(HOST, 50));
  const real = db.execute.bind(db);
  let bytes = 0, queries = 0;
  const spy = spyOn(db, 'execute').mockImplementation((async (q: any) => {
    const r = await real(q);
    queries++;
    bytes += Buffer.byteLength(JSON.stringify(r));
    return r;
  }) as any);
  let out: any[];
  try {
    out = await attachEnvByRef(claimed);
  } finally {
    spy.mockRestore();
  }
  const cmd = out.find((r: any) => r.sandbox_id === id && r.op === op);
  expect(cmd).toBeTruthy();
  expect('sandbox_env_version' in cmd).toBe(false);   // read by the poll, never delivered
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE sandbox_id = ${id} AND finished_at IS NULL`;
  return { env: cmd.payload.envVars as Record<string, string>, bytes, queries };
};

/** A start of the box by reference, as POST /start enqueues one for a big env. */
const enqueueStart = async (id: string) => {
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, attempts, max_attempts)
            VALUES (${'cmd_start_' + Math.random().toString(36).slice(2, 12)}, ${HOST}, ${id}, 'sandbox.start',
                    ${pg!.json({ sandboxId: id, envVarsFromSandbox: 1 })}, 'pending', now(), 0, 1)`;
};

describe('a by-reference env whose big values repeat', () => {
  dbTest('comes back whole, and the second box with the same big values reads hashes, not the values', async () => {
    const { resetEnvValueCache } = await import('./hostCommandEnv');
    resetEnvValueCache();
    const envA = { KORTIX_COMPILED_AGENT_CONFIG_GZ_0: V0, KORTIX_COMPILED_AGENT_CONFIG_GZ_1: V1, BOX: 'a', PORT: '8000' };
    const a = await deliver(await create(envA));
    expect(a.env).toEqual(envA);
    expect(a.bytes).toBeGreaterThan(V0.length + V1.length);   // first sight: the values are fetched once

    const envB = { KORTIX_COMPILED_AGENT_CONFIG_GZ_0: V0, KORTIX_COMPILED_AGENT_CONFIG_GZ_1: V1, BOX: 'b', TOKEN: 'per-box' };
    const b = await deliver(await create(envB));
    expect(b.env).toEqual(envB);                                // the small values are this box's own
    expect(b.bytes).toBeLessThan(10_000);                       // 179 KB of env, a few hundred bytes read
  });

  dbTest('a big value it has not seen is fetched and checked, and the others still come from the cache', async () => {
    const env = { KORTIX_COMPILED_AGENT_CONFIG_GZ_0: V0, KORTIX_COMPILED_AGENT_CONFIG_GZ_1: big(81), BOX: 'c' };
    const c = await deliver(await create(env));
    expect(c.env).toEqual(env);
    expect(c.bytes).toBeGreaterThan(81 * 1024);
    expect(c.bytes).toBeLessThan(V0.length);                    // V0 was not read again
  });

  dbTest('a start of a box this process delivered before attaches its env with no query; a changed env is read again', async () => {
    // Prod 2026-11-09 ([poll-timing], after #3098): one tenant's starts still spent 54 ms attaching the env.
    const { resetEnvValueCache } = await import('./hostCommandEnv');
    resetEnvValueCache();
    const env = { KORTIX_COMPILED_AGENT_CONFIG_GZ_0: V0, KORTIX_COMPILED_AGENT_CONFIG_GZ_1: V1, BOX: 'v1' };
    const id = await create(env);
    expect((await deliver(id)).env).toEqual(env);               // the create: read, and remembered at its version
    await enqueueStart(id);
    const again = await deliver(id, 'sandbox.start');
    expect(again.env).toEqual(env);
    expect(again.queries).toBe(0);                              // no round trip at all
    // A PATCH /env: the trigger bumps env_version, so the next start reads the env again.
    await pg!`UPDATE sandboxes SET env_vars = ${pg!.json({ ...env, BOX: 'v2' })} WHERE id = ${id}`;
    await enqueueStart(id);
    const changed = await deliver(id, 'sandbox.start');
    expect(changed.env).toEqual({ ...env, BOX: 'v2' });
    expect(changed.queries).toBeGreaterThan(0);
  });

  dbTest('0 reads the whole env, as before', async () => {
    const { setConfig, K, cfgNumber } = await import('./config');
    const before = cfgNumber(K.ENV_VALUE_HASH_MIN_BYTES);
    await setConfig(K.ENV_VALUE_HASH_MIN_BYTES, 0, 'env-value-cache.int');
    try {
      const env = { KORTIX_COMPILED_AGENT_CONFIG_GZ_0: V0, KORTIX_COMPILED_AGENT_CONFIG_GZ_1: V1, BOX: 'd' };
      const d = await deliver(await create(env));
      expect(d.env).toEqual(env);
      expect(d.bytes).toBeGreaterThan(V0.length + V1.length);
    } finally {
      await setConfig(K.ENV_VALUE_HASH_MIN_BYTES, before, 'env-value-cache.int');
    }
  });
});
