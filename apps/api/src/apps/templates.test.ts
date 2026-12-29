// The files in apps/api/templates and what a file may say. The images themselves are asked for by
// scripts/check-app-templates.ts. Run: bun test src/apps/templates.test.ts
import { expect, mock, test } from 'bun:test';

mock.module('../db/client', () => ({ db: {}, sql: {}, url: '' }));
const { appTemplates, parseTemplate, templateView } = await import('./templates');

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
    cpu: 1, ram_mb: 512, sleep_after_minutes: 0, access_mode: 'password', asks: [{ key: 'DATABASE_URL', ask: 'The address of a database' }],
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
