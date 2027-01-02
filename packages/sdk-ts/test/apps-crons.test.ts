// Apps: the commands an app runs on a schedule.
import { expect, test } from 'bun:test';
import { Platinum, ValidationError, type AppCron, type AppCronRun } from '../src/index.js';

const run = { id: 'crr_1', status: 'succeeded', scheduled_at: '2026-12-28T03:30:00Z', started_at: '2026-12-28T03:30:03Z', finished_at: '2026-12-28T03:30:15Z', exit_code: 0, error: null, release: 4, times: 1, cleaning_up: false } satisfies AppCronRun;
const cron = { id: 'crn_1', name: 'nightly', schedule: '30 3 * * *', timezone: 'UTC', command: ['node', 'clean.js'], timeout_s: 300, enabled: true, next_run_at: null, created_at: '', updated_at: '', last_run: run } satisfies AppCron;
function client(answer: (line: string) => unknown, status = 200) {
  const calls: { line: string; body?: any }[] = [];
  const f = (async (url: any, init?: any) => {
    const line = `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`;
    calls.push({ line, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer(line)), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { crons: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }).apps.crons, calls };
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
  await crons.setForRelease('app_1', 'dpl_1', [job]);
  expect(calls.map((c) => c.line)).toEqual([`GET ${C}`, `POST ${C}`, `PATCH ${C}/crn_1`, `POST ${C}/crn_1/run`, `GET ${C}/crn_1/runs`, `GET ${C}/crn_1/runs/crr_1`, `DELETE ${C}/crn_1`, 'PUT /v1/apps/app_1/deployments/dpl_1/crons']);
  expect(calls.at(-1)!.body).toEqual({ crons: [job] });
  expect([calls[1]!.body, calls[2]!.body]).toEqual([job, { enabled: false }]);
});

test('a bad id or an empty edit never leaves, and a run is asked for once though the client retries', async () => {
  const { crons, calls } = client(() => ({ error: 'unavailable', code: 'unavailable' }), 503);
  for (const p of [crons.list('../a'), crons.run('app_1', '../x'), crons.getRun('app_1', 'crn_1', 'a/b'), crons.update('app_1', 'crn_1', {}), crons.create('app_1', new Map() as any)]) await expect(p).rejects.toBeInstanceOf(ValidationError);
  expect(calls).toHaveLength(0);
  await expect(crons.run('app_1', 'crn_1')).rejects.toMatchObject({ status: 503 });
  expect(calls).toHaveLength(1);
});
