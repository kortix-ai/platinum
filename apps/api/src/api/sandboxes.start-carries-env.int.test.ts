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
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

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
  for (const id of sbxIds) await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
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
