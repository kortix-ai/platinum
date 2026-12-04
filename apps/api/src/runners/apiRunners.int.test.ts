// API runner VMs (sandboxes with metadata runner=api), against real Postgres:
// the self-serve caps and the runner pool (apiRunners.ts), the guard's job
// time and mining checks (apiAbuse.ts), a mining-pool connection and a
// suspended org (abuseResponse.ts), the egress classification
// (egressFlows.ts), and the free monthly allowance (allowance.ts). Deleting a
// VM is faked at setApiRunnerDeleter (it marks the row deleted); the notifier
// records. Nothing leaves the process.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate, makeSandbox } from '../test/factories';
import { K, apiRunnerCaps, apiRunnerFreeMinutes, cfgJson, cfgString, loadConfig, setConfig } from '../config';
import { flushAudit } from '../audit';
import { _resetOrgSuspensionCache } from '../orgSuspension';
import { quotedPrices } from '../billingFinalize';
import { resetBlocklist, resolvePools, setResolver } from './blocklist';
import { onEgressSample, resetAbuseResponse, setNotifier, stopSuspendedOrgs, suspendForAbuse, type Notice } from './abuseResponse';
import {
  API_RUNNER_METADATA, apiRunnerAdmission, apiRunnerMayUsePool, apiRunnerPool, apiRunnerVm, isApiRunnerMetadata, liveApiRunners, setApiRunnerDeleter,
} from './apiRunners';
import { TTL_GRACE_MS, apiGuardPass, apiRunnerLifetimeMs, resetApiGuard } from './apiAbuse';
import { runnerSandboxesOn } from './egressFlows';
import { MIN_CREDIT_MICROS, allowanceCapMicros, allowanceOrgs, allowancePass, apiRunnerUsageMicros, creditAllowance, monthKey, setAllowanceDebited } from './allowance';
import { minuteMicros, sizeFor } from './labels';

const pg = intPg();
const WHO = 'apiRunners.int.test';
let free = '', paying = '', raised = '', TPL = '';
let prevOverrides: unknown = {};
let prevPool = '';
const notices: Notice[] = [];
const deleted: Array<{ org: string; id: string; why: string }> = [];
const SBX: string[] = [];
const HOSTS: string[] = [];

/** A live sandbox of `org`; an API runner VM unless `runner` is false. */
async function sandbox(org: string, opts: { runner?: boolean; cpu?: number; ageMin?: number; state?: string } = {}) {
  const id = await makeSandbox(pg, { orgId: org, templateId: TPL }, { state: opts.state ?? 'running' });
  SBX.push(id);
  await pg`UPDATE sandboxes SET cpu = ${opts.cpu ?? 2},
             metadata = ${pg.json(opts.runner === false ? {} : { ...API_RUNNER_METADATA })},
             created_at = now() - (${opts.ageMin ?? 1} || ' minutes')::interval WHERE id = ${id}`;
  return id;
}
const flags = async (id: string) => [...await pg<Array<{ kind: string; repo: string; label: string }>>`SELECT kind, repo, label FROM runner_abuse_flags WHERE sandbox_id = ${id} ORDER BY kind`];
const suspended = async (org: string) => (await pg`SELECT 1 FROM org_suspensions WHERE org_id = ${org} AND expires_at > now()`).length > 0;

async function overrides(extra: Record<string, unknown>) {
  await setConfig(K.ORG_OVERRIDES, { ...(prevOverrides as object), [paying]: { tier: 't2' }, ...extra }, WHO);
  await loadConfig();
}

beforeAll(async () => {
  if (!DB_READY) return;
  free = await makeOrg(pg);
  paying = await makeOrg(pg);
  raised = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  prevOverrides = cfgJson(K.ORG_OVERRIDES) ?? {};
  prevPool = cfgString(K.RUNNERS_HOST_POOL);
  await overrides({});
});
beforeEach(async () => {
  if (!DB_READY) return;
  resetAbuseResponse(); resetApiGuard();
  setNotifier(async (n) => { notices.push(n); });
  setApiRunnerDeleter(async (org, id, why) => {
    deleted.push({ org, id, why });
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${id}`;
    return true;
  });
  notices.length = 0; deleted.length = 0;
  for (const o of [free, paying, raised]) {
    await pg`DELETE FROM org_suspensions WHERE org_id = ${o}`;
    await pg`DELETE FROM runner_abuse_flags WHERE org_id = ${o}`;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE org_id = ${o} AND deleted_at IS NULL`;
  }
  _resetOrgSuspensionCache();
});
afterAll(async () => {
  resetAbuseResponse(); setApiRunnerDeleter(null); resetBlocklist();
  if (!DB_READY) return;
  await setConfig(K.ORG_OVERRIDES, prevOverrides, WHO);
  await setConfig(K.RUNNERS_HOST_POOL, prevPool, WHO);
  await loadConfig();
  await flushAudit();
  for (const id of SBX) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const o of [free, paying, raised]) {
    await pg`DELETE FROM runner_abuse_flags WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  for (const h of HOSTS) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
}, 60_000);

describe('self-serve caps', () => {
  dbTest('a new org gets 2 live API runners of at most 4 vCPUs; an override raises both', async () => {
    expect(apiRunnerCaps(free)).toEqual({ maxConcurrent: 2, maxVcpu: 4 });
    expect(await apiRunnerAdmission(free, 8)).toMatchObject({ status: 403, code: 'runner_size_over_cap', cap: 4 });
    expect(await apiRunnerAdmission(free, 4)).toBeNull();
    await sandbox(free); await sandbox(free);
    await sandbox(free, { runner: false });                         // a plain sandbox is not counted
    await sandbox(free, { state: 'failed-start' });                 // nor one that never started
    expect(await liveApiRunners(free)).toBe(2);
    expect(await apiRunnerAdmission(free, 2)).toMatchObject({ status: 429, code: 'runner_limit_reached', cap: 2 });
    expect(await apiRunnerAdmission(free, 2, true)).toBeNull();      // an operator is not capped

    await overrides({ [raised]: { apiRunnerMax: 10, apiRunnerMaxCpu: 16 } });
    expect(apiRunnerCaps(raised)).toEqual({ maxConcurrent: 10, maxVcpu: 16 });
    for (let i = 0; i < 3; i++) await sandbox(raised, { cpu: 16 });
    expect(await apiRunnerAdmission(raised, 16)).toBeNull();
    await overrides({ [raised]: { apiRunnerMax: 0 } });
    expect(await apiRunnerAdmission(raised, 2)).toMatchObject({ status: 429, cap: 0 });
    await overrides({});
  });

  test('the tag', () => {
    expect(isApiRunnerMetadata({ runner: 'api' })).toBe(true);
    expect(isApiRunnerMetadata({ runner: 'gh' })).toBe(false);
    expect(isApiRunnerMetadata(null)).toBe(false);
  });
});

describe('the runner pool', () => {
  dbTest('every paying org gets runners.host_pool with fallback, without a grant; a free org the general fleet', async () => {
    await setConfig(K.RUNNERS_HOST_POOL, 'fast', WHO); await loadConfig();
    expect(apiRunnerPool(paying)).toEqual({ pool: 'fast', pool_fallback: 'any' });
    expect(apiRunnerPool(free)).toBeNull();
    expect(apiRunnerMayUsePool(paying, 'fast')).toBe(true);
    expect(apiRunnerMayUsePool(paying, 'gpu')).toBe(false);        // only the runner pool
    expect(apiRunnerMayUsePool(free, 'fast')).toBe(false);
    expect(apiRunnerMayUsePool(free, 'general')).toBe(true);
    await setConfig(K.RUNNERS_HOST_POOL, '', WHO); await loadConfig();
    expect(apiRunnerPool(paying)).toBeNull();
  });
});

describe('the guard', () => {
  dbTest('an API runner past the job time limit is deleted and flagged; a younger one and a plain sandbox are not', async () => {
    const old = await sandbox(paying, { ageMin: 361 });
    const young = await sandbox(paying, { ageMin: 30 });
    const plain = await sandbox(paying, { runner: false, ageMin: 1000 });
    const r = await apiGuardPass();
    expect(r.stopped).toEqual([old]);
    expect(deleted.map((d) => d.id)).toEqual([old]);
    expect(deleted[0]!.why).toContain('job time limit (360 min)');
    expect(await flags(old)).toEqual([{ kind: 'job_time', repo: 'api', label: 'api-2vcpu' }]);
    expect((await flags(young)).length + (await flags(plain)).length).toBe(0);
  });

  test('a paying org\'s VM lives to its own TTL; a restricted org\'s never past the job limit', async () => {
    if (!DB_READY) return;
    const created = Date.now(), day = 86_400_000;
    expect(apiRunnerLifetimeMs(paying, created, null)).toBe(360 * 60_000);
    expect(apiRunnerLifetimeMs(paying, created, created + day)).toBe(day + TTL_GRACE_MS);
    expect(apiRunnerLifetimeMs(paying, created, created + 3600_000)).toBe(360 * 60_000);
    expect(apiRunnerLifetimeMs(free, created, created + day)).toBe(360 * 60_000);
  });

  for (const tier of ['free', 'paying'] as const) {
    dbTest(`mining-like CPU on a ${tier} org's API runner: ${tier === 'free' ? 'deleted and the org suspended' : 'flagged for an operator'}`, async () => {
      const org = tier === 'free' ? free : paying;
      const id = await sandbox(org, { ageMin: 40 });
      const t0 = Date.now() - 30 * 60_000;
      let last: { stopped: string[]; flagged: string[] } = { stopped: [], flagged: [] };
      for (let i = 0; i <= 6; i++) {
        const t = t0 + i * 5 * 60_000;
        await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({
          res: { cpuPct: 99.5, at: new Date(t).toISOString(), memCurrentBytes: 512 * 1024 * 1024 },
          vmDisk: { totalBytes: 10 * 1024 ** 3, availBytes: 8 * 1024 ** 3 },
        })} WHERE id = ${id}`;
        last = await apiGuardPass(t);
        if (last.flagged.length) break;
      }
      expect(last.flagged).toEqual([id]);
      expect((await flags(id)).map((f) => f.kind)).toEqual(['cpu']);
      if (tier === 'free') {
        expect(last.stopped).toEqual([id]);
        expect(deleted.map((d) => d.id)).toEqual([id]);
        expect(await suspended(org)).toBe(true);
        expect(notices[0]!.subject).toContain('job stopped, org suspended');
      } else {
        expect(last.stopped).toEqual([]);
        expect(deleted).toEqual([]);
        expect(await suspended(org)).toBe(false);
        expect(notices[0]!.subject).toContain('paying org: review');
      }
    });
  }

  dbTest('a suspended org\'s API runners are deleted', async () => {
    const a = await sandbox(raised), b = await sandbox(raised);
    const other = await sandbox(paying);
    await suspendForAbuse(raised, 'test');
    const out = await stopSuspendedOrgs();
    expect(out.sort()).toEqual([a, b].sort());
    expect(deleted.map((d) => d.id)).not.toContain(other);
  });
});

describe('egress', () => {
  dbTest('an API runner is classified as a runner, and a mining-pool connection deletes it and suspends a paying org', async () => {
    resetBlocklist();
    setResolver(async (h) => (h === 'pool.supportxmr.com' ? ['192.0.2.10'] : []));
    await resolvePools();
    const host = await makeHost(pg);
    HOSTS.push(host);
    const id = await sandbox(paying);
    const plain = await sandbox(paying, { runner: false });
    await pg`UPDATE sandboxes SET host_id = ${host} WHERE id IN (${id}, ${plain})`;
    expect([...await runnerSandboxesOn(host, [id, plain])]).toEqual([id]);
    expect(await apiRunnerVm(id)).toMatchObject({ sandbox_id: id, org_id: paying, api: true });
    expect(await onEgressSample(id, [{ ip: '192.0.2.10', port: 3333 }])).toBe('stopped');
    expect(deleted.map((d) => d.id)).toEqual([id]);
    expect(await suspended(paying)).toBe(true);
    expect((await flags(id)).map((f) => f.kind)).toEqual(['egress']);
    expect(await onEgressSample(plain, [{ ip: '192.0.2.10', port: 3333 }])).toBe('none');
    resetBlocklist();
  });
});

describe('the free monthly allowance', () => {
  const usage = async (id: string, org: string, micros: number) => {
    // cpu-seconds at 1 µ$ each: the row's µ$ is its quantity.
    await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
             VALUES (${`be_ar_${ulid()}`}, ${org}, ${id}, 'sandbox.uptime', 'cpu', ${micros}, 1, now())`;
  };
  const ledger = (org: string) => pg<Array<{ amount_micros: string; type: string; idempotency_key: string }>>`
    SELECT amount_micros, type, idempotency_key FROM credit_ledger WHERE org_id = ${org} AND idempotency_key LIKE 'runner-allowance:%' ORDER BY created_at, id`;

  dbTest('usage nobody was charged for (enforcement off for the org) is not credited', async () => {
    setAllowanceDebited(async () => false);
    try {
      const id = await sandbox(paying);
      await usage(id, paying, 80_000);
      expect(await creditAllowance(paying)).toMatchObject({ used: 0, granted: 0, skipped: 'usage not debited' });
      expect((await ledger(paying)).length).toBe(0);
    } finally { setAllowanceDebited(null); }
  });

  dbTest('the month\'s API runner usage is credited back as a grant, up to the cap, once', async () => {
    setAllowanceDebited(async () => true);
    const cap = allowanceCapMicros(raised);
    expect(apiRunnerFreeMinutes(raised)).toBe(3000);
    expect(cap).toBe(Math.floor(3000 * minuteMicros(sizeFor(2), quotedPrices()).total));
    expect(cap).toBeGreaterThan(0);

    const runner = await sandbox(raised);
    const plain = await sandbox(raised, { runner: false });
    await usage(runner, raised, 50_000);
    await usage(plain, raised, 999_999);                            // not a runner: never credited
    expect(await apiRunnerUsageMicros(raised)).toBe(50_000);
    expect(await allowanceOrgs()).toContain(raised);

    const a = await creditAllowance(raised);
    expect(a).toMatchObject({ used: 50_000, granted: 50_000, credited: 50_000 });
    expect((await creditAllowance(raised)).granted).toBe(0);         // a replay writes nothing
    await usage(runner, raised, MIN_CREDIT_MICROS - 1);              // under a cent: waits
    expect((await creditAllowance(raised)).granted).toBe(0);
    await usage(runner, raised, 1);
    expect((await creditAllowance(raised)).granted).toBe(MIN_CREDIT_MICROS);
    const rows = await ledger(raised);
    expect(rows.map((r) => Number(r.amount_micros))).toEqual([50_000, MIN_CREDIT_MICROS]);
    expect(rows.every((r) => r.type === 'grant' && r.idempotency_key.startsWith(`runner-allowance:${raised}:${monthKey(Date.now())}:`))).toBe(true);

    // Past the cap: credited up to it, then nothing more.
    await usage(runner, raised, cap * 2);
    const b = await creditAllowance(raised);
    expect(b.credited).toBe(cap);
    expect((await creditAllowance(raised)).granted).toBe(0);
    const [bal] = await pg`SELECT COALESCE(SUM(amount_micros), 0)::float8 AS s FROM credit_ledger WHERE org_id = ${raised} AND idempotency_key LIKE 'runner-allowance:%'`;
    expect(Number(bal.s)).toBe(cap);
    setAllowanceDebited(null);
  });

  dbTest('0 free minutes for one org (an override) credits nothing; the pass covers every org with API runners', async () => {
    setAllowanceDebited(async () => true);
    await overrides({ [free]: { apiRunnerFreeMinutes: 0 } });
    expect(allowanceCapMicros(free)).toBe(0);
    const id = await sandbox(free);
    await usage(id, free, 70_000);
    const p = await allowancePass();
    expect(p.failed).toBe(0);
    expect((await ledger(free)).length).toBe(0);
    setAllowanceDebited(null);
    await overrides({});
  });
});
