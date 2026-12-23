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
let posts: unknown[] = [], account: any, cards: any[], refuse = 0, code = '', answer: any;

beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === '/v1/billing/account') return Response.json(account);
    if (p === '/v1/billing/payment-methods') return Response.json({ payment_methods: cards, total: cards.length, limit: 100, offset: 0 });
    if (p !== '/v1/billing/auto-topup' || req.method !== 'POST') return new Response(null, { status: 404 });
    const body = await req.json();
    posts.push(body);
    if (refuse) return Response.json({ error: 'the target balance must be at least $10 above the threshold', code }, { status: refuse });
    return Response.json({ ok: true, auto_topup: { ...off, ...body, payment_method: visa, ...answer } });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => {
  posts = []; refuse = 0; code = 'bad_request'; answer = {};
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
  expect(r.err).toBe(`When a check finds the balance below $10, it may charge a saved card, without asking, to bring the balance back to $50.
The card is the one set for auto top-up at the time of the charge, which can differ from your default card. For now that is visa ending 4242.
One charge is $5 to $2000. A new charge has to fit a limit of $2000 for charges started in the last 24 hours ($2000 left now), and a delayed one can be taken later.
The monthly usage limit does not limit these charges.
`);
  expect([r.code, JSON.parse(r.out).enabled, posts]).toEqual([0, true, [{ enabled: true, threshold_usd: 10, target_usd: 50 }]]);
}, 30_000);

test('on a terminal it asks, and only a yes turns it on', async () => {
  for (const answer of ['n\r', '\r']) expect(await typed(answer, ...ON)).toContain('cancelled; nothing changed');
  expect(posts).toEqual([]);
  // --quiet drops notes, never what is being agreed to.
  expect(await typed('y\r', ...ON, '--quiet')).toContain('For now that is visa ending 4242');
  expect(posts).toHaveLength(1);
}, 30_000);

test('below the threshold it says what the next check may charge, as the API counts it, and never that a charge is certain', async () => {
  const cases = [
    [3.2, {}, 'The balance is $3.20 now. As things are now, the next check may charge about $46.80. That is an estimate: the balance and the last 24 hours change.'],
    [3.201999, {}, 'may charge about $46.80.'],                                               // the API rounds up to a cent
    [-5000, {}, 'The balance is -$5000 now. As things are now, the next check may charge about $2000. That'],
    [3.2, { charged_24h_usd: 1980 }, '($20 left now)'], [3.2, { charged_24h_usd: 1980 }, 'may charge about $20. That is an estimate'],
    [3.2, { charged_24h_usd: 1996 }, 'Too little of the 24-hour limit is left for a charge'],
    [3.2, { daily_cap_usd: null }, 'There is no limit for 24 hours.'],
    [3.2, { daily_cap_usd: undefined, charged_24h_usd: undefined, available: undefined }, 'The limit for 24 hours, and what is left of it, could not be checked.'],
    [3.2, { charged_24h_usd: undefined }, '(what is left could not be checked)'],
    [3.2, { available: false }, 'switched off on this server: the settings are saved, and nothing is charged while that is so.'],
  ] as const;
  for (const [balance, status, says] of cases) {
    account = { balance_usd: balance, auto_topup: { ...off, payment_method: { ...visa, last4: '9999' }, ...status } };
    const r = await pt(...ON);
    expect([says, r.err.includes(says), r.err.includes('visa ending 9999'), /right away|will be charged/.test(r.err)]).toEqual([says, true, true, false]);
    if (says.startsWith('Too little') || says.startsWith('switched off')) expect(r.err).not.toContain('next check');
  }
  expect(posts).toEqual([]);
}, 60_000);

test('the card it names is the one set for auto top-up, not the default, and the default is never said to be charged', async () => {
  account.auto_topup = { ...off, payment_method: { ...visa, last4: '9999' } };   // cards has 4242 as the default
  const r = await pt(...ON);
  expect([r.err.includes('visa ending 9999'), r.err.includes('4242'), r.err.includes('the one set for auto top-up at the time of the charge')]).toEqual([true, false, true]);
}, 30_000);

test('an answer that is not all of what was asked for is an error, on and off', async () => {
  const on = [...ON, '--yes'];
  for (const [flags, said, may] of [[['--off'], { enabled: true }, 'still'], [['--off'], { enabled: undefined }, 'still'], [on, { enabled: false }, 'already'], [on, { enabled: undefined }, 'already'],
    [on, { threshold_usd: 20 }, 'already'], [on, { target_usd: 500 }, 'already'], [on, { threshold_usd: null }, 'already'], [on, { target_usd: undefined }, 'already']] as const) {
    answer = said;
    const r = await pt(...flags);
    expect([said, r.code, r.err.includes(`could not be confirmed; automatic charging may ${may} be on`), r.err.includes('auto-topup --off` turns it off'), r.err.includes('auto top-up is off;')]).toEqual([said, 1, true, true, false]);
  }
  refuse = 502;   // the API can fail after it saved
  const r = await pt(...on);
  expect([r.code, r.err.includes('automatic charging may already be on: (502) the target'), r.err.includes('[bad_request]')]).toEqual([1, true, true]);
  refuse = 409; code = 'auto_topup_on_hold';   // so can a hold that lands meanwhile
  const held = await pt(...on);
  expect([held.code, held.err.includes('✗ (409) '), held.err.includes('[auto_topup_on_hold] The settings may have been saved'), held.err.includes('`pt billing auto-topup` shows how it is, and `pt billing auto-topup --off` turns it off')]).toEqual([1, true, true, true]);
  code = 'conflict';   // any other refusal comes before the save
  expect((await pt(...on)).err).not.toContain('may have been saved');
}, 60_000);

test('the amounts are sent as typed, cents too', async () => {
  const r = await pt('--threshold', '10.5', '--target', '1050.05', '--yes');
  expect([r.code, r.err.includes('below $10.50'), r.err.includes('back to $1050.05')]).toEqual([0, true, true]);
  expect(posts).toEqual([{ enabled: true, threshold_usd: 10.5, target_usd: 1050.05 }]);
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
    ['--threshold', '', '--target', '50'], ['--threshold', '--target', '50'], ['--threshold', '1e400', '--target', '50'], ['--threshold', '10', '--target', '1e2'], ['--threshold', '+10', '--target', '50'], ['--threshold', '10', '--target', '50.005'],
    ['--threshold', '.5', '--target', '50'], ['--threshold', '10', '--target', '50.'], ['--threshold', ' 10', '--target', '50'], ['--threshold', '10', '--target', '1000000000'], ['--threshold', '50', '--target', '50'],
    [...ON, '--target', '60'], [...ON, '--off'], [...ON, '--dry-run'], [...ON, '60'], ['-threshold', '10', '--target', '50'], ['--off', 'now'], ['--of'],
  ];
  // None of these is a yes. The default parser read -dry-run as -d -r -y …, and --yes=no as yes.
  const noYes = [['-dry-run'], ['-yes'], ['--yes=no'], ['--yes', 'false'], ['--no-yes'], ['-y=no'], ['--yess'], ['--', '--yes'], ['--yes', '--yes'], ['-y', 'no']];
  const runs = [...wrong.map((flags) => [...flags, '--yes']), ...noYes.map((flags) => [...ON, ...flags]), ['--off=no'], ['--off', '--force']];
  const codes = await Promise.all(runs.map(async (flags) => (await pt(...flags)).code));
  expect([codes, posts]).toEqual([runs.map(() => 1), []]);
}, 30_000);

test('the API\'s own refusal is shown', async () => {
  refuse = 400;
  const r = await pt('--threshold', '10', '--target', '11', '--yes');
  expect([r.code, r.err.includes('(400) the target balance must be at least $10 above the threshold [bad_request]')]).toEqual([1, true]);
}, 30_000);
