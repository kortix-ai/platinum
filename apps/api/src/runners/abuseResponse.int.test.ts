// What happens when the runner guard sees abuse (runners/abuseResponse.ts),
// against real Postgres: a restricted org's job is cancelled on GitHub, its VM
// stopped and the org suspended; a paying org's is only flagged; a mining-pool
// connection is conclusive on any tier and a stratum port alone is only
// flagged; a suspended org's VMs are stopped; spawn rate limits per
// restricted org and per region; operator notices through Platinum's mailer
// and a webhook. GitHub, the mail provider and the webhook are faked at fetch
// or at the GhFn boundary; nothing leaves the process.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { K, cfgJson, loadConfig, setConfig } from '../config';
import { flushAudit } from '../audit';
import { GitHubError } from '../github/client';
import { _resetOrgSuspensionCache } from '../orgSuspension';
import type { GhFn } from './github';
import { egressHits, hostListed, parseBlocklist, poolDenyCidrs, resetBlocklist, resolvePools, setResolver } from './blocklist';
import {
  flagOnce, grantSpawns, returnSpawn, notify, onEgressSample, respond, restrictedOrg, resetAbuseResponse, setAbuseGitHub, setNotifier, spawnRoom, stopRunnerJob,
  stopSuspendedOrgs, type Notice,
} from './abuseResponse';

const pg = intPg();
const INST = 600_000_000 + Math.floor(Math.random() * 99_000_000);
const LABEL = 'platinum-2vcpu-ubuntu-2404';
let free = '', paying = '';
let prevOverrides: unknown = {};
const notices: Notice[] = [];
const cancelled: string[] = [];
const cancelPaths: string[] = [];
let jobSeq = 70_000;

const fakeGh = (_inst: number): GhFn => (async (method: string, path: string) => {
  const m = /^\/(?:repos\/[^/]+\/[^/]+|repositories\/\d+)\/actions\/runs\/(\d+)\/cancel$/.exec(path);
  if (method === 'POST' && m) {
    cancelPaths.push(path);
    if (m[1] === '409') throw new GitHubError(409, 'GitHub 409: Cannot cancel a workflow run that is completed.');
    cancelled.push(m[1]!);
    return {};
  }
  throw new Error(`fake GitHub: no route for ${method} ${path}`);
}) as GhFn;

/** A busy runner VM of `org` running one job of run `runId`. */
async function busyVm(org: string, runId = ++jobSeq) {
  const job = ++jobSeq, sbx = `sbx_abuse_${org}_${job}`;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, started_at)
           VALUES (${org}, ${job}, ${runId}, 'acme/app', 'build', ${LABEL}, 'in_progress', now(), now())`;
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, job_id)
           VALUES (${sbx}, ${org}, 'acme/app', ${LABEL}, ${`r-${job}`}, 'busy', ${job})`;
  return { sandbox_id: sbx, org_id: org, repo: 'acme/app', label: LABEL, job_id: job, runId };
}
const vmState = async (sbx: string) => (await pg`SELECT state, reason FROM runner_vms WHERE sandbox_id = ${sbx}`)[0];
const suspension = async (org: string) => (await pg`SELECT reason, suspended_by, expires_at > now() AS active FROM org_suspensions WHERE org_id = ${org}`)[0];

beforeAll(async () => {
  if (!DB_READY) return;
  free = await makeOrg(pg);
  paying = await makeOrg(pg);
  prevOverrides = cfgJson(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...(prevOverrides as object), [paying]: { tier: 't2' } }, 'abuseResponse.int.test');
  await loadConfig();
  for (const o of [free, paying]) {
    await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (${o === free ? INST : INST + 1}, ${o}, 'acme', 'manual')`;
    await pg`INSERT INTO runner_repos (org_id, full_name, installation_id, enabled) VALUES (${o}, 'acme/app', ${o === free ? INST : INST + 1}, true)`;
  }
});
beforeEach(async () => {
  if (!DB_READY) return;
  resetAbuseResponse();
  setAbuseGitHub(fakeGh);
  setNotifier(async (n) => { notices.push(n); });
  notices.length = 0; cancelled.length = 0;
  for (const o of [free, paying]) {
    await pg`DELETE FROM org_suspensions WHERE org_id = ${o}`;
    await pg`DELETE FROM runner_abuse_flags WHERE org_id = ${o}`;
  }
  _resetOrgSuspensionCache();
});
afterAll(async () => {
  resetAbuseResponse();
  if (!DB_READY) return;
  await setConfig(K.ORG_OVERRIDES, prevOverrides, 'abuseResponse.int.test');
  await setConfig(K.RUNNERS_ABUSE_NOTIFY_EMAILS, '', 'abuseResponse.int.test');
  await setConfig(K.RUNNERS_ABUSE_NOTIFY_URL, '', 'abuseResponse.int.test');
  await loadConfig();
  await flushAudit();
  for (const o of [free, paying]) {
    for (const t of ['runner_abuse_flags', 'runner_jobs', 'runner_vms', 'runner_repos', 'runner_installations', 'org_suspensions', 'audit_events']) {
      await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [o]);
    }
    await cleanupOrg(pg, o);
  }
  await pg.end();
});

describe('the mining-pool blocklist', () => {
  test('hosts, wildcard domains and stratum ports; a host or an address is conclusive, a port alone is not', async () => {
    const list = parseBlocklist('# c\n*.pool.example\nexact.miner.example:3333\nport 3333\n\n');
    expect(hostListed('a.b.pool.example', list)).toBe(true);
    expect(hostListed('pool.example', list)).toBe(true);
    expect(hostListed('notpool.example', list)).toBe(false);
    expect(hostListed('EXACT.miner.example.', list)).toBe(true);
    const hits = egressHits([{ host: 'registry.npmjs.org', port: 443 }, { ip: '198.51.100.9', port: 3333 }, { ip: '203.0.113.7', port: 80 }],
      new Set(['203.0.113.7']), list);
    expect(hits.map((h) => h.match)).toEqual(['port', 'ip']);
    // The shipped list knows the usual Monero pools.
    expect(hostListed('gulf.moneroocean.stream')).toBe(true);
  });

  test('the listed hosts resolve to /32s for a runner VM\'s deny list; a DNS outage keeps the last good set', async () => {
    resetBlocklist();
    setResolver(async (h) => (h === 'pool.supportxmr.com' ? ['192.0.2.10'] : h === 'xmr.nanopool.org' ? ['192.0.2.11'] : []));
    expect(await resolvePools()).toBe(2);
    expect(poolDenyCidrs().sort()).toEqual(['192.0.2.10/32', '192.0.2.11/32']);
    setResolver(async () => { throw new Error('SERVFAIL'); });
    expect(await resolvePools()).toBe(2);
    resetBlocklist();
  });
});

dbTest('restricted means the free tier: no tier, or free', () => {
  expect(restrictedOrg(free)).toBe(true);
  expect(restrictedOrg(paying)).toBe(false);
});

dbTest('spawn rate: a restricted org has its own budget per minute, a paying org only the region\'s', async () => {
  await setConfig(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, 2, 'abuseResponse.int.test');
  await setConfig(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, 5, 'abuseResponse.int.test');
  await loadConfig();
  try {
    const t = Date.now();
    expect(spawnRoom(free, t)).toBe(2);
    grantSpawns(free, 2, t);
    expect(spawnRoom(free, t)).toBe(0);
    expect(spawnRoom(paying, t)).toBe(3);                  // the region's 5, less free's 2
    grantSpawns(paying, 3, t);
    expect(spawnRoom(paying, t)).toBe(0);
    // A grant whose create was paced (no VM) goes back to the org's and the region's budget.
    returnSpawn(free, t);
    expect(spawnRoom(free, t)).toBe(1);
    expect(spawnRoom(paying, t)).toBe(1);
    grantSpawns(free, 1, t);
    // A minute later both budgets are back.
    expect(spawnRoom(free, t + 61_000)).toBe(2);
    expect(spawnRoom(paying, t + 61_000)).toBe(5);
  } finally {
    await setConfig(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, 10, 'abuseResponse.int.test');
    await setConfig(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, 600, 'abuseResponse.int.test');
    await loadConfig();
  }
});

dbTest('mining on a restricted org: run cancelled, VM stopped, org suspended and audited, operators told', async () => {
  const vm = await busyVm(free);
  expect(await respond(vm, 'cpu', 'all vCPUs at 99.5% for 20 min')).toBe('stopped');
  expect(cancelled).toEqual([String(vm.runId)]);
  expect(await vmState(vm.sandbox_id)).toEqual({ state: 'reaping', reason: 'abuse: all vCPUs at 99.5% for 20 min' });
  expect(await suspension(free)).toMatchObject({ suspended_by: 'runners_abuse', active: true });
  expect((await suspension(free))!.reason).toContain('sustained mining-like CPU');
  await flushAudit();
  expect((await pg`SELECT action, actor_type FROM audit_events WHERE org_id = ${free} AND action = 'runner.abuse.suspend'`)[0])
    .toMatchObject({ action: 'runner.abuse.suspend', actor_type: 'system' });
  expect(notices).toEqual([expect.objectContaining({ orgId: free, kind: 'cpu', subject: 'cpu abuse: job stopped, org suspended' })]);
  expect(notices[0]!.detail).toMatchObject({ run: vm.runId, sandbox: vm.sandbox_id });
});

dbTest('the same CPU pattern on a paying org is flagged for review only', async () => {
  const vm = await busyVm(paying);
  expect(await respond(vm, 'cpu', 'flat')).toBe('flagged');
  expect(cancelled).toEqual([]);
  expect((await vmState(vm.sandbox_id))!.state).toBe('busy');
  expect(await suspension(paying)).toBeUndefined();
  expect(notices[0]!.subject).toContain('review');
});

dbTest('an operator\'s suspension is left as it is; a run already finished (409) still stops the VM', async () => {
  await pg`INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at) VALUES (${free}, 'operator', 'u_op', now() + interval '1 day')`;
  const vm = await busyVm(free, 409);
  expect(await respond(vm, 'cpu', 'flat')).toBe('stopped');
  expect((await vmState(vm.sandbox_id))!.state).toBe('reaping');
  expect(await suspension(free)).toMatchObject({ reason: 'operator', suspended_by: 'u_op' });
});

dbTest('egress to a mining pool is conclusive on any tier; a stratum port alone is only flagged; each once per VM', async () => {
  const a = await busyVm(paying);
  expect(await onEgressSample(a.sandbox_id, [{ host: 'registry.npmjs.org', port: 443 }, { ip: '198.51.100.9', port: 3333 }])).toBe('flagged');
  expect((await vmState(a.sandbox_id))!.state).toBe('busy');
  expect(await onEgressSample(a.sandbox_id, [{ ip: '198.51.100.9', port: 3333 }])).toBe('none');
  expect(await onEgressSample(a.sandbox_id, [{ host: 'gulf.moneroocean.stream', port: 10128 }])).toBe('stopped');
  expect((await vmState(a.sandbox_id))!.state).toBe('reaping');
  expect((await suspension(paying))!.reason).toContain('mining-pool egress');
  expect((await pg`SELECT kind FROM runner_abuse_flags WHERE sandbox_id = ${a.sandbox_id} ORDER BY flagged_at`).map((f) => f.kind)).toEqual(['egress_port', 'egress']);
  expect(await onEgressSample(a.sandbox_id, [{ host: 'gulf.moneroocean.stream', port: 10128 }])).toBe('none');
  expect(await onEgressSample('sbx_unknown', [{ host: 'gulf.moneroocean.stream' }])).toBe('none');
  expect(await onEgressSample(a.sandbox_id, [])).toBe('none');
});

dbTest('a suspended org\'s live runner VMs are stopped; another org\'s are not', async () => {
  const s = await busyVm(free);
  const p = await busyVm(paying);
  await pg`INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at) VALUES (${free}, 'billing', 'u_op', now() + interval '1 day')`;
  const stopped = await stopSuspendedOrgs();
  expect(stopped).toContain(s.sandbox_id);
  expect(stopped).not.toContain(p.sandbox_id);
  expect(await vmState(s.sandbox_id)).toEqual({ state: 'reaping', reason: 'org suspended: billing' });
  // A lapsed suspension stops nothing.
  await pg`UPDATE org_suspensions SET expires_at = now() - interval '1 minute' WHERE org_id = ${free}`;
  const again = await busyVm(free);
  expect(await stopSuspendedOrgs()).not.toContain(again.sandbox_id);
});

dbTest('the default notifier: an email per operator address through the mailer, and the webhook, both faked at fetch', async () => {
  setNotifier(null);
  const sent: Array<{ url: string; body: any }> = [];
  const realFetch = globalThis.fetch;
  const prevKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 're_test_not_real';
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://api.resend.com/') || url.startsWith('https://hooks.example.test/')) {
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response('{"id":"x"}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  await setConfig(K.RUNNERS_ABUSE_NOTIFY_EMAILS, 'Ops@Example.test, sec@example.test', 'abuseResponse.int.test');
  await setConfig(K.RUNNERS_ABUSE_NOTIFY_URL, 'https://hooks.example.test/abuse', 'abuseResponse.int.test');
  await loadConfig();
  try {
    await notify({ subject: 'cpu abuse: job stopped, org suspended', orgId: free, kind: 'cpu', detail: { cpu: 99 } });
  } finally {
    globalThis.fetch = realFetch;
    if (prevKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = prevKey;
  }
  const mails = sent.filter((s) => s.url.startsWith('https://api.resend.com/'));
  expect(mails.map((s) => [s.body.to, s.body.subject])).toEqual([
    [['ops@example.test'], `[runners abuse] cpu abuse: job stopped, org suspended (org ${free})`],
    [['sec@example.test'], `[runners abuse] cpu abuse: job stopped, org suspended (org ${free})`],
  ]);
  const hook = sent.find((s) => s.url === 'https://hooks.example.test/abuse')!;
  expect(hook.body).toMatchObject({ text: `[runners abuse] cpu abuse: job stopped, org suspended (org ${free})`, orgId: free, kind: 'cpu' });
});

dbTest('a renamed repository\'s run is cancelled through its row by GitHub\'s id, and a flag records the id', async () => {
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, installation_id, enabled) VALUES (${free}, 'acme/svc', 4242, ${INST}, true)`;
  try {
    const job = ++jobSeq, runId = ++jobSeq, sbx = `sbx_abuse_rid_${job}`;
    await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, repo_id, name, label, status, created_at, started_at)
             VALUES (${free}, ${job}, ${runId}, 'acme/svc-old', 4242, 'build', ${LABEL}, 'in_progress', now(), now())`;
    await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, repo_id, label, runner_name, state, job_id)
             VALUES (${sbx}, ${free}, 'acme/svc-old', 4242, ${LABEL}, ${`r-${job}`}, 'busy', ${job})`;
    cancelPaths.length = 0;
    expect(await stopRunnerJob(sbx, 'test')).toEqual({ stopped: true, runId });
    expect(cancelPaths).toEqual([`/repositories/4242/actions/runs/${runId}/cancel`]);
    expect(await flagOnce({ sandbox_id: sbx, org_id: free, repo: 'acme/svc-old', repo_id: 4242, label: LABEL, job_id: job }, 'cpu', 'x')).toBe(true);
    expect((await pg`SELECT repo_id FROM runner_abuse_flags WHERE sandbox_id = ${sbx}`)[0].repo_id).toBe('4242');
  } finally {
    await pg`DELETE FROM runner_repos WHERE org_id = ${free} AND full_name = 'acme/svc'`;
  }
});
