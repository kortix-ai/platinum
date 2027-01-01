// env_mode 'merge' over the real routes and a real Postgres (apps/testRig.ts says
// what stands in for a host). Run: bun test src/apps/envMerge.int.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { eq } from 'drizzle-orm';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const { decryptEnv, sealEnv } = await import('./env');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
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

  dbTest('a variable named __proto__ is refused on create and on an edit of either mode, and nothing of the edit is kept', async () => {
    const send = async (method: string, path: string, body: string) => {
      const r = await rig.api.request(path, { method, headers: { 'content-type': 'application/json' }, body });
      return { status: r.status, body: await r.json() as any };
    };
    const env = '{"__proto__":{"value":"x"},"OTHER":{"value":"y"}}';
    const none = await send('POST', '/', `{"slug":"${rig.slug()}","port":80,"runtime_env":${env}}`);
    expect(none.status).toBe(400);
    expect(none.body.error).toContain('__proto__');
    const a = (await rig.call('POST', '/', { slug: rig.slug(), port: 80, runtime_env: { MODE: { value: 'a' } } })).body;
    for (const mode of ['', '"env_mode":"replace",', '"env_mode":"merge",']) {
      for (const field of ['runtime_env', 'build_env']) {
        const r = await send('PATCH', `/${a.id}`, `{${mode}"${field}":${env}}`);
        expect(r.status).toBe(400);
        expect(r.body.error).toContain('__proto__ cannot be a variable name');
      }
    }
    expect(decryptEnv((await rig.app(a.id)).runtime_env)).toEqual({ MODE: 'a' });
    await rig.call('DELETE', `/${a.id}`);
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
    // Its release is as old: an app that differs from its newest release has an edit to ship.
    await pg`UPDATE app_deployments SET build_env = ${pg.json({ OLD: 'plain', B: 'b' })} WHERE app_id = ${a.id}`;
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

  dbTest('secrets sealed again are no edit: nothing is deployed, and the next edit of a variable still uses the image already built', async () => {
    const run = { RELEASE: { value: 'one' }, TOKEN: { value: 's3cr3t-value', secret: true } }, build = { NPM: { value: 'npm-s3cret', secret: true } };
    const a = await rig.create('web:1', 'one', { runtime_env: run, build_env: build });
    const v1 = await rig.ended(a.d);
    expect(v1.status).toBe('live');
    await pg`UPDATE apps SET runtime_env = ${pg.json(sealEnv(run) as any)}, build_env = ${pg.json(sealEnv(build) as any)} WHERE id = ${a.id}`;
    // Any edit asks whether the app is what its newest release was made from. So does setting a secret to what it is.
    for (const body of [{ name: 'renamed' }, { env_mode: 'merge', runtime_env: { TOKEN: { value: 's3cr3t-value', secret: true } } }]) {
      const r = await rig.call('PATCH', `/${a.id}`, body);
      expect([r.status, r.body.redeploy_queued]).toEqual([200, false]);
    }
    const r = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { TOKEN: { value: 'another-value', secret: true } } });
    expect([r.status, r.body.redeploy_queued]).toEqual([200, true]);
    const v2 = await rig.ended(r.body.deployment.id);
    expect([v2.status, v2.trigger, v2.template_id]).toEqual(['live', 'env', v1.template_id]);
    expect(decryptEnv(v2.env_snapshot)).toEqual({ RELEASE: 'one', TOKEN: 'another-value' });
    // Another build variable is another build.
    const b = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', build_env: { NPM: { value: 'npm-other', secret: true } } });
    const v3 = await rig.ended(b.body.deployment.id);
    expect([v3.status, v3.template_id === v1.template_id]).toEqual(['live', false]);
    const [{ builtImages }, { db }, { appDeployments, apps }] = await Promise.all([import('./worker'), import('../db/client'), import('./schema')]);
    // However many releases had only a variable changed, each image is read once, and an older one is still found.
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, config, status, trigger, env_snapshot, build_env, build_key, template_id)
      SELECT id || '-' || n, app_id, org_id, seq + 100 + n, source, config, 'failed', 'env', env_snapshot, build_env, build_key, template_id FROM app_deployments, generate_series(1, 200) n WHERE id = ${v3.id}`;
    const [d] = await db.select().from(appDeployments).where(eq(appDeployments.id, v3.id)), [app] = await db.select().from(apps).where(eq(apps.id, a.id));
    expect((await builtImages({ ...d!, id: 'another' }, app!)).map((i) => i.templateId)).toEqual([v3.template_id, v1.template_id]);
    const back = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', build_env: { NPM: { value: 'npm-s3cret', secret: true } } });
    const v4 = await rig.ended(back.body.deployment.id);
    expect([v4.status, v4.template_id]).toEqual(['live', v1.template_id]);
    // Who wants a new release of the same thing asks for one.
    const again = await rig.call('POST', `/${a.id}/deploy`);
    expect([again.status, (await rig.ended(again.body.deployment.id)).status]).toEqual([202, 'live']);
    await done(a.id);
  });

  dbTest('a stored secret that cannot be opened deploys nothing by itself, and setting it again does', async () => {
    const a = await rig.create('web:1', 'one', { runtime_env: { RELEASE: { value: 'one' }, TOKEN: { value: 's3cr3t-value', secret: true } } });
    expect((await rig.ended(a.d)).status).toBe('live');
    const lost = { RELEASE: { value: 'one' }, TOKEN: { secret: { n: Buffer.alloc(12).toString('base64'), c: Buffer.alloc(40).toString('base64') } } };
    await pg`UPDATE apps SET runtime_env = ${pg.json(lost)} WHERE id = ${a.id}`;
    await pg`UPDATE app_deployments SET env_snapshot = ${pg.json(lost)} WHERE app_id = ${a.id}`;
    const named = await rig.call('PATCH', `/${a.id}`, { name: 'renamed' });
    expect([named.status, named.body.redeploy_queued]).toEqual([200, false]);
    const set = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { TOKEN: { value: 's3cr3t-value', secret: true } } });
    expect([set.status, set.body.redeploy_queued]).toEqual([200, true]);
    expect((await rig.ended(set.body.deployment.id)).status).toBe('live');
    await done(a.id);
  });
});
