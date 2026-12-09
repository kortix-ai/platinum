// A RESUME IS A COLD BOOT, SO IT MUST CARRY THE SANDBOX'S ENV.
//
// The guest's environment is built from the kernel cmdline the host agent
// writes at boot, out of its in-memory `pendingEnvVars` — a map filled by
// `sandbox.create` and by nothing else. `sandbox.start` sent no env, so a
// stopped sandbox came back with none of what its creator set, and for a cell
// the agent additionally OVERWROTE the map with just the managed storage
// credential.
//
// MEASURED on dev 2026-09-08. A cell created with CELLD_VAR_KORTIX_SESSION_ID
// and CELLD_VAR_MODEL_BASE_URL, asked what tools it has:
//
//   before stop/start   {"backend":"cell","cwd":"/work","files":0}
//   after  stop/start   {"backend":"daemon","url":"http://host.docker.internal:7070"}
//
// Every resumed session came back unconfigured — no model, no session id, and
// none of its own tools — and nothing anywhere reported an error, because an
// empty environment is indistinguishable from one that was never set.
//
// The claim is on the PAYLOAD, which is the control plane's whole side of the
// contract: the agent's half (merge onto the managed settings rather than
// replace) lives in hosts/host-agent/cmd/host-agent/main.go.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { egressMeter } from '../db/egressMeter';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const sbxIds: string[] = [];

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
  // setConfig refreshes billing mode too; keep this env-wire fixture eligible
  // when the disposable database is configured for prepaid enforcement.
  await makeCreditAccount(pg, ORG, 100_000_000);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                            proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
  // The cells here are started and woken: since 2026-11-18 that answers to the
  // org's Workers switch, as create does.
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(ORG, { set: { cell: true } }, 'start-carries-env.int');
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(ORG, { unset: ['cell'] }, 'start-carries-env.int').catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

/** A stopped sandbox carrying `env`, ready for /start. */
async function stopped(env: Record<string, string>, runtime = 'cell'): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, hostId: HOST, templateId: TPL });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET state = 'stopped', runtime = ${runtime}, worker = 'pi-agent',
                                 env_vars = ${pg!.json(env)}, deleted_at = NULL
            WHERE id = ${id}`;
  return id;
}

const startPayload = async (id: string) => {
  const rows = await pg!`SELECT payload FROM host_commands
                         WHERE sandbox_id = ${id} AND op = 'sandbox.start'
                         ORDER BY created_at DESC LIMIT 1`;
  return (rows[0]?.payload ?? null) as Record<string, any> | null;
};

describe('the start command a resumed sandbox is booted from', () => {
  dbTest('carries the env the sandbox was created with — a resume is a cold boot', async () => {
    const id = await stopped({ CELLD_VAR_KORTIX_SESSION_ID: 's-1', CELLD_VAR_MODEL_BASE_URL: 'https://gw/v1' });
    const res = await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    expect(res.status, await res.clone().text()).toBe(200);
    const payload = await startPayload(id);
    expect(payload).not.toBeNull();
    expect(payload!.envVars).toEqual({
      CELLD_VAR_KORTIX_SESSION_ID: 's-1',
      CELLD_VAR_MODEL_BASE_URL: 'https://gw/v1',
    });
  });

  dbTest('and still names the runtime and worker, which is how a cell finds its storage', async () => {
    const id = await stopped({ CELLD_VAR_X: '1' });
    await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    const payload = await startPayload(id);
    expect(payload!.runtime).toBe('cell');
    expect(payload!.worker).toBe('pi-agent');
    expect(payload!.orgId).toBe(ORG);
  });

  dbTest('a sandbox with no env sends an empty map, never undefined — the agent must not guess', async () => {
    // `{}` and absent mean different things to an agent old enough to predate
    // this field: absent is "this CP does not send env", which is the only case
    // where keeping whatever it already had is right.
    const id = await stopped({});
    await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    const payload = await startPayload(id);
    expect(payload!.envVars).toEqual({});
  });

  dbTest('a microVM is treated no differently — the bug was never cell-specific', async () => {
    const id = await stopped({ FOO: 'bar' }, 'microvm');
    await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    const payload = await startPayload(id);
    expect(payload!.envVars).toEqual({ FOO: 'bar' });
  });
});

// POST /resume is the WAKE path: the host calls it when traffic reaches a
// stopped sandbox. Its start named no worker, so a woken cell rooted celld at
// the ORG ROOT — another fleet, another deployment (dev 2026-10-20, fleet.sh:
// a cell stopped under load was woken by the next request and never answered
// health again) — and came back with no env, the 2026-09-08 bug again.
describe('the start command a WOKEN sandbox is booted from (/resume)', () => {
  dbTest('carries the worker and the env, exactly as /start does', async () => {
    const id = await stopped({ CELLD_VAR_X: '1' });
    const res = await app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
    expect(res.status, await res.clone().text()).toBe(200);
    const payload = await startPayload(id);
    expect(payload).toMatchObject({ runtime: 'cell', worker: 'pi-agent', orgId: ORG, envVars: { CELLD_VAR_X: '1' } });
  });
});

// A BIG ENV GOES BY REFERENCE, AND ARRIVES ALL THE SAME.
//
// Prod 2026-11-03: one tenant's env is 117-204 KB of incompressible values and
// every start wrote it into host_commands again: the start's enqueue was 121 ms
// p50 against 20-29 ms for everyone else. Reading it back costs one round trip.
// So a start whose env is past start.env_by_ref_min_bytes carries a reference,
// and the poll reads the env from the sandbox row as it hands the command over
// (hostCommandEnv.ts). What the host receives must be byte-for-byte the env.
describe('a start whose env is big', () => {
  const bigEnv = () => Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`BIG_${i}`, `${i}`.padEnd(1000, 'x')]));

  /** The host's side of /commands/poll: the claim, then the two decorators, as the route runs them. */
  const deliver = async () => {
    const { claimHostCommands } = await import('../hostCommandClaim');
    const { attachArchiveRefs } = await import('../archiveTarballReap');
    const { attachEnvByRef } = await import('../hostCommandEnv');
    return attachEnvByRef(await attachArchiveRefs(await claimHostCommands(HOST, 50)));
  };

  dbTest('is not copied into the command: the command names the sandbox row instead', async () => {
    const env = bigEnv();
    const id = await stopped(env, 'microvm');
    const res = await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    expect(res.status, await res.clone().text()).toBe(200);
    const payload = await startPayload(id);
    expect(payload!.envVars).toBeUndefined();
    expect(payload!.envVarsFromSandbox).toBe(1);
    // and the host gets the env, exactly, with no trace of the reference
    const cmd = (await deliver()).find((r: any) => r.sandbox_id === id && r.op === 'sandbox.start');
    expect(cmd).toBeTruthy();
    expect(cmd.payload.envVars).toEqual(env);
    expect('envVarsFromSandbox' in cmd.payload).toBe(false);
    expect(cmd.payload).toMatchObject({ runtime: 'microvm', orgId: ORG, sandboxId: id });
  });

  // Prod 2026-11-06: one tenant's env is ~190 KB, and /start read it twice to do
  // nothing with it (a reference needs no value). 168 KB took 71-133 ms on the
  // control plane's link against 30 ms for 1 KB, so its start's `load` was 73 ms
  // against 16 and `reads` 61 against 28.
  dbTest('is not read at all: no statement of the start receives it', async () => {
    // Incompressible, like that tenant's: bigEnv() compresses under the threshold,
    // so its row carries it and the raw size sends it by reference.
    const env = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`RAND_${i}`, randomBytes(2_000).toString('hex')]));
    const id = await stopped(env, 'microvm');
    const envBytes = Buffer.byteLength(JSON.stringify(env));
    egressMeter.roll(1_000); // start a clean window
    const res = await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    const window = egressMeter.roll(1_000);
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await startPayload(id))!.envVarsFromSandbox).toBe(1);
    expect(window.top.length).toBeGreaterThan(0);
    for (const s of window.top) expect(s.bytes, s.text).toBeLessThan(envBytes / 2);
    // The host still gets all of it, from the poll.
    const cmd = (await deliver()).find((r: any) => r.sandbox_id === id && r.op === 'sandbox.start');
    expect(cmd.payload.envVars).toEqual(env);
  });

  dbTest('when the env cannot be read, that command waits for the next poll and the others go out', async () => {
    const { attachEnvByRef } = await import('../hostCommandEnv');
    const rows = [
      { id: 'cmd_a', op: 'sandbox.start', sandbox_id: 'sbx_a', payload: { sandboxId: 'sbx_a', envVarsFromSandbox: 1 } },
      { id: 'cmd_b', op: 'sandbox.stop', sandbox_id: 'sbx_b', payload: { sandboxId: 'sbx_b' } },
    ];
    const out = await attachEnvByRef(rows, async () => { throw new Error('connection closed'); });
    expect(out.map((r: any) => r.id)).toEqual(['cmd_b']);
  });

  dbTest('a held command is handed out again once its claim lapses, with its env', async () => {
    const env = bigEnv();
    const id = await stopped(env, 'microvm');
    await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    const { claimHostCommands } = await import('../hostCommandClaim');
    const { attachEnvByRef } = await import('../hostCommandEnv');
    const first = await attachEnvByRef(await claimHostCommands(HOST, 50), async () => { throw new Error('read failed'); });
    expect(first.some((r: any) => r.sandbox_id === id)).toBe(false);
    // never acked: past the 3 s claim window the poll hands it out again
    await pg!`UPDATE host_commands SET picked_at = now() - interval '4 seconds' WHERE sandbox_id = ${id} AND op = 'sandbox.start'`;
    const again = (await deliver()).find((r: any) => r.sandbox_id === id && r.op === 'sandbox.start');
    expect(again?.payload.envVars).toEqual(env);
  });

  dbTest('a small env is still copied in, and 0 turns the reference off', async () => {
    const small = await stopped({ FOO: 'bar' }, 'microvm');
    await app.request(`/v1/sandboxes/${small}/start`, { method: 'POST' });
    expect((await startPayload(small))!.envVars).toEqual({ FOO: 'bar' });
    const { setConfig, K, cfgNumber } = await import('../config');
    const before = cfgNumber(K.START_ENV_BY_REF_MIN_BYTES);
    await setConfig(K.START_ENV_BY_REF_MIN_BYTES, 0, 'start-carries-env.int');
    try {
      const env = bigEnv();
      const id = await stopped(env, 'microvm');
      const response = await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
      expect(response.status, await response.clone().text()).toBe(200);
      const payload = await startPayload(id);
      expect(payload!.envVars).toEqual(env);
      expect(payload!.envVarsFromSandbox).toBeUndefined();
    } finally {
      await setConfig(K.START_ENV_BY_REF_MIN_BYTES, before, 'start-carries-env.int');
    }
  });

  dbTest('the poll route runs the env decorator on every claim', async () => {
    const src = await Bun.file(new URL('./hosts.ts', import.meta.url)).text();
    // Each step is timed now ([poll-timing]); the order is the fence: claim, archive refs, env.
    const claim = src.slice(src.indexOf('const claim = async () => {'), src.indexOf('const answer = '));
    const at = (s: string) => claim.indexOf(s);
    // The claim answers within hosts.poll_claim_deadline_ms (hostCommandClaim.ts claimHostCommandsWithin).
    expect(at('const { rows: claimed, late } = await claimHostCommandsWithin(id, max, pollClaimDeadlineMs());')).toBeGreaterThan(0);
    expect(at('const refs = await attachArchiveRefs(claimed);')).toBeGreaterThan(at('claimHostCommandsWithin'));
    expect(at('const out = await attachEnvByRef(refs);')).toBeGreaterThan(at('attachArchiveRefs'));
    expect(claim).toContain('return out;');
  });
});
