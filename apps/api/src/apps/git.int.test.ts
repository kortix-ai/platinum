// What commit a deploy builds, and what its build is given, over the real
// routes, with a real git repository behind a real ref advertisement
// (apps/testRig.ts for the rest). Run: bun test src/apps/git.int.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const dir = mkdtempSync(join(tmpdir(), 'apps-git-'));
const git = (...args: string[]): string => {
  const r = Bun.spawnSync(['git', '-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const commit = (text: string) => { git('commit', '-q', '--allow-empty', '-m', text); return git('rev-parse', 'HEAD'); };
let server: ReturnType<typeof Bun.serve>;
let repo = '';
const TOKEN = 'tok3n';
/** The credentials the repositories' server was sent. */
const sent: string[] = [];
/** What /slow waits for before it answers, and who to tell that it was asked. */
let slow = Promise.resolve(), slowAsked = () => {};
/** Whether /slow reads the refs before it waits, or after. */
let slowReadsFirst = false;
/** /slow does not answer until `answer`; `asked` is when it has been asked. */
function holdSlow({ madeFirst = false } = {}): { asked: Promise<void>; answer: () => void } {
  let answer!: () => void;
  slowReadsFirst = madeFirst;
  slow = new Promise((r) => { answer = r; });
  return { asked: new Promise((r) => { slowAsked = r; }), answer };
}
let head = '', feature = '';

beforeAll(async () => {
  git('init', '-q', '-b', 'trunk');
  head = commit('first');
  git('checkout', '-q', '-b', 'feature/x'); feature = commit('on a branch');
  git('tag', '-a', 'v1', '-m', 'annotated'); git('tag', 'light');
  commit('after the tags'); git('checkout', '-q', 'trunk');
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const u = new URL(req.url), auth = req.headers.get('authorization');
    if (auth) sent.push(auth);
    if (u.pathname === '/old/info/refs') return Response.redirect(`${u.origin}/repo/info/refs${u.search}`, 301);
    if (u.pathname === '/private/info/refs' && req.headers.get('authorization') !== `Basic ${btoa(`x-access-token:${TOKEN}`)}`) return new Response('', { status: 401 });
    if (u.pathname === '/broken/info/refs') return new Response('', { status: 503 });
    if (u.pathname === '/page/info/refs') return new Response('<!doctype html><p>not git</p>');
    if (!['/repo/info/refs', '/private/info/refs', '/slow/info/refs'].includes(u.pathname)) return new Response('', { status: 404 });
    const read = () => Bun.spawnSync(['git', 'upload-pack', '--stateless-rpc', '--advertise-refs', dir]).stdout;
    let refs = read();
    if (u.pathname === '/slow/info/refs') { const first = slowReadsFirst, held = slow; slowAsked(); await held; if (!first) refs = read(); }
    return new Response(Buffer.concat([Buffer.from('001e# service=git-upload-pack\n0000'), refs]));
  } });
  repo = `http://127.0.0.1:${server.port}`;
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); server.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe('reading a ref', () => {
  dbTest('a branch, a tag (the commit it points at), the default branch, and a moved repository', async () => {
    const { readRef } = await import('./git');
    expect(await readRef(`${repo}/repo`, undefined)).toEqual({ sha: head, branch: 'trunk' });
    expect((await readRef(`${repo}/repo`, 'feature/x')).branch).toBe('feature/x');
    expect(await readRef(`${repo}/repo`, 'v1')).toEqual({ sha: feature, branch: null });
    expect(await readRef(`${repo}/repo`, 'light')).toEqual({ sha: feature, branch: null });
    expect((await readRef(`${repo}/old`, undefined)).sha).toBe(head);
    expect((await readRef(`${repo}/private`, undefined, TOKEN)).sha).toBe(head);
  });

  dbTest('what cannot be read is refused before anything is created, and says what to do', async () => {
    for (const [source, status, code, says] of [
      [{ repo: `${repo}/repo`, ref: 'nope' }, 400, 'ref_not_found', 'no branch or tag named nope'],
      [{ repo: `${repo}/private` }, 400, 'repo_not_found', 'connect GitHub or add a token'],
      [{ repo: `${repo}/gone` }, 400, 'repo_not_found', 'does not exist'],
      [{ repo: `${repo}/page` }, 400, 'repo_not_found', 'does not answer as a git repository'],
      [{ repo: `${repo}/broken` }, 502, 'git_unreachable', '503'],
    ] as const) {
      const r = await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', ...source } });
      expect([r.status, r.body.code]).toEqual([status, code]);
      expect(r.body.error).toContain(says);
    }
    expect(await pg`SELECT 1 FROM apps WHERE org_id = ${rig.org}`).toHaveLength(0);
  });

  dbTest('a GitHub connection\'s token goes to GitHub alone, whatever address the app names', async () => {
    const { encryptJson } = await import('../secrets');
    const id = `gc_${rig.org}`;
    await pg`INSERT INTO git_connections (id, org_id, provider, kind, token_enc) VALUES (${id}, ${rig.org}, 'github', 'pat', ${pg.json(encryptJson({ pat: TOKEN }) as any)})`;
    try {
      sent.length = 0;
      for (const at of [`${repo}/private`, 'http://github.com/acme/web', 'https://github.com.example.net/acme/web']) {
        const r = await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', repo: at, connection_id: id } });
        expect([at, r.status, r.body.code, r.body.hint]).toEqual([at, 400, 'bad_source', expect.stringContaining('source.token')]);
      }
      expect(sent).toEqual([]);
    } finally { await pg`DELETE FROM git_connections WHERE id = ${id}`; }
  });

  dbTest('a connection GitHub no longer accepts is the caller\'s to fix; GitHub failing is not', async () => {
    const { K, setConfig, resetConfig } = await import('../config');
    const id = `gc_${rig.org}`, key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    await setConfig(K.GITHUB_APP_ID, '4242', 'apps-git'); await setConfig(K.GITHUB_APP_PRIVATE_KEY, key, 'apps-git');
    await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${id}, ${rig.org}, 'github', 'github_app_installation', 987654)`;
    const real = globalThis.fetch;
    let answer: [number, string] = [404, 'Not Found'];
    const spy = spyOn(globalThis, 'fetch').mockImplementation(((to: any, init: any) => String(to) === 'https://api.github.com/app/installations/987654/access_tokens'
      ? Promise.resolve(Response.json({ message: answer[1] }, { status: answer[0] })) : real(to, init)) as any);
    try {
      for (const [says, status, code] of [
        [[404, 'Not Found'], 400, 'bad_source'], [[403, 'This installation has been suspended'], 400, 'bad_source'],
        [[403, 'API rate limit exceeded'], 502, 'git_unreachable'], [[503, 'unavailable'], 502, 'git_unreachable'],
      ] as const) {
        answer = [...says];
        const r = await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', repo: 'https://github.com/acme/web', connection_id: id } });
        expect([says[1], r.status, r.body.code]).toEqual([says[1], status, code]);
        if (status === 400) expect(r.body.hint).toContain('Connect GitHub again');
      }
    } finally {
      spy.mockRestore();
      await pg`DELETE FROM git_connections WHERE id = ${id}`;
      await resetConfig(K.GITHUB_APP_ID, 'apps-git'); await resetConfig(K.GITHUB_APP_PRIVATE_KEY, 'apps-git');
    }
  });

  dbTest('a stored token is kept for its own repository and never goes to another', async () => {
    const { sealSource } = await import('../api/apps');
    const stored = sealSource({ kind: 'git', repo: 'https://github.com/a/b', token: 't' });
    expect(sealSource({ kind: 'git', repo: 'https://github.com/a/b', ref: 'dev' }, stored)).toEqual({ ...stored, ref: 'dev' } as any);
    expect(sealSource({ kind: 'git', repo: 'https://github.com/a/b', token: null }, stored)).not.toHaveProperty('token_enc');
    expect(sealSource({ kind: 'git', repo: 'https://evil.test/a/b' }, stored)).not.toHaveProperty('token_enc');
  });
});

describe('what is built', () => {
  dbTest('the commit the branch held when the deploy was queued, with the build variables, which are then forgotten', async () => {
    const asked = git('rev-parse', 'trunk');
    rig.builds.set('*', { ms: 400 });
    const a = await rig.create('unused', 'g', { source: { kind: 'git', repo: `${repo}/repo` }, build_env: { NPM_TOKEN: { value: 'npm-s3cret', secret: true }, MODE: { value: 'prod' } } });
    const moved = commit('pushed right after');
    const d = await rig.ended(a.d);
    expect([d.status, d.commit]).toEqual(['live', { sha: asked, branch: 'trunk', message: null, author: null }]);
    const sent = rig.built.get(d.template_id);
    expect(sent).toMatchObject({ op: 'template.build_from_git', commit: asked, buildEnv: { NPM_TOKEN: 'npm-s3cret', MODE: 'prod' } });
    expect(sent.buildEnvKey).toMatch(/^[0-9a-f]{32}$/);
    const [cmd] = await pg`SELECT payload FROM host_commands WHERE op LIKE 'template.build_from%' AND payload->>'templateId' = ${d.template_id}`;
    expect(JSON.stringify(cmd!.payload)).not.toContain('npm-s3cret');
    expect(cmd!.payload).toMatchObject({ commit: asked });
    const shown = JSON.stringify((await rig.call('GET', `/${a.id}`)).body);
    expect(shown).not.toContain('npm-s3cret');

    // A runtime variable changes nothing that is built: same commit, same template.
    const env = await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'g2' } } })).body.deployment.id);
    expect([env.commit.sha, env.template_id, env.steps[0].status]).toEqual([asked, d.template_id, 'skipped']);
    // A build variable does: built again, still the same commit, under another fingerprint.
    const be = await rig.ended((await rig.call('PATCH', `/${a.id}`, { build_env: { MODE: { value: 'dev' } } })).body.deployment.id);
    expect([be.commit.sha, be.steps[0].status]).toEqual([asked, 'done']);
    expect(rig.built.get(be.template_id).buildEnv).toEqual({ NPM_TOKEN: 'npm-s3cret', MODE: 'dev' });
    expect(rig.built.get(be.template_id).buildEnvKey).not.toBe(sent.buildEnvKey);
    // Deploying by hand takes what the branch holds now.
    const now = await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
    expect(now.commit.sha).toBe(moved);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000);
  });
});

describe('who builds it', () => {
  dbTest('Railpack, with the build variables, unless the app names a Dockerfile or the host was not rolled', async () => {
    const { RAILPACK_FENCE } = await import('../api/templates');
    const { NO_OWN_STORE_HOST, NO_RAILPACK_HOST, NO_ROOM_HOST } = await import('../buildRetry');
    const rolled = (yes: boolean) => pg`UPDATE hosts SET metadata = (metadata - 'railpackV') || ${pg.json(yes ? { railpackV: 1 } : {})} WHERE id = ${rig.host}`;
    const sent = (d: any) => { const p = rig.built.get(d.template_id); return [p.op, p.builder, p.dockerfile, p.buildEnv]; };
    const build_env = { MODE: { value: 'prod' }, KEY: { value: 'k', secret: true } }, env = { MODE: 'prod', KEY: 'k' };
    await rolled(true);
    try {
      const a = await rig.create('unused', 'rp', { source: { kind: 'git', repo: `${repo}/repo` }, build_env });
      const first = await rig.ended(a.d);
      expect(sent(first)).toEqual(['template.build_from_git', 'railpack', RAILPACK_FENCE, env]);
      expect(rig.built.get(first.template_id)).toMatchObject({ buildSecrets: ['KEY'], noDockerfile: true });
      const deploy = async (source: Record<string, unknown>) => {
        const r = await rig.call('PATCH', `/${a.id}`, { source });
        return sent(await rig.ended((r.body.deployment ?? (await rig.call('POST', `/${a.id}/deploy`)).body.deployment).id));
      };
      expect(await deploy({ kind: 'git', repo: `${repo}/repo`, dockerfile: 'deploy/Dockerfile' })).toEqual(['template.build_from_git', undefined, 'deploy/Dockerfile', env]);
      const context_s3_key = 'build-contexts/01M8KNMSHBBP55RPEQV5ZTCJDK.tar.gz';
      expect(await deploy({ kind: 'source', context_s3_key })).toEqual(['template.build_from_context', 'railpack', 'Dockerfile', env]);
      // The same app on a host whose agent was rolled back: its own Dockerfile or a refusal, never nixpacks.
      await rolled(false);
      expect(await deploy({ kind: 'git', repo: `${repo}/repo` })).toEqual(['template.build_from_git', undefined, 'Dockerfile', env]);
      // It has none, and the app says so in words that help: not a build step's failure.
      rig.builds.set(`${repo}/repo`, { fail: NO_RAILPACK_HOST });
      const failed = await rig.ended((await rig.call('PATCH', `/${a.id}`, { build_env: { MODE: { value: 'x' } } })).body.deployment.id);
      expect(failed.error).toMatchObject({ code: 'build_failed', message: 'the app has no Dockerfile, and no host can build without one yet', hint: expect.stringContaining('Add a Dockerfile') });
      // Nor is it when no host had room for the build, or a store to give it.
      for (const [fail, message] of [[NO_ROOM_HOST, 'no host has room for this build right now'], [NO_OWN_STORE_HOST, 'no host can take this build right now']] as const) {
        rig.builds.set(`${repo}/repo`, { fail });
        const d = await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
        expect(d.error).toMatchObject({ code: 'build_failed', message, hint: expect.stringContaining('Nothing is wrong with the app') });
      }
      await rig.call('DELETE', `/${a.id}`);
    } finally { rig.builds.delete(`${repo}/repo`); await rolled(false); }
  });
});

describe('the commit is of the source that is deployed', () => {
  dbTest('a deploy that waited for a repository the app no longer uses deploys what it uses now', async () => {
    const a = await rig.create('unused', 'slow', { source: { kind: 'git', repo: `${repo}/slow` } });
    await rig.ended(a.d);
    const { asked, answer } = holdSlow();
    const waiting = rig.call('POST', `/${a.id}/deploy`);
    await asked;
    await rig.ended((await rig.call('PATCH', `/${a.id}`, { source: { kind: 'image', image: 'web:9' } })).body.deployment.id);
    answer();
    const d = await rig.ended((await waiting).body.deployment.id);
    expect([d.status, d.source, d.commit]).toEqual(['live', { kind: 'image', image: 'web:9' }, null]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('an app moved to another branch while it was stopped starts at that branch, not at the commit it ran', async () => {
    const a = await rig.create('unused', 'moved', { source: { kind: 'git', repo: `${repo}/repo`, ref: 'trunk' } });
    const first = await rig.ended(a.d);
    await rig.call('POST', `/${a.id}/stop`);
    expect((await rig.call('PATCH', `/${a.id}`, { source: { kind: 'git', repo: `${repo}/repo`, ref: 'feature/x' } })).body.redeploy_queued).toBe(false);
    const d = await rig.ended((await rig.call('POST', `/${a.id}/start`)).body.deployment.id);
    expect([d.status, d.commit.sha, d.template_id === first.template_id]).toEqual(['live', git('rev-parse', 'feature/x'), false]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a variable sent along with the source and the token the app has ships the commit that is live, and leaves a rollback\'s pause', async () => {
    const source = { kind: 'git', repo: `${repo}/private`, ref: 'trunk', token: TOKEN }, a = await rig.create('unused', 'same-token', { source });
    const first = await rig.ended(a.d), was = first.commit.sha;
    commit('nobody deployed this');
    const edit = async (body: object) => rig.ended((await rig.call('PATCH', `/${a.id}`, body)).body.deployment.id);
    const d = await edit({ source, env_mode: 'merge', runtime_env: { ONE: { value: '1' } } });
    expect([d.status, d.trigger, d.commit.sha, d.template_id]).toEqual(['live', 'env', was, first.template_id]);
    // By itself it is no edit at all.
    expect((await rig.call('PATCH', `/${a.id}`, { source })).body.redeploy_queued).toBe(false);
    await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id);
    const paused = async () => (await rig.app(a.id)).auto_deploy_hold;
    const after = await edit({ source, env_mode: 'merge', runtime_env: { TWO: { value: '2' } } });
    expect([after.trigger, after.commit.sha, await paused()]).toEqual(['env', was, 'rollback']);
    // Another branch is another source: it goes to that commit, and ends the pause.
    const moved = await edit({ source: { ...source, ref: 'feature/x' } });
    expect([moved.trigger, moved.commit.sha, await paused()]).toEqual(['manual', git('rev-parse', 'feature/x'), null]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  /** An app on trunk, live, whose change to another branch `next` did not go live; both branches have moved on since. */
  async function notThere(how: 'failed' | 'cancelled') {
    const at = (ref: string) => ({ kind: 'git', repo: `${repo}/repo`, ref }), branch = `next-${how}-${Math.random().toString(36).slice(2, 7)}`;
    git('checkout', '-q', '-b', branch); const asked = commit('asked for'); git('checkout', '-q', 'trunk');
    const a = await rig.create('unused', 'there', { source: at('trunk') }), was = (await rig.ended(a.d)).commit.sha;
    rig.builds.set(`${repo}/repo`, how === 'failed' ? { fail: 'no' } : { ms: 5000 });
    const d = (await rig.call('PATCH', `/${a.id}`, { source: at(branch) })).body.deployment.id;
    if (how === 'cancelled') await rig.call('POST', `/${a.id}/deployments/${d}/cancel`);
    expect((await rig.ended(d)).status).toBe(how);
    rig.builds.delete(`${repo}/repo`);
    git('checkout', '-q', branch); const newest = commit('nobody asked for this'); git('checkout', '-q', 'trunk'); commit('nor for this');
    const edit = async (body: object) => (await rig.call('PATCH', `/${a.id}`, body)).body;
    const k = (value: string) => ({ env_mode: 'merge', runtime_env: { K: { value } } });
    /** The release of an answer, once it is live: its commit, its branch, and its K. */
    const went = async (r: any) => { const d = await rig.ended(r.deployment.id); return [d.status, d.commit.sha, d.source.ref, d.env_snapshot.K?.value]; };
    const releases = async () => (await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).length;
    const post = async (op: string) => (await rig.call('POST', `/${a.id}/${op}`)).body;
    /** How many VMs it has, and the range the platform keeps that in, are in no release: an edit of them deploys nothing, whatever source is saved. */
    const vmsOnly = async () => {
      const before = await releases(), { current_deployment_id: live } = await rig.app(a.id);
      for (const body of [{ autoscale: { min: 1, max: 2, cpu: 60 } }, { autoscale: { min: 1, max: 3, cpu: 70 } }, { autoscale: null, replicas: 2 }, { replicas: 1 }]) {
        const r = await rig.call('PATCH', `/${a.id}`, body);
        expect([r.status, r.body]).toEqual([200, expect.objectContaining({ ...body, redeploy_queued: false })]);
        expect(r.body.deployment).toBeUndefined();
      }
      expect([await releases(), (await rig.app(a.id)).current_deployment_id]).toEqual([before, live]);
    };
    return { a, was, asked, newest, branch, edit, k, went, releases, vmsOnly, post, end: async () => { await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000); git('branch', '-q', '-D', branch); } };
  }

  dbTest('after a change of source that failed, an edit and a start build it again at the same commit, never at a newer one', async () => {
    const t = await notThere('failed');
    // A start first: nothing else was edited, and the saved source is what starts.
    await t.post('stop');
    expect(await t.went(await t.post('start'))).toEqual(['live', t.asked, t.branch, undefined]);
    await t.end();

    // The edit can be the repair. It fails once more, and the next one still builds that commit.
    const u = await notThere('failed');
    await u.vmsOnly();
    rig.builds.set(`${repo}/repo`, { fail: 'still no' });
    expect(await u.went(await u.edit(u.k('1')))).toEqual(['failed', u.asked, u.branch, '1']);
    rig.builds.delete(`${repo}/repo`);
    const r = await u.edit(u.k('2'));
    expect([r.source_not_live, await u.went(r)]).toEqual([undefined, ['live', u.asked, u.branch, '2']]);
    expect(await u.went(await u.edit({ health_allow_auth: true }))).toEqual(['live', u.asked, u.branch, '2']);
    await u.end();
  });

  dbTest('after one that was cancelled they keep the code that is live, and say so; only a deploy takes the saved source', async () => {
    const t = await notThere('cancelled'), told = { source_not_live: true, hint: expect.stringContaining(`POST /v1/apps/${t.a.id}/deploy`) };
    // Nothing else was edited: it starts as it was.
    await t.post('stop');
    const start = await t.post('start');
    expect([start.deployment, start]).toEqual([undefined, expect.objectContaining(told)]);
    expect(await t.releases()).toBe(2);

    const one = await t.edit(t.k('1'));
    expect(one).toMatchObject({ redeploy_queued: true, source: { ref: t.branch }, ...told });
    expect(await t.went(one)).toEqual(['live', t.was, 'trunk', '1']);
    // The same once more, and again, is no edit: the saved source still differs, and that alone deploys nothing.
    for (let i = 0; i < 2; i++) expect(await t.edit(t.k('1'))).toMatchObject({ redeploy_queued: false, ...told });
    expect(await t.releases()).toBe(3);
    // Nor is a name, which is in no release. A setting and a build variable are.
    expect(await t.edit({ name: 'named' })).toMatchObject({ redeploy_queued: false });
    expect(await t.went(await t.edit({ health_allow_auth: true }))).toEqual(['live', t.was, 'trunk', '1']);
    expect(await t.went(await t.edit({ env_mode: 'merge', build_env: { B: { value: '1' } } }))).toEqual(['live', t.was, 'trunk', '1']);

    // Its VM is lost and comes back; then it is edited while it is stopped. Neither is a reason to take the source.
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${(await rig.app(t.a.id)).current_sandbox_id}`;
    expect(await t.went(await t.post('restart'))).toEqual(['live', t.was, 'trunk', '1']);
    await t.post('stop');
    expect(await t.edit(t.k('2'))).toMatchObject({ redeploy_queued: false });
    const again = await t.post('start');
    expect(again).toMatchObject(told);
    expect(await t.went(again)).toEqual(['live', t.was, 'trunk', '2']);
    // After the lost VM: one that had several is restarted without a release.
    await t.vmsOnly();

    expect(await t.went(await t.post('deploy'))).toEqual(['live', t.newest, t.branch, '2']);
    const last = await t.edit(t.k('3'));
    expect([last.source_not_live, await t.went(last)]).toEqual([undefined, ['live', t.newest, t.branch, '3']]);
    await t.end();
  });

  dbTest('the record of a change of source that did not go live is gone: an edit keeps the code that is live', async () => {
    const t = await notThere('failed');
    await pg`DELETE FROM app_deployments WHERE app_id = ${t.a.id} AND status = 'failed'`;
    const r = await t.edit(t.k('1'));
    expect([r.source_not_live, await t.went(r)]).toEqual([true, ['live', t.was, 'trunk', '1']]);
    // Another source saved while it is stopped was never tried: the start takes it, whatever came before.
    await t.post('stop');
    await t.edit({ source: { kind: 'git', repo: `${repo}/repo`, ref: 'feature/x' } });
    expect(await t.went(await t.post('start'))).toEqual(['live', git('rev-parse', 'feature/x'), 'feature/x', '1']);
    await t.end();
  });

  dbTest('an app that never went live is built again at the commit of its last release', async () => {
    rig.builds.set(`${repo}/repo`, { fail: 'no' });
    const a = await rig.create('unused', 'never', { source: { kind: 'git', repo: `${repo}/repo`, ref: 'trunk' } }), asked = (await rig.ended(a.d)).commit.sha;
    rig.builds.delete(`${repo}/repo`);
    commit('later');
    const d = await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { K: { value: '1' } } })).body.deployment.id);
    expect([d.status, d.commit.sha]).toEqual(['live', asked]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000);
  });

  dbTest('a project is deployed with the commits its apps have: one whose saved source is not live is refused, and the others go', async () => {
    const { sealEnv } = await import('./env'), p = (await rig.call('POST', '/projects', { name: 'code' })).body.id;
    const at = (ref: string) => ({ kind: 'git', repo: `${repo}/repo`, ref });
    git('checkout', '-q', '-b', 'next'); const next = commit('on next'); git('checkout', '-q', 'trunk');
    const was = git('rev-parse', 'trunk'), made = [];
    for (const name of ['cancelled', 'failed', 'waiting', 'behind']) made.push({ name, ...await rig.create('unused', name, { project_id: p, source: at('trunk') }) });
    for (const x of made) expect((await rig.ended(x.d)).status).toBe('live');
    const [cancelled, failed, waiting, behind] = made as [any, any, any, any];
    const shared = (K: string) => pg`UPDATE app_projects SET runtime_env = ${pg.json(sealEnv({ K: { value: K } }) as any)} WHERE id = ${p}`;
    const deploy = async () => { const r = await rig.call('POST', `/projects/${p}/deploy`); return { status: r.status, refused: r.body.refused, went: Object.fromEntries(r.body.deployments.map((x: any) => [x.app_id, x.deployment.id])) }; };
    const refusedAre = (r: { refused: any[] }, of: any[]) => expect(r.refused.map((x) => [x.app_id, x.code]).sort()).toEqual(of.map((x) => [x.id, 'source_not_live']).sort());
    const move = async (x: any) => (await rig.call('PATCH', `/${x.id}`, { source: at('next') })).body.deployment.id;
    try {
      // To another branch, and neither release got there.
      rig.builds.set(`${repo}/repo`, { ms: 8000 });
      const given = await move(cancelled);
      expect((await rig.call('POST', `/${cancelled.id}/deployments/${given}/cancel`)).status).toBe(202);
      expect((await rig.ended(given)).status).toBe('cancelled');
      rig.builds.set(`${repo}/repo`, { fail: 'no' });
      expect((await rig.ended(await move(failed))).status).toBe('failed');
      // This one is still on its way there.
      rig.builds.set(`${repo}/repo`, { ms: 8000 });
      await move(waiting);
      // Both branches move on.
      commit('nobody asked for this'); git('checkout', '-q', 'next'); const later = commit('nor for this'); git('checkout', '-q', 'trunk');
      await shared('1');
      rig.builds.delete(`${repo}/repo`);
      const r = await deploy();
      refusedAre(r, [cancelled, failed]);
      expect(r.refused[0].error).toContain('deploy this app by itself');
      expect([r.status, Object.keys(r.went).sort()]).toEqual([202, [waiting.id, behind.id].sort()]);
      for (const [x, sha] of [[waiting, next], [behind, was]]) {
        const d = await rig.ended(r.went[x.id]);
        expect([x.name, d.status, d.commit.sha]).toEqual([x.name, 'live', sha]);
      }
      // The two run what they ran, and nothing was queued for them.
      for (const x of [cancelled, failed]) {
        expect((await rig.release((await rig.app(x.id)).current_deployment_id)).commit.sha).toBe(was);
        expect((await pg`SELECT 1 FROM app_deployments WHERE app_id = ${x.id}`).length).toBe(2);
      }
      const only = await deploy();
      refusedAre(only, [cancelled, failed]);
      expect([only.status, only.went]).toEqual([409, {}]);
      // By itself it goes where its branch is, with what the project shares; from then on it goes with the others.
      const own = await rig.ended((await rig.call('POST', `/${cancelled.id}/deploy`)).body.deployment.id);
      expect([own.status, own.commit.sha]).toEqual(['live', later]);
      git('checkout', '-q', 'next'); commit('and on'); git('checkout', '-q', 'trunk');
      await shared('2');
      const again = await deploy();
      refusedAre(again, [failed]);
      expect((await rig.ended(again.went[cancelled.id])).commit.sha).toBe(later);
      // A release that does not say its commit: what it runs is not known, so neither is what this would deploy.
      for (const x of [waiting, behind]) await rig.ended(again.went[x.id]);
      await pg`UPDATE app_deployments SET commit = NULL WHERE id = ${again.went[behind.id]}`;
      await shared('3');
      const last = await deploy();
      refusedAre(last, [failed, behind]);
      for (const d of Object.values(last.went)) await rig.ended(d as string);
    } finally { rig.builds.delete(`${repo}/repo`); git('branch', '-q', '-D', 'next'); }
    for (const x of made) { await rig.call('DELETE', `/${x.id}`); await rig.settled(x.id, 30_000); }
  });

  dbTest('a push still on its way when the app was given another source deploys nothing', async () => {
    const { handleGitPush } = await import('../api/apps');
    const a = await rig.create('unused', 'push', { source: { kind: 'git', repo: `${repo}/repo`, ref: 'trunk' } });
    await rig.ended(a.d);
    const secret = (await rig.call('GET', `/${a.id}`)).body.git_webhook.secret;
    const raw = JSON.stringify({ ref: 'refs/heads/trunk', after: git('rev-parse', 'trunk') });
    let reached!: () => void, go!: () => void;
    const there = new Promise<void>((r) => { reached = r; }), sent = new Promise<void>((r) => { go = r; });
    // Read only once the app was looked up (no high-water mark: nothing is pulled ahead).
    const body = new ReadableStream({ async pull(c) { reached(); await sent; c.enqueue(new TextEncoder().encode(raw)); c.close(); } }, { highWaterMark: 0 });
    const pushed = new Hono().post('/:id', handleGitPush).request(`/${a.id}`, {
      method: 'POST', body, duplex: 'half', headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` },
    } as RequestInit);
    await there;
    await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:9' } })).body.deployment.id);
    go();
    expect(await (await pushed).json()).toEqual({ ok: true, ignored: 'the app is built from something else now' });
    expect(await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).toHaveLength(2);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

describe('one push, one deploy', () => {
  /** An app on trunk, live, and a way to deliver pushes to it. */
  async function pushed() {
    const { handleGitPush } = await import('../api/apps');
    const a = await rig.create('unused', 'once', { source: { kind: 'git', repo: `${repo}/repo`, ref: 'trunk' } });
    await rig.ended(a.d);
    const secret = (await rig.call('GET', `/${a.id}`)).body.git_webhook.secret;
    const push = async (before: string, after?: string) => {
      const raw = JSON.stringify({ ref: 'refs/heads/trunk', before, after });
      return await (await new Hono().post('/:id', handleGitPush).request(`/${a.id}`, {
        method: 'POST', body: raw, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` },
      })).json() as any;
    };
    const shas = async () => (await pg`SELECT commit->>'sha' AS sha FROM app_deployments WHERE app_id = ${a.id} ORDER BY seq`).map((r) => r.sha);
    /** From now on the app is built from another path of the server. */
    const from = (path: string) => pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: `${repo}/${path}`, ref: 'trunk' })} WHERE id = ${a.id}`;
    return { a, push, shas, from, end: async () => { await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id); } };
  }

  dbTest('a push delivered again, while it builds, once it is live, or by two webhooks at once, deploys nothing more', async () => {
    const t = await pushed(), was = git('rev-parse', 'trunk'), now = commit('one push');
    const both = await Promise.all([t.push(was, now), t.push(was, now)]);
    const said = { ok: true, ignored: `commit ${now.slice(0, 7)} is deployed already` };
    expect(both.filter((r) => r.deploying)).toHaveLength(1);
    expect(both.filter((r) => r.ignored)).toEqual([said]);
    const d = await rig.ended(both.find((r) => r.deploying).deployment.id);
    expect([d.status, rig.built.get(d.template_id).commit]).toEqual(['live', now]);
    expect(await t.push(was, now)).toEqual(said);
    expect(await t.shas()).toEqual([was, now]);
    await t.end();
  });

  dbTest('an older push that arrives last does not take the app back, and one that was missed is caught up with', async () => {
    const t = await pushed(), one = git('rev-parse', 'trunk'), two = commit('two'), three = commit('three');
    // `two` never arrived: `three` does not start from what the app runs, and is what the branch holds.
    await rig.ended((await t.push(two, three)).deployment.id);
    expect((await t.push(one, two)).ignored).toBe(`commit ${three.slice(0, 7)} is deployed already`);
    expect(await t.shas()).toEqual([one, three]);
    // The branch put back on purpose starts from what the app runs, and is followed.
    git('reset', '-q', '--hard', two);
    await rig.ended((await t.push(three, two)).deployment.id);
    expect(await t.shas()).toEqual([one, three, two]);
    await t.end();
  });

  dbTest('while the repository is down or silent nothing is queued, and the push can be sent again', async () => {
    const { PUSH } = await import('../api/apps');
    const t = await pushed(), one = git('rev-parse', 'trunk'), two = commit('older'), three = commit('newer'), was = { ...PUSH };
    const refused = { code: 'git_unreachable', error: 'the git server answered 503' };
    try {
      await t.from('broken');
      // Whether or not it starts from what the app runs, and one too long to name its commit.
      for (const [before, after] of [[one, two], [two, three], [one]]) expect(await t.push(before!, after)).toEqual(refused);
      await t.from('slow');
      const { asked, answer } = holdSlow(); // never answered in time
      PUSH.answerMs = 300;
      const waiting = t.push(one, two);
      await asked;
      expect(await waiting).toMatchObject({ code: 'git_unreachable', error: expect.stringContaining('nothing was deployed') });
      answer();
    } finally { Object.assign(PUSH, was); }
    expect(await t.shas()).toEqual([one]);
    // Up again: the old push brings what the branch holds.
    expect((await rig.ended((await t.push(one, two)).deployment.id)).commit.sha).toBe(three);
    await t.end();
  });

  dbTest('an older push still waiting for the repository when a newer one is queued does not go after it', async () => {
    const t = await pushed(), one = git('rev-parse', 'trunk'), two = commit('older');
    await t.from('slow');
    // The older push's answer is made while the branch is at `two`, and kept back until `three` is queued.
    const { asked, answer } = holdSlow({ madeFirst: true });
    const older = t.push(one, two);
    await asked;
    const three = commit('newer');
    slow = Promise.resolve();
    expect((await t.push(two, three)).deploying).toBe(true);
    answer();
    expect(await older).toEqual({ ok: true, ignored: `commit ${three.slice(0, 7)} is deployed already` });
    expect(await t.shas()).toEqual([one, three]);
    await t.end();
  });

  dbTest('a branch still where the push started is asked again; put back there for good, the push deploys nothing', async () => {
    const { PUSH } = await import('../api/apps');
    const t = await pushed(), one = git('rev-parse', 'trunk'), two = commit('caught up with'), was = { ...PUSH };
    try {
      Object.assign(PUSH, { answerMs: 5_000, againMs: 50 });
      git('reset', '-q', '--hard', one);
      const waiting = t.push(one, two);
      await Bun.sleep(200);
      expect(await t.shas()).toEqual([one]);
      git('reset', '-q', '--hard', two);
      await rig.ended((await waiting).deployment.id);
      // Put back, and that push followed: the first one again is refused, though it starts from what the app runs.
      git('reset', '-q', '--hard', one);
      await rig.ended((await t.push(two, one)).deployment.id);
      PUSH.answerMs = 300;
      expect((await t.push(one, two)).code).toBe('push_not_found');
    } finally { Object.assign(PUSH, was); }
    expect(await t.shas()).toEqual([one, two, one]);
    await t.end();
  });

  dbTest('a push whose deploy failed can be delivered again', async () => {
    const t = await pushed(), was = git('rev-parse', 'trunk'), now = commit('fails at first');
    rig.builds.set('*', { fail: 'the registry was away' });
    try { expect((await rig.ended((await t.push(was, now)).deployment.id)).status).toBe('failed'); } finally { rig.builds.delete('*'); }
    expect((await rig.ended((await t.push(was, now)).deployment.id)).status).toBe('live');
    expect(await t.shas()).toEqual([was, now, now]);
    await t.end();
  });
});

describe('a stop while a request waits', () => {
  for (const what of ['a deploy', 'a source edit', 'a rollback'] as const) {
    dbTest(`${what} does not undo it, and writes nothing`, async () => {
      const a = await rig.create('unused', 'wait', { source: { kind: 'git', repo: `${repo}/repo`, ref: 'trunk' } });
      await rig.ended(a.d);
      // The next release is of the slow repository, which answers at once for now.
      await rig.ended((await rig.call('PATCH', `/${a.id}`, { source: { kind: 'git', repo: `${repo}/slow`, ref: 'trunk' } })).body.deployment.id);
      await rig.settled(a.id);
      const { asked, answer } = holdSlow();
      const gate = slow;
      let waiting: Promise<{ status: number; body: any }>;
      if (what === 'a rollback') { // asks no repository: its body is what is slow
        const body = new ReadableStream({ async pull(c) { slowAsked(); await gate; c.enqueue(new TextEncoder().encode('{"to_release":1}')); c.close(); } }, { highWaterMark: 0 });
        waiting = Promise.resolve(rig.api.request(`/${a.id}/rollback`, { method: 'POST', body, duplex: 'half' } as RequestInit)).then(async (r) => ({ status: r.status, body: await r.json() }));
      } else {
        waiting = what === 'a deploy' ? rig.call('POST', `/${a.id}/deploy`) : rig.call('PATCH', `/${a.id}`, { source: { kind: 'git', repo: `${repo}/slow`, ref: 'feature/x' }, port: 9090 });
      }
      await asked;
      const before = await rig.app(a.id);
      expect((await rig.call('POST', `/${a.id}/stop`)).status).toBe(200);
      const stopped = await rig.app(a.id);
      answer();
      const r = await waiting;
      expect([r.status, r.body.code, r.body.error]).toEqual([409, 'app_stopped', 'the app was stopped meanwhile']);
      expect(await rig.app(a.id)).toMatchObject({ stopped_at: stopped.stopped_at, source: before.source, port: 8080, auto_deploy_hold: null });
      expect(await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).toHaveLength(2);
      // Asked again of the app as it now is, it is done.
      if (what === 'a deploy') expect((await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id)).status).toBe('live');
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    });
  }
});

dbTest('an app whose source is another each time its repository is read is answered, not kept waiting', async () => {
  const { act } = await import('./deploys');
  const a = await rig.create('web:1', 'moving');
  await rig.ended(a.d);
  const refs = ['trunk', 'v1', 'light', 'feature/x', 'trunk', 'v1'];
  let reads = 0;
  const e = await act(a.id, (x) => x.commitOf({ kind: 'git', repo: `${repo}/repo`, ref: refs[reads++]! })).catch((err) => err);
  expect([e.message, reads]).toEqual([expect.stringContaining('try again'), 4]);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

dbTest('a first release is of the source the app has when it is queued, at that source\'s commit', async () => {
  const { db } = await import('../db/client');
  const real = db.transaction.bind(db);
  let reached!: () => void, go!: () => void;
  const there = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { go = r; });
  const spy = spyOn(db, 'transaction').mockImplementationOnce((async (...args: any[]) => { reached(); await wait; return (real as any)(...args); }) as any);
  const slug = rig.slug();
  const creating = rig.call('POST', '/', { slug, port: 8080, source: { kind: 'git', repo: `${repo}/repo`, ref: 'trunk' } });
  await there;
  const [app] = await pg`SELECT id FROM apps WHERE slug = ${slug}`; // there already only when the two databases are apart
  if (app) expect((await rig.call('PATCH', `/${app.id}`, { source: { kind: 'git', repo: `${repo}/repo`, ref: 'v1' } })).status).toBe(200);
  go(); spy.mockRestore();
  const d = await rig.ended((await creating).body.deployment.id);
  expect([d.status, d.source.ref, d.commit.sha]).toEqual(['live', app ? 'v1' : 'trunk', app ? feature : git('rev-parse', 'trunk')]);
  await rig.call('DELETE', `/${d.app_id}`); await rig.settled(d.app_id);
});
