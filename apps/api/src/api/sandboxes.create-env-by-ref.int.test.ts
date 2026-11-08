// A CREATE WHOSE ENV IS BIG SENDS IT BY REFERENCE, AND THE HOST GETS IT ALL.
//
// Prod 2026-11-03: one tenant's creates wrote 117-204 KB of incompressible env
// into the sandbox.create command, and the spawn's `writes` phase (that INSERT)
// was 168-223 ms p50 against 1-15 ms for everyone else. The spawn transaction
// already inserts the sandbox row with the same env, and both commit together,
// so the command carries a reference and the poll reads the env from the row
// (hostCommandEnv.ts), as #2601 does for starts.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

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
                            metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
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

const bigEnv = () => Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`BIG_${i}`, `${i}`.padEnd(1000, 'x')]));
const create = (envVars: Record<string, string>) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, envVars }),
});
const createPayload = async (id: string) => {
  const rows = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND op IN ('sandbox.create', 'sandbox.restore_clone')
                         ORDER BY created_at DESC LIMIT 1`;
  return (rows[0]?.payload ?? null) as Record<string, any> | null;
};
/** The host's side of /commands/poll, as the route runs it. */
const deliver = async () => {
  const { claimHostCommands } = await import('../hostCommandClaim');
  const { attachArchiveRefs } = await import('../archiveTarballReap');
  const { attachEnvByRef } = await import('../hostCommandEnv');
  return attachEnvByRef(await attachArchiveRefs(await claimHostCommands(HOST, 50)));
};

describe('a create whose env is big', () => {
  dbTest('is not copied into the create command, and the host receives exactly the env', async () => {
    const env = bigEnv();
    const res = await create(env);
    expect(res.status, await res.clone().text()).toBe(201);
    const id = ((await res.json()) as any).id as string;
    const payload = await createPayload(id);
    expect(payload).not.toBeNull();
    expect(payload!.envVars).toBeUndefined();
    expect(payload!.envVarsFromSandbox).toBe(1);
    const [row] = await pg!`SELECT env_vars FROM sandboxes WHERE id = ${id}`;
    expect(row.env_vars).toEqual(env);
    const cmd = (await deliver()).find((r: any) => r.sandbox_id === id && (r.op === 'sandbox.create' || r.op === 'sandbox.restore_clone'));
    expect(cmd).toBeTruthy();
    expect(cmd.payload.envVars).toEqual(env);
    expect('envVarsFromSandbox' in cmd.payload).toBe(false);
  });

  dbTest('a restore that falls back to a cold boot keeps the reference, so that boot gets the env too', async () => {
    const { coldPayloadFromRestore, COLD_FALLBACK_KEY } = await import('../restoreColdFallback');
    const cold = coldPayloadFromRestore({ sandboxId: 'sbx_x', templateName: 'snap', cpu: 1, ramMb: 512, envVarsFromSandbox: 1, runtime: 'microvm',
      [COLD_FALLBACK_KEY]: { diskGb: 2, vsockCid: 3, kernelPath: '/k', rootfsPath: '/r', templateId: 'tpl_x' } });
    expect(cold).not.toBeNull();
    expect(cold!.envVarsFromSandbox).toBe(1);
    expect(cold!.envVars).toBeUndefined();
  });

  dbTest('a small env is still copied in, and 0 turns the reference off', async () => {
    const res = await create({ FOO: 'bar' });
    expect(res.status).toBe(201);
    expect((await createPayload(((await res.json()) as any).id))!.envVars).toEqual({ FOO: 'bar' });
    const { setConfig, K, cfgNumber } = await import('../config');
    const before = cfgNumber(K.CREATE_ENV_BY_REF_MIN_BYTES);
    await setConfig(K.CREATE_ENV_BY_REF_MIN_BYTES, 0, 'create-env-by-ref.int');
    try {
      const env = bigEnv();
      const r2 = await create(env);
      expect(r2.status).toBe(201);
      const p = await createPayload(((await r2.json()) as any).id);
      expect(p!.envVars).toEqual(env);
      expect(p!.envVarsFromSandbox).toBeUndefined();
    } finally {
      await setConfig(K.CREATE_ENV_BY_REF_MIN_BYTES, before, 'create-env-by-ref.int');
    }
  });
});
