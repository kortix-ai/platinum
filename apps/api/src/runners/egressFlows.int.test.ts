// The flow sampler's control-plane side (runners/egressFlows.ts), against real
// Postgres: a host learns which of its sandboxes are runner VMs (by the
// runner metadata key or a runner_vms row, and only on that host), and only a
// runner VM's flows reach the mining-pool check, which stops the job on a
// pool address. GitHub and the notifier are faked; nothing leaves the process.

import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import type { GhFn } from './github';
import { resetBlocklist, resolvePools, setResolver } from './blocklist';
import { onEgressSample, resetAbuseResponse, setAbuseGitHub, setNotifier } from './abuseResponse';
import { EgressFlowsBody, ingestEgressFlows, resetEgressFlows } from './egressFlows';

const pg = intPg();
const LABEL = 'platinum-2vcpu-ubuntu-2404';
let org = '', host = '', other = '', tpl = '';
let jobSeq = 91_000 + Math.floor(Math.random() * 1_000_000);

const fakeGh = (() => (async (method: string, path: string) => {
  if (method === 'POST' && /\/actions\/runs\/\d+\/cancel$/.test(path)) return {};
  throw new Error(`fake GitHub: no route for ${method} ${path}`);
}) as GhFn);

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  host = await makeHost(pg);
  other = await makeHost(pg);
  tpl = await makeTemplate(pg);
});
beforeEach(() => {
  resetAbuseResponse(); resetBlocklist(); resetEgressFlows();
  setAbuseGitHub(fakeGh);
  setNotifier(async () => {});
  setResolver(async (h) => (h === 'gulf.moneroocean.stream' ? ['198.51.100.77'] : []));
});
afterAll(async () => {
  if (!DB_READY) return;
  setResolver(async () => []);
  await pg`DELETE FROM runner_abuse_flags WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
  await pg`DELETE FROM org_suspensions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM hosts WHERE id IN (${host}, ${other})`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
});

/** A sandbox on `on`; a runner VM (metadata key, runner_vms row and a running job) when `runner`. */
async function sandbox(on: string, runner: 'metadata' | 'row' | false) {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: on });
  if (runner === 'metadata') await pg`UPDATE sandboxes SET metadata = ${pg.json({ runner_name: `r-${id}` })} WHERE id = ${id}`;
  if (runner) {
    const job = ++jobSeq;
    await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, started_at)
             VALUES (${org}, ${job}, ${job}, 'acme/app', 'build', ${LABEL}, 'in_progress', now(), now())`;
    await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, job_id)
             VALUES (${id}, ${org}, 'acme/app', ${LABEL}, ${`r-${id}`}, 'busy', ${job})`;
  }
  return id;
}

dbTest('a host learns which of its sandboxes are runner VMs, and only theirs are checked', async () => {
  const byMeta = await sandbox(host, 'metadata');
  const byRow = await sandbox(host, 'row');
  const plain = await sandbox(host, false);
  const elsewhere = await sandbox(other, 'metadata');

  const body = EgressFlowsBody.parse({
    ask: [byMeta, byRow, plain, elsewhere, 'sbx_gone'],
    flows: [
      { sandboxId: plain, ip: '198.51.100.77', port: 3333, proto: 'tcp' },
      { sandboxId: elsewhere, ip: '198.51.100.77', port: 3333, proto: 'tcp' },
      { sandboxId: byRow, ip: '203.0.113.5', port: 443, proto: 'tcp' },
    ],
  });
  const seen: Array<[string, unknown]> = [];
  const r = await ingestEgressFlows(host, body, async (id, egress) => { seen.push([id, egress]); return 'none'; });
  await r.done;
  expect(r.runners.sort()).toEqual([byMeta, byRow].sort());
  // Not a runner VM, or not on this host: never checked.
  expect(seen).toEqual([[byRow, [{ ip: '203.0.113.5', port: 443 }]]]);
});

dbTest('a runner VM that dials a pool address is stopped, even before this process resolved the pools', async () => {
  const vm = await sandbox(host, 'metadata');
  const r = await ingestEgressFlows(host, { flows: [{ sandboxId: vm, ip: '198.51.100.77', port: 10128, proto: 'tcp' }] });
  await r.done;
  expect(r.checked).toBe(1);
  const [row] = await pg`SELECT state FROM runner_vms WHERE sandbox_id = ${vm}`;
  expect(row!.state).toBe('reaping');
  expect((await pg`SELECT kind FROM runner_abuse_flags WHERE sandbox_id = ${vm}`).map(f => f.kind)).toEqual(['egress']);
  // The same report again changes nothing.
  await (await ingestEgressFlows(host, { flows: [{ sandboxId: vm, ip: '198.51.100.77', port: 10128, proto: 'tcp' }] })).done;
  expect(await onEgressSample(vm, [{ ip: '198.51.100.77', port: 10128 }])).toBe('none');
  await resolvePools();
});

dbTest('a malformed report is refused whole', () => {
  expect(EgressFlowsBody.safeParse({ flows: [{ sandboxId: 'sbx_x', ip: '1.2.3.4', port: 70000, proto: 'tcp' }] }).success).toBe(false);
  expect(EgressFlowsBody.safeParse({ flows: [{ sandboxId: 'sbx_x', ip: '1.2.3.4', port: 22, proto: 'icmp' }] }).success).toBe(false);
  expect(EgressFlowsBody.safeParse({}).success).toBe(true);
});
