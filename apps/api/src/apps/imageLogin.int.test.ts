// An app whose image needs a login, over the real routes and a real Postgres. No route takes one yet, so it is written
// into the app's row. Run: bun test src/apps/imageLogin.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let seal: typeof import('../secrets').encrypt, open: typeof import('../secrets').decrypt;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
  await pg`UPDATE hosts SET metadata = metadata || '{"ownStoreV":1,"registryLoginV":1}'::jsonb WHERE id = ${rig.host}`;
  ({ encrypt: seal, decrypt: open } = await import('../secrets'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const PASSWORD = `mark-${crypto.randomUUID()}`;
const login = async (id: string, username: string, password: string) =>
  pg`UPDATE apps SET source = source || ${pg.json({ username, token_enc: seal(password) })}::jsonb WHERE id = ${id}`;
const image = (ref: string) => ({ source: { kind: 'image', image: ref } });
/** Who the app signs in as, and with what. */
const held = async (id: string) => { const { source: s } = await rig.app(id); return [s.username ?? null, s.token_enc ? open(s.token_enc) : null]; };
/** No release of the app has the password, sealed or not. */
const noneInReleases = async (id: string) => expect((await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${id} AND (source ? 'token_enc' OR to_jsonb(app_deployments)::text LIKE ${`%${PASSWORD}%`})`)[0]!.n).toBe(0);

dbTest('the login is the app\'s: shown without its password, in no release, and a new one is no edit', async () => {
  const a = await rig.create('r.example.com/acme/web:1', 'one');
  const v1 = await rig.ended(a.d);
  await login(a.id, 'robot', PASSWORD);

  const got = (await rig.call('GET', `/${a.id}`)).body;
  expect(got.source).toEqual({ kind: 'image', image: 'r.example.com/acme/web:1', username: 'robot', has_token: true });
  // Neither a new password nor the same source sent again starts a deploy.
  expect((await rig.call('PATCH', `/${a.id}`, image('r.example.com/acme/web:1'))).body.deployment ?? null).toBeNull();
  expect(await held(a.id)).toEqual(['robot', PASSWORD]);

  // A variable runs the image that is there: no login is needed for it.
  const v2 = await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'two' } } })).body.deployment.id);
  expect([v2.status, v2.template_id]).toEqual(['live', v1.template_id]);
  expect(v2.source).toEqual({ kind: 'image', image: 'r.example.com/acme/web:1', username: 'robot' });
  const said = JSON.stringify([got, (await rig.call('GET', `/${a.id}/deployments`)).body, (await rig.call('GET', `/${a.id}/deployments/${v2.id}`)).body, (await rig.call('GET', '/')).body]);
  expect(said).not.toContain(PASSWORD);
  expect(said).not.toContain('token_enc');
  await noneInReleases(a.id);

  await rig.call('DELETE', `/${a.id}`);
  expect(await held(a.id)).toEqual(['robot', null]);
  await rig.settled(a.id);
});

dbTest('it stays with its repository: a new tag keeps it, another repository loses it, by an edit, a deploy and a rollback', async () => {
  const a = await rig.create('acme/web:1', 'one');
  const v1 = await rig.ended(a.d);
  await login(a.id, 'robot', PASSWORD);
  // The same repository, written out.
  const v2 = await rig.ended((await rig.call('PATCH', `/${a.id}`, image('docker.io/acme/web:2'))).body.deployment.id);
  expect(v2.source).toEqual({ kind: 'image', image: 'docker.io/acme/web:2', username: 'robot' });
  // Back to a release from before there was a login: the app keeps its own.
  await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: v1.seq })).body.deployment.id);
  expect((await rig.app(a.id)).source.image).toBe('acme/web:1');
  expect(await held(a.id)).toEqual(['robot', PASSWORD]);

  for (const other of ['evil.example.com/acme/web:1', 'acme/web2:1', 'acme/web/x:1']) {
    await login(a.id, 'robot', PASSWORD);
    await pg`UPDATE apps SET source = source || '{"image":"acme/web:1"}'::jsonb WHERE id = ${a.id}`;
    await rig.ended(await rig.deploy(a.id, other));
    expect([other, ...await held(a.id)]).toEqual([other, null, null]);
  }
  await login(a.id, 'third', 'other');
  await rig.ended((await rig.call('PATCH', `/${a.id}`, image('acme/web:3'))).body.deployment.id);
  expect(await held(a.id)).toEqual([null, null]);

  // Back to a release that needed a login: it says so, and the app has none. What a client reads there it can send back.
  const r = await rig.call('POST', `/${a.id}/rollback`, { to_release: v2.seq });
  expect(r.status).toBe(202);
  expect((await rig.ended(r.body.deployment.id)).source).toEqual({ kind: 'image', image: 'docker.io/acme/web:2', username: 'robot' });
  expect(await held(a.id)).toEqual([null, null]);
  const { source } = (await rig.call('GET', `/${a.id}`)).body;
  expect(source).toEqual({ kind: 'image', image: 'docker.io/acme/web:2' });
  const same = await rig.call('PATCH', `/${a.id}`, { source });
  expect([same.status, same.body.deployment ?? null]).toEqual([200, null]);
  await noneInReleases(a.id);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});
