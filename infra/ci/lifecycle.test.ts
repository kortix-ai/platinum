import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platinum } from '../../packages/sdk-ts/src/index.ts';
import { SandboxJournal } from './lifecycle.ts';
import { contextStatus, matchesResult, parseResults, serialWorkflow, runUnit, type RunInput } from './run.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function journal() { const dir = mkdtempSync(join(tmpdir(), 'ci-lifecycle-')); dirs.push(dir); return new SandboxJournal(dir); }
const json = (body: unknown, status = 200) => Response.json(body, { status });

test('lost create response recovers the SAME idempotency key across restart, then deletes once', async () => {
  const j = journal();
  const keys: string[] = [], deleted: string[] = [];
  let attempts = 0;
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', retries: 0, fetch: (async (url, init) => {
    if (init!.method === 'POST') {
      expect(j.pending()).toHaveLength(1); // journal is durable before the API writes
      keys.push((init!.headers as Record<string, string>)['idempotency-key']);
      if (++attempts === 1) throw new Error('socket closed after commit');
      // The owning region is a name under the API's domain, as in production
      // (api.platinum.dev -> us-east.api.platinum.dev). The SDK no longer pins
      // a bearer to an unrelated host such as the old `region.invalid`
      // (security review 2026-10-22, packages/sdk-ts/src/origin.ts).
      return json({ id: 'sbx_recovered', api_url: 'https://us-east.api.invalid' });
    }
    if (init!.method === 'GET') return json({ rows: [], has_more: false });
    deleted.push(String(url)); return json({ state: 'stopping' });
  }) as typeof fetch });
  const lease = j.begin(pt, { template: 'shared' });
  await expect(j.acquire(pt, lease)).rejects.toThrow();
  const restarted = new SandboxJournal(j.dir);
  expect(await restarted.recover(pt)).toBe(1);
  expect(keys).toEqual([lease.key, lease.key]);
  expect(deleted).toEqual(['https://us-east.api.invalid/v1/sandboxes/sbx_recovered']);
  expect(restarted.pending()).toEqual([]);
});

test('periodic recovery leaves active jobs alone', async () => {
  const j = journal();
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', retries: 0, fetch: (() => { throw new Error('unexpected API call'); }) as unknown as typeof fetch });
  j.begin(pt, { template: 'shared' });
  expect(await j.recover(pt)).toBe(0);
  expect(j.pending()).toHaveLength(1);
});

test('delete exhaustion stays in the ledger and succeeds on later recovery', async () => {
  const j = journal(); let fail = true, deletes = 0;
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', retries: 0, fetch: (async (_, init) => {
    if (init!.method === 'POST') return json({ id: 'sbx_retry' });
    deletes++;
    return fail ? json({ code: 'unavailable', error: 'offline' }, 503) : json({ code: 'sandbox_not_found' }, 404);
  }) as typeof fetch });
  const lease = j.begin(pt, { template: 'shared' }); await j.acquire(pt, lease);
  await expect(j.release(pt, lease)).rejects.toThrow('Cleanup pending');
  expect(deletes).toBe(3); expect(j.pending()[0].id).toBe('sbx_retry');
  fail = false;
  expect(await j.recover(pt)).toBe(1); expect(j.pending()).toEqual([]);
});

test('a stale create key is already deleted; unrelated create 404 is not cleanup proof', async () => {
  const j = journal(); let stale = false, first = true;
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', retries: 0, fetch: (async (_, init) => {
    if (first) { first = false; throw new Error('lost create response'); }
    return init!.method === 'GET' ? json({ rows: [], has_more: false }) : stale ? json({ code: 'idempotency_key_stale' }, 409) : json({ code: 'template_not_found' }, 404);
  }) as typeof fetch });
  const lease = j.begin(pt, { template: 'missing' });
  await expect(j.acquire(pt, lease)).rejects.toThrow();
  await expect(j.release(pt, lease)).rejects.toThrow('Cleanup pending');
  expect(j.pending()).toHaveLength(1);
  stale = true;
  expect(await j.recover(pt)).toBe(1); expect(j.pending()).toEqual([]);
  // The SDK retries the lost create with its real backoff before the 404 lands:
  // ~2 s idle, 8.6 s on a loaded controller guest (main 9b1cf04c, 2026-10-16
  // 00:21), past bun's 5 s default, which failed the deploy gate.
}, 30_000);

test('definite no-capacity refusal never creates a sandbox just to clean it up', async () => {
  const j = journal(); let calls = 0;
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', retries: 0, fetch: (async () => {
    calls++; return json({ error: 'no capacity', code: 'unavailable' }, 503);
  }) as unknown as typeof fetch });
  const lease = j.begin(pt, { template: 'shared' });
  await expect(j.acquire(pt, lease)).rejects.toThrow();
  await j.release(pt, lease);
  expect(calls).toBe(1); expect(j.pending()).toEqual([]);
});

test('a journal cannot delete against a different API environment', async () => {
  const j = journal(), pt = new Platinum({ apiUrl: 'https://dev.invalid', token: 'fixture' });
  const lease = j.begin(pt, { template: 'shared' });
  await expect(j.release(new Platinum({ apiUrl: 'https://prod.invalid', token: 'fixture' }), lease)).rejects.toThrow('different API');
  expect(j.pending()).toHaveLength(1);
  await expect(j.release(new Platinum({ apiUrl: pt.apiUrl, token: 'other-org' }), lease)).rejects.toThrow('original credential');
});

function rig(opts: { failClone?: boolean; failDelete?: boolean; bootFailed?: boolean; oldApi?: boolean; hangClone?: boolean; cancelOnCreate?: AbortController; result?: string } = {}) {
  const j = journal(), calls: Array<{ method: string; path: string; filePath: string | null; body: any }> = [];
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', retries: 0, fetch: (async (url, init) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    let body: any; try { body = JSON.parse(String(init?.body)); } catch { body = String(init?.body ?? ''); }
    calls.push({ method, path, filePath: new URL(String(url)).searchParams.get('path'), body });
    if (path === '/v1/sandboxes') {
      opts.cancelOnCreate?.abort();
      return json({ id: 'sbx_job' });
    }
    if (method === 'DELETE') return opts.failDelete ? json({ code: 'offline' }, 503) : json({ state: 'stopping' });
    if (path.endsWith('/exec')) {
      if (opts.hangClone && body.cmd.join(' ').includes('git init')) {
        init!.signal!.throwIfAborted();
        await new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
      }
      return json({ result: { exit_code: opts.failClone && body.cmd.join(' ').includes('git init') ? 1 : 0, stdout: '', stderr: '' } });
    }
    if (path.endsWith('/files') && method === 'GET') return new Response(String(url).includes('act.log') ? JSON.stringify({ jobID: 'check', job: 'check', jobResult: opts.result ?? 'success' }) : 'name: Fixture\njobs: {}');
    if (path.endsWith('/files')) return json({ ok: true });
    if (path.endsWith('/processes') && method === 'POST') return json({ handle: 'p_job' });
    if (path.includes('/processes/')) return json({ handle: 'p_job', running: false, exit_code: 0 });
    if (path.endsWith('/sbx_job')) return json({ id: 'sbx_job', state: opts.bootFailed ? 'failed-start' : 'running', backupIntervalMin: opts.oldApi ? undefined : 0 });
    throw new Error(`Unexpected ${method} ${path}`);
  }) as typeof fetch });
  const input: RunInput = { repo: 'owner/repo', sha: 'a'.repeat(40), ref: 'refs/pull/1/head', event: 'pull_request', payload: {},
    unit: { workflow: '.github/workflows/tests.yml', job: 'check', services: [], timeoutMinutes: 1 },
    cloneToken: 'clone-fixture', secrets: {}, vars: {}, journal: j, signal: opts.cancelOnCreate?.signal };
  return { pt, input, j, calls };
}

test.each(['success', 'failure', 'cancelled'])('completed act result %s always deletes, and only success is green', async result => {
  const r = rig({ result }); const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(result === 'success'); expect(out.sandboxId).toBe('sbx_job');
  expect(r.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
  expect(r.calls.some(c => /snapshot|archive|template/.test(c.path))).toBe(false);
  expect(r.j.pending()).toEqual([]);
  expect(r.calls.filter(c => c.path.endsWith('/exec')).every(c => !JSON.stringify(c.body).includes('clone-fixture'))).toBe(true);
});

test('boot failure and clone failure both delete the acquired VM', async () => {
  for (const opts of [{ bootFailed: true }, { failClone: true }]) {
    const r = rig(opts); const out = await runUnit(r.pt, r.input);
    expect(out.ok).toBe(false); expect(r.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
    expect(r.j.pending()).toEqual([]);
  }
});

test('cancellation during create retains the ID and deletes before any setup', async () => {
  const r = rig({ cancelOnCreate: new AbortController() }); const out = await runUnit(r.pt, r.input);
  expect(out.cancelled).toBe(true); expect(out.ok).toBe(false);
  expect(r.calls.map(c => c.method)).toEqual(['POST', 'DELETE']); expect(r.j.pending()).toEqual([]);
});

test('already cancelled work allocates nothing', async () => {
  const r = rig(); r.input.signal = AbortSignal.abort();
  const out = await runUnit(r.pt, r.input);
  expect(out.cancelled).toBe(true); expect(r.calls).toEqual([]); expect(r.j.pending()).toEqual([]);
});

test('a passing test with failed cleanup is red and retains retry evidence', async () => {
  const r = rig({ failDelete: true }); const out = await runUnit(r.pt, r.input);
  expect(out.jobs[0].result).toBe('success'); expect(out.ok).toBe(false);
  expect(out.cleanupError).toContain('sbx_job'); expect(r.j.pending()[0].id).toBe('sbx_job');
});

test('multiple workflows share one allocation, one act process and one deletion', async () => {
  const r = rig();
  r.input.unit = { workflow: 'event-checks', workflows: ['.github/workflows/tests.yml', '.github/workflows/quality.yml'], services: [
    { image: 'postgres:16', env: { POSTGRES_DB: 'fixture' }, options: '--health-interval 5s --tmpfs /var/lib/postgresql/data' },
    { image: 'postgres:16', env: { POSTGRES_DB: 'fixture' }, options: '--health-interval 10s' },
  ], timeoutMinutes: 90 };
  const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(true);
  expect(r.calls.filter(c => c.path === '/v1/sandboxes' && c.method === 'POST')).toHaveLength(1);
  expect(r.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
  const act = r.calls.filter(c => c.path.endsWith('/processes') && JSON.stringify(c.body).includes('exec act'));
  expect(act).toHaveLength(1);
  expect(JSON.stringify(act[0].body)).toContain('--concurrent-jobs 1');
  expect(JSON.stringify(act[0].body)).toContain('/work/ci/workflows');
  const writes = r.calls.filter(c => c.path.endsWith('/files') && c.method === 'PUT').map(c => c.filePath);
  expect(writes).toContain('/work/ci/workflows/tests.yml');
  expect(writes).toContain('/work/ci/calls/tests.yml');
  expect(writes.some(path => path?.startsWith('/work/repo/'))).toBe(false);
  expect(r.calls.filter(c => c.path.endsWith('/exec') && JSON.stringify(c.body).includes('docker run -d --name svc'))).toHaveLength(0);
});

test('matrix results match their own leg and workflow only', () => {
  const result = { job: 'go', name: 'Tests/go-1', matrix: { module: 'hosts/host-agent' }, result: 'success' as const };
  expect(matchesResult(result, 'go', 'Tests', 'go (hosts/host-agent)', { module: 'hosts/host-agent' })).toBe(true);
  expect(matchesResult(result, 'go', 'Tests', 'go (hosts/pt-ka)', { module: 'hosts/pt-ka' })).toBe(false);
  expect(matchesResult(result, 'go', 'Quality', 'go (hosts/host-agent)', { module: 'hosts/host-agent' })).toBe(false);
});

test('real padded act results are parsed and matrix concurrency is fenced', () => {
  const [result] = parseResults(JSON.stringify({ jobID: 'go', job: 'Tests/go-1    ', matrix: { module: 'host-agent' }, jobResult: 'success' }));
  expect(result.name).toBe('Tests/go-1');
  expect(matchesResult(result, 'go', 'Tests', 'go (host-agent)', { module: 'host-agent' })).toBe(true);
  const wf = JSON.parse(serialWorkflow({ jobs: { go: { strategy: { 'fail-fast': false, matrix: { module: ['a', 'b'] } } } } }));
  expect(wf.jobs.go.strategy).toEqual({ 'max-parallel': 1, 'fail-fast': false, matrix: { module: ['a', 'b'] } });
});

test('each job gets fresh services on the same guest, including cleanup after failure', () => {
  const wf = JSON.parse(serialWorkflow({ jobs: { first: { services: { postgres: { image: 'postgres:16', env: { POSTGRES_DB: 'test' } } }, steps: [{ run: 'test-original' }] }, second: { steps: [{ run: 'test-next' }] } } }));
  expect(wf.jobs.first.steps[0].run).toContain('docker rm -f');
  expect(wf.jobs.first.steps[0].run).toContain("'postgres:16'");
  expect(wf.jobs.first.steps[1].run).toBe('test-original');
  expect(wf.jobs.first.steps.at(-1).if).toBe('always()');
  expect(wf.jobs.second.steps[0].run).toContain('docker rm -f');
  expect(wf.jobs.second.steps[0].run).not.toContain('docker run');
});

test('reusable workflows resolve to execution copies outside the clean checkout', () => {
  const wf = JSON.parse(serialWorkflow({ jobs: { tests: { uses: './.github/workflows/tests.yml' }, deploy: { needs: 'tests', steps: [{ run: 'deploy' }] } } }));
  expect(wf.jobs.tests.uses).toBe('./../ci/calls/tests.yml');
  expect(wf.jobs.deploy.needs).toBe('tests');
  expect(() => serialWorkflow({ jobs: { bad: { uses: './../private.yml' } } })).toThrow('Invalid reusable workflow');
});

test('an old API cannot silently run CI with periodic backups enabled', async () => {
  const r = rig({ oldApi: true }); const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(false); expect(out.error).toContain('backup_interval_min=0');
  expect(r.calls.some(c => c.path.endsWith('/exec'))).toBe(false);
  expect(r.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
});

test('a setup deadline aborts clone and still deletes the guest', async () => {
  const r = rig({ hangClone: true }); r.input.timeoutMs = 1000;
  const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(false); expect(out.error).toBe('CI deadline exceeded');
  expect(r.calls.some(c => c.path.endsWith('/exec') && c.body.cmd.join(' ').includes('git init'))).toBe(true);
  expect(r.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
});

test('the real clone shell clears all temporary Git auth configuration before checkout', async () => {
  const r = rig(); await runUnit(r.pt, r.input);
  const dir = mkdtempSync(join(tmpdir(), 'ci-clone-')); dirs.push(dir);
  const source = join(dir, 'source'); mkdirSync(source); mkdirSync(join(dir, 'ci'));
  const init = Bun.spawnSync(['bash', '-ec', 'git init -q && git -c user.name=fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m fixture && git rev-parse HEAD'], { cwd: source });
  expect(init.exitCode).toBe(0); const sha = init.stdout.toString().trim();
  writeFileSync(join(dir, 'ci/clone-header'), 'Authorization: Basic Zml4dHVyZQ==\n');
  const clone = r.calls.find(c => c.path.endsWith('/exec') && c.body.cmd.join(' ').includes('git init'))!;
  const script = clone.body.cmd.at(-1).replaceAll('/work/', dir + '/').replace('https://github.com/owner/repo.git', source).replaceAll(r.input.sha, sha);
  const result = Bun.spawnSync(['bash', '-c', script]);
  expect(result.stderr.toString()).toBe(''); expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('fixture');
});

test('a job its if left out of a passing run reports a skip, not an error', () => {
  const job = (result: string) => ({ job: 'x', name: 'Quality/x', matrix: {}, result });
  // api-coverage on a push: no result, and the rest of the run passed.
  expect(contextStatus({ ok: true }, 'api-coverage', [], 12).state).toBe('success');
  expect(contextStatus({ ok: true }, 'api-coverage', [], 12).desc).toStartWith('skipped');
  // No result because the run broke is still an error.
  expect(contextStatus({ ok: false, error: 'act exited 1' }, 'api-coverage', [], 12).state).toBe('error');
  expect(contextStatus({ ok: true, cancelled: true }, 'x', [job('success')], 1).state).toBe('error');
  expect(contextStatus({ ok: true }, 'x', [job('failure'), job('success')], 1).state).toBe('failure');
  expect(contextStatus({ ok: true }, 'x', [job('skipped')], 1).state).toBe('success');
  expect(contextStatus({ ok: false }, '*', [], 1).state).toBe('failure');
});
