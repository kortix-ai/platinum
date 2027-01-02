// App tools for cron jobs, over the real MCP protocol against a route-table fetch.
import { expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { callTool, connectServer, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const AID = 'app_1', C = `/v1/apps/${AID}/crons`;
const RUN = { id: 'crr_1', status: 'skipped', scheduled_at: '2026-12-28T03:30:00Z', started_at: null, finished_at: '2026-12-28T03:30:00Z', exit_code: null, error: 'the run before it had not ended', release: null, times: 3, cleaning_up: false };
const CRON = { id: 'crn_1', name: 'nightly', schedule: '30 3 * * *', timezone: 'UTC', command: ['node', 'clean.js'], timeout_s: 300, enabled: true, next_run_at: '2026-12-29T03:30:00Z', created_at: '', updated_at: '', last_run: RUN };
async function connect(routes: Route[]) {
  const m = routeMock(routes);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), { permissions: [...ALL_PERMISSIONS], toolsets: ['apps'] });
  await c.client.listTools();   // from here the client checks every answer against its tool's output schema
  return { m, ...c };
}

it('makes, changes, lists, runs and deletes a job by its routes', async () => {
  const { m, client, close } = await connect([
    { method: 'GET', path: C, respond: () => ({ json: { crons: [CRON] } }) }, { method: 'POST', path: C, respond: () => ({ status: 201, json: { ...CRON, last_run: null } }) },
    { method: 'PATCH', path: `${C}/crn_1`, respond: () => ({ json: { ...CRON, enabled: false, next_run_at: null } }) }, { method: 'DELETE', path: `${C}/crn_1`, respond: () => ({ json: { id: 'crn_1', deleted: true } }) },
    { method: 'POST', path: `${C}/crn_1/run`, respond: () => ({ status: 202, json: { ...RUN, status: 'running', error: null, times: 1 } }) },
  ]);
  const job = { name: 'nightly', schedule: '30 3 * * *', command: ['node', 'clean.js'] };
  expect((await callTool(client, 'app_cron_set', { app_id: AID, ...job })).text).toContain('nightly (crn_1): 30 3 * * * UTC, next at 2026-12-29T03:30:00Z');
  expect((await callTool(client, 'app_cron_set', { app_id: AID, cron_id: 'crn_1', enabled: false })).text).toContain('turned off');
  const list = await callTool(client, 'app_crons', { app_id: AID });
  expect(list.text).toContain('skipped: the run before it had not ended (3 times in a row)');
  expect((list.structuredContent as any).crons[0]).toMatchObject({ cron_id: 'crn_1', last_run: { run_id: 'crr_1', times: 3 } });
  expect((await callTool(client, 'app_cron_run', { app_id: AID, cron_id: 'crn_1' })).text).toContain('running: crr_1');
  expect((await callTool(client, 'app_cron_delete', { app_id: AID, cron_id: 'crn_1' })).structuredContent).toEqual({ app_id: AID, cron_id: 'crn_1', deleted: true });
  expect(m.calls.map((c) => [`${c.method} ${c.path}`, c.method === 'GET' ? null : c.body])).toEqual([[`POST ${C}`, job], [`PATCH ${C}/crn_1`, { enabled: false }], [`GET ${C}`, null], [`POST ${C}/crn_1/run`, {}], [`DELETE ${C}/crn_1`, m.calls[4]!.body]]);
  await close();
});

it('a run shows the end of what it printed, without the credentials of a URL', async () => {
  const { client, close } = await connect([
    { method: 'GET', path: `${C}/crn_1/runs`, respond: () => ({ json: { runs: [RUN] } }) },
    { method: 'GET', path: `${C}/crn_1/runs/crr_1`, respond: () => ({ json: { ...RUN, status: 'failed', exit_code: 1, error: null, times: 1, output: 'to https://me:hunter2@h/x\nbye\n' } }) },
  ]);
  expect((await callTool(client, 'app_cron_runs', { app_id: AID, cron_id: 'crn_1' })).structuredContent).toMatchObject({ runs: [{ run_id: 'crr_1' }], output: null });
  const one = await callTool(client, 'app_cron_runs', { app_id: AID, cron_id: 'crn_1', run_id: 'crr_1' });
  expect(one.text).toContain('failed (exit 1)');
  expect((one.structuredContent as any).output).toBe('to https://[redacted]@h/x\nbye\n');
  await close();
});

it('what cannot be is refused: before a request, or by what the API\'s code means and never its words', async () => {
  const { m, client, close } = await connect([{ method: 'POST', path: C, respond: () => ({ status: 400, json: { error: 'API WORDS', code: 'bad_schedule' } }) }]);
  expect((await callTool(client, 'app_cron_set', { app_id: AID, name: 'x' })).text).toContain('needs name, schedule and command');
  expect((await callTool(client, 'app_cron_set', { app_id: AID, cron_id: 'crn_1' })).text).toContain('nothing to change');
  expect(m.calls).toHaveLength(0);
  const r = await callTool(client, 'app_cron_set', { app_id: AID, name: 'x', schedule: 'bad', command: ['x'] });
  expect([r.isError, r.text.includes('cannot be read: five cron fields'), r.text.includes('API WORDS')]).toEqual([true, true, false]);
  await close();
});
