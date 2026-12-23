// `pt billing auto-topup` against a mock API. What is pinned is a money rule: nothing that lets a card be charged is sent before a yes.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const visa = { brand: 'visa', last4: '4242', exp_month: 1, exp_year: 2030 };
const off = {
  enabled: false, threshold_usd: null, target_usd: null, amount_usd: null, payment_method: null, suspended_reason: null,
  available: true, daily_cap_usd: 2000, charged_24h_usd: 0, paused_until: null, min_usd: 5, max_usd: 2000, min_gap_usd: 10,
};
let server: ReturnType<typeof Bun.serve>;
let posts: unknown[] = [], account: any, cards: any[], refuse = false;

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === '/v1/billing/account') return Response.json(account);
    if (p === '/v1/billing/payment-methods') return Response.json({ payment_methods: cards, total: cards.length, limit: 100, offset: 0 });
    if (p !== '/v1/billing/auto-topup' || req.method !== 'POST') return new Response(null, { status: 404 });
    const body = await req.json();
    posts.push(body);
    if (refuse) return Response.json({ error: 'the target balance must be at least $10 above the threshold', code: 'bad_request' }, { status: 400 });
    return Response.json({ ok: true, auto_topup: { ...off, ...body, payment_method: visa } });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => {
  posts = []; refuse = false;
  account = { balance_usd: 80, auto_topup: off };
  cards = [{ id: 'pm_1', ...visa, last4: '1111', is_default: false }, { id: 'pm_2', ...visa, is_default: true }];
});

const env = () => ({ ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` });
async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'billing', 'auto-topup', '-o', 'json', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: env() });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
/** The same on a terminal, typing `answer` when the question is there. */
const TERMINAL = `import os,pty,select,sys
answer=sys.stdin.buffer.read(); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
out=b''
while select.select([fd],[],[],20)[0]:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if answer and b'[y/N]' in out: os.write(fd,answer); answer=b''
sys.stdout.buffer.write(out)`;
async function typed(answer: string, ...args: string[]) {
  const p = Bun.spawn(['python3', '-c', TERMINAL, process.execPath, MAIN, 'billing', 'auto-topup', ...args], { stdin: new TextEncoder().encode(answer), stdout: 'pipe', env: env() });
  return new Response(p.stdout).text();
}
const ON = ['--threshold', '10', '--target', '50'];

test('with no flags it shows the settings and changes nothing', async () => {
  const r = await pt();
  expect([r.code, JSON.parse(r.out), posts]).toEqual([0, off, []]);
}, 30_000);

test('without a terminal, turning it on needs --yes, and the refusal says what it would allow', async () => {
  for (const extra of [[], ['--no-input'], ['--quiet']]) {
    const r = await pt(...ON, ...extra);
    expect([r.code, r.err.includes('pass --yes'), r.err.includes('nothing changed')]).toEqual([1, true, true]);
  }
  expect(posts).toEqual([]);
  const r = await pt(...ON, '--yes');
  expect(r.err).toContain('Whenever the balance is below $10, your visa ending 4242 is charged, without asking, to bring it back to $50.');
  expect(r.err).toContain('One charge is $5 to $2000, and at most $2000 is charged in 24 hours.');
  expect(r.err).not.toContain('right away');
  expect([r.code, JSON.parse(r.out).enabled, posts]).toEqual([0, true, [{ enabled: true, threshold_usd: 10, target_usd: 50 }]]);
}, 30_000);

test('on a terminal it asks, and only a yes turns it on', async () => {
  for (const answer of ['n\r', '\r']) expect(await typed(answer, ...ON)).toContain('cancelled; nothing changed');
  expect(posts).toEqual([]);
  // --quiet drops notes, never what is being agreed to.
  expect(await typed('y\r', ...ON, '--quiet')).toContain('visa ending 4242 is charged');
  expect(posts).toHaveLength(1);
}, 30_000);

test('it says when the card is charged at once, how much, and when this server charges nothing yet', async () => {
  for (const [balance, now] of [[3.2, '$46.80'], [-5000, '$2000']] as const) {
    account = { balance_usd: balance, auto_topup: { ...off, payment_method: { ...visa, last4: '9999' } } };
    const r = await pt(...ON);
    expect([r.err.includes(`about ${now} is charged right away`), r.err.includes('visa ending 9999')]).toEqual([true, true]);
  }
  account = { balance_usd: 80, auto_topup: { ...off, available: false, daily_cap_usd: null } };
  const r = await pt(...ON);
  expect([r.err.includes('switched off on this server'), r.err.includes('24 hours')]).toEqual([true, false]);
}, 30_000);

test('with no saved card it is refused before the question', async () => {
  cards = [];
  const r = await pt(...ON, '--yes');
  expect([r.code, r.err.includes('needs a saved card'), posts]).toEqual([1, true, []]);
}, 30_000);

test('--off sends the switch alone, so the amounts are kept, and needs no yes', async () => {
  const r = await pt('--off');
  expect([r.code, posts]).toEqual([0, [{ enabled: false }]]);
}, 30_000);

test('a wrong or half-given setting, or a line with anything extra, sends nothing', async () => {
  const wrong = [
    ['--threshold', '10'], ['--target', '50'], ['--threshold', '0', '--target', '0'], ['--threshold', '-5', '--target', '50'], ['--threshold', '$10', '--target', '50'],
    ['--threshold', '', '--target', '50'], ['--threshold', '--target', '50'], ['--threshold', '1e400', '--target', '50'], ['--threshold', '50', '--target', '50'],
    [...ON, '--target', '60'], [...ON, '--off'], [...ON, '--dry-run'], [...ON, '60'], ['-threshold', '10', '--target', '50'], ['--off', 'now'], ['--of'],
  ];
  // None of these is a yes. The default parser read -dry-run as -d -r -y …, and --yes=no as yes.
  const noYes = [['-dry-run'], ['-yes'], ['--yes=no'], ['--yes', 'false'], ['--no-yes'], ['-y=no'], ['--yess'], ['--', '--yes'], ['--yes', '--yes'], ['-y', 'no']];
  const runs = [...wrong.map((flags) => [...flags, '--yes']), ...noYes.map((flags) => [...ON, ...flags]), ['--off=no'], ['--off', '--force']];
  const codes = await Promise.all(runs.map(async (flags) => (await pt(...flags)).code));
  expect([codes, posts]).toEqual([runs.map(() => 1), []]);
}, 30_000);

test('the API\'s own refusal is shown', async () => {
  refuse = true;
  const r = await pt('--threshold', '10', '--target', '11', '--yes');
  expect([r.code, r.err.includes('(400) the target balance must be at least $10 above the threshold [bad_request]')]).toEqual([1, true]);
}, 30_000);
