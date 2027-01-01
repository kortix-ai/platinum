// Apps: the login of an image's registry.
import { expect, test } from 'bun:test';
import { Platinum, type AppSource, type AppSourceView } from '../src/index.js';

test('a create, an edit and a deploy send the login as given, and no failure says the token', async () => {
  const bodies: unknown[] = [], token = 'giga"mark\n{}';
  let status = 200;
  const f = (async (_url: any, init?: any) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify(status === 200 ? { deployment: null } : { error: 'source.token needs source.username', code: 'bad_source' }), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const pt = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f, retries: 0 });
  const source: AppSource = { kind: 'image', image: 'r.example.com/acme/web:1', username: 'robot', token };
  await pt.apps.create({ slug: 'a', port: 1, source });
  await pt.apps.update('app_1', { source });
  await pt.apps.deploy('app_1', { source });
  await pt.apps.update('app_1', { source: { kind: 'image', image: source.image, token: null } });
  await pt.apps.update('app_1', { source: { kind: 'image', token: null } });
  expect(bodies).toEqual([{ slug: 'a', port: 1, source }, { source }, { source }, { source: { kind: 'image', image: source.image, token: null } }, { source: { kind: 'image', token: null } }]);
  status = 400;
  const e = await pt.apps.update('app_1', { source: { kind: 'image', image: source.image, token } }).catch((x) => x);
  expect(e.status).toBe(400);
  expect(Bun.inspect(e)).not.toContain('giga');
  const seen: AppSourceView = { kind: 'image', image: source.image, username: 'robot', has_token: true };
  expect(seen).not.toHaveProperty('token');
});
