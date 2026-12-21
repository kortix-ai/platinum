// env_mode 'merge', secrets kept out of what a release printed, and credentials
// kept out of a git source's URL, over the real routes, worker and a real
// Postgres (apps/testRig.ts says what stands in for a host).
// Run: bun test src/apps/envMergeRedact.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, mock, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
// The guest's log tail is the one input faked here: no VM runs. null = the real call.
let guestLog: string | null = null;
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: (...a: Parameters<typeof realInvm.execInvm>) =>
    guestLog === null ? realInvm.execInvm(...a) : Promise.resolve({ stdout: guestLog, stderr: '', exit_code: 0 } as any),
}));

const pg = intPg(4);
const rig = new Rig(pg);
const { decryptEnv } = await import('./env');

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
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const done = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

describe("env_mode 'merge'", () => {
  dbTest('edits made at once each keep theirs and every variable they did not name, plain or secret', async () => {
    const a = await rig.create('web:1', 'one', { runtime_env: { RELEASE: { value: 'one' }, TOKEN: { value: 's3cr3t-value', secret: true }, MODE: { value: 'a' } } });
    expect((await rig.ended(a.d)).status).toBe('live');
    // Six clients, each setting one variable without reading the rest, in the same instant.
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { [`K${i}`]: { value: `v${i}`, secret: i % 2 === 1 } } })));
    expect(rs.map((r) => r.status)).toEqual(Array(6).fill(200));
    const all = { RELEASE: 'one', TOKEN: 's3cr3t-value', MODE: 'a', K0: 'v0', K1: 'v1', K2: 'v2', K3: 'v3', K4: 'v4', K5: 'v5' };
    expect(decryptEnv((await rig.app(a.id)).runtime_env)).toEqual(all);
    const shown = (await rig.call('GET', `/${a.id}`)).body.runtime_env;
    expect([shown.K0, shown.K1, shown.TOKEN]).toEqual([{ secret: false, value: 'v0' }, { secret: true }, { secret: true }]);

    // null removes either kind; nothing else moves.
    const gone = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { K0: null, K1: null } });
    expect(gone.status).toBe(200);
    const { K0: _0, K1: _1, ...left } = all;
    expect(decryptEnv((await rig.app(a.id)).runtime_env)).toEqual(left);

    // Keeping what is not stored is refused, and changes nothing.
    for (const key of ['NOPE', 'constructor', 'toString']) {
      const nope = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { [key]: { keep: true }, K2: null } });
      expect([nope.status, nope.body.code, nope.body.key]).toEqual([400, 'env_key_not_stored', key]);
    }
    expect(decryptEnv((await rig.app(a.id)).runtime_env)).toEqual(left);
    await done(a.id);
  });

  dbTest('a merge that names nothing queues no release; a replace is as it was', async () => {
    const a = await rig.create('web:1', 'one', { runtime_env: { RELEASE: { value: 'one' }, TOKEN: { value: 's3cr3t-value', secret: true } }, build_env: { B: { value: 'b' } } });
    expect((await rig.ended(a.d)).status).toBe('live');
    const releases = async () => (await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${a.id}`)[0]!.n;
    const before = await releases();
    for (const body of [{ env_mode: 'merge' }, { env_mode: 'merge', runtime_env: {} }, { env_mode: 'merge', runtime_env: {}, build_env: {} }, { env_mode: 'merge', runtime_env: { RELEASE: { keep: true } } }]) {
      const r = await rig.call('PATCH', `/${a.id}`, body);
      expect([r.status, r.body.redeploy_queued]).toEqual([200, false]);
    }
    expect(await releases()).toBe(before);
    expect(decryptEnv((await rig.app(a.id)).build_env)).toEqual({ B: 'b' });

    // A build_env from before values could be secret holds plain strings: naming one to keep changes nothing either.
    await pg`UPDATE apps SET build_env = ${pg.json({ OLD: 'plain', B: 'b' })} WHERE id = ${a.id}`;
    for (const build_env of [{}, { OLD: { keep: true } }, { B: { value: 'b' } }]) {
      const r = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', build_env });
      expect([r.status, r.body.redeploy_queued]).toEqual([200, false]);
    }
    expect(await releases()).toBe(before);

    // No env_mode: the plain variables it does not name go, secrets stay, and a release is queued.
    const r = await rig.call('PATCH', `/${a.id}`, { runtime_env: { MODE: { value: 'x' } } });
    expect([r.status, r.body.redeploy_queued]).toEqual([200, true]);
    expect(decryptEnv((await rig.app(a.id)).runtime_env)).toEqual({ TOKEN: 's3cr3t-value', MODE: 'x' });
    const bad = await rig.call('PATCH', `/${a.id}`, { env_mode: 'upsert', runtime_env: {} });
    expect(bad.status).toBe(400);
    await rig.ended(r.body.deployment.id);
    await done(a.id);
  });
});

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
    const { __setAppsPlatformForTests } = await import('./worker');
    const looks = [
      'STEP 1\nusing npm-s3cr', 'STEP 1\nusing npm-s3cret-token-1 now\nclone https://bob:hunt',
      'STEP 1\nusing npm-s3cret-token-1 now\nclone https://bob:hunter22@git.test/x.git\nSTEP 2\n',
    ];
    let n = 0;
    const a = await rig.app((await rig.call('POST', '/', { slug: rig.slug(), port: 80, build_env: { NPM_TOKEN: { value: 'npm-s3cret-token-1', secret: true } } })).body.id);
    __setAppsPlatformForTests({ buildState: async () => n < looks.length ? { state: 'building', logs: looks[n++]! } : { state: 'failed', logs: `${looks.at(-1)}\n[build failed] exit 1` } });
    const d = await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'split:1' } })).body.deployment.id);
    expect(n).toBe(looks.length);
    const [kept] = await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${d.id}`;
    expect(kept!.build_log).toBe('STEP 1\nusing [REDACTED] now\nclone https://[REDACTED]@git.test/x.git\nSTEP 2\n\n[build failed] exit 1');
    __setAppsPlatformForTests(null);
    await done(a.id);
  });

  dbTest('an error kept before errors were redacted, on every route that shows it', async () => {
    const a = await rig.create('web:3', 'one', { runtime_env: { RELEASE: { value: 'one' }, API_KEY: { value: 'rt-s3cret-42', secret: true } } });
    expect((await rig.ended(a.d)).status).toBe('live');
    const said = 'exit 1: rt-s3cret-42 at https://ghp_abc@git.test/x';
    const shown = 'exit 1: [REDACTED] at https://[REDACTED]@git.test/x';
    const check = (d: any) => expect([d.errorMessage, d.error.message]).toEqual([shown, shown]);
    const read = async () => [
      (await rig.call('GET', `/${a.id}`)).body.deployments[0], (await rig.call('GET', `/${a.id}/deployments`)).body[0],
      (await rig.call('GET', `/${a.id}/deployments/${a.d}`)).body, (await rig.call('GET', '/deployments')).body.find((d: any) => d.id === a.d),
    ];
    await pg`UPDATE app_deployments SET error_message = ${said}, error = ${pg.json({ code: 'build_failed', step: 'build', message: said, hint: null })} WHERE id = ${a.d}`;
    (await read()).forEach(check);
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
    const d = (await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { RELEASE: { value: 'bad' } } })).body.deployment.id;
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
});

describe('credentials in a repository URL', () => {
  const carrying = [
    'https://bob:pw@github.com/a/b', 'https://ghp_abc@github.com/a/b', 'https://:pw@github.com/a/b', 'https:///bob:pw@github.com/a/b',
    'https://github.com/a/b?access_token=x', 'https://github.com/a/b?private_token=x', 'https://github.com/a/b?ref=1&Token=x',
    'https://github.com/a/b?x=glpat-x', 'https://github.com/a/b#access_token=x', 'https://github.com/a/b#ghp_abc',
  ];

  dbTest('are refused on create, edit and deploy, and point at token and connection_id', async () => {
    const apps = async () => (await pg`SELECT count(*)::int AS n FROM apps WHERE org_id = ${rig.org}`)[0]!.n;
    const before = await apps();
    for (const repo of carrying) {
      const r = await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', repo } });
      expect([r.status, r.body.code]).toEqual([400, 'bad_source']);
      expect(r.body.hint).toContain('source.token');
      expect(r.body.hint).toContain('source.connection_id');
    }
    expect(await apps()).toBe(before);
    const a = await rig.call('POST', '/', { slug: rig.slug(), port: 80 });
    expect(a.status).toBe(201);
    for (const repo of carrying) {
      expect((await rig.call('PATCH', `/${a.body.id}`, { source: { kind: 'git', repo } })).body.code).toBe('bad_source');
      expect((await rig.call('POST', `/${a.body.id}/deploy`, { source: { kind: 'git', repo } })).body.code).toBe('bad_source');
    }
    expect((await rig.app(a.body.id)).source).toEqual({ kind: 'image', image: '' });
    await rig.call('DELETE', `/${a.body.id}`);
  });

  dbTest('one stored before that was refused is shown without them', async () => {
    const a = (await rig.call('POST', '/', { slug: rig.slug(), port: 80 })).body;
    await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: 'https://bob:pw@github.com/a/b?private_token=t&ref=main#access_token=u' })} WHERE id = ${a.id}`;
    expect((await rig.call('GET', `/${a.id}`)).body.source).toEqual({ kind: 'git', repo: 'https://github.com/a/b', has_token: false });
    await rig.call('DELETE', `/${a.id}`);
  });
});
