// The files in apps/api/templates and what a file may say. The images themselves are asked for by
// scripts/check-app-templates.ts. Run: bun test src/apps/templates.test.ts
import { expect, mock, test } from 'bun:test';

mock.module('../db/client', () => ({ db: {}, sql: {}, url: '' }));
const { answersRefusal, appTemplates, fillIn, parseTemplate, templateView } = await import('./templates');

const GOOD = `name = "Shop"
about = "Sells things"
docs = "https://example.com/docs"
image = "docker.io/acme/shop:1.2.3"
port = 3000
health_path = "/healthz"
cpu = 1
ram = 512
sleep = 0
access = "password"
`;
const why = (text: string, id = 'shop') => { try { parseTemplate(id, text); return 'taken'; } catch (e) { return (e as Error).message; } };
const but = (line: string) => GOOD.replace(new RegExp(`^${line.split(' ')[0]} = .*$`, 'm'), line);

test('every template file is a good one', () => {
  expect(appTemplates().length).toBeGreaterThan(0);
  expect(new Set(appTemplates().map((t) => t.name)).size).toBe(appTemplates().length);
});

test('is shown in the words of the API, with what a deploy has to be given', () => {
  const t = parseTemplate('shop', `${GOOD}[env]\nLOG_LEVEL = "info"\nDATABASE_URL = { ask = "The address of a database" }\n`);
  expect(templateView(t)).toEqual({
    id: 'shop', name: 'Shop', about: 'Sells things', docs: 'https://example.com/docs', image: 'docker.io/acme/shop:1.2.3', port: 3000, health_path: '/healthz',
    cpu: 1, ram_mb: 512, sleep_after_minutes: 0, access_mode: 'password', asks: [{ key: 'DATABASE_URL', ask: 'The address of a database' }], note: null,
  });
});

test('a file that could not be deployed as it is, or that nobody decided on, is refused by name', () => {
  expect(why(GOOD)).toBe('taken');
  for (const [text, says] of [
    ['name = ', 'not valid TOML'],
    [but('image = "docker.io/acme/shop"'), 'must be pinned'],
    [but('image = "docker.io/acme/shop:latest"'), 'must be pinned'],
    [but('image = "localhost:5000/shop"'), 'must be pinned'],
    [but('ram = 128'), 'an app needs at least'],
    [but('cpu = 64'), 'cpu'],
    [but('port = 0'), 'port'],
    [but('health_path = "healthz"'), 'health_path'],
    [but('docs = "http://example.com"'), 'docs'],
    [but('access = "open"'), 'access'],
    [GOOD.replace(/^access.*\n/m, ''), 'access'],
    [`${GOOD}volumes = ["a:/data"]\n`, 'volumes'],
    [`${GOOD}[env]\nDATABASE_URL = { database = "postgres" }\n`, 'env.DATABASE_URL'],
    [`${GOOD}[env]\n"A-B" = "x"\n`, 'env.A-B'],
  ]) expect([text, why(text!)]).toEqual([text, expect.stringContaining(says!)]);
  for (const id of ['Shop', 'a_b', '-a', 'a--b', 'x'.repeat(41)]) expect([id, why(GOOD, id)]).toEqual([id, expect.stringContaining('the name of its file')]);
});

test('a secret is never in a file, and the message does not repeat it', () => {
  for (const line of ['ADMIN_PASSWORD = "hunter22"', 'api_key = "hunter22"', 'DB = "postgres://me:hunter22@db.example.com/x"']) {
    const said = why(`${GOOD}[env]\n${line}\n`);
    expect([line, said]).toEqual([line, expect.stringContaining('a secret is never in the file')]);
    expect(said).not.toContain('hunter22');
  }
  expect(why(`${GOOD}[env]\nADMIN_PASSWORD = { ask = "One you choose" }\nKEYBOARD = "de"\n`)).toBe('taken');
});

test('is filled in with the answers, the address and values made for this app alone, which are told once', () => {
  const t = parseTemplate('shop', `${GOOD}[env]\nLOG_LEVEL = "info"\nDB = { ask = "A database" }\nSESSION_KEY = { generate = "hex32" }\nBASE = { url = true }\n`);
  const { settings, generated } = fillIn(t, { DB: 'postgres://x' }, 'https://shop.apps.example.com');
  expect(settings).toMatchObject({ source: { kind: 'image', image: t.image }, port: 3000, access_mode: 'password', access_secret: generated.access_secret });
  expect(settings.runtime_env).toEqual({
    LOG_LEVEL: { value: 'info' }, DB: { value: 'postgres://x', secret: true }, SESSION_KEY: { value: generated.env.SESSION_KEY, secret: true }, BASE: { value: 'https://shop.apps.example.com' },
  });
  expect(generated).toEqual({ env: { SESSION_KEY: expect.stringMatching(/^[0-9a-f]{64}$/) }, access_secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(fillIn(t, { DB: 'x' }, '').generated.env).not.toEqual(generated.env);
  // One that was given is not repeated, and a public app has none.
  expect(fillIn(t, { DB: 'x' }, '', 'my own secret')).toMatchObject({ settings: { access_secret: 'my own secret' }, generated: { env: {} } });
  expect(fillIn(t, { DB: 'x' }, '', 'my own secret').generated).not.toHaveProperty('access_secret');
  expect(fillIn({ ...t, access: 'public', env: {} }, {}, '').generated).toEqual({ env: {} });
});

test('takes exactly the answers it asks for, and no message repeats one', () => {
  const t = parseTemplate('shop', `${GOOD}[env]\nLOG_LEVEL = "info"\nDB = { ask = "A database" }\n`);
  expect(answersRefusal(t, { DB: 'postgres://x' })).toBeNull();
  for (const given of [{}, { DB: '' }, { DB: '  ' }] as Record<string, string>[]) expect(answersRefusal(t, given)).toMatchObject({ code: 'template_needs_env', missing: [{ key: 'DB', ask: 'A database' }] });
  const said = answersRefusal(t, { DB: 'x', LOG_LEVEL: 'hunter22' });
  expect(said).toMatchObject({ code: 'template_env_unknown', unknown: ['LOG_LEVEL'] });
  expect(JSON.stringify(said)).not.toContain('hunter22');
});

test('who may open each one, and what it asks for, is decided here', () => {
  expect(Object.fromEntries(appTemplates().map((t) => [t.id, [t.access, ...templateView(t).asks.map((a) => a.key)].join(' ')]))).toEqual({
    excalidraw: 'public',
    gotenberg: 'token',
    searxng: 'password',
    hasura: 'public HASURA_GRAPHQL_DATABASE_URL',
    miniflux: 'public DATABASE_URL',
    umami: 'password DATABASE_URL',
  });
});
