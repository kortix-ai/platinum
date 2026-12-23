// `pt billing packs` and `buy` against a mock API: buy asks for one checkout page and nothing else, and opens it only for a person.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const LINK = 'https://pay.test/c/pay/cs_test_a1B2c3D4#fidkdWxOYHwnPyd1blpx%2Fx';
const PACKS = {
  packs: [{ id: 'starter', usd: 10, bonus_pct: 0, credit_usd: 10 }, { id: 'scale', usd: 200, bonus_pct: 5, credit_usd: 210 }],
  custom: { enabled: true, min_usd: 5, max_usd: 1000 },
};
let server: ReturnType<typeof Bun.serve>;
let seen: unknown[] = [], dir = '';

beforeAll(() => {
  // A browser that writes down what it was asked to open.
  dir = mkdtempSync(join(tmpdir(), 'pt-buy-'));
  for (const name of ['xdg-open', 'open']) {
    writeFileSync(join(dir, name), '#!/bin/sh\nprintf %s "$1" > "$OPENED.part" && mv "$OPENED.part" "$OPENED"\n');
    chmodSync(join(dir, name), 0o755);
  }
  server = Bun.serve({ port: 0, async fetch(req) {
    const p = new URL(req.url).pathname;
    if (!p.startsWith('/v1/')) return new Response(null, { status: 404 });
    const body = req.method === 'POST' ? await req.json() : undefined;
    seen.push([req.method, p, ...(body ? [body] : [])]);
    if (p === '/v1/billing/credit-packs') return Response.json(PACKS);
    if (body?.pack_id === 'nope') return Response.json({ error: "unknown credit pack 'nope'", code: 'bad_request' }, { status: 400 });
    return Response.json({ url: LINK, order_id: 'ord_1' });
  } });
});
afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { seen = []; });

const env = (opened: string) => {
  const { CI: _, SSH_CONNECTION: __, ...rest } = process.env;
  return { ...rest, PATH: `${dir}:${process.env.PATH}`, OPENED: join(dir, opened), PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` };
};
async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'billing', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: env('piped') });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

test('packs lists each pack with what it costs and gives, and the range of a custom amount', async () => {
  const r = await pt('packs');
  expect(r.out.trim().split('\n').map((l) => l.trim().split(/\s+/))).toEqual([['ID', 'PRICE', 'BONUS', 'CREDIT'], ['starter', '$10', '0%', '$10'], ['scale', '$200', '5%', '$210']]);
  expect(r.err).toContain('from $5 to $1000');
  expect(JSON.parse((await pt('packs', '-o', 'json')).out)).toEqual(PACKS);
}, 30_000);

test('buy asks for one checkout page, prints its link alone on stdout, and opens nothing without a terminal', async () => {
  const pack = await pt('buy', '--pack', 'starter');
  expect([pack.code, pack.out]).toEqual([0, LINK + '\n']);
  expect(pack.err).toContain('nothing is charged until someone pays');
  expect(JSON.parse((await pt('buy', '--amount', '25.50', '-o', 'json')).out)).toEqual({ url: LINK, order_id: 'ord_1' });
  expect(seen).toEqual([['POST', '/v1/billing/checkout', { pack_id: 'starter' }], ['POST', '/v1/billing/checkout', { amount_usd: 25.5 }]]);
  expect(existsSync(join(dir, 'piped'))).toBe(false);
}, 30_000);

test('on a terminal buy opens the page, unless --no-browser, --no-input or CI says there is nobody', async () => {
  const run = async (opened: string, more: string[], extra: Record<string, string> = {}) => {
    const p = Bun.spawn(['python3', '-c', 'import pty,sys; pty.spawn(sys.argv[1:])', process.execPath, MAIN, 'billing', 'buy', '--pack', 'starter', ...more], { stdin: 'ignore', stdout: 'pipe', env: { ...env(opened), ...extra } });
    expect(await new Response(p.stdout).text()).toContain(LINK);
  };
  await Promise.all([run('person', []), run('no-browser', ['--no-browser']), run('no-input', ['--no-input']), run('ci', [], { CI: 'true' })]);
  for (let i = 0; i < 100 && !existsSync(join(dir, 'person')); i++) await Bun.sleep(50);
  expect(readFileSync(join(dir, 'person'), 'utf8')).toBe(LINK);
  expect(['no-browser', 'no-input', 'ci'].filter((f) => existsSync(join(dir, f)))).toEqual([]);
}, 30_000);

test('a purchase that is not clear, or a line with anything extra, asks for no page, and the API\'s refusal is shown', async () => {
  const wrong = [[], ['--amount', '25', '--pack', 'starter'], ['--pack', ''], ['--amount', ''], ['--amount', '$25'], ['--amount', '1,000'], ['--amount', '0'], ['--amount', '-5'],
    ['--amount', '10.005'], ['--amount', '1e400'], ['--amount', '5', '--amount', '6'], ['--pack', 'a', '--pack', 'b'],
    ['--pack', 'starter', '--dry-run'], ['--pack', 'starter', '-n'], ['--amount', '25', '50'], ['-amount', '25'], ['--pack', 'starter', '--no-browser=maybe'], ['--pack', 'starter', '-o', 'jsn']];
  const codes = await Promise.all(wrong.map(async (flags) => (await pt('buy', ...flags)).code));
  expect([codes, seen]).toEqual([wrong.map(() => 1), []]);
  const r = await pt('buy', '--pack', 'nope');
  expect([r.code, r.err.includes("(400) unknown credit pack 'nope' [bad_request]")]).toEqual([1, true]);
}, 30_000);
