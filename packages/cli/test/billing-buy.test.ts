// `pt billing packs` and `buy` against a mock API: buy asks for one checkout page and nothing else, and opens it only for a person.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const LINK = 'https://checkout.stripe.com/c/pay/cs_test_a1B2c3D4#fidkdWxOYHwnPyd1blpx%2Fx';
const PACKS = {
  packs: [{ id: 'starter', usd: 10, bonus_pct: 0, credit_usd: 10 }, { id: 'scale', usd: 200, bonus_pct: 5, credit_usd: 210 }],
  custom: { enabled: true, min_usd: 5, max_usd: 1000 },
};
let server: ReturnType<typeof Bun.serve>;
let seen: unknown[] = [], dir = '', link: unknown = LINK, state: unknown;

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
    const session = p.split('/checkout-session/')[1];
    if (session === 'cs_test_stateless') return Response.json(state);
    if (session === 'cs_test_other') return Response.json({ error: 'unknown checkout session', code: 'not_found' }, { status: 404 });
    if (session) return Response.json({ state: session.slice('cs_test_'.length), ...(session.endsWith('open') ? { resume_url: LINK } : {}) });
    if (body?.pack_id === 'nope') return Response.json({ error: "unknown credit pack 'nope'", code: 'bad_request' }, { status: 400 });
    return Response.json({ url: link, order_id: 'ord_1' });
  } });
});
afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { seen = []; link = LINK; });

const env = (opened: string) => {
  const { CI: _, SSH_CONNECTION: __, ...rest } = process.env;
  return { ...rest, PATH: `${dir}:${process.env.PATH}`, OPENED: join(dir, opened), PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', NODE_ENV: 'production', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` };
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
  expect(pack.err).not.toMatch(/seconds|arrive/);
  expect(JSON.parse((await pt('buy', '--amount', '25.50', '-o', 'json')).out)).toEqual({ url: LINK, order_id: 'ord_1' });
  expect(seen).toEqual([['POST', '/v1/billing/checkout', { pack_id: 'starter' }], ['POST', '/v1/billing/checkout', { amount_usd: 25.5 }]]);
  expect(existsSync(join(dir, 'piped'))).toBe(false);
}, 30_000);

/** `buy` on a terminal, with what it opens written to the file `opened`. */
async function onTerminal(opened: string, more: string[], extra: Record<string, string> = {}, python = 'python3') {
  const p = Bun.spawn([python, '-c', 'import pty,sys; pty.spawn(sys.argv[1:])', process.execPath, MAIN, 'billing', 'buy', '--pack', 'starter', ...more], { stdin: 'ignore', stdout: 'pipe', env: { ...env(opened), ...extra } });
  return new Response(p.stdout).text();
}

test('on a terminal buy opens the page, unless --no-browser, --no-input or CI says there is nobody', async () => {
  const run = async (...a: Parameters<typeof onTerminal>) => expect(await onTerminal(...a)).toContain(LINK);
  await Promise.all([run('person', []), run('no-browser', ['--no-browser']), run('no-input', ['--no-input']), run('ci', [], { CI: 'true' })]);
  for (let i = 0; i < 100 && !existsSync(join(dir, 'person')); i++) await Bun.sleep(50);
  expect(readFileSync(join(dir, 'person'), 'utf8')).toBe(LINK);
  expect(['no-browser', 'no-input', 'ci'].filter((f) => existsSync(join(dir, f)))).toEqual([]);
}, 30_000);

test('a link that is not a checkout page is printed, safe for a terminal, and never opened', async () => {
  const links = ['https://pay.test/c/pay/cs_test_a1B2c3D4', 'https://checkout.stripe.com.evil.test/c', 'https://checkout.stripe.com@evil.test/c',
    'https://user:pw@checkout.stripe.com/c', 'https://checkout.stripe.com:8443/c', 'https://checkout.stripe.com/c\u001b]0;x\u0007', 'https://checkout.stripe.com/\nc'];
  for (const [i, l] of links.entries()) {
    link = l;
    const said = await onTerminal(`other-${i}`, []);
    expect([l, said.includes(l.replace(/[\u0000-\u001f]/g, '?')), said.includes('\u001b]0')]).toEqual([l, true, false]);
  }
  await Bun.sleep(300);
  expect(links.map((_, i) => existsSync(join(dir, `other-${i}`)))).toEqual(links.map(() => false));
}, 60_000);

test('buy keeps the link on a Node that has no URL.canParse, as 18.0 has not', async () => {
  const preload = join(dir, 'old-node.cjs');
  writeFileSync(preload, 'delete URL.canParse; if (URL.canParse) throw new Error("still there");');
  const p = Bun.spawn([process.execPath, '--preload', preload, MAIN, 'billing', 'buy', '--pack', 'starter'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: env('old-node') });
  expect([await new Response(p.stdout).text(), await p.exited]).toEqual([LINK + '\n', 0]);
}, 30_000);

test('an answer without a link is an error, not a link to print', async () => {
  for (const l of [undefined, null, '', '-a', 7, 'http://checkout.stripe.com/c/pay/x', 'file:///etc/passwd', 'blob:https://checkout.stripe.com/c']) for (const format of ['table', 'json']) {
    link = l;
    const r = await pt('buy', '--pack', 'starter', '-o', format);
    expect([l, format, r.code, r.out, r.err]).toEqual([l, format, 1, '', '✗ the API answered without a link to a checkout page, so there is nothing to pay on\n  → an unpaid checkout may already exist, and running this again starts another; `pt billing account` shows the balance\n']);
  }
}, 30_000);

test('when no browser starts, the link is on stdout once and nothing else is said about it', async () => {
  const said = await onTerminal('none', [], { PATH: '/nonexistent' }, Bun.which('python3')!);
  expect([said.split(LINK).length - 1, said.includes('ENOENT')]).toEqual([1, false]);
}, 30_000);

test('a purchase that is not clear, or a line with anything extra, asks for no page, and the API\'s refusal is shown', async () => {
  const wrong = [[], ['--amount', '25', '--pack', 'starter'], ['--pack', ''], ['--amount', ''], ['--amount', '$25'], ['--amount', '1,000'], ['--amount', '0'], ['--amount', '-5'],
    ['--amount', '10.005'], ['--amount', '1e400'], ['--amount', '1e2'], ['--amount', '+25'], ['--amount', '25.'], ['--amount', '.5'], ['--amount', ' 25'], ['--amount', '0x19'], ['--amount', '0.00'], ['--amount', '5', '--amount', '6'], ['--pack', 'a', '--pack', 'b'],
    ['--pack', 'starter', '--dry-run'], ['--pack', 'starter', '-n'], ['--amount', '25', '50'], ['-amount', '25'], ['--pack', 'starter', '--no-browser=maybe'], ['--pack', 'starter', '-o', 'jsn']];
  const codes = await Promise.all(wrong.map(async (flags) => (await pt('buy', ...flags)).code));
  expect([codes, seen]).toEqual([wrong.map(() => 1), []]);
  expect((await pt('buy', '--amount', '1e2')).err).toBe('✗ --amount must be US dollars above 0 in plain digits, with at most 2 decimals, e.g. 50 or 12.50\n  → `pt billing packs` shows how much it can be\n');
  const r = await pt('buy', '--pack', 'nope');
  expect([r.code, r.err.includes("(400) unknown credit pack 'nope' [bad_request]")]).toEqual([1, true]);
}, 30_000);

test('buy names the session, and checkout says what its state means for the money', async () => {
  expect((await pt('buy', '--pack', 'starter')).err).toContain('pt billing checkout cs_test_a1B2c3D4\n');
  seen = [];
  for (const [state, says] of [['granted', 'credits were added'], ['processing', 'Payment confirmed. Credit not confirmed yet. If it stays like this, contact support'], ['pending_async', 'has not settled yet'], ['open', 'If you just paid, ask again'], ['expired', 'nothing was charged'], ['unknown', 'says nothing about the payment'], ['constructor', '']] as const) {
    const r = await pt('checkout', `cs_test_${state}`, '-o', 'json');
    expect([r.code, JSON.parse(r.out).state, r.err.includes(says), r.err === '']).toEqual([0, state, true, says === '']);
    expect(r.out + r.err).not.toContain(LINK);
  }
  expect(seen[0]).toEqual(['GET', '/v1/billing/checkout-session/cs_test_granted']);
  expect((await pt('checkout', 'cs_test_open')).err).toMatch(/try the original link/);
  for (state of [{}, { state: null }, { state: '' }, null]) {
    const r = await pt('checkout', 'cs_test_stateless');
    expect([state, r.code, r.out, r.err.includes('without a state')]).toEqual([state, 1, '', true]);
  }
  const help = await pt('checkout', '--help');
  expect(help.out + help.err).toContain('state granted');
  const long = 'cs_live_' + 'a1'.repeat(122);   // 252 characters; other ids stop at 128
  expect((await pt('checkout', long)).code).toBe(0);
  expect(seen.at(-1)).toEqual(['GET', `/v1/billing/checkout-session/${long}`]);
  const other = await pt('checkout', 'cs_test_other');
  expect([other.code, other.err.includes('(404) unknown checkout session [not_found]')]).toEqual([1, true]);
  seen = [];
  for (const line of [['ord_1'], ['cs_test/../../account'], ['cs_test-open'], ['cs_short'], [`cs_${'a'.repeat(251)}`], [], ['cs_test_open', 'cs_test_granted'], ['cs_test_open', '--wait']]) expect((await pt('checkout', ...line)).code).toBe(1);
  expect(seen).toEqual([]);
}, 30_000);
