// The cell backend, EXECUTED.
//
// backends.test.ts checks its shape: the runtime key, the capabilities object
// identity, which methods refuse. None of that runs a single one of them.
// Nothing dispatches through BACKENDS yet, so provision/start/stop/destroy have
// never executed even once — and the first time they do will be the day
// somebody wires dispatch, which is the worst moment to discover that the
// payload they emit is not the one the host-agent parses.
//
// So: run them against a real database, read back the rows they wrote, and hold
// the payload to the agent's own struct.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';
import { BACKENDS } from './backends';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '', sbxId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  sbxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  await pg`UPDATE sandboxes SET runtime = 'cell' WHERE id = ${sbxId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${sbxId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbxId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

const ref = () => ({ id: sbxId, orgId, hostId, vsockCid: 12345 });

async function commandsFor(op: string) {
  return pg!`SELECT id, op, payload, host_id FROM host_commands
              WHERE sandbox_id = ${sbxId} AND op = ${op} ORDER BY created_at DESC`;
}

dbTest('provision enqueues a real sandbox.create against the real schema', async () => {
  await BACKENDS.cell!.provision(ref(), {
    runtime: 'cell', cpu: 2, ramMb: 4096, diskGb: 10,
    templateId: tplId, kernelPath: '/k', rootfsPath: '/r', env: { A: '1' },
  });
  const rows = await commandsFor('sandbox.create');
  expect(rows.length).toBe(1);
  const p = rows[0].payload as any;
  expect(rows[0].host_id).toBe(hostId);
  expect(p.sandboxId).toBe(sbxId);
  // The two fields that exist only for this runtime, and without which the host
  // cannot mint the sandbox's storage identity at all.
  expect(p.runtime).toBe('cell');
  expect(p.orgId).toBe(orgId);
});

dbTest('the org on the wire comes from the SANDBOX ROW, never from the caller', async () => {
  // A spec-supplied org would let whoever builds the ProvisionSpec choose which
  // prefix the host scopes this cell to. It is read off the ref.
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sbxId}`;
  await BACKENDS.cell!.provision(
    { id: sbxId, orgId: 'org_from_the_row', hostId, vsockCid: 1 },
    { runtime: 'cell', cpu: 1, ramMb: 512, diskGb: 2, env: { orgId: 'org_from_the_caller' } as any },
  );
  const p = (await commandsFor('sandbox.create'))[0].payload as any;
  expect(p.orgId).toBe('org_from_the_row');
});

dbTest('start / stop / destroy all enqueue against the real schema', async () => {
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sbxId}`;
  await BACKENDS.cell!.start(ref());
  await BACKENDS.cell!.stop(ref());
  await BACKENDS.cell!.destroy(ref());
  for (const op of ['sandbox.start', 'sandbox.stop', 'sandbox.delete']) {
    const rows = await commandsFor(op);
    expect(rows.length, op).toBe(1);
    expect((rows[0].payload as any).sandboxId, op).toBe(sbxId);
  }
});

dbTest('the create payload uses the field names the HOST-AGENT parses', async () => {
  // The same hazard as the peer-group wire: a rename on either side produces no
  // error, just a field the agent reads as its zero value. For runtime/orgId
  // that means a cell spawning with no storage identity — which fails the spawn,
  // loudly, but only on a host, only at dispatch time, and only for cells.
  //
  // Read from the agent's source so a rename there fails here.
  const agent = readFileSync(
    join(import.meta.dir, '..', '..', '..', 'hosts', 'host-agent', 'cmd', 'host-agent', 'main.go'),
    'utf8',
  );
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sbxId}`;
  await BACKENDS.cell!.provision(ref(), {
    runtime: 'cell', cpu: 1, ramMb: 512, diskGb: 2, templateId: tplId,
  });
  const p = (await commandsFor('sandbox.create'))[0].payload as any;

  for (const key of ['sandboxId', 'cpu', 'ramMb', 'diskGb', 'gpus', 'vsockCid', 'envVars', 'volumes', 'runtime', 'orgId']) {
    expect(Object.keys(p), `payload is missing ${key}`).toContain(key);
    // The agent's struct tag for it must exist, spelled the same way.
    expect(agent, `host-agent has no json:"${key}" tag`).toContain(`json:"${key}`);
  }
});

dbTest('destroy carries a named justification the destruction registry knows', async () => {
  // enqueueHostCommand requires `destroys` for sandbox.delete at the type level;
  // destruction.ts requires the key to name a registered, justified call site.
  const { DESTROY_SITES } = await import('./destruction');
  expect(Object.keys(DESTROY_SITES)).toContain('cell-backend-destroy');
  const entry = (DESTROY_SITES as any)['cell-backend-destroy'];
  expect(entry.file).toBe('backends/cell.ts');
  expect(entry.sites).toBe(1);
});
