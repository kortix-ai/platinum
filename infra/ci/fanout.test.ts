import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platinum, PlatinumError } from '../../packages/sdk-ts/src/index.ts';
import { GuestBudget } from './guests.ts';
import { SandboxJournal } from './lifecycle.ts';
import { guestSeconds, planGuests, unitKey } from './lanes.ts';
import { retryableCreate, runUnit, type RunInput, type Unit } from './run.ts';

// ─── the plan ──────────────────────────────────────────────────────────────

const svc = [{ image: 'postgres:16', env: {} }];
const u = (job: string, services = false, matrix?: Record<string, unknown>): Unit =>
  ({ workflow: '.github/workflows/tests.yml', job, ...(matrix ? { matrix } : {}), services: services ? svc : [], timeoutMinutes: 30 });
const weights: Record<string, number> = { 'api-int': 270, 'db-migrations': 120, 'route-coverage': 90, go: 300, 'api-unit': 120, sdk: 77, guards: 69, edge: 37 };
const secs = (x: Unit) => weights[x.job!];
const jobs = (shares: Unit[][]) => shares.map(s => s.map(x => x.job));

test('one guest is exactly the single-guest plan', () => {
  const units = [u('api-int', true), u('go'), u('api-unit')];
  expect(planGuests(units, 1, 2, secs)).toEqual([units]);
  expect(planGuests([], 4, 2, secs)).toEqual([]);
  expect(planGuests([units[0]], 4, 2, secs)).toEqual([[units[0]]]);
});

test('service jobs get a guest each before any guest takes a second one', () => {
  const units = [u('api-int', true), u('db-migrations', true), u('route-coverage', true), u('go'), u('api-unit'), u('sdk')];
  const plan = planGuests(units, 3, 2, secs);
  // Never two service jobs on one guest while a guest has none.
  expect(plan.map(s => s.filter(x => x.services.length).length)).toEqual([1, 1, 1]);
  // go (300 s) runs beside api-int (270 s): that guest still finishes at 300 s,
  // the floor any plan has, and the lower index wins the tie.
  expect(jobs(plan)).toEqual([['api-int', 'go'], ['db-migrations', 'api-unit'], ['route-coverage', 'sdk']]);
  expect(Math.max(...plan.map(s => guestSeconds(s, 2, secs)))).toBe(300);
  // More service jobs than guests: spread by service load, longest first.
  expect(jobs(planGuests(units.slice(0, 3), 2, 2, secs))).toEqual([['api-int'], ['db-migrations', 'route-coverage']]);
});

test('the rest go longest first onto the guest whose finish grows least', () => {
  const units = [u('api-int', true), u('go'), u('api-unit'), u('sdk'), u('guards'), u('edge')];
  const plan = planGuests(units, 4, 2, secs);
  const finish = plan.map(s => guestSeconds(s, 2, secs));
  // The floor is the longest single job (go, 300 s), not a sum.
  expect(Math.max(...finish)).toBe(300);
  expect(plan.flat()).toHaveLength(units.length);
  expect(new Set(plan.flat())).toEqual(new Set(units));
});

// ─── the budget ────────────────────────────────────────────────────────────

test('the guest budget grants without waiting, refuses at the cap and reports every return', () => {
  let released = 0;
  const b = new GuestBudget(2, () => released++);
  expect([b.tryAcquire(), b.tryAcquire(), b.tryAcquire()]).toEqual([true, true, false]);
  expect(b.inUse).toBe(2);
  b.release();
  expect([b.inUse, released, b.tryAcquire()]).toEqual([1, 1, true]);
  b.release(); b.release(); b.release(); // never below zero
  expect(b.inUse).toBe(0);
});

test('an org quota refusal, an in-flight cap and a full fleet are retried; a bad request is not', () => {
  expect(retryableCreate(new PlatinumError(429, { code: 'pool_exceeded' }, 'org resource pool exhausted — 192/192 vCPU in use', 'pool_exceeded'))).toBe(true);
  expect(retryableCreate(new PlatinumError(429, {}, 'too many starts in flight (14/14)'))).toBe(true);
  expect(retryableCreate(new PlatinumError(503, { error: 'no capacity' }, 'no capacity'))).toBe(true);
  // Judged by status and code, not only by wording the API may change.
  expect(retryableCreate(new PlatinumError(429, {}, 'slow down'))).toBe(true);
  expect(retryableCreate(new PlatinumError(409, {}, 'quota', 'pool_exceeded'))).toBe(true);
  expect(retryableCreate(new PlatinumError(400, {}, 'cpu=32 exceeds your plan\'s per-sandbox limit (16)', 'spec_over_tier_cap'))).toBe(false);
  expect(retryableCreate(new PlatinumError(404, {}, 'template not found'))).toBe(false);
});

// ─── runUnit over several guests, against a simulated control plane ────────

const W = (name: string) => `.github/workflows/${name}.yml`;
const tests = { name: 'Tests', on: { workflow_call: {} }, jobs: {
  'api-int': { services: { pg: { image: 'postgres:16' } }, steps: [{ run: 'true' }] },
  'api-unit': { steps: [{ run: 'true' }] },
  go: { strategy: { matrix: { module: ['hosts/host-agent', 'hosts/invm-agent'] } }, steps: [{ run: 'true' }] },
} };
const deployCp = { name: 'Deploy Control Plane', on: { push: {}, workflow_dispatch: {} }, jobs: {
  tests: { if: "${{ vars.PT_TESTS_RECEIPT == '' }}", uses: './.github/workflows/tests.yml' },
  deploy: { needs: 'tests', environment: 'Development', steps: [{ run: 'true' }] },
} };
const secretScan = { name: 'Secret Scan', on: { push: {} }, jobs: { gitleaks: { steps: [{ run: 'true' }] } } };
const quality = { name: 'Quality', on: { pull_request: {} }, jobs: {
  'route-coverage': { services: { pg: { image: 'postgres:16' } }, steps: [{ run: 'true' }] },
  typecheck: { steps: [{ run: 'true' }] }, web: { steps: [{ run: 'true' }] },
} };
const NAMES: Record<string, string> = { 'tests.yml': 'Tests', 'secret-scan.yml': 'Secret Scan', 'quality.yml': 'Quality' };
const SECONDS: Record<string, number> = {
  [unitKey('Tests', 'api-int')]: 40, [unitKey('Tests', 'go', { module: 'hosts/host-agent' })]: 30,
  [unitKey('Tests', 'go', { module: 'hosts/invm-agent' })]: 20, [unitKey('Tests', 'api-unit')]: 12, [unitKey('Secret Scan', 'gitleaks')]: 3,
};

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const t = (s: number) => new Date(Date.UTC(2026, 9, 2, 16, 0, s)).toISOString();

interface Rig { pt: Platinum; input: RunInput; creates: Array<{ id?: string; guest?: string; refused?: boolean }>; deletes: string[];
  files: Map<string, Map<string, string>>; starts: Array<{ sbx: string; cmd: string }> }

/**
 * A control plane that hands out sbx_0, sbx_1, … and "runs" each lane command by
 * writing act --json results for exactly the jobs (and matrix legs) the
 * command names into that guest's combined log.
 */
function rig(opts: { guests?: number; budget?: GuestBudget; red?: string[]; workflows?: string[]; event?: string; testsFirst?: boolean;
  refuseExtras?: number | 'always'; refusePrimary?: number } = {}): Rig {
  const j = new SandboxJournal(mkdtempSync(join(tmpdir(), 'ci-fanout-')));
  dirs.push(j.dir);
  const repo: Record<string, string> = {
    [`/work/repo/${W('deploy-cp')}`]: JSON.stringify(deployCp), [`/work/repo/${W('tests')}`]: JSON.stringify(tests),
    [`/work/repo/${W('secret-scan')}`]: JSON.stringify(secretScan), [`/work/repo/${W('quality')}`]: JSON.stringify(quality),
  };
  const files = new Map<string, Map<string, string>>();
  const creates: Rig['creates'] = [], deletes: string[] = [], starts: Rig['starts'] = [];
  const procs: Array<{ sbx: string; cmd: string; exit: number }> = [];
  const refusedBy = new Map<string, number>();
  let next = 0;
  const store = (id: string) => { if (!files.has(id)) files.set(id, new Map()); return files.get(id)!; };
  const simulate = (id: string, cmd: string): number => {
    if (cmd.includes('dockerd')) return 0;
    if (cmd.includes('/work/ci/p2-')) {
      store(id).set('/work/ci/p2.log', [JSON.stringify({ jobID: 'tests', job: 'Deploy Control Plane/tests', time: t(0), jobResult: 'skipped' }),
        JSON.stringify({ jobID: 'deploy', job: 'Deploy Control Plane/deploy', time: t(9), jobResult: 'success' })].join('\n'));
      return 0;
    }
    const lines: string[] = [];
    let failed = false;
    for (const m of cmd.matchAll(/-W '([^']+)' -j '([^']+)' \\\n\s*((?:--matrix '[^']+' ?)*)/g)) {
      const file = m[1].split('/').at(-1)!, job = m[2];
      const matrix = Object.fromEntries([...m[3].matchAll(/--matrix '([^:]+):([^']+)'/g)].map(x => [x[1], x[2]]));
      const leg = Object.values(matrix);
      const name = `${NAMES[file]}/${job}${leg.length ? ` (${leg.join(', ')})` : ''}`;
      const red = opts.red?.includes(job) ?? false;
      failed ||= red;
      lines.push(JSON.stringify({ jobID: job, job: name, time: t(0), msg: 'step', ...(leg.length ? { matrix } : {}) }));
      lines.push(JSON.stringify({ jobID: job, job: name, time: t(10), jobResult: red ? 'failure' : 'success', ...(leg.length ? { matrix } : {}) }));
    }
    const combined = cmd.match(/\ncat \S+ >(\S+)\n/)?.[1] ?? '/work/ci/act.log';
    store(id).set(combined, lines.join('\n'));
    return failed ? 1 : 0;
  };
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', fetch: (async (url, init) => {
    const uu = new URL(String(url)), path = uu.pathname, method = init?.method ?? 'GET';
    if (path === '/v1/sandboxes' && method === 'POST') {
      const body = JSON.parse(String(init!.body)) as { name: string; metadata: Record<string, string> };
      const guest = body.metadata.guest;
      const limit = guest ? opts.refuseExtras : opts.refusePrimary;
      const seen = refusedBy.get(body.name) ?? 0;
      if (limit === 'always' || seen < (limit ?? 0)) {
        refusedBy.set(body.name, seen + 1);
        creates.push({ guest, refused: true });
        return Response.json({ error: 'org resource pool exhausted — 192/192 vCPU in use', code: 'pool_exceeded' }, { status: 429 });
      }
      const id = `sbx_${next++}`;
      creates.push({ id, guest });
      return Response.json({ id });
    }
    const id = path.match(/^\/v1\/sandboxes\/(sbx_\d+)/)?.[1];
    if (!id) throw new Error(`Unexpected ${method} ${path}`);
    if (method === 'DELETE') { deletes.push(id); return Response.json({ state: 'stopping' }); }
    if (path.endsWith('/exec')) return Response.json({ result: { exit_code: 0, stdout: '', stderr: '' } });
    if (path.endsWith('/files') && method === 'GET') {
      const p = uu.searchParams.get('path')!;
      const body = store(id).get(p) ?? repo[p];
      return body !== undefined ? new Response(body) : Response.json({ code: 'not_found' }, { status: 404 });
    }
    if (path.endsWith('/files')) { store(id).set(uu.searchParams.get('path')!, String(init!.body)); return Response.json({ ok: true }); }
    if (path.endsWith('/processes') && method === 'POST') {
      const cmd = JSON.parse(String(init!.body)).cmd[2] as string;
      if (!cmd.includes('dockerd')) starts.push({ sbx: id, cmd });
      procs.push({ sbx: id, cmd, exit: simulate(id, cmd) });
      return Response.json({ handle: `p_${procs.length}` });
    }
    if (path.includes('/processes/')) return Response.json({ handle: 'p', running: false, exit_code: procs[Number(path.split('p_').at(-1)) - 1].exit });
    return Response.json({ id, state: 'running', backupIntervalMin: 0 });
  }) as typeof fetch });
  const input: RunInput = { repo: 'owner/repo', sha: 'a'.repeat(40), ref: 'refs/heads/main', event: opts.event ?? 'push', payload: {},
    unit: { workflow: 'event-checks', workflows: opts.workflows ?? [W('deploy-cp'), W('secret-scan')], services: [], timeoutMinutes: 30 },
    cloneToken: 'clone-fixture', secrets: { S: 'secret' }, vars: { OTHER: 'kept' }, journal: j, lanes: 2, jobSeconds: SECONDS,
    ...(opts.testsFirst === false ? {} : { testsFirst: { receiptId: 'f'.repeat(32) } }),
    guests: opts.guests, guestBudget: opts.budget, capacityBackoffMs: 5, extraGuestWaitMs: 60 };
  return { pt, input, creates, deletes, files, starts };
}

const jobsIn = (cmd: string) => [...cmd.matchAll(/-j '([^']+)' \\\n\s*((?:--matrix '[^']+' ?)*)/g)].map(m => `${m[1]}${m[2].trim() ? ' ' + m[2].trim().replace(/--matrix '[^:]+:([^']+)'/g, '$1') : ''}`).sort();

test('a deploying push spreads phase 1 over three guests and deploys from the first, on the run\'s own receipt', async () => {
  const budget = new GuestBudget(3);
  expect(budget.tryAcquire()).toBe(true); // the controller's token for the first guest
  const r = rig({ guests: 3, budget });
  const out = await runUnit(r.pt, r.input);
  expect(out.error).toBeUndefined();
  expect(out.ok).toBe(true);
  expect(r.creates.map(c => c.guest)).toEqual([undefined, '1', '2']);
  const p1 = (sbx: string) => r.starts.filter(s => s.sbx === sbx && s.cmd.includes("-W '/work/ci/p1/"));
  // Longest first by measured seconds: the service job alone, the 30 s Go leg, the rest.
  expect(jobsIn(p1('sbx_0')[0].cmd)).toEqual(['api-int']);
  expect(jobsIn(p1('sbx_1')[0].cmd)).toEqual(['go hosts/host-agent']);
  expect(jobsIn(p1('sbx_2')[0].cmd)).toEqual(['api-unit', 'gitleaks', 'go hosts/invm-agent']);
  // Every guest got the same lane files and the same environment.
  for (const id of ['sbx_1', 'sbx_2']) {
    for (const f of ['/work/ci/p1/tests.yml', '/work/ci/p1/secret-scan.yml', '/work/ci/secrets.env', '/work/ci/event.json'])
      expect(r.files.get(id)!.get(f)).toBe(r.files.get('sbx_0')!.get(f));
    expect(r.files.get(id)!.get('/work/ci/vars.env')).toBe('OTHER="kept"\n');
  }
  // Phase 2 runs once, on the first guest, with the receipt; never on another guest.
  const p2 = r.starts.filter(s => s.cmd.includes('/work/ci/p2-'));
  expect(p2.map(s => s.sbx)).toEqual(['sbx_0']);
  expect(r.files.get('sbx_0')!.get('/work/ci/vars.env')).toBe(`OTHER="kept"\nPT_TESTS_RECEIPT="${'f'.repeat(32)}"\nPT_TESTS_RECEIPT_SHA="${'a'.repeat(40)}"\n`);
  expect(out.jobs.map(j => j.job).sort()).toEqual(['api-int', 'api-unit', 'deploy', 'gitleaks', 'go', 'go', 'tests']);
  expect(out.guests).toEqual([
    { sandboxId: 'sbx_0', units: ['tests.yml:api-int'] },
    { sandboxId: 'sbx_1', units: ['tests.yml:go {"module":"hosts/host-agent"}'] },
    { sandboxId: 'sbx_2', units: ['tests.yml:go {"module":"hosts/invm-agent"}', 'tests.yml:api-unit', 'secret-scan.yml:gitleaks'] },
  ]);
  // Every guest deleted, every token back.
  expect(r.deletes.sort()).toEqual(['sbx_0', 'sbx_1', 'sbx_2']);
  expect(budget.inUse).toBe(1);
});

test('a red leg on any guest deploys nothing', async () => {
  const r = rig({ guests: 3, red: ['api-unit'] });
  const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(false);
  expect(out.error).toContain('nothing deployed');
  expect(r.starts.some(s => s.cmd.includes('/work/ci/p2-'))).toBe(false);
  expect(out.jobs.find(j => j.job === 'api-unit')!.result).toBe('failure');
  expect(r.deletes.sort()).toEqual(['sbx_0', 'sbx_1', 'sbx_2']);
});

test('quota refusals preserve every check, one deployment and exact guest cleanup', async () => {
  const budget = new GuestBudget(3);
  expect(budget.tryAcquire()).toBe(true); // the controller owns the first guest's token
  const r = rig({ guests: 3, budget, refuseExtras: 2, refusePrimary: 1 });
  const out = await runUnit(r.pt, r.input);
  expect(r.creates[0].refused).toBe(true);
  expect(out.error).toBeUndefined();
  expect(out.ok).toBe(true);
  // An additional guest may legitimately exhaust its capacity window and hand
  // its share back. The scheduler must neither lose nor duplicate those checks.
  const checks = r.starts.filter(s => s.cmd.includes("-W '/work/ci/p1/"))
    .flatMap(s => jobsIn(s.cmd)).sort();
  expect(checks).toEqual(['api-int', 'api-unit', 'gitleaks', 'go hosts/host-agent', 'go hosts/invm-agent']);
  expect(out.jobs.map(j => j.job).sort()).toEqual(['api-int', 'api-unit', 'deploy', 'gitleaks', 'go', 'go', 'tests']);
  expect(r.starts.filter(s => s.cmd.includes('/work/ci/p2-')).map(s => s.sbx)).toEqual(['sbx_0']);
  const created = r.creates.flatMap(c => c.id ? [c.id] : []).sort();
  expect(r.deletes.sort()).toEqual(created);
  expect(budget.inUse).toBe(1);
});

test('a guest that never gets capacity hands its share back to the first guest', async () => {
  const budget = new GuestBudget(10);
  const r = rig({ guests: 3, budget, refuseExtras: 'always' });
  const out = await runUnit(r.pt, r.input);
  expect(out.error).toBeUndefined();
  expect(out.ok).toBe(true);
  const onFirst = r.starts.filter(s => s.sbx === 'sbx_0' && s.cmd.includes("-W '/work/ci/p1/"));
  expect(onFirst).toHaveLength(3); // its own share, then the two that had no guest
  expect(onFirst[1].cmd).toContain('/work/ci/p1-lane-f1');
  expect(onFirst.flatMap(s => jobsIn(s.cmd)).sort()).toEqual(['api-int', 'api-unit', 'gitleaks', 'go hosts/host-agent', 'go hosts/invm-agent']);
  expect(out.guests!.filter(g => g.fallback).map(g => g.sandboxId)).toEqual(['sbx_0', 'sbx_0']);
  expect(r.starts.filter(s => s.cmd.includes('/work/ci/p2-')).map(s => s.sbx)).toEqual(['sbx_0']);
  expect(budget.inUse).toBe(0);
  expect(r.deletes).toEqual(['sbx_0']);
});

test('with no budget left the run uses one guest, exactly as with CI_GUESTS=1', async () => {
  const single = rig();
  await runUnit(single.pt, single.input);
  const budget = new GuestBudget(1);
  budget.tryAcquire(); // the first guest's token; nothing left for more
  const capped = rig({ guests: 3, budget });
  const out = await runUnit(capped.pt, capped.input);
  expect(out.ok).toBe(true);
  expect(out.guests).toBeUndefined();
  expect(capped.creates).toHaveLength(1);
  expect(capped.starts.map(s => s.cmd)).toEqual(single.starts.map(s => s.cmd));
  expect([...capped.files.get('sbx_0')!]).toEqual([...single.files.get('sbx_0')!]);
  expect(budget.inUse).toBe(1);
});

test('checks-only runs spread their lanes too and report each guest', async () => {
  const r = rig({ guests: 2, workflows: [W('quality'), W('secret-scan')], event: 'pull_request', testsFirst: false });
  const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(true);
  expect(r.creates).toHaveLength(2);
  const byGuest = Object.fromEntries(['sbx_0', 'sbx_1'].map(id => [id, r.starts.filter(s => s.sbx === id).flatMap(s => jobsIn(s.cmd))]));
  // The service job's guest takes the least other work.
  expect(byGuest.sbx_0).toContain('route-coverage');
  expect([...byGuest.sbx_0, ...byGuest.sbx_1].sort()).toEqual(['gitleaks', 'route-coverage', 'typecheck', 'web']);
  expect(r.files.get('sbx_1')!.get('/work/ci/workflows/quality.yml')).toBe(r.files.get('sbx_0')!.get('/work/ci/workflows/quality.yml'));
  expect(out.guests).toHaveLength(2);
  expect(out.jobs.map(j => j.job).sort()).toEqual(['gitleaks', 'route-coverage', 'typecheck', 'web']);
});
