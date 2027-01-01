// The login of an app's image as a request gives it: what is stored, what is refused, and that nothing says it again.
// Over the real routes and a real Postgres. Run: bun test src/apps/imageLoginApi.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let open: typeof import('../secrets').decrypt;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
  await pg`UPDATE hosts SET metadata = metadata || '{"ownStoreV":1,"registryLoginV":1}'::jsonb WHERE id = ${rig.host}`;
  ({ decrypt: open } = await import('../secrets'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const IMAGE = 'r.example.com/acme/web:1';
const src = (more: object = {}, image = IMAGE) => ({ kind: 'image', image, ...more });
const create = (source: object) => rig.call('POST', '/', { slug: rig.slug(), port: 8080, source });
const patch = (id: string, source: object) => rig.call('PATCH', `/${id}`, { source });
/** Who the app signs in as, and with what. */
const held = async (id: string) => { const { source: s } = await rig.app(id); return [s.username ?? null, s.token_enc ? open(s.token_enc) : null]; };
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

dbTest('a login is stored with a create, changed or kept by an edit and a deploy, and removed', async () => {
  const r = await create(src({ username: 'robot', token: 'one' }));
  expect(r.status).toBe(201);
  const id = r.body.id as string, first = await rig.ended(r.body.deployment.id);
  expect([first.status, first.source]).toEqual(['live', src({ username: 'robot' })]);
  expect(await held(id)).toEqual(['robot', 'one']);
  expect(rig.built.get(first.template_id)).toMatchObject({ op: 'template.build_from_image', login: true, store: 'own' });
  const got = (await rig.call('GET', `/${id}`)).body.source;
  expect(got).toEqual(src({ username: 'robot', has_token: true }));

  // A new password, whatever is in it, is no release. What a client read, sent back, changes nothing.
  const strange = '{\n  "key": "a:b\\"c é 🔑"\n}\n';
  for (const [source, then] of [
    [src({ username: 'robot', token: strange }), ['robot', strange]], [got, ['robot', strange]], [src(), ['robot', strange]],
    [src({ username: 'other', token: 'two' }), ['other', 'two']],
  ] as const) {
    const e = await patch(id, source);
    expect([e.status, e.body.deployment ?? null, await held(id)]).toEqual([200, null, [...then]]);
  }
  // By a deploy too, and with a new tag.
  const d = await rig.call('POST', `/${id}/deploy`, { source: src({ username: 'robot', token: 'three' }, 'r.example.com/acme/web:2') });
  expect([d.status, await held(id)]).toEqual([202, ['robot', 'three']]);
  await rig.ended(d.body.deployment.id);

  // A user name alone is for the login that is kept: not another's, and not for another repository.
  for (const bad of [src({ username: 'eve' }), src({ username: 'robot' }, 'evil.example.com/acme/web:1')]) {
    const e = await patch(id, bad);
    expect([e.status, e.body.code, e.body.error]).toEqual([400, 'bad_source', 'source.username needs source.token, the password or access token that goes with it']);
    expect(await held(id)).toEqual(['robot', 'three']);
  }
  expect((await patch(id, src({ token: null }, 'r.example.com/acme/web:2'))).status).toBe(200);
  expect(await held(id)).toEqual([null, null]);
  expect((await rig.call('GET', `/${id}`)).body.source).toEqual(src({}, 'r.example.com/acme/web:2'));
  await remove(id);
});

dbTest('a login is removed from the image the app has by then: a deploy of another is not undone, and nothing is deployed', async () => {
  const id = (await create(src({ username: 'robot', token: 'one' }))).body.id as string;
  await rig.settled(id);
  const gone = { kind: 'image', token: null }, two = src({}, 'r.example.com/acme/web:2');
  const images = async () => (await pg`SELECT source->>'image' AS image FROM app_deployments WHERE app_id = ${id} ORDER BY seq`).map((d) => d.image);
  const source = async () => (await rig.call('GET', `/${id}`)).body.source;

  // Whoever removes it has read web:1. Then a deploy of web:2 waits for the app, and the edit behind it.
  expect((await source()).image).toBe(IMAGE);
  let both!: [ReturnType<typeof patch>, ReturnType<typeof patch>];
  await pg.begin(async (t) => {
    await t`SELECT 1 FROM apps WHERE id = ${id} FOR UPDATE`;
    const waiting = async (n: number) => {
      for (const until = Date.now() + 10_000; Date.now() < until; await Bun.sleep(20)) {
        const [w] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (w!.n >= n) return;
      }
      throw new Error(`no ${n} wait for the app`);
    };
    const deploy = rig.call('POST', `/${id}/deploy`, { source: two });
    await waiting(1);
    both = [deploy, patch(id, gone)];
    await waiting(2);
  });
  const [d, e] = await Promise.all(both);
  expect([d.status, e.status, e.body.deployment ?? null, e.body.redeploy_queued]).toEqual([202, 200, null, false]);
  expect([await source(), await held(id), await images()]).toEqual([two, [null, null], [IMAGE, two.image]]);
  await rig.settled(id);

  // Nor does it ship what the app says and no release has yet.
  await patch(id, src({ username: 'robot', token: 'two' }, two.image));
  await pg`UPDATE apps SET source = jsonb_set(source, '{image}', '"r.example.com/acme/web:3"') WHERE id = ${id}`;
  expect((await patch(id, gone)).body).toMatchObject({ redeploy_queued: false, source: src({}, 'r.example.com/acme/web:3') });
  expect(await images()).toEqual([IMAGE, two.image]);

  // The same for a new login, one changed or sent back with the image the app has.
  const three = src({}, 'r.example.com/acme/web:3');
  for (const more of [{ username: 'robot', token: 'three' }, { username: 'robot', token: 'four' }, { username: 'robot' }, {}, { token: null }]) {
    const r = await patch(id, { ...three, ...more });
    expect([r.status, r.body.redeploy_queued, r.body.deployment ?? null], JSON.stringify(more)).toEqual([200, false, null]);
  }
  expect(await images()).toEqual([IMAGE, two.image]);
  // With a setting that a release has, it is deployed, with what waited.
  const port = await rig.call('PATCH', `/${id}`, { source: { ...three, username: 'robot', token: 'five' }, port: 8081 });
  expect([port.status, port.body.redeploy_queued]).toEqual([200, true]);
  expect(await images()).toEqual([IMAGE, two.image, three.image]);
  await rig.settled(id);

  // An app without a login, of any kind, is refused, with the whole edit. Only an edit can leave the image out, and only so.
  const none = [400, 'no_image_login', 'this app has no image login, so nothing was changed'];
  const sources = [{ kind: 'image', image: IMAGE }, { kind: 'git', repo: 'https://git.example.com/a/b', token_enc: { n: 'n', c: 'c' } }, { kind: 'source', context_s3_key: 'k' }, { kind: 'static', bundle_s3_key: 'k' }];
  for (const had of sources) {
    await pg`UPDATE apps SET source = ${pg.json(had)} WHERE id = ${id}`;
    const r = await rig.call('PATCH', `/${id}`, { name: 'Shop', source: gone }), now = await rig.app(id);
    expect([[r.status, r.body.code, r.body.error], now.source, now.name]).toEqual([none, had, null]);
  }
  for (const r of [await patch(id, { kind: 'image' }), await patch(id, { kind: 'image', username: 'robot', token: 'x' }), await create(gone), await rig.call('POST', `/${id}/deploy`, { source: gone })]) {
    expect([r.status, r.body.error]).toEqual([400, expect.stringMatching(/^source\.image: /)]);
  }
  await pg`UPDATE apps SET source = ${pg.json(two)} WHERE id = ${id}`;
  expect(await images()).toEqual([IMAGE, two.image, three.image]);
  await remove(id);
});

dbTest('an image with a login is as long as a build takes, written out: one more is refused when the login is stored or kept', async () => {
  // Written out it starts with docker.io/library/, 18 characters more.
  const long = (n: number) => `web:${'t'.repeat(100)}`.padStart(n - 18, 'w');
  const bad = [400, 'bad_source', 'the image is 257 characters written out as docker.io/…, and at most 256 are taken'];
  const no = await create(src({ username: 'robot', token: 'one' }, long(257)));
  expect([no.status, no.body.code, no.body.error]).toEqual(bad);
  const r = await create(src({ username: 'robot', token: 'one' }, long(256)));
  expect(r.status).toBe(201);
  const id = r.body.id as string;
  expect((await rig.ended(r.body.deployment.id)).status).toBe('live');
  // The same repository with a longer tag, and the login that is kept.
  const longer = long(256).replace(':', ':t');
  for (const source of [src({}, longer), src({ username: 'robot' }, longer)]) {
    const e = await patch(id, source);
    expect([e.status, e.body.code, e.body.error]).toEqual(bad);
  }
  expect(await held(id)).toEqual(['robot', 'one']);
  // Without a login it is sent as it was typed, so it is no longer than that.
  expect((await patch(id, src({ token: null }, longer))).status).toBe(200);
  await remove(id);
});

dbTest('nothing says the password again: no answer, refusal, line of the log or row, and what cannot be used is refused', async () => {
  const mark = `mark${crypto.randomUUID().replaceAll('-', '')}`, basic = btoa(`robot:${mark}`);
  const answers: unknown[] = [], said: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => spyOn(console, k).mockImplementation((...a: unknown[]) => { said.push(Bun.inspect(a)); }));
  try {
    const a = await create(src({ username: 'robot', token: mark }));
    const id = a.body.id as string;
    answers.push(a, await rig.ended(a.body.deployment.id));

    const refused: [string, object][] = [
      ['needs source.username', src({ token: mark })],
      ['has no colon', src({ username: 'ro:bot', token: mark })],
      ['has no colon', src({ username: 'ro\nbot', token: mark })],
      ['at most 4096', src({ username: 'robot', token: mark.repeat(200) })],
      ['has no NUL', src({ username: 'robot', token: `${mark}\0` })],
      ['source.token', src({ username: 'robot', token: '' })],
      ['source.token', src({ username: 'robot', token: { [mark]: mark } })],
      ['source.username', src({ username: ['robot'], token: mark })],
      ['which repository', src({ username: 'robot', token: mark }, 'R.example.com/Acme/Web:1')],
      ['which repository', src({ username: 'robot', token: mark }, `r.example.com/acme/web@sha256:abc`)],
      ['spaces', src({ username: 'robot', token: mark }, 'r.example.com/acme/web :1')],
    ];
    const before = await held(id);
    for (const [why, source] of refused) {
      for (const r of [await create(source), await patch(id, source), await rig.call('POST', `/${id}/deploy`, { source })]) {
        expect([r.status, r.body.error], JSON.stringify(source).slice(0, 80)).toEqual([400, expect.stringContaining(why)]);
        answers.push(r);
      }
    }
    expect(await held(id)).toEqual(before);
    // A body that is no JSON is answered with the word the parser stopped at, to who sent it. It is kept nowhere either.
    for (const text of [`{"source":{"token":${mark}}}`, `{"source":{"token":"${mark}`, `{"source":{"token":"${mark}\n"}}`]) {
      const r = await rig.api.request(`/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: text });
      expect(r.status).toBe(400);
    }

    answers.push(await patch(id, src({ username: 'robot', token: `${mark}2` })));
    const d = await rig.call('POST', `/${id}/deploy`, { source: src({ username: 'robot', token: `${mark}3` }, 'r.example.com/acme/web:2') });
    answers.push(d, await rig.ended(d.body.deployment.id));
    for (const path of ['/', `/${id}`, `/${id}/deployments`, `/${id}/deployments/${d.body.deployment.id}`, `/${id}/deployments/${d.body.deployment.id}/logs`]) answers.push(await rig.call('GET', path));
    await (await import('../audit')).flushAudit();

    const holds = (text: string) => text.includes(mark) || text.includes(basic);
    expect(answers.map((x) => JSON.stringify(x)).filter(holds)).toEqual([]);
    expect(said.filter(holds)).toEqual([]);
    const found: string[] = [];
    const tables = await pg`SELECT schemaname AS s, tablename AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`;
    expect(tables.length).toBeGreaterThan(100);
    for (const { s, t } of tables) {
      const [n] = await pg`SELECT count(*)::int AS n FROM ${pg(s)}.${pg(t)} x WHERE x::text LIKE ${`%${mark}%`} OR x::text LIKE ${`%${basic}%`}`;
      if (n!.n) found.push(t);
    }
    expect(found).toEqual([]);
    expect(await held(id)).toEqual(['robot', `${mark}3`]);
    await remove(id);
  } finally { for (const s of spies) s.mockRestore(); }
});
