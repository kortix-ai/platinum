// Apps: the commands an app runs on a schedule.
import { expect, test } from 'bun:test';
import { AppCronsNotTakenError, AppDeploymentNotLiveError, Platinum, ValidationError, type AppCron, type AppCronRun } from '../src/index.js';

const run = { id: 'crr_1', status: 'succeeded', scheduled_at: '2026-12-28T03:30:00Z', started_at: '2026-12-28T03:30:03Z', finished_at: '2026-12-28T03:30:15Z', exit_code: 0, error: null, release: 4, times: 1, cleaning_up: false } satisfies AppCronRun;
const cron = { id: 'crn_1', name: 'nightly', schedule: '30 3 * * *', timezone: 'UTC', command: ['node', 'clean.js'], timeout_s: 300, enabled: true, next_run_at: null, created_at: '', updated_at: '', last_run: run } satisfies AppCron;
function client(answer: (line: string) => unknown, status = 200) {
  const calls: { line: string; body?: any }[] = [];
  const f = (async (url: any, init?: any) => {
    const line = `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`;
    calls.push({ line, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer(line)), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const { apps } = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f });
  return { apps, crons: apps.crons, calls };
}
const C = '/v1/apps/app_1/crons';

test('each hits its route, and a list answers as a list', async () => {
  const { crons, calls } = client((line) => (line === `GET ${C}` ? { crons: [cron] } : line.endsWith('/runs') ? { runs: [run] } : line.includes('/run') ? { ...run, output: 'done\n' } : cron));
  expect((await crons.list('app_1'))[0]!.last_run!.exit_code).toBe(0);
  const job = { name: 'nightly', schedule: '30 3 * * *', command: ['node', 'clean.js'] };
  await crons.create('app_1', job);
  await crons.update('app_1', 'crn_1', { enabled: false });
  await crons.run('app_1', 'crn_1');
  expect(await crons.runs('app_1', 'crn_1')).toEqual([run]);
  expect((await crons.getRun('app_1', 'crn_1', 'crr_1')).output).toBe('done\n');
  await crons.delete('app_1', 'crn_1');
  expect(calls.map((c) => c.line)).toEqual([`GET ${C}`, `POST ${C}`, `PATCH ${C}/crn_1`, `POST ${C}/crn_1/run`, `GET ${C}/crn_1/runs`, `GET ${C}/crn_1/runs/crr_1`, `DELETE ${C}/crn_1`]);
  expect([calls[1]!.body, calls[2]!.body]).toEqual([job, { enabled: false }]);
});

test('a deploy brings its jobs in the request that queues it, and so do a new app and an edit', async () => {
  const { apps, calls } = client(() => ({ id: 'app_1', queued: true, deployment: { id: 'dpl_1', seq: 1, status: 'queued', crons: ['nightly'] } }));
  const crons = [{ name: 'nightly', schedule: '30 3 * * *', command: ['node', 'clean.js'] }], source = { kind: 'image', image: 'web:2' } as const;
  expect((await apps.deploy('app_1', { source, crons })).deployment.crons).toEqual(['nightly']);
  await apps.deploy('app_1', { crons });
  await apps.deploy('app_1');
  await apps.update('app_1', { source, crons });
  await apps.create({ slug: 'shop', port: 80, source, crons });
  expect(calls.map((c) => c.body)).toEqual([{ source, crons }, { crons }, {}, { source, crons }, { slug: 'shop', port: 80, source, crons }]);
});

test('jobs that the answer does not name were not taken, and a create, an edit and a deploy say so; what was made stays in the error', async () => {
  const job = { name: 'nightly', schedule: '30 3 * * *', command: ['node', 'clean.js'] }, crons = [job, { ...job, name: 'mail' }], source = { kind: 'image', image: 'web:2' } as const;
  const ask = (answer: object, wait?: { waitForLive: true }) => {
    const { apps } = client(() => ({ id: 'app_1', ...answer }));
    return [() => apps.create({ slug: 'shop', port: 80, source, crons }, wait), () => apps.update('app_1', { source, crons }, wait), () => apps.deploy('app_1', { source, crons }, wait)];
  };
  const release = { id: 'dpl_1', seq: 4, status: 'queued' }, live = { ...release, status: 'live' }, all = ['nightly', 'mail'];
  // An API that does not know them, one that took one, one whose release went live without them, and one that queued nothing.
  for (const [deployment, missing, wait] of [[release, all], [{ ...release, crons: ['nightly'] }, ['mail']], [live, all, { waitForLive: true }], [{ ...live, crons: all, crons_not_taken: all }, all, { waitForLive: true }], [undefined, all]] as const) {
    for (const call of ask({ deployment }, wait)) {
      const e = await call().then(() => null, (x) => x);
      expect(e).toBeInstanceOf(AppCronsNotTakenError);
      expect(e).toMatchObject({ code: 'crons_not_taken', missing, deployment: deployment ?? null, body: { id: 'app_1' } });
      expect(e.message).toContain(`without these cron jobs: ${missing.join(', ')}`);
    }
  }
  for (const call of ask({ deployment: { ...live, crons: all } }, { waitForLive: true })) expect((await call()).deployment!.crons).toEqual(all);
  // One that did not go live is that first.
  for (const call of ask({ deployment: { ...release, status: 'failed' } }, { waitForLive: true })) await expect(call()).rejects.toBeInstanceOf(AppDeploymentNotLiveError);
  const { apps } = client(() => ({ id: 'app_1', deployment: release }));
  expect((await apps.deploy('app_1', { crons: [] })).deployment.seq).toBe(4);
});

test('a bad id or an empty edit never leaves, and a run is asked for once though the client retries', async () => {
  const { crons, calls } = client(() => ({ error: 'unavailable', code: 'unavailable' }), 503);
  for (const p of [crons.list('../a'), crons.run('app_1', '../x'), crons.getRun('app_1', 'crn_1', 'a/b'), crons.update('app_1', 'crn_1', {}), crons.create('app_1', new Map() as any)]) await expect(p).rejects.toBeInstanceOf(ValidationError);
  expect(calls).toHaveLength(0);
  await expect(crons.run('app_1', 'crn_1')).rejects.toMatchObject({ status: 503 });
  expect(calls).toHaveLength(1);
});
