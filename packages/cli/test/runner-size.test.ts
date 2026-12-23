// pt runner resources | rightsize: what each prints of the API's measurements, and wrong values refused before any request.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const GiB = 1024 ** 3;
const hint = { kind: 'downsize', message: 'Peaked at 0.8 of 4 vCPU and 2 of 16 GB: try platinum-2vcpu-ubuntu-2404.', suggest: 'platinum-2vcpu-ubuntu-2404', vcpu: 4, ram_bytes: 16 * GiB, guest_vcpu: 4 };
const job = { id: 222, run_id: 111, name: 'unit', repo: 'acme/app', workflow: 'ci', label: 'platinum-4vcpu-ubuntu-2404', status: 'completed', conclusion: 'success', started_at: '2026-12-21T15:18:00.000Z', completed_at: '2026-12-21T15:20:12.000Z' };
const vm = { vcpu: 4, guest_vcpu: 4, ram_bytes: 16 * GiB, sample_ms: 30000, peak_cpu: 0.8, peak_mem_bytes: 2 * GiB };
const group = (name: string, monthly_usd: number | null, h: object = {}) => ({ repo: 'acme/app', workflow: 'ci', name, label: job.label, runs: 9, peak_cpu: 0.8, peak_mem_bytes: 2 * GiB, monthly_usd, hint: { ...hint, ...h } });
let seen: string[] = [];
let groups: object[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
    seen.push(url.pathname + url.search);
    if (url.pathname === '/v1/runners/jobs/222/resources') return Response.json({ job, vm, points: [{ t: 1, cpu: 0.8, mem: 2 * GiB, disk: null }, { t: 2, cpu: 0.1, mem: GiB, disk: 3 * GiB }], hint });
    // A label that is no runner machine: no VM, no samples.
    if (url.pathname === '/v1/runners/jobs/223/resources') return Response.json({ job: { ...job, label: 'other', completed_at: null }, vm: null, points: [], hint: { kind: 'unknown', message: 'Not a runner label: other', suggest: null } });
    if (url.pathname === '/v1/runners/rightsize') return Response.json({ days: 14, sample_ms: 30000, groups });
    return Response.json({ error: 'job not found', code: 'not_found' }, { status: 404 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; groups = []; });

async function pt(...args: string[]) {
  const { PLATINUM_OUTPUT: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, 'runner', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('resources prints the peaks and the advice', async () => {
  const r = await pt('resources', 'https://github.com/acme/app/actions/runs/111/job/222');
  expect(r.code).toBe(0);
  for (const s of ['ci › unit', '2m12s', '0.8 of 4 vCPU', '2.0 GiB of 16.0 GiB', '3.0 GiB', '2, one every 30s', hint.message]) expect(r.out).toContain(s);
  expect(JSON.parse((await pt('resources', '222', '-o', 'json')).out).points).toHaveLength(2);
});

test('resources refuses a URL that names another repository or run', async () => {
  for (const [url, message] of [['acme/other/actions/runs/111/job/222', 'job 222 is on record in acme/app, not in acme/other'], ['acme/app/actions/runs/110/job/222', 'in run 111, not in run 110']]) {
    const r = await pt('resources', `https://github.com/${url}`, '-o', 'json');
    expect([url, r.code, r.out, r.err.includes(message!)]).toEqual([url, 1, '', true]);
  }
});

test('rightsize says when the list may be incomplete, and -o json keeps the order of the API', async () => {
  groups = Array.from({ length: 200 }, (_, i) => group(`j${i}`, -i));
  for (const args of [['-q'], ['-o', 'json']]) expect((await pt('rightsize', ...args)).err).toContain('may be incomplete, and bigger savings may be missing');
  expect(JSON.parse((await pt('rightsize', '-o', 'json')).out).groups[0].name).toBe('j0');
  groups.pop();
  expect((await pt('rightsize')).err).toBe('');
});

test('resources of a job without samples says so', async () => {
  const r = await pt('resources', '223');
  expect([r.code, r.out.includes('Not a runner label: other'), r.out.includes('peak'), r.err.startsWith('no samples')]).toEqual([0, true, false, true]);
  expect((await pt('resources', '9')).err).toContain('(404) job not found [not_found]');
});

test('rightsize lists the largest saving first, and what has no price last', async () => {
  groups = [group('small', null, { kind: 'unknown', suggest: null }), group('bigger', 4.5, { kind: 'upsize', suggest: 'platinum-8vcpu-ubuntu-2404' }), group('saver', -12.3)];
  const r = await pt('rightsize', '--days', '7');
  expect(seen).toEqual(['/v1/runners/rightsize?days=7']);
  const rows = r.out.trim().split('\n').slice(1).map((l) => l.trim());
  expect(rows.map((l) => l.split(/\s{2,}/)[0])).toEqual(['ci › saver', 'ci › bigger', 'ci › small']);
  expect(rows[0]).toMatch(/0\.8\/4\s+2\.0 GiB\/16\.0 GiB\s+platinum-2vcpu-ubuntu-2404\s+-\$12\.30/);
  expect([rows[1]!.endsWith('+$4.50'), rows[2]!.includes('too few samples')]).toEqual([true, true]);
});

test('rightsize with nothing measured, and a wrong --days', async () => {
  expect((await pt('rightsize')).err).toContain('no job was measured in the last 14 days');
  seen = [];
  for (const d of ['0', '15', 'week', '0x7', '1e1', '7.0', ' 7']) expect(await pt('rightsize', '--days', d)).toMatchObject({ code: 1, err: '✗ --days must be 1 to 14\n' });
  for (const args of [['rightsize', '--day', '7'], ['rightsize', '7'], ['resources', '222', '223']]) expect([args, (await pt(...args)).code]).toEqual([args, 1]);
  expect(seen).toEqual([]);
});
