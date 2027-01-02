// /v1/apps/:id/crons: what is accepted, what is shown, and who may (apps/cron.int.test.ts has the runs themselves).
// Run: bun test src/api/apps.crons.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from '../apps/testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg);
let cron: typeof import('../apps/cron');
/** Whether the command of a job goes on without end. */
let runsOn = false;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  cron = await import('../apps/cron');
  const { TUNING } = await import('../apps/worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500 });
  cron.CRON.pollMs = 40;
  cron.__setCronPlatformForTests({ startCmd: async () => 'p1', cmdEnd: async () => (runsOn ? null : { exitCode: 0, timedOut: false, output: 'done\n' }) });
});
afterAll(async () => { if (DB_READY) { cron.__setCronPlatformForTests(null); await rig.down(); } await pg.end(); });

const JOB = { name: 'nightly', schedule: '30 3 * * *', command: ['node', 'clean.js'] };
const newApp = async (extra: Record<string, unknown> = {}): Promise<string> => (await rig.call('POST', '/', { slug: rig.slug(), port: 8080, ...extra })).body.id;
const crons = (id: string) => `/${id}/crons`;

dbTest('is made, shown, changed, turned off and deleted, and each is written down', async () => {
  const id = await newApp();
  const made = await rig.call('POST', crons(id), JOB);
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ ...JOB, timezone: 'UTC', timeout_s: 300, enabled: true, last_run: null });
  const at = new Date(made.body.next_run_at);
  expect([at.getUTCHours(), at.getUTCMinutes()]).toEqual([3, 30]);
  const one = `${crons(id)}/${made.body.id}`;
  // The same time by another clock: half past three in Kolkata is ten at night in UTC.
  const moved = await rig.call('PATCH', one, { timezone: 'Asia/Kolkata' });
  expect(new Date(moved.body.next_run_at).getUTCHours()).toBe(22);
  // An edit of something else leaves alone when it is due.
  const cmd = await rig.call('PATCH', one, { command: ['node', 'other.js'], timeout_s: 60 });
  expect(cmd.body).toMatchObject({ command: ['node', 'other.js'], timeout_s: 60, next_run_at: moved.body.next_run_at });
  expect((await rig.call('PATCH', one, { enabled: false })).body).toMatchObject({ enabled: false, next_run_at: null });
  // It stays off until it is turned on.
  expect((await rig.call('PATCH', one, { schedule: '@hourly' })).body).toMatchObject({ enabled: false, next_run_at: null });
  expect((await rig.call('PATCH', one, { enabled: true })).body.next_run_at).toBeString();
  expect((await rig.call('GET', crons(id))).body.crons.map((c: any) => [c.name, c.schedule])).toEqual([['nightly', '@hourly']]);
  expect((await rig.call('DELETE', one)).body).toEqual({ id: made.body.id, deleted: true });
  for (const [m, p] of [['GET', `${one}/runs`], ['PATCH', one], ['DELETE', one], ['POST', `${one}/run`]] as const) expect((await rig.call(m, p, m === 'PATCH' ? {} : undefined)).body.code).toBe('cron_not_found');
  const { flushAudit } = await import('../audit');
  await flushAudit();
  const log = await pg`SELECT action FROM audit_events WHERE org_id = ${rig.org} AND resource_id = ${id} AND action LIKE 'app.cron.%'`;
  expect([...new Set(log.map((r: any) => r.action))].sort()).toEqual(['app.cron.create', 'app.cron.delete', 'app.cron.update']);
  await rig.call('DELETE', `/${id}`);
});

dbTest('what cannot be is refused in words', async () => {
  const id = await newApp();
  const refused = async (body: object) => { const r = await rig.call('POST', crons(id), { ...JOB, ...body }); return [r.status, r.body.code]; };
  expect(await refused({ schedule: '61 * * * *' })).toEqual([400, 'bad_schedule']);
  expect(await refused({ schedule: '0 0 30 2 *' })).toEqual([400, 'bad_schedule']);
  expect(await refused({ timezone: 'Mars/Olympus' })).toEqual([400, 'bad_schedule']);
  for (const body of [{ name: 'Nightly' }, { name: '-a' }, { name: '' }, { command: [] }, { command: 'node clean.js' }, { command: ['a\0b'] }, { timeout_s: 9 }, { timeout_s: 3601 }, { overlap: true }]) {
    expect((await refused(body))[0], JSON.stringify(body)).toBe(400);
  }
  expect((await rig.call('POST', crons(id), JOB)).status).toBe(201);
  expect(await refused({})).toEqual([409, 'name_taken']);
  for (let i = 1; i < 10; i++) expect((await refused({ name: `job-${i}` }))[0]).toBe(201);
  expect(await refused({ name: 'job-10' })).toEqual([409, 'cron_limit']);
  const [other] = (await rig.call('GET', crons(id))).body.crons;
  expect((await rig.call('PATCH', `${crons(id)}/${other.id}`, { name: 'nightly' })).body.code).toBe('name_taken');
  // Another app's job is not this one's.
  const two = await newApp();
  expect((await rig.call('PATCH', `${crons(two)}/${other.id}`, { enabled: false })).status).toBe(404);
  // Nothing is live yet, so there is nothing to run it from.
  expect(await rig.call('POST', `${crons(id)}/${other.id}/run`)).toMatchObject({ status: 409, body: { code: 'cron_not_run', error: 'the app is stopped, or has no live release' } });
  await pg`UPDATE apps SET source = '{"kind": "static"}'::jsonb WHERE id = ${two}`;
  expect((await rig.call('POST', crons(two), JOB)).body.code).toBe('app_has_no_vm');
  for (const a of [id, two]) await rig.call('DELETE', `/${a}`);
});

dbTest('is run on demand, one at a time; the list leaves out what a run printed, and the run itself has it', async () => {
  const a = await rig.create('nginx:1', 'v1');
  await rig.ended(a.d);
  const { id } = (await rig.call('POST', crons(a.id), JOB)).body, one = `${crons(a.id)}/${id}`;
  const run = await rig.call('POST', `${one}/run`);
  expect(run).toMatchObject({ status: 202, body: { status: 'running', release: 1, exit_code: null, started_at: null, times: 1 } });
  expect((await rig.call('POST', `${one}/run`)).body).toEqual({ error: 'the run before it had not ended', code: 'cron_not_run' });
  await cron.driveRuns();
  const { runs } = (await rig.call('GET', `${one}/runs`)).body;
  expect(runs.length).toBe(1);
  expect(runs[0]).toMatchObject({ id: run.body.id, status: 'succeeded', exit_code: 0 });
  expect(runs[0]).not.toHaveProperty('output');
  expect((await rig.call('GET', `${one}/runs/${run.body.id}`)).body).toEqual({ ...runs[0], output: 'done\n' });
  expect((await rig.call('GET', `${one}/runs/crr_none`)).body.code).toBe('run_not_found');
  expect((await rig.call('GET', crons(a.id))).body.crons[0].last_run).toEqual(runs[0]);
  // A stopped app says that nothing is due.
  await rig.call('POST', `/${a.id}/stop`);
  expect((await rig.call('GET', crons(a.id))).body.crons[0]).toMatchObject({ enabled: true, next_run_at: null });
  expect((await rig.call('POST', `${one}/run`)).status).toBe(409);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

dbTest('a deleted job has its run cancelled by the time the answer comes, and its VM ends', async () => {
  const a = await rig.create('nginx:1', 'v1');
  await rig.ended(a.d);
  const { id } = (await rig.call('POST', crons(a.id), JOB)).body, one = `${crons(a.id)}/${id}`;
  const row = async () => (await pg`SELECT status, error, finished_at, look_at, process, sandbox_id FROM app_cron_runs WHERE cron_id = ${id}`)[0]!;
  runsOn = true;
  cron.CRON.closeMs = 0;
  try {
    await rig.call('POST', `${one}/run`);
    // Until its command runs; then nobody has it in hand.
    await rig.until('the command to run', async () => { await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id}`; await cron.driveRuns(); return (await row()).process; });
    expect((await rig.call('DELETE', one)).body).toEqual({ id, deleted: true });
    const run = await row();
    expect(run).toMatchObject({ status: 'cancelled', error: 'the job was deleted' });
    expect(run.finished_at).not.toBeNull(); expect(run.look_at).not.toBeNull();
    cron.CRON.closeMs = 30_000;
    await pg`UPDATE app_cron_runs SET look_at = now() WHERE cron_id = ${id}`;
    await cron.driveRuns();
    expect((await row()).look_at).toBeNull();
    expect((await pg`SELECT state FROM sandboxes WHERE id = ${run.sandbox_id}`)[0]!.state).toBe('deleted');
  } finally { runsOn = false; cron.CRON.closeMs = 30_000; }
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

dbTest('a job that may not run any more can still be turned off, and nothing else of it can be changed', async () => {
  const id = await newApp(), made = (await rig.call('POST', crons(id), JOB)).body, one = `${crons(id)}/${made.id}`;
  // The volume that the app mounts is gone since, or was taken from this caller.
  await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: 'vol_none' } })} WHERE id = ${id}`;
  for (const edit of [{ command: ['env'] }, { enabled: true }, { enabled: false, command: ['env'] }]) expect((await rig.call('PATCH', one, edit)).status, JSON.stringify(edit)).toBeGreaterThanOrEqual(400);
  expect((await rig.call('GET', crons(id))).body.crons[0]).toMatchObject({ command: JOB.command, enabled: true });
  expect(await rig.call('PATCH', one, { enabled: false })).toMatchObject({ status: 200, body: { enabled: false, next_run_at: null } });
  await rig.call('DELETE', `/${id}`);
});

dbTest('a key that may not mount the app\'s volumes cannot have a command read them; a preview has no jobs', async () => {
  const { appCrons } = await import('../apps/schema');
  expect(appCrons).toBeDefined();
  const id = await newApp(), of = await newApp();
  await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: 'vol_none' } })} WHERE id = ${id}`;
  const { appsRoute } = await import('./apps'), { loopback } = await import('../apps/loopback');
  const r = await loopback(appsRoute, { orgId: rig.org, role: 'org', apiKeyId: null, orgRole: 'owner', scopes: ['apps:write'] } as any, 'POST', crons(id), { body: JOB });
  expect([r.status, r.body.code, r.body.required]).toEqual([403, 'insufficient_scope', 'volumes:write']);
  await pg`UPDATE apps SET volumes = '{}'::jsonb, preview_of = ${of}, preview_repository = 1, preview_number = 1 WHERE id = ${id}`;
  expect((await rig.call('POST', crons(id), JOB)).body.code).toBe('app_is_preview');
  await pg`UPDATE apps SET preview_of = NULL, preview_repository = NULL, preview_number = NULL WHERE id = ${id}`;
  for (const a of [id, of]) await rig.call('DELETE', `/${a}`);
});

dbTest('a volume taken from the app is still mounted by its live release, and so still asks for its scope', async () => {
  const a = await rig.create('nginx:1', 'v1');
  expect((await rig.ended(a.d)).status).toBe('live');
  const one = `${crons(a.id)}/${(await rig.call('POST', crons(a.id), JOB)).body.id}`;
  await pg`UPDATE app_deployments SET config = jsonb_set(config, '{volumes}', ${pg.json({ '/data': { volume: 'vol_none' } })}) WHERE id = ${a.d}`;
  const { appsRoute } = await import('./apps'), { loopback } = await import('../apps/loopback');
  const auth = { orgId: rig.org, role: 'org', apiKeyId: null, orgRole: 'owner', scopes: ['apps:write'] } as any;
  for (const [m, p, body] of [['POST', crons(a.id), { ...JOB, name: 'other' }], ['PATCH', one, { command: ['cat', '/data/x'] }], ['POST', `${one}/run`]] as const) {
    const r = await loopback(appsRoute, auth, m, p, { body });
    expect([m, r.status, r.body.code, r.body.required]).toEqual([m, 403, 'insufficient_scope', 'volumes:write']);
  }
  // The release that is run is asked of, whichever was live as the request came.
  const [row] = await pg`SELECT id, app_id AS "appId", org_id AS "orgId" FROM app_crons WHERE app_id = ${a.id}`;
  await expect(cron.runNow(row as any, auth)).rejects.toThrow('mounting volumes needs the volumes:write scope');
  await rig.call('DELETE', `/${a.id}`);
  await rig.settled(a.id, 30_000);
});

dbTest('an edit goes by the job as it is when it is written, not as it was when it was asked for', async () => {
  const id = await newApp(), made = (await rig.call('POST', crons(id), JOB)).body, one = `${crons(id)}/${made.id}`;
  const waiting = () => rig.until('the edit to wait', async () => (await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%app_crons%'`).length);
  // Turned off by another, while this one changes the schedule.
  let edit!: Promise<any>;
  await pg.begin(async (tx) => {
    await tx`UPDATE app_crons SET next_run_at = NULL WHERE id = ${made.id}`;
    edit = rig.call('PATCH', one, { schedule: '@hourly' });
    await waiting();
  });
  expect((await edit).body).toMatchObject({ schedule: '@hourly', enabled: false, next_run_at: null });
  // Another changes the time zone: half past three there, and not in UTC.
  await rig.call('PATCH', one, { enabled: true });
  await pg.begin(async (tx) => {
    await tx`UPDATE app_crons SET timezone = 'Asia/Kolkata' WHERE id = ${made.id}`;
    edit = rig.call('PATCH', one, { schedule: '30 3 * * *' });
    await waiting();
  });
  expect(new Date((await edit).body.next_run_at).getUTCHours()).toBe(22);
  // The same schedule once more, as a deploy sends it, does not put off what is due now.
  const [{ at }] = await pg`UPDATE app_crons SET next_run_at = date_trunc('second', now()) WHERE id = ${made.id} RETURNING next_run_at AS at` as any;
  expect((await rig.call('PATCH', one, { schedule: '30 3 * * *', timezone: 'Asia/Kolkata', enabled: true })).body.next_run_at).toBe(at.toISOString());
  await rig.call('DELETE', `/${id}`);
});

dbTest('a deleted job whose VM has not ended still takes a place', async () => {
  const id = await newApp();
  for (let i = 0; i < 9; i++) expect((await rig.call('POST', crons(id), { ...JOB, name: `job-${i}` })).status).toBe(201);
  await pg`INSERT INTO app_cron_runs (id, cron_id, app_id, org_id, status, scheduled_at, timeout_s, look_at, finished_at) VALUES (${'crr_left' + id}, ${'crn_left' + id}, ${id}, ${rig.org}, 'cancelled', now(), 300, now() + interval '1 hour', now())`;
  expect((await rig.call('POST', crons(id), JOB)).body.code).toBe('cron_limit');
  await pg`UPDATE app_cron_runs SET look_at = NULL WHERE id = ${'crr_left' + id}`;
  expect((await rig.call('POST', crons(id), JOB)).status).toBe(201);
  await rig.call('DELETE', `/${id}`);
});

dbTest('the jobs a deploy brings go live with its release: not before, not if it fails, and not again with a rollback', async () => {
  const a = await rig.create('nginx:1', 'v1');
  await rig.ended(a.d);
  const old = (await rig.call('POST', crons(a.id), { ...JOB, command: ['old'], timezone: 'Asia/Kolkata' })).body;
  const jobs = async () => (await rig.call('GET', crons(a.id))).body.crons.map((c: any) => [c.name, c.command[0], c.timezone]).sort();
  const bring = (d: string, list: object[]) => rig.call('PUT', `/${a.id}/deployments/${d}/crons`, { crons: list });
  const NEW = { ...JOB, command: ['new'] }, MORE = { name: 'mail', schedule: '@hourly', command: ['mail'] };
  const was = [['nightly', 'old', 'Asia/Kolkata']], is = [['mail', 'mail', 'UTC'], ['nightly', 'new', 'Asia/Kolkata']];
  // On its way: what runs until then is the old command, from the old release.
  rig.holdBoots = true;
  const two = await rig.deploy(a.id, 'nginx:2');
  expect((await bring(two, [NEW, MORE])).body).toEqual({ release: 2, live: false });
  expect(await jobs()).toEqual(was);
  rig.holdBoots = false;
  expect((await rig.ended(two)).status).toBe('live');
  expect(await jobs()).toEqual(is);
  expect((await rig.release(two)).config).not.toHaveProperty('crons');
  // One that fails changes no job. An edit of a variable ships the same code, and with it the jobs.
  rig.builds.set('docker.io/library/nginx:3', { fail: 'no such image' });
  const three = await rig.deploy(a.id, 'nginx:3');
  expect((await bring(three, [{ ...NEW, command: ['three'] }])).status).toBe(200);
  expect((await rig.ended(three)).status).toBe('failed');
  expect(await jobs()).toEqual(is);
  expect((await bring(three, [NEW])).body.code).toBe('release_over');
  rig.builds.delete('docker.io/library/nginx:3');
  const edit = await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v3' } } });
  expect((await rig.ended(edit.body.deployment.id)).status).toBe('live');
  expect((await jobs())[1]).toEqual(['nightly', 'three', 'Asia/Kolkata']);
  // Changed by hand since: neither another deploy without any, nor a rollback, undoes it.
  await rig.call('PATCH', `${crons(a.id)}/${old.id}`, { command: ['by hand'] });
  const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 2 });
  expect((await rig.ended(back.body.deployment.id)).status).toBe('live');
  expect((await jobs())[1]).toEqual(['nightly', 'by hand', 'Asia/Kolkata']);
  // Live already: at once. And what no job can be is refused before anything is set.
  expect((await bring(back.body.deployment.id, [NEW])).body.live).toBe(true);
  expect(await jobs()).toEqual(is);
  expect((await bring(back.body.deployment.id, [{ ...NEW, command: ['x'] }, { ...MORE, schedule: '61 * * * *' }])).body.code).toBe('bad_schedule');
  expect((await bring(back.body.deployment.id, [NEW, NEW])).body.code).toBe('name_taken');
  expect((await bring(back.body.deployment.id, Array.from({ length: 9 }, (_, i) => ({ ...MORE, name: `j${i}` })))).body.code).toBe('cron_limit');
  expect((await bring('dpl_none', [NEW])).status).toBe(404);
  expect(await jobs()).toEqual(is);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000);
});

dbTest('a job cannot be due more often than is allowed, however it is made or changed', async () => {
  const id = await newApp(), one = `${crons(id)}/${(await rig.call('POST', crons(id), { ...JOB, schedule: '* * * * *' })).body.id}`;
  cron.CRON.leastEveryMs = 5 * 60_000;
  try {
    for (const schedule of ['* * * * *', '*/4 * * * *', '0,3 * * * *', '0,59 0,23 * * *']) {
      expect((await rig.call('POST', crons(id), { ...JOB, name: 'often', schedule })).body.code, schedule).toBe('bad_schedule');
      expect((await rig.call('PATCH', one, { schedule })).body.code ?? 'same', schedule).toBe(schedule === '* * * * *' ? 'same' : 'bad_schedule');
    }
    // One from before stays as it is, and can be edited.
    expect(await rig.call('PATCH', one, { command: ['other'] })).toMatchObject({ status: 200, body: { schedule: '* * * * *', enabled: true } });
    expect((await rig.call('PATCH', one, { schedule: '*/5 * * * *' })).status).toBe(200);
  } finally { cron.CRON.leastEveryMs = 60_000; }
  await rig.call('DELETE', `/${id}`);
});
