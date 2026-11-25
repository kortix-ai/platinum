// The ESLint result cache (src/eslint.ts, /eslint/v1): who reads and writes
// which ref, the routes as runner VMs see them, and the budgets.
import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { StaticBindings, hs256Verifier, type VmBinding } from '../src/auth.ts';
import { LintCache, decideLintWrite, lintReadRefs } from '../src/eslint.ts';
import { createRunnerCache } from '../src/server.ts';
import { binding, ORG, OTHER_ORG, REPO, tmp } from './helpers.ts';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const B = (o: Partial<VmBinding>): VmBinding => binding({
  enriched: true, event: 'push', headRepoId: REPO, ref: 'refs/heads/main', defaultBranch: 'main', eslintCache: 'safe', ...o,
});
const T = (repoId: number, orgId = ORG) => ({ orgId, repoId });

describe('read and write rules', () => {
  test('reads: own ref first, then the default branch; a privileged event reads only the default branch', () => {
    expect(lintReadRefs(B({ event: 'pull_request', ref: 'refs/pull/5/merge', headRepoId: 200 }))).toEqual(['refs/pull/5/merge', 'refs/heads/main']);
    expect(lintReadRefs(B({ ref: 'refs/heads/feat' }))).toEqual(['refs/heads/feat', 'refs/heads/main']);
    expect(lintReadRefs(B({}))).toEqual(['refs/heads/main']);
    for (const event of ['pull_request_target', 'workflow_run', 'issue_comment']) {
      expect(lintReadRefs(B({ event, ref: 'refs/pull/5/merge' }))).toEqual(['refs/heads/main']);
    }
    expect(lintReadRefs(B({ enriched: false }))).toEqual([]);
  });

  test('writes: own ref only, trusted events only, never privileged events, forks or unenriched VMs', () => {
    expect(decideLintWrite(B({}))).toEqual({ allow: true, ref: 'refs/heads/main' });
    // The control plane does not record the head repository: unknown is the base repository's own refs.
    expect(decideLintWrite(B({ headRepoId: null }))).toEqual({ allow: true, ref: 'refs/heads/main' });
    expect(decideLintWrite(B({ event: 'workflow_dispatch', ref: 'refs/heads/feat' }))).toEqual({ allow: true, ref: 'refs/heads/feat' });
    expect(decideLintWrite(B({ event: 'pull_request', ref: 'refs/pull/5/merge' }))).toEqual({ allow: true, ref: 'refs/pull/5/merge' });
    // A pull request from a fork writes only its own PR ref, which no branch reads.
    expect(decideLintWrite(B({ event: 'pull_request', ref: 'refs/pull/5/merge', headRepoId: 200 }))).toEqual({ allow: true, ref: 'refs/pull/5/merge' });
    for (const event of ['pull_request_target', 'workflow_run', 'issue_comment']) {
      expect(decideLintWrite(B({ event })).allow).toBe(false);
      expect(decideLintWrite(B({ event, ref: 'refs/pull/5/merge' })).allow).toBe(false);
    }
    expect(decideLintWrite(B({ headRepoId: 200 })).allow).toBe(false);          // known, and not the repository
    expect(decideLintWrite(B({ event: 'pull_request', ref: 'refs/heads/main' })).allow).toBe(false);
    expect(decideLintWrite(B({ event: 'push', ref: 'refs/pull/5/merge' })).allow).toBe(false);
    expect(decideLintWrite(B({ ref: null })).allow).toBe(false);
    expect(decideLintWrite(B({ ref: 'refs/tags/v1' })).allow).toBe(false);
    expect(decideLintWrite(B({ enriched: false }))).toEqual({ allow: false, why: 'binding pending', pending: true });
  });
});

async function start(bindings: Record<string, VmBinding>, o: { maxBytes?: number } = {}) {
  const dir = tmp('rc-eslint-');
  const eslint = new LintCache({ dir: join(dir, 'eslint'), maxBytes: o.maxBytes });
  const rc = createRunnerCache({
    store: { dir: join(dir, 'store') }, urlKey: 'k', verifier: hs256Verifier('s'), resultsUpstream: '',
    bindings: new StaticBindings(bindings), eslint, bindingWaitMs: 100,
    clientAddress: (req) => req.headers.get('x-test-vm'),
  });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch });
  cleanups.push(() => { server.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.port}`;
  const call = (vm: string | null, method: string, key: string, body?: string) =>
    fetch(`${url}/eslint/v1/${key}`, { method, headers: vm ? { 'x-test-vm': vm } : {}, ...(body !== undefined ? { body } : {}) });
  return { url, eslint, dir, call };
}

const KEY = 'a'.repeat(40);

describe('/eslint/v1', () => {
  test('a push to main saves; a pull request reads it; its own save stays in its PR ref; tenants never mix', async () => {
    const rc = await start({
      '10.42.0.1': B({}),
      '10.42.0.2': B({ event: 'pull_request', ref: 'refs/pull/5/merge' }),
      '10.42.0.3': B({ jobId: 2 }),
      '10.42.0.4': B({ repoId: 999, headRepoId: 999 }),
      '10.42.0.5': B({ orgId: OTHER_ORG }),
    });
    const [main, pr, main2, other, otherOrg] = ['10.42.0.1', '10.42.0.2', '10.42.0.3', '10.42.0.4', '10.42.0.5'];
    expect((await rc.call(pr, 'GET', KEY)).status).toBe(404);
    expect((await rc.call(main, 'PUT', KEY, '{"from":"main"}')).status).toBe(204);
    const r = await rc.call(pr, 'GET', KEY);
    expect([r.status, r.headers.get('x-runner-cache-ref'), await r.text()]).toEqual([200, 'refs/heads/main', '{"from":"main"}']);
    expect((await rc.call(pr, 'PUT', KEY, '{"from":"pr"}')).status).toBe(204);
    expect(await (await rc.call(pr, 'GET', KEY)).text()).toBe('{"from":"pr"}');
    // main never sees the PR's file; another repository, or the same one under another org, sees nothing.
    expect(await (await rc.call(main2, 'GET', KEY)).text()).toBe('{"from":"main"}');
    expect((await rc.call(other, 'GET', KEY)).status).toBe(404);
    expect((await rc.call(otherOrg, 'GET', KEY)).status).toBe(404);
  });

  test('refused: privileged events, forks, unenriched and unknown VMs, repositories not opted in, oversize files, bad keys', async () => {
    const ips: Record<string, VmBinding> = {
      '10.42.1.1': B({ event: 'pull_request_target', ref: 'refs/pull/5/merge' }),
      '10.42.1.2': B({ event: 'workflow_run' }),
      '10.42.1.3': B({ event: 'issue_comment' }),
      '10.42.1.4': B({ headRepoId: 200, ref: 'refs/heads/main' }),
      '10.42.1.5': B({ enriched: false }),
      '10.42.1.6': B({ eslintCache: null }),
      '10.42.1.7': B({}),
      '10.42.1.8': B({ event: 'pull_request', ref: 'refs/pull/5/merge' }),
    };
    const rc = await start(ips, { maxBytes: 64 });
    for (const vm of ['10.42.1.1', '10.42.1.2', '10.42.1.3', '10.42.1.4', '10.42.1.5', '10.42.1.6']) {
      const r = await rc.call(vm, 'PUT', KEY, '{}');
      expect([vm, r.status]).toEqual([vm, 403]);
    }
    expect((await rc.call(null, 'GET', KEY)).status).toBe(403);
    expect((await rc.call('10.42.9.9', 'GET', KEY)).status).toBe(403);
    // A repository the control plane did not opt in reads nothing either.
    expect((await rc.call('10.42.1.7', 'PUT', KEY, '{"m":1}')).status).toBe(204);
    const nl = await rc.call('10.42.1.6', 'GET', KEY);
    expect([nl.status, await nl.text()]).toEqual([403, 'repository not opted in\n']);
    rmSync(join(rc.dir, 'eslint', ORG, String(REPO)), { recursive: true, force: true });
    expect((await rc.call('10.42.1.7', 'PUT', KEY, 'x'.repeat(65))).status).toBe(413);
    expect((await rc.call('10.42.1.7', 'PUT', 'not-a-key', '{}')).status).toBe(404);
    expect((await rc.call('10.42.1.7', 'POST', KEY, '{}')).status).toBe(405);
    // A pull_request job's file is never read by pull_request_target.
    expect((await rc.call('10.42.1.8', 'PUT', KEY, '{"pr":1}')).status).toBe(204);
    expect((await rc.call('10.42.1.1', 'GET', KEY)).status).toBe(404);
    expect(readdirSync(join(rc.dir, 'eslint', ORG, String(REPO)))).toHaveLength(1);
  });

  test('off (no eslint in the config): 404', async () => {
    const dir = tmp('rc-eslint-off-');
    const rc = createRunnerCache({ store: { dir }, urlKey: 'k', verifier: hs256Verifier('s'), bindings: new StaticBindings({ x: B({}) }), resultsUpstream: '', clientAddress: () => 'x' });
    cleanups.push(() => { rc.close(); rmSync(dir, { recursive: true, force: true }); });
    expect((await rc.fetch(new Request(`http://x/eslint/v1/${KEY}`), {} as never)).status).toBe(404);
  });
});

describe('budgets', () => {
  test('over the global budget: pull request files go before branch files, oldest first', () => {
    const dir = tmp('rc-eslint-lc-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lc = new LintCache({ dir, maxTotalBytes: 35 });
    const ten = new TextEncoder().encode('0123456789');
    const k = (c: string) => c.repeat(40);
    const saved: Array<[number, string, string]> = [[1, 'refs/heads/main', 'a'], [2, 'refs/pull/1/merge', 'b'], [3, 'refs/heads/main', 'c'], [2, 'refs/pull/2/merge', 'd']];
    for (const [repo, ref, c] of saved) lc.save(T(repo), ref, k(c), ten);
    // Age them as they were saved (files written within a millisecond can share an mtime).
    saved.forEach(([repo, ref, c], i) => {
      const t = new Date(Date.now() - (saved.length - i) * 1000);
      utimesSync(lc.lookup(T(repo), [ref], k(c))!.path, t, t);
    });
    lc.enforceBudgets();
    expect(lc.lookup(T(2), ['refs/pull/1/merge'], k('b'))).toBeNull();
    expect(lc.lookup(T(1), ['refs/heads/main'], k('a'))).not.toBeNull();
    expect(lc.lookup(T(2), ['refs/pull/2/merge'], k('d'))).not.toBeNull();
    lc.save(T(4), 'refs/heads/main', k('e'), ten);
    lc.enforceBudgets();
    expect(lc.lookup(T(2), ['refs/pull/2/merge'], k('d'))).toBeNull();
    expect([1, 3, 4].every((r, i) => lc.lookup(T(r), ['refs/heads/main'], k('ace'[i]!)) !== null)).toBe(true);
  });

  test('swept after the TTL; a tenant over its budget loses its oldest files, another tenant is untouched', () => {
    const dir = tmp('rc-eslint-lc-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lc = new LintCache({ dir, idleMs: 1000, repoBudgetBytes: 25 });
    const ten = new TextEncoder().encode('0123456789');
    lc.save(T(1), 'refs/heads/main', 'b'.repeat(40), ten);
    const old = lc.lookup(T(1), ['refs/heads/main'], 'b'.repeat(40))!.path;
    utimesSync(old, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
    lc.save(T(1, OTHER_ORG), 'refs/heads/main', 'b'.repeat(40), ten);
    lc.save(T(1), 'refs/heads/main', 'c'.repeat(40), ten);
    lc.save(T(1), 'refs/heads/main', 'd'.repeat(40), ten);
    lc.enforceBudgets();
    expect(lc.lookup(T(1), ['refs/heads/main'], 'b'.repeat(40))).toBeNull();
    expect(lc.lookup(T(1, OTHER_ORG), ['refs/heads/main'], 'b'.repeat(40))).not.toBeNull();
    expect(lc.lookup(T(1), ['refs/heads/main'], 'c'.repeat(40))).not.toBeNull();
    expect(lc.sweep(Date.now() + 2000)).toBe(3);
    expect(lc.lookup(T(1), ['refs/heads/main'], 'd'.repeat(40))).toBeNull();
  });

  test('a tenant that is not a directory name is refused', () => {
    const dir = tmp('rc-eslint-lc-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lc = new LintCache({ dir });
    expect(() => lc.save({ orgId: '../x', repoId: 1 }, 'refs/heads/main', KEY, new Uint8Array(1))).toThrow();
  });
});
