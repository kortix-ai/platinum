// Credentials kept out of what a release printed and of why it ended, over the
// real routes, worker and a real Postgres (apps/testRig.ts says what stands in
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
/** Deploy an app whose build shows these windows, one a look, and then fails with the last of them. */
async function followed(looks: string[], extra: Record<string, unknown> = {}): Promise<{ id: string; d: any; log: string }> {
  const { __setAppsPlatformForTests } = await import('./worker');
  let n = 0;
  const { id } = (await rig.call('POST', '/', { slug: rig.slug(), port: 80, ...extra })).body;
  __setAppsPlatformForTests({ buildState: async () => n < looks.length ? { state: 'building', logs: looks[n++]! } : { state: 'failed', logs: `${looks.at(-1)}\n[build failed] exit 1` } });
  const d = await rig.ended((await rig.call('POST', `/${id}/deploy`, { source: { kind: 'image', image: 'split:1' } })).body.deployment.id);
  __setAppsPlatformForTests(null);
  expect(n).toBe(looks.length);
  const [kept] = await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${d.id}`;
  return { id, d, log: kept!.build_log };
}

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

    // A log kept before the worker redacted is redacted where it is shown.
    await pg`UPDATE app_deployment_logs SET build_log = build_log || 'old npm-s3cret-token-1' WHERE deployment_id = ${a.d}`;
    expect((await rig.call('GET', `/${a.id}/deployments/${a.d}/logs`)).body.text).toEndWith('old [REDACTED]');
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

  dbTest('an error kept before errors were redacted, on every route that shows it', async () => {
    const a = await rig.create('web:3', 'one', { runtime_env: { RELEASE: { value: 'one' }, API_KEY: { value: 'rt-s3cret-42', secret: true } } });
    expect((await rig.ended(a.d)).status).toBe('live');
    const said = 'exit 1: rt-s3cret-42 at https://ghp_abc@git.test/x';
    const shown = 'exit 1: [REDACTED] at https://[REDACTED]@git.test/x';
    const check = (d: any) => expect([d.errorMessage, d.error.message]).toEqual([shown, shown]);
    const hinted = (d: any) => expect(d.error.hint).toBe('see [REDACTED]');
    const read = async () => [
      (await rig.call('GET', `/${a.id}`)).body.deployments[0], (await rig.call('GET', `/${a.id}/deployments`)).body[0],
      (await rig.call('GET', `/${a.id}/deployments/${a.d}`)).body, (await rig.call('GET', '/deployments')).body.find((d: any) => d.id === a.d),
    ];
    await pg`UPDATE app_deployments SET error_message = ${said}, error = ${pg.json({ code: 'build_failed', step: 'build', message: said, hint: 'see rt-s3cret-42' })} WHERE id = ${a.d}`;
    (await read()).forEach(check);
    (await read()).forEach(hinted);
    // One from before errors were structured, and a secret the app was given since.
    await pg`UPDATE app_deployments SET status = 'failed', error = NULL, env_snapshot = '{}' WHERE id = ${a.d}`;
    (await read()).forEach(check);
    await pg`UPDATE app_deployments SET status = 'live' WHERE id = ${a.d}`;
    await done(a.id);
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

  dbTest('the token of a saved connection, which its build was given, after the connection got another', async () => {
    const { encryptJson } = await import('../secrets');
    const OLD = 'pat-given-to-the-build', NEW = 'pat-saved-afterwards', conn = `gc_${rig.org}`;
    const save = (pat: string) => pg.json(encryptJson({ pat }) as any);
    await pg`INSERT INTO git_connections (id, org_id, provider, kind, token_enc) VALUES (${conn}, ${rig.org}, 'github', 'pat', ${save(OLD)})`;
    const repo = 'http://127.0.0.1:9/repo';
    // A commit named as the ref needs no answer from the git server.
    const source = { kind: 'git', repo, ref: 'a'.repeat(40), connection_id: conn };
    rig.builds.set(repo, { log: `header ${OLD} end\n`, fail: `denied for ${OLD}` });
    const a = await rig.create('unused', 'one', { source });
    const d = await rig.ended(a.d);
    expect(rig.built.get(d.template_id).token).toBe(OLD);
    expect([d.status, d.error.message]).toEqual(['failed', 'denied for [REDACTED]']);
    const plain = async () => JSON.stringify(await pg`SELECT d.*, l.*, a.* FROM app_deployments d JOIN apps a ON a.id = d.app_id LEFT JOIN app_deployment_logs l ON l.deployment_id = d.id WHERE d.app_id = ${a.id}`);
    expect(await plain()).not.toContain(OLD);

    // Printed into a log and an error by a control plane that kept them as they were, and read after the change.
    await pg`UPDATE git_connections SET token_enc = ${save(NEW)} WHERE id = ${conn}`;
    await pg`UPDATE app_deployment_logs SET build_log = ${`old ${OLD}`} WHERE deployment_id = ${d.id}`;
    await pg`UPDATE app_deployments SET error_message = ${`old ${OLD}`} WHERE id = ${d.id}`;
    const read = (await rig.call('GET', `/${a.id}/deployments/${d.id}`)).body;
    expect([read.build_logs, read.errorMessage]).toEqual(['old [REDACTED]', 'old [REDACTED]']);
    expect(read.source).toEqual({ ...source, has_token: false });

    // A release that runs an image built with it, without a build of its own, knows it too; the app never does.
    await pg`UPDATE git_connections SET token_enc = ${save(OLD)} WHERE id = ${conn}`;
    rig.builds.set(repo, {});
    const v2 = await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
    expect(v2.status).toBe('live');
    await pg`UPDATE git_connections SET token_enc = ${save(NEW)} WHERE id = ${conn}`;
    const v3 = await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'three' } } })).body.deployment.id);
    expect([v3.status, v3.template_id]).toEqual(['live', v2.template_id]);
    guestLog = `origin ${OLD}\n`;
    expect((await rig.call('GET', `/${a.id}/logs`)).body.logs).toBe('origin [REDACTED]\n');
    expect((await rig.app(a.id)).source).toEqual(source);
    // Nor does it make a stopped app look edited, or come back to the app with a rollback.
    await rig.call('POST', `/${a.id}/stop`);
    await rig.until('the stop', async () => (await pg`SELECT state FROM sandboxes WHERE id = ${v3.sandbox_id}`)[0]!.state === 'stopped');
    expect((await rig.call('POST', `/${a.id}/start`)).body.state).not.toBe('deploying');
    const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: v2.seq });
    expect(back.status).toBe(202);
    expect((await rig.app(a.id)).source).toEqual(source);
    const v4 = await rig.ended(back.body.deployment.id);
    expect(v4.status).toBe('live');
    expect((await rig.call('GET', `/${a.id}/logs`)).body.logs).toBe('origin [REDACTED]\n');
    guestLog = null;
    await done(a.id);
  });
});

describe('what a build printed is kept whole', () => {
  dbTest('a step that reads like the last one, and a long line below the limit', async () => {
    const steps = 'Step 1/3\nStep 2/3\nStep 3/3\n', line = `${'x'.repeat(31_000)}\n`;
    for (const looks of [['Step 1/3', steps], ['ok\n', 'ok\nok\nok\n'], [line]]) {
      const { id, log } = await followed(looks);
      expect(log).toBe(`${looks.at(-1)}\n[build failed] exit 1`);
      await done(id);
    }
  });
});
