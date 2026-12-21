// env_mode 'merge' over the real routes and a real Postgres (apps/testRig.ts says
// what stands in for a host). Run: bun test src/apps/envMerge.int.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const { decryptEnv } = await import('./env');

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
});
