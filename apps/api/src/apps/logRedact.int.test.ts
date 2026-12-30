// Credentials taken out of what a release printed and of why it ended before
// either is stored, over the real routes, worker and a real Postgres (apps/testRig.ts says what stands in
// for a host). Run: bun test src/apps/logRedact.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, mock, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
// The guest's log tail is the one input faked here: no VM runs. null = the real call.
let guestLog: string | null = null;
const realInvm = await import('../invmAgent');
const { execInvm } = realInvm; // taken now: the module object shows the mock once there is one
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: (...a: Parameters<typeof execInvm>) =>
    guestLog === null ? execInvm(...a) : Promise.resolve({ stdout: guestLog, stderr: '', exit_code: 0 } as any),
}));

const pg = intPg(4);
const rig = new Rig(pg);

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(async () => {
  rig.builds.clear(); rig.answers.clear(); guestLog = null;
  (await import('./worker')).__setAppsPlatformForTests(null);
});
afterAll(async () => {
  if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await rig.down(); }
  await pg.end();
});

const done = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };
/** Deploy an app whose build shows these windows, one a look, and then fails with `end`. */
async function followed(looks: string[], extra: Record<string, unknown> = {}, end = `${looks.at(-1)}\n[build failed] exit 1`): Promise<{ id: string; d: any; log: string }> {
  const { __setAppsPlatformForTests } = await import('./worker');
  let n = 0;
  const { id } = (await rig.call('POST', '/', { slug: rig.slug(), port: 80, ...extra })).body;
  __setAppsPlatformForTests({ buildState: async () => n < looks.length ? { state: 'building', logs: looks[n++]! } : { state: 'failed', logs: end } });
  const d = await rig.ended((await rig.call('POST', `/${id}/deploy`, { source: { kind: 'image', image: 'split:1' } })).body.deployment.id);
  __setAppsPlatformForTests(null);
  expect(n).toBe(looks.length);
  const [kept] = await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${d.id}`;
  return { id, d, log: kept!.build_log };
}

const connection = async (pat: string) => {
  const { encryptJson } = await import('../secrets');
  const id = `gc_${rig.org}`, token = pg.json(encryptJson({ pat }) as any);
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, token_enc) VALUES (${id}, ${rig.org}, 'github', 'pat', ${token}) ON CONFLICT (id) DO UPDATE SET token_enc = excluded.token_enc`;
  // A commit named as the ref needs no answer from the git server, and an address that names no repository none from GitHub's API.
  return { kind: 'git', repo: 'https://github.com/acme', ref: 'a'.repeat(40), connection_id: id };
};
const command = async (templateId: string) => (await pg`SELECT payload, finished_at FROM host_commands WHERE op LIKE 'template.build_from%' AND payload->>'templateId' = ${templateId}`)[0]!;
const kept = async (id: string) => (await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${id}`)[0]?.build_log as string | undefined;

describe('secrets in what a release printed', () => {
  dbTest('a failed build\'s kept log, its failure line, and every route that shows them', async () => {
    rig.builds.set('docker.io/library/bad:1', {
      log: 'using npm-s3cret-token-1\nclone https://bob:hunter22@git.test/x.git\nshort abc plain plain-visible-1\n',
      fail: 'npm ERR! 401 for npm-s3cret-token-1',
    });
    const a = await rig.create('bad:1', 'b', { build_env: { NPM_TOKEN: { value: 'npm-s3cret-token-1', secret: true }, S: { value: 'abc', secret: true }, P: { value: 'plain-visible-1' } } });
    const d = await rig.ended(a.d);
    expect(d.status).toBe('failed');
    expect(d.error).toMatchObject({ code: 'build_failed', message: 'npm ERR! 401 for [REDACTED]' });
    expect(d.error_message).toBe('npm ERR! 401 for [REDACTED]');
    const check = (text: string) => {
      expect(text).not.toContain('npm-s3cret-token-1');
      expect(text).not.toContain('hunter22');
      expect(text).toContain('using [REDACTED]\nclone https://[REDACTED]@git.test/x.git\nshort [REDACTED] plain plain-visible-1');
    };
    const [kept] = await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${a.d}`;
    check(kept!.build_log);
    check((await rig.call('GET', `/${a.id}/deployments/${a.d}/logs`)).body.text);
    check((await rig.call('GET', `/${a.id}/deployments/${a.d}`)).body.build_logs);
    await done(a.id);
  });

  dbTest('one a build prints across two looks at it is never kept, and neither is a part of it', async () => {
    const { id, log } = await followed([
      'STEP 1\nusing npm-s3cr', 'STEP 1\nusing npm-s3cret-token-1 now\nclone https://bob:hunt',
      'STEP 1\nusing npm-s3cret-token-1 now\nclone https://bob:hunter22@git.test/x.git\nSTEP 2\n',
    ], { build_env: { NPM_TOKEN: { value: 'npm-s3cret-token-1', secret: true } } });
    expect(log).toBe('STEP 1\nusing [REDACTED] now\nclone https://[REDACTED]@git.test/x.git\nSTEP 2\n\n[build failed] exit 1');
    await done(id);
  });

  dbTest('a wait that ends in a failure answers with the redacted reason', async () => {
    rig.builds.set('docker.io/library/bad:2', { fail: 'denied for npm-s3cret-token-1' });
    const r = await rig.call('POST', '/?wait_for_state=live', { slug: rig.slug(), port: 80, source: { kind: 'image', image: 'bad:2' }, build_env: { T: { value: 'npm-s3cret-token-1', secret: true } } });
    expect([r.status, r.body.deployment.error]).toEqual([502, 'denied for [REDACTED]']);
    await done(r.body.id);
  });

  dbTest('the token the live release was made with, after the app was given another', async () => {
    const { encrypt } = await import('../secrets');
    const a = await rig.create('web:4', 'one');
    expect((await rig.ended(a.d)).status).toBe('live');
    const git = (token: string) => pg.json({ kind: 'git', repo: 'https://github.com/a/b', token_enc: encrypt(token) } as any);
    await pg`UPDATE app_deployments SET source = ${git('ghp-old-token')} WHERE id = ${a.d}`;
    await pg`UPDATE apps SET source = ${git('ghp-new-token')} WHERE id = ${a.id}`;
    guestLog = 'old ghp-old-token new ghp-new-token\n';
    expect((await rig.call('GET', `/${a.id}/logs`)).body.logs).toBe('old [REDACTED] new [REDACTED]\n');
    await done(a.id);
  });

  dbTest('the app\'s own log, kept when its health check failed and read live from its VM', async () => {
    const { __setAppsPlatformForTests } = await import('./worker');
    __setAppsPlatformForTests({ appLog: async () => 'DATABASE_URL=postgres://app:pg-pass-999@db/x\nkey rt-s3cret-42\n' });
    const a = await rig.create('web:2', 'good', { runtime_env: { RELEASE: { value: 'good' }, API_KEY: { value: 'rt-s3cret-42', secret: true } } });
    expect((await rig.ended(a.d)).status).toBe('live');
    rig.answers.set('bad', { status: 500 });
    const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'bad' } } })).body.deployment.id;
    expect((await rig.ended(d)).error).toMatchObject({ code: 'health_failed' });
    const [kept] = await pg`SELECT app_log FROM app_deployment_logs WHERE deployment_id = ${d}`;
    expect(kept!.app_log).toBe('DATABASE_URL=postgres://[REDACTED]@db/x\nkey [REDACTED]\n');
    expect((await rig.call('GET', `/${a.id}/deployments/${d}/logs`)).body.text).toContain('---- app log ----\nDATABASE_URL=postgres://[REDACTED]@db/x\nkey [REDACTED]');

    await rig.settled(a.id);
    guestLog = 'listening; API_KEY=rt-s3cret-42 via https://u:pw-777@x.test/ (abc)\n';
    const live = await rig.call('GET', `/${a.id}/logs`);
    expect([live.status, live.body.logs]).toEqual([200, 'listening; API_KEY=[REDACTED] via https://[REDACTED]@x.test/ (abc)\n']);
    await done(a.id);
  });

  dbTest('what Postgres refuses, in an app\'s last words: its release still ends, and the health of its VM is still written down', async () => {
    const { __setMonitorPlatformForTests, monitorPass } = await import('./monitor');
    const env = { K: { value: 'rt-s3cret-42', secret: true } };
    rig.answers.set('mute', { down: true });
    // A NUL, one inside a secret, and an emoji that the cut at 500 characters halves: the hint is jsonb, which takes neither.
    guestLog = `[platinum] The program quit:\0 rt-s3\0cret-42 ${'x'.repeat(500 - 'The program quit:\0 rt-s3\0cret-42 '.length - 1)}😀 and more\n`;
    const a = await rig.create('web:7', 'mute', { runtime_env: { RELEASE: { value: 'mute' }, ...env } }), d = await rig.ended(a.d);
    expect(d).toMatchObject({ status: 'failed', error: { code: 'health_failed' } });
    expect(d.error.hint).toMatch(/^The program quit: \[REDACTED\] x+\uFFFD Nothing answered/);
    await done(a.id);

    const b = await rig.create('web:8', 'one', { runtime_env: { RELEASE: { value: 'one' }, ...env } });
    expect((await rig.ended(b.d)).status).toBe('live');
    __setMonitorPlatformForTests({ probe: async () => ({ kind: 'no_answer', detail: 'hung\0 on rt-s3\0cret-42' }) as any, vmAnswers: async () => true });
    try { await monitorPass(); } finally { __setMonitorPlatformForTests(null); }
    expect((await pg`SELECT detail FROM app_runtime WHERE app_id = ${b.id}`)[0]!.detail).toBe('hung on [REDACTED]');
    await done(b.id);
  });

  dbTest('a health path that carries one, in the message and in the hint', async () => {
    rig.answers.set('*', { status: 404 });
    const a = await rig.create('web:5', 'one', { health_path: '/check?token=hint-canary-71', runtime_env: { RELEASE: { value: 'one' }, K: { value: 'rt-s3cret-42', secret: true } } });
    const d = await rig.ended(a.d);
    expect(d.error.code).toBe('health_failed');
    expect(d.error.message).toContain('/check?token=[REDACTED]');
    expect(d.error.hint).toContain('nothing at /check?token=[REDACTED]');
    expect(JSON.stringify([d.error, d.error_message, (await rig.call('GET', `/${a.id}/deployments/${a.d}`)).body.error])).not.toContain('hint-canary-71');
    await done(a.id);
  });

  dbTest('the token of a saved connection is known from the running build, whatever the connection holds by then', async () => {
    const source = await connection('pat-given-to-the-build');
    rig.builds.set(source.repo, { ms: 600, log: 'header pat-given-to-the-build end\n', fail: 'denied for pat-given-to-the-build' });
    const a = await rig.create('unused', 'one', { source });
    await rig.until('the first look', () => kept(a.d));
    await connection('pat-saved-meanwhile');
    const d = await rig.ended(a.d);
    expect(rig.built.get(d.template_id).token).toBe('pat-given-to-the-build');
    expect([d.status, d.error.message]).toEqual(['failed', 'denied for [REDACTED]']);
    expect(await kept(d.id)).toBe('header [REDACTED] end\n\n\n[build failed] denied for [REDACTED]');
    // Nothing keeps it: not the release, not the app, and no longer the build's command.
    expect(d.source).toEqual(source);
    expect((await command(d.template_id)).payload).not.toHaveProperty('token');
    await done(a.id);
  });

  dbTest('a build whose token cannot be told shows one line instead of its output', async () => {
    const source = await connection('pat-nobody-can-name');
    rig.builds.set(source.repo, { ms: 900, log: 'header pat-nobody-can-name end\n', fail: 'denied for pat-nobody-can-name' });
    const { __setAppsPlatformForTests } = await import('./worker');
    __setAppsPlatformForTests({ buildTokens: async () => null });
    const a = await rig.create('unused', 'one', { source });
    const d = await rig.ended(a.d);
    const notice = '[the output is not shown: a credential that may be in it could not be read]';
    expect(await kept(d.id)).toBe(`${notice}\n`);
    expect(d.error.message).toBe(`the build failed ${notice}`);
    expect(JSON.stringify((await rig.call('GET', `/${a.id}/deployments/${d.id}`)).body)).not.toContain('pat-nobody');
    __setAppsPlatformForTests(null);
    await done(a.id);
  });

  dbTest('a cancelled build keeps the last of its output, and its command loses the token', async () => {
    const source = await connection('pat-of-a-cancelled-build');
    rig.builds.set(source.repo, { ms: 60_000, log: 'phase one\npartial pat-of-a-cancelled-build' });
    const a = await rig.create('unused', 'one', { source });
    await rig.until('the first look', async () => (await kept(a.d)) === 'phase one\npartial ');
    expect((await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`)).status).toBe(202);
    const page = await rig.until('the end of the log', async () => { const { body } = await rig.call('GET', `/${a.id}/deployments/${a.d}/logs`); return body.done && body; });
    expect(page.text).toStartWith('phase one\npartial [REDACTED]\n[cancel] ');
    const d = await rig.release(a.d);
    expect(d.status).toBe('cancelled');
    const cmd = await command(d.template_id);
    expect(cmd.finished_at).not.toBeNull();
    expect(cmd.payload).not.toHaveProperty('token');
    await rig.settled(a.id);
    // Cleaning up again adds nothing: from here on nobody can tell the token, so nobody guesses.
    expect(await (await import('./platform')).platform.buildTokens(d.template_id)).toBeNull();
    await pg`UPDATE app_deployments SET run_at = now(), template_deleted_at = NULL WHERE id = ${a.d}`;
    (await import('./worker')).kickApps();
    await rig.settled(a.id);
    expect(await kept(a.d)).toBe(page.text);
    await done(a.id);
  });
});

describe('a build that is stopped', () => {
  const page = async (id: string, d: string) => (await rig.call('GET', `/${id}/deployments/${d}/logs`)).body;
  const closed = (id: string, d: string) => rig.until('the end of the log', async () => { const p = await page(id, d); return p.done && p; });
  const scrubbed = async (templateId: string) => {
    const { payload, finished_at } = await command(templateId);
    expect(finished_at).not.toBeNull();
    expect(payload).not.toHaveProperty('token');
    expect(payload).not.toHaveProperty('buildEnv');
  };
  const HALF = { log: 'phase one\nkey=alpha-diagnostics-', ms: 60_000 }, WHOLE = { value: 'alpha-diagnostics-777', secret: true };

  dbTest('inside a secret, by a cancel, by the time limit or by its own failure, shows no part of it', async () => {
    const { TUNING } = await import('./worker');
    rig.builds.set('docker.io/library/half:1', HALF);
    const a = await rig.create('half:1', 'one', { build_env: { K: WHOLE } });
    await rig.until('the first look', async () => (await kept(a.d)) === 'phase one\n');
    await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
    expect((await closed(a.id, a.d)).text).toStartWith('phase one\nkey=[REDACTED]\n[cancel] ');
    await done(a.id);

    const buildMaxMs = TUNING.buildMaxMs;
    TUNING.buildMaxMs = 400;
    const b = await rig.create('half:1', 'one', { build_env: { K: WHOLE } });
    const late = await rig.ended(b.d);
    TUNING.buildMaxMs = buildMaxMs;
    expect(late.error.message).toContain('did not finish');
    expect(await kept(b.d)).toStartWith('phase one\nkey=[REDACTED]\n[cancel] ');
    await done(b.id);

    rig.builds.set('docker.io/library/half:1', { log: HALF.log, fail: 'killed at alpha-diagnostics-777' });
    const c = await rig.create('half:1', 'one', { build_env: { K: WHOLE } });
    expect((await rig.ended(c.d)).error.message).toBe('killed at [REDACTED]');
    expect(await kept(c.d)).toBe('phase one\nkey=[REDACTED]\n\n[build failed] killed at [REDACTED]');
    await done(c.id);
  });

  dbTest('with a secret nobody can read any more still loses its token, and its log says why it ends', async () => {
    const source = await connection('pat-of-a-stuck-build');
    rig.builds.set(source.repo, { log: 'phase one\nphase two\n', ms: 60_000 });
    const a = await rig.create('unused', 'one', { source, build_env: { K: WHOLE } });
    await rig.until('the first look', () => kept(a.d));
    await pg`UPDATE app_deployments SET env_snapshot = ${pg.json({ X: { secret: { n: 'AAAA', c: 'BBBB' } } })} WHERE id = ${a.d}`;
    await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
    const notice = '[the output is not shown: a credential that may be in it could not be read]\n';
    expect((await closed(a.id, a.d)).text).toBe(`phase one\nphase two\n${notice}`);
    await scrubbed((await rig.release(a.d)).template_id);
    // Again, as after a control plane that ended half way: nothing is added.
    await rig.settled(a.id);
    await pg`UPDATE app_deployments SET run_at = now(), template_deleted_at = NULL, vm_retired_at = NULL WHERE id = ${a.d}`;
    (await import('./worker')).kickApps();
    await rig.settled(a.id);
    expect(await kept(a.d)).toBe(`phase one\nphase two\n${notice}`);
    await done(a.id);
  });

  dbTest('is closed by the build that is there, also when the release was cancelled without its id', async () => {
    const { cancelDeploy } = await import('./deploys');
    const source = await connection('pat-of-a-raced-build');
    rig.builds.set(source.repo, { log: 'phase one\nlast pat-of-a-raced-build', ms: 60_000 });
    const a = await rig.create('unused', 'one', { source });
    await rig.until('the first look', () => kept(a.d));
    const { template_id } = await rig.release(a.d);
    // As a worker cut off between starting the build and writing its id down. The
    // cancel waits for this row, so no other worker finds the build in between.
    let cancelled!: Promise<boolean>;
    await pg.begin(async (tx) => {
      await tx`UPDATE app_deployments SET template_id = NULL WHERE id = ${a.d}`;
      cancelled = cancelDeploy({ id: a.d, appId: a.id });
      await rig.until('the cancel to wait', async () => (await pg`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%"app_deployments"%for update%'`).length > 0);
    });
    expect(await cancelled).toBe(true);
    expect((await closed(a.id, a.d)).text).toStartWith('phase one\nlast [REDACTED]\n[cancel] ');
    await scrubbed(template_id);
    await done(a.id);
  });

  dbTest('has a finished log although its template is kept', async () => {
    rig.builds.set('docker.io/library/half:2', { log: 'phase one\n', ms: 60_000 });
    const a = await rig.create('half:2', 'one');
    await rig.until('the first look', () => kept(a.d));
    await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
    await rig.settled(a.id);
    // As when a newer release runs the image this one had just built.
    await pg`UPDATE app_deployments SET template_deleted_at = NULL WHERE id = ${a.d}`;
    expect((await page(a.id, a.d)).done).toBe(true);
    await done(a.id);
  });
});

describe('a stored log', () => {
  dbTest('takes more after the build, before the app\'s own part, and a cursor stays right', async () => {
    const { db } = await import('../db/client');
    const { appendLog, saveAppLog } = await import('./log');
    const a = await rig.create('web:6', 'one');
    await rig.ended(a.d);
    const page = async (cursor = 0) => (await rig.call('GET', `/${a.id}/deployments/${a.d}/logs?cursor=${cursor}`)).body;
    const built = await page();
    await db.transaction((tx) => appendLog(tx, a.d, '[release] $ migrate\ndone\n'));
    const ran = await page(built.cursor);
    expect(ran.text).toBe('[release] $ migrate\ndone\n');
    await db.transaction((tx) => saveAppLog(tx, a.d, 'crashed with rt-s3cret-42\n', ['rt-s3cret-42']));
    expect((await page(ran.cursor)).text).toBe('---- app log ----\ncrashed with [REDACTED]\n');
    await done(a.id);
  });

  dbTest('is kept for the newest releases only, also of an app that never goes live', async () => {
    const { TUNING } = await import('./worker');
    const keepLogs = TUNING.keepLogs;
    TUNING.keepLogs = 2;
    rig.builds.set('docker.io/library/bad:3', { log: 'no\n', fail: 'exit 1' });
    const a = await rig.create('bad:3', 'one');
    await rig.ended(a.d);
    for (let i = 0; i < 3; i++) await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
    await rig.settled(a.id);
    const logs = await pg`SELECT d.seq FROM app_deployment_logs l JOIN app_deployments d ON d.id = l.deployment_id WHERE d.app_id = ${a.id} ORDER BY d.seq`;
    expect(logs.map((l) => l.seq)).toEqual([3, 4]);
    TUNING.keepLogs = keepLogs;
    await done(a.id);
  });

  dbTest('is not changed by a secret the app is given later, so a cursor into it stays right', async () => {
    const { __setAppsPlatformForTests } = await import('./worker');
    let logs = 'hello there world\nusing tok-123456\n', state: 'building' | 'failed' = 'building';
    __setAppsPlatformForTests({ buildState: async () => ({ state, logs }) });
    const a = await rig.create('slow:1', 'one', { build_env: { T: { value: 'tok-123456', secret: true } } });
    const log = async (cursor = 0) => (await rig.call('GET', `/${a.id}/deployments/${a.d}/logs?cursor=${cursor}`)).body;
    const first = await rig.until('the first look', async () => { const l = await log(); return l.text && l; });
    expect(first).toEqual({ text: 'hello there world\nusing [REDACTED]\n', cursor: 35, done: false });
    expect((await rig.call('PATCH', `/${a.id}`, { name: 'x', runtime_env: { RELEASE: { value: 'one' }, H: { value: 'hello', secret: true } } })).status).toBe(200);
    expect(await log(first.cursor)).toEqual({ text: '', cursor: 35, done: false });
    logs += 'hello again\n';
    const next = await rig.until('the next look', async () => { const l = await log(first.cursor); return l.text && l; });
    expect(next).toEqual({ text: 'hello again\n', cursor: 47, done: false });
    state = 'failed';
    await rig.ended(a.d);
    __setAppsPlatformForTests(null);
    await done(a.id);
  });

  dbTest('gets nothing from a worker whose lease ran out, before or after another took over', async () => {
    const { TUNING, __setAppsPlatformForTests, kickApps } = await import('./worker');
    const leaseMs = TUNING.leaseMs;
    TUNING.leaseMs = 60_000; // nothing renews it during the test
    // The first look at each build waits, so another release's cannot take this one's place.
    const looked = new Set<string>();
    let resume = () => {};
    const paused = new Promise<void>((r) => { resume = r; });
    __setAppsPlatformForTests({ buildState: async (id) => {
      if (looked.has(id)) return { state: 'failed', logs: 'step 1\nstep 2\n\n[build failed] exit 1' };
      looked.add(id);
      await paused;
      return { state: 'building', logs: 'an old look\n' };
    } });
    const a = await rig.create('fenced:1', 'one');
    await rig.until('a worker to look', async () => looked.has((await rig.release(a.d)).template_id));
    await pg`UPDATE app_deployments SET lease_expires_at = now() - interval '1 second' WHERE id = ${a.d}`;
    kickApps();
    const d = await rig.ended(a.d);
    const page = async () => (await rig.call('GET', `/${a.id}/deployments/${a.d}/logs`)).body;
    const before = await page();
    expect(before).toEqual({ text: 'step 1\nstep 2\n\n[build failed] exit 1', cursor: 36, done: true });
    resume();
    await Bun.sleep(1500); // time enough for the first worker to go on
    expect(await page()).toEqual(before);
    expect((await rig.release(a.d)).error).toEqual(d.error);
    TUNING.leaseMs = leaseMs;
    __setAppsPlatformForTests(null);
    await done(a.id);
  });

  dbTest('costs nothing while the build prints nothing', async () => {
    const { __setAppsPlatformForTests } = await import('./worker');
    let looks = 0, asked = 0;
    const source = await connection('pat-of-a-quiet-build');
    __setAppsPlatformForTests({
      buildState: async () => ({ state: ++looks < 12 ? 'building' : 'failed', logs: 'quiet pat-of-a-quiet-build\n' }),
      buildTokens: async () => { asked++; return ['pat-of-a-quiet-build']; },
    });
    const a = await rig.create('unused', 'one', { source });
    await rig.ended(a.d);
    expect(await kept(a.d)).toBe('quiet [REDACTED]\n');
    expect(asked).toBe(2); // the first look, and the end
    __setAppsPlatformForTests(null);
    await done(a.id);
  });
});

describe('what a build printed is kept whole', () => {
  dbTest('by the summary the host sends at the end, which has headings the stream has not', async () => {
    const summary = '---- git clone (http://127.0.0.1:9/repo) ----\nCloning into repo\n\n---- podman build ----\nSTEP 1/2: FROM a\nSTEP 2/2: RUN make\nmissing header.h';
    const { id, log } = await followed(['Cloning into repo\n', 'Cloning into repo\nSTEP 1/2: FROM a\n'], {}, `${summary}\n\n[build failed] exit 1`);
    expect(log).toBe('Cloning into repo\nSTEP 1/2: FROM a\nSTEP 2/2: RUN make\nmissing header.h\n\n[build failed] exit 1');
    await done(id);
  });
  dbTest('also a last line that reads like one of those headings', async () => {
    const summary = '---- git clone (http://127.0.0.1:9/repo) ----\nCloning into repo\n\n---- podman build ----\nSTEP 2/2: RUN make\n---- podman build ----';
    const { id, log } = await followed(['Cloning into repo\nSTEP 2/2: RUN make\n'], {}, `${summary}\n\n[build failed] exit 1`);
    expect(log).toBe('Cloning into repo\nSTEP 2/2: RUN make\n---- podman build ----\n\n[build failed] exit 1');
    await done(id);
  });
  dbTest('a step that reads like the last one, and a long line below the limit', async () => {
    const steps = 'Step 1/3\nStep 2/3\nStep 3/3\n', line = `${'x'.repeat(31_000)}\n`;
    for (const looks of [['Step 1/3', steps], ['ok\n', 'ok\nok\nok\n'], [line]]) {
      const { id, log } = await followed(looks);
      expect(log).toBe(`${looks.at(-1)}\n[build failed] exit 1`);
      await done(id);
    }
  });
});
