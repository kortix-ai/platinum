import { defineCommand } from 'citty';
import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, openSync, rmSync, writeFile } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { confirm, GLOBAL_ARGS, handler, noFlag, note } from '../util';
import type { Ctx } from '../context';
import { CliError } from '../context';
import { paint, render, termSafe, type Column } from '../output';
import { listing, readStrict, type Typed } from '../flags';

// Flags are read strictly here (../flags.ts): each command takes what its `args` declare and refuses anything else.

/** The number a token spells in base 10, or undefined if it doesn't spell one.
 *
 *  Number() is wider than the "digits only" the errors below promise: it also
 *  takes radix literals, so `--limit 0x10` quietly meant $16, `0b101` $5 and
 *  `0o17` $15 — on the row-count path too. Match the decimal grammar first.
 *  Everything Number() accepts that a person would actually type stays legal:
 *  a leading `+`/`-`, `.5`, `5.`, and exponents (`1e3`), which are decimal,
 *  unambiguous and already worked — refusing them would break scripts without
 *  closing anything. Blanks fall out for free, which matters: Number('  ') is
 *  0, so `--alert " "` would otherwise parse as a $0 threshold that warns on
 *  the first cent. */
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
function decimal(raw: string): number | undefined {
  const s = raw.trim();
  if (!DECIMAL.test(s)) return undefined;
  const n = Number(s);
  // `1e400` is well-formed and still overflows to Infinity, which
  // JSON.stringify writes as null — the clear sentinel. Keep the finiteness check.
  return Number.isFinite(n) ? n : undefined;
}

/** A USD amount typed on the command line.
 *
 *  These are string flags, so a typo (`$100`, `100$`, `1,000`) reaches Number()
 *  as NaN — and JSON.stringify serialises NaN (and ±Infinity) as `null`, which
 *  is precisely PUT /v1/billing/limits' "clear this threshold" sentinel. A
 *  mistyped amount therefore REMOVED the spend cap the operator was adjusting,
 *  and the 200 that came back rendered as a clean "usage_limit_usd: -". Refuse
 *  the value here, before anything is sent.
 *
 *  The floors match the server's zod schema (usage_limit_usd is .positive(),
 *  usage_alert_usd .nonnegative()) so a bad amount is named by flag instead of
 *  coming back as a field-path 400. Only the floors: the $1B ceiling is a
 *  server constant, and a stale copy of it here would refuse amounts the API
 *  still accepts, which is the failure mode this whole function exists to
 *  avoid. */
function usdAmount(flag: 'limit' | 'alert', raw: string): number {
  const n = decimal(raw);
  if (n === undefined) {
    throw new CliError(`--${flag} must be a number of US dollars (got ${JSON.stringify(raw)})`,
      `digits only — no "$", no thousands separators, e.g. --${flag} 100; --${flag} "" clears it`);
  }
  if (flag === 'limit' && n <= 0) {
    throw new CliError(`--limit must be greater than 0 (got ${n})`,
      'the API refuses a 0 cap outright — it 402s every billable call while sending no warning; use --limit "" to remove the cap');
  }
  if (flag === 'alert' && n < 0) {
    throw new CliError(`--alert cannot be negative (got ${n})`, 'use --alert "" to remove the alert threshold');
  }
  return n;
}

/** Dollars typed for a charge: plain digits and at most two decimals, so what is sent is what was typed. The limits also
 *  take `1e3` and `+5`; here a slip would cost money. How much is allowed is the API's to say. */
function chargeUsd(flag: string, typed: string, hint = `e.g. --${flag} 50 or --${flag} 12.50`): number {
  const n = /^\d{1,9}(\.\d{1,2})?$/.test(typed) ? Number(typed) : 0;
  if (n <= 0) throw new CliError(`--${flag} must be US dollars above 0 in plain digits, with at most 2 decimals, e.g. 50 or 12.50`, hint);
  return n;
}

/** One threshold field of the PUT body: an amount, or null to clear it (`--limit ""`). */
const threshold = (flag: 'limit' | 'alert', typed: string): number | null => (typed === '' ? null : usdAmount(flag, typed));

/** The row count a token spells, for `ledger`. Not money — a bad one cannot
 *  move a threshold. It still cannot do anything useful though: the API parses
 *  `?limit=` with finiteInt, which treats garbage as absent and answers with
 *  the default page, so a typo silently returns 50 rows as if the flag had
 *  worked. The API clamps the top end (500), so only the floor is checked. */
function rowCount(raw: string): number {
  const n = decimal(raw);
  if (n === undefined || !Number.isInteger(n) || n < 1) {
    throw new CliError(`--limit must be a positive whole number of rows (got ${JSON.stringify(raw)})`,
      'e.g. --limit 100 (the API caps it at 500)');
  }
  return n;
}

/** Row count for `ledger`. `--limit ""` asks for the default page, as no flag does: there is nothing to clear here, and
 *  `ledger --limit "$ROWS"` with ROWS unset has to keep listing. */
const rowLimit = (typed: string | undefined): number | undefined => (typed ? rowCount(typed) : undefined);

const account = defineCommand({
  meta: { name: 'account', description: 'Show the org billing account (plan, credits, status).' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/billing/account'), ctx.output)),
});
const usage = defineCommand({
  meta: { name: 'usage', description: 'Show current billing-period usage.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/billing/usage'), ctx.output)),
});
const ledger = defineCommand({
  meta: { name: 'ledger', description: 'List credit ledger entries (top-ups and charges).' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', empty: true, description: 'Max rows' } },
  run: handler(async (ctx, args) => {
    const limit = rowLimit(args.limit);
    render(await ctx.client.get('/v1/billing/ledger', limit === undefined ? undefined : { limit }), ctx.output);
  }),
});

/** A count of invoices, in decimal digits. The API reads anything else as if the flag were not there, and moves a
 *  number that is too high down to its maximum, so either one would show a page nobody asked for. */
function pageFlag(flag: 'limit' | 'offset', typed: string | undefined, min: number, max: number): number | undefined {
  if (typed === undefined || (flag === 'limit' && typed === '')) return undefined;
  const n = /^\d+$/.test(typed) ? Number(typed) : NaN;
  if (!(n >= min && n <= max)) throw new CliError(`--${flag} must be a whole number from ${min} to ${max}, in digits`, `e.g. --${flag} 10`);
  return n;
}
const MAX_OFFSET = 100_000;

const INVOICE_COLS: Column[] = [
  { key: 'id' }, { key: 'number' }, { key: 'issued', get: (r) => r.issued_at && String(r.issued_at).slice(0, 10) },
  { key: 'type' }, { key: 'status' },
  { key: 'due', get: (r) => money(r.amount_due_usd, r.currency) }, { key: 'paid', get: (r) => money(r.amount_paid_usd, r.currency) },
];
const money = (n: unknown, currency: unknown) => `${Number(n).toFixed(2)} ${String(currency ?? 'usd').toUpperCase()}`;
const invoices = defineCommand({
  meta: { name: 'invoices', description: 'List invoices, newest first (owner/admin only).' },
  args: {
    ...GLOBAL_ARGS,
    limit: { type: 'string', empty: true, description: 'Max rows (default 10, max 100)' },
    offset: { type: 'string', description: 'Rows to skip (max 100000)' },
  },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/billing/invoices', { limit: pageFlag('limit', args.limit, 1, 100), offset: pageFlag('offset', args.offset, 0, MAX_OFFSET) });
    // Whoever has one of these links can open the invoice, so they stay out of the output.
    const rows = r.invoices.map(({ hosted_url: _page, pdf_url: _pdf, ...row }: any) => row);
    if (ctx.output !== 'table') return render({ ...r, invoices: rows }, ctx.output);
    render(rows, ctx.output, INVOICE_COLS);
    const next = r.offset + rows.length;
    if (r.has_more) note(ctx, `showing ${rows.length} of ${r.total}${next <= MAX_OFFSET ? `; next page: --offset ${next}` : ''}`);
  }),
});

/** Writes a new file, all of it or nothing, also when it is stopped halfway. On macOS and Linux only its owner can read it;
 *  Windows ignores the mode, and the folder decides. link() is what
 *  refuses a name that is taken, a symlink too, so nothing is followed or replaced even when the name appears meanwhile. */
async function writeNew(file: string, data: Buffer): Promise<void> {
  const part = join(dirname(file), `.pt-${randomUUID()}.part`);
  let fd: number | undefined;   // set once `part` is this run's own file, which is all that may be removed
  const clean = () => { if (fd !== undefined) { closeSync(fd); rmSync(part, { force: true }); fd = undefined; } };
  const onInt = () => { clean(); process.exit(130); }, onTerm = () => { clean(); process.exit(143); };
  process.on('SIGINT', onInt).on('SIGTERM', onTerm);
  try {
    fd = openSync(part, 'wx', 0o600);
    // Not the Sync one: a signal is only heard while this waits.
    await new Promise<void>((res, rej) => writeFile(fd!, data, (e) => (e ? rej(e) : res())));
    linkSync(part, file);
  } catch (e: any) {
    if (e.code === 'EEXIST') throw new CliError(`${termSafe(file)} exists already, so nothing was written`, 'choose another file with --out');
    throw new CliError(`${termSafe(file)} could not be written: ${e.code ?? e.message}`, 'choose another file with --out');
  } finally {
    clean();
    process.off('SIGINT', onInt).off('SIGTERM', onTerm);
  }
}

/** The body, unless it is not a PDF or looks cut off. That catches the usual cuts and proves nothing more: a file can pass
 *  and still be incomplete. With the announced length, an end marker near the end is enough, so that a good invoice is not
 *  refused for what follows its marker. Without it, the marker has to be the end. */
async function readPdf(res: Response, id: string, page: string): Promise<Buffer> {
  const pdf = await res.arrayBuffer().then((b) => Buffer.from(b), () => null);   // the connection broke
  // An invoice with no PDF redirects to its web page instead.
  if (pdf && res.status === 200 && pdf.length >= 5 && pdf.toString('latin1', 0, 5) !== '%PDF-') {
    throw new CliError(`${id} has no PDF, so nothing was written`, `its web page is in the dashboard: ${page}`);
  }
  // The length is that of what was sent, so it says nothing about a body that came compressed.
  const length = res.headers.get('content-encoding') ? null : res.headers.get('content-length');
  const end = pdf?.toString('latin1', Math.max(pdf.length - 1024, 0)) ?? '';
  const looksWhole = length === null ? /%%EOF[\s\0]*$/.test(end) : Number(length) === pdf?.length && end.includes('%%EOF');
  if (!pdf || res.status !== 200 || !looksWhole) {
    throw new CliError(`the PDF of ${id} did not arrive whole, so nothing was written`, 'run it again');
  }
  return pdf;
}

// The route redirects to a link that works now; the one the API stores goes stale. The key goes to the API
// alone: fetch drops it when a redirect leaves the origin.
const invoicePdf = defineCommand({
  meta: { name: 'invoice-pdf', description: 'Save an invoice\'s PDF as a new file (owner/admin only).' },
  args: {
    ...GLOBAL_ARGS,
    // Not `id`: that name is held to 128 characters, and the API takes longer ones here.
    invoice: { type: 'positional', required: true, description: 'Invoice id (in_…), from `pt billing invoices`' },
    out: { type: 'string', description: 'File to write, which must not exist yet (default <invoice id>.pdf). On Windows it takes the permissions of its folder' },
  },
  run: handler(async (ctx, args) => {
    const id: string = args.invoice;
    if (!/^in_[A-Za-z0-9]{1,255}$/.test(id)) throw new CliError('an invoice id is in_ and then letters and digits', '`pt billing invoices` lists them');
    if (args.out === '-') throw new CliError('--out writes to a file, not to stdout', 'name one, e.g. --out invoice.pdf');
    const res = await ctx.client.getResponse(`/v1/billing/invoices/${id}/pdf`);
    const pdf = await readPdf(res, id, `${ctx.webUrl}/dashboard#billing`);
    const file: string = args.out ?? `${id}.pdf`;
    await writeNew(file, pdf);
    if (process.platform === 'win32') note(ctx, 'on Windows the folder decides who can read this file, so keep it in a private one');
    if (ctx.output !== 'table') return render({ id, file, bytes: pdf.length }, ctx.output);
    note(ctx, paint.green('✓') + ` wrote ${termSafe(file)}`);
  }),
});

// Read limits with no flags; set them with --limit / --alert. Empty string
// clears a limit (sends null); omitting a flag leaves it unchanged.
const limits = defineCommand({
  meta: { name: 'limits', description: 'Show billing limits, or set them with --limit / --alert.' },
  args: {
    ...GLOBAL_ARGS,
    limit: { type: 'string', empty: true, description: 'Monthly usage limit in USD (empty = clear)' },
    alert: { type: 'string', empty: true, description: 'Usage alert threshold in USD (empty = clear)' },
  },
  run: handler(async (ctx, args) => {
    if (args.limit === undefined && args.alert === undefined) {
      return render(await ctx.client.get('/v1/billing/limits'), ctx.output);
    }
    const body: Record<string, number | null> = {};
    if (args.limit !== undefined) body.usage_limit_usd = threshold('limit', args.limit);
    if (args.alert !== undefined) body.usage_alert_usd = threshold('alert', args.alert);
    render(await ctx.client.put('/v1/billing/limits', body), ctx.output);
  }),
});

const usd = (n: number) => `${n < 0 ? '-' : ''}$${Number.isInteger(n) ? Math.abs(n) : Math.abs(n).toFixed(2)}`;

/** The card set for auto top-up, which need not be the default one. When none is set, turning it on sets the default,
 *  else the first. */
async function topupCard(ctx: Ctx, chosen: any): Promise<string> {
  const card = chosen ?? await ctx.client.get('/v1/billing/payment-methods', { limit: 100 })
    .then((r) => r.payment_methods.find((c: any) => c.is_default) ?? r.payment_methods[0]);
  if (!card) throw new CliError('auto top-up needs a saved card, and there is none', `add one under Payment methods: ${ctx.webUrl}/dashboard#billing`);
  return termSafe(`${card.brand ?? 'card'} ending ${card.last4 ?? '????'}`);
}

/** What turning it on allows, in the words the question is asked with. Saving the settings charges nothing: a check in the
 *  API decides later, from the balance, the earlier charges and the card it finds then. */
function topupTerms(a: any, card: string, threshold: number, target: number): string {
  const t = a.auto_topup, balance = Number(a.balance_usd), cap = t.daily_cap_usd;
  const left = typeof cap === 'number' && typeof t.charged_24h_usd === 'number' ? Math.max(cap - t.charged_24h_usd, 0) : undefined;
  // The API adds up the charges it started in the last 24 hours before it starts one. It does not look at when money is taken.
  const day = cap === null ? 'There is no dollar limit for 24 hours.'
    : typeof cap !== 'number' ? 'The limit for 24 hours, and what is left of it, could not be checked.'   // the API leaves it out when its lookup failed
    : `A new charge has to fit a limit of ${usd(cap)} for charges started in the last 24 hours (${left === undefined ? 'what is left could not be checked' : `${usd(left)} left now`}), and a delayed one can be taken later.`;
  const lines = [
    `When a check finds the balance below ${usd(threshold)}, it may charge a saved card, without asking, to bring the balance back to ${usd(target)}.`,
    `The card is the one set for auto top-up at the time of the charge, which can differ from your default card. For now that is ${card}.`,
    `One charge is ${usd(t.min_usd)} to ${usd(t.max_usd)}. ${day}`,
    'The monthly usage limit does not limit these charges.',
  ];
  if (t.available === false) lines.push('Automatic charges are switched off on this server: the settings are saved, and nothing is charged while that is so.');
  else if (balance < threshold) {
    // As the API does it: up to a whole cent, and nothing at all when less than its smallest charge is left for the day.
    const need = Math.ceil(Math.round(Math.min(Math.max(target - balance, t.min_usd), t.max_usd) * 1e6) / 1e4) / 100;
    const next = left !== undefined && left < Math.max(t.min_usd, 0.5) ? 'Too little of the 24-hour limit is left for a charge; one may follow when more of it is free.'
      : `As things are now, the next check may charge about ${usd(Math.min(need, left ?? need))}. That is an estimate: the balance and the last 24 hours change.`;
    lines.push(`The balance is ${usd(balance)} now. ${next}`);
  }
  return lines.join('\n');
}

/** Saves the settings and prints what the API answered, which is the only proof that it did what was asked. */
async function saveTopup(ctx: Ctx, want: { enabled: boolean; threshold_usd?: number; target_usd?: number }): Promise<void> {
  const unsure = `the saved settings could not be confirmed; automatic charging may ${want.enabled ? 'already' : 'still'} be on`;
  const hint = '`pt billing auto-topup` shows how it is, and `pt billing auto-topup --off` turns it off';
  const r = await ctx.client.post('/v1/billing/auto-topup', want).catch((e: any) => {
    const said = termSafe(`${e?.status ? `(${e.status}) ` : ''}${e?.message ?? e}${e?.code ? ` [${e.code}]` : ''}`);
    // A hold can land while the API saves: it refuses then, and keeps the settings for when the hold is lifted.
    if (e?.code === 'auto_topup_on_hold') throw new CliError(`${said} The settings may have been saved, and would apply once the hold is lifted`, hint);
    if (e?.status >= 400 && e.status < 500) throw e;   // refused. Anything else can come after the settings were saved
    throw new CliError(`${unsure}: ${said}`, hint);
  });
  const saved = r?.auto_topup;
  if (saved) render(saved, ctx.output);
  if (Object.entries(want).some(([k, v]) => saved?.[k] !== v)) throw new CliError(unsure, hint);
}

// Reads with no flags. --threshold with --target turns it on (or changes it), which lets a card be charged with
// nobody there, so that always asks first. --off sends `enabled` alone: the API keeps the two amounts.
const autoTopup = defineCommand({
  meta: { name: 'auto-topup', description: 'Show auto top-up, turn it on with --threshold and --target (a saved card may then be charged), or turn it --off.' },
  args: {
    ...GLOBAL_ARGS,
    threshold: { type: 'string', description: 'Top up when the balance is below this many USD' },
    target: { type: 'string', description: 'Balance in USD that a top-up brings back' },
    off: { type: 'boolean', description: 'Turn it off; the threshold and target are kept' },
    yes: { type: 'boolean', alias: 'y', description: 'Do not ask before turning it on' },
  },
  run: handler(async (ctx, args) => {
    const setting = args.threshold !== undefined || args.target !== undefined;
    if (args.off) {
      if (setting) throw new CliError('--off goes without --threshold and --target');
      await saveTopup(ctx, { enabled: false });
      return note(ctx, 'auto top-up is off; a charge already under way may still complete');
    }
    if (!setting) return render((await ctx.client.get('/v1/billing/account')).auto_topup, ctx.output);
    if (args.threshold === undefined || args.target === undefined) throw new CliError('give both --threshold and --target', 'e.g. --threshold 10 --target 50');
    const threshold = chargeUsd('threshold', args.threshold), target = chargeUsd('target', args.target);
    if (target <= threshold) throw new CliError('--target must be above --threshold');

    const account = await ctx.client.get('/v1/billing/account');
    const terms = topupTerms(account, await topupCard(ctx, account.auto_topup.payment_method), threshold, target);
    if (args.yes) note(ctx, terms);
    else {
      if (ctx.noInput || !process.stdin.isTTY) throw new CliError('turning on auto top-up asks first; pass --yes to confirm without a terminal', `nothing changed. ${terms}`);
      if (!(await confirm(`${terms}\nTurn on auto top-up?`))) throw new CliError('cancelled; nothing changed');
    }
    await saveTopup(ctx, { enabled: true, threshold_usd: threshold, target_usd: target });
  }),
});

const PACK_COLS: Column[] = [
  { key: 'id' }, { key: 'price', get: (p) => `$${p.usd}` }, { key: 'bonus', get: (p) => `${p.bonus_pct}%` }, { key: 'credit', get: (p) => `$${p.credit_usd}` },
];
const packs = defineCommand({
  meta: { name: 'packs', description: 'List the credit packs `pt billing buy --pack` takes.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const r = await ctx.client.get('/v1/billing/credit-packs');
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r.packs, ctx.output, PACK_COLS);
    if (r.custom?.enabled) note(ctx, `or any amount from $${r.custom.min_usd} to $${r.custom.max_usd}: pt billing buy --amount USD`);
  }),
});

/** What to buy: one of the two, sent as typed. */
function purchase(args: { amount?: string; pack?: string }): { amount_usd: number } | { pack_id: string } {
  if ((args.amount === undefined) === (args.pack === undefined)) throw new CliError('give --amount or --pack, one of them', '`pt billing packs` lists the packs');
  return args.pack !== undefined ? { pack_id: args.pack } : { amount_usd: chargeUsd('amount', args.amount!, '`pt billing packs` shows how much it can be') };
}

/** Whether a person can pay on this link at all. What is opened for them is held to more, below. */
function isHttps(link: unknown): link is string {
  try { return typeof link === 'string' && new URL(link).protocol === 'https:'; } catch { return false; }   // Node 18.0 has no URL.canParse
}

/** Whether a link is a checkout page that is safe to hand to the browser. Any other one is only printed. The origin alone
 *  is not enough: that of a `blob:` link is the one inside it. */
function isCheckoutPage(link: unknown): link is string {
  if (typeof link !== 'string' || /[\s\p{Cc}\p{Cf}]/u.test(link)) return false;
  try {
    const u = new URL(link);
    return u.protocol === 'https:' && u.origin === 'https://checkout.stripe.com' && !u.username && !u.password;
  } catch { return false; }
}

/** Opens the page and says nothing when it cannot: stdout has the link already, and it is all anyone needs to pay on it.
 *  Not on Windows, where opening a link goes through a shell. */
function openQuietly(link: string): void {
  if (process.platform === 'win32') return;
  spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [link], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

// Makes a checkout page and stops there: a person pays on it. No saved card is charged.
const buy = defineCommand({
  meta: { name: 'buy', description: 'Print a link to a checkout page where a person pays for credits (owner/admin only). Charges nothing itself. Each run makes another link, and only the links that are paid are charged.' },
  args: {
    ...GLOBAL_ARGS,
    amount: { type: 'string', description: 'Credits to buy, in USD' },
    pack: { type: 'string', description: 'A credit pack, from `pt billing packs`' },
    'no-browser': { type: 'boolean', description: 'Only print the link. Without this, a terminal also opens it, except on Windows' },
  },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post('/v1/billing/checkout', purchase(args));
    if (!isHttps(r?.url)) throw new CliError('the API answered without a link to a checkout page, so there is nothing to pay on', 'an unpaid checkout may already exist, and running this again starts another; `pt billing account` shows the balance');
    if (ctx.output !== 'table') render(r, ctx.output);
    else process.stdout.write(termSafe(r.url) + '\n');
    note(ctx, 'nothing is charged until someone pays on that page. A payment can be held for a check before its credit is added; `pt billing account` shows the balance');
    const session = /\/(cs_\w+)/.exec(String(r.url))?.[1];   // the API gives the id only inside the link
    if (session) note(ctx, `to see if it was paid and credited: pt billing checkout ${session}`);
    const person = process.stdin.isTTY && process.stdout.isTTY && !ctx.noInput && !process.env.CI && !process.env.SSH_CONNECTION;
    if (person && !noFlag(args, 'browser') && isCheckoutPage(r.url)) openQuietly(r.url);
  }),
});

const CHECKOUT_SAYS: Record<string, string> = {
  granted: 'paid, and the credits were added to the balance',
  processing: 'Payment confirmed. Credit not confirmed yet. If it stays like this, contact support',
  pending_async: 'the payment has not settled yet',
  open: 'no payment was seen when this was last looked up, which can be a few seconds ago. If you just paid, ask again; if not, try the original link from `pt billing buy`',
  expired: 'the link ran out before anyone paid, so nothing was charged',
  unknown: 'the payment provider did not answer, so this says nothing about the payment; ask again',
};
const checkout = defineCommand({
  meta: { name: 'checkout', description: 'Show whether a checkout from `pt billing buy` was paid. Every known state exits 0, also when nothing was paid: a script must look for state granted in -o json.' },
  args: { ...GLOBAL_ARGS, session: { type: 'positional', required: true, description: 'Checkout session id (cs_…), printed by `pt billing buy`' } },
  run: handler(async (ctx, args) => {
    const id: string = args.session;   // the API's own grammar, which is longer than that of other ids
    if (!/^cs_[A-Za-z0-9_]{8,250}$/.test(id)) throw new CliError('a checkout session id is cs_ and then letters, digits and _', '`pt billing buy` prints it, and it is in the link');
    // resume_url lets anyone who has it open the checkout, so it stays out of the output.
    const { resume_url: _link, ...r } = (await ctx.client.get(`/v1/billing/checkout-session/${id}`)) ?? {};
    if (typeof r.state !== 'string' || !r.state) throw new CliError('the API answered without a state, so this says nothing about the payment', 'ask again');
    render(r, ctx.output);
    if (Object.hasOwn(CHECKOUT_SAYS, r.state)) note(ctx, CHECKOUT_SAYS[r.state]);
  }),
});

const billingCommand = defineCommand({
  meta: { name: 'billing', description: 'View billing account, usage, ledger, invoices, and limits, and buy credits.' },
  subCommands: { account, usage, ledger, invoices, 'invoice-pdf': invoicePdf, limits, packs, buy },
});
Object.assign(billingCommand.subCommands!, { checkout });

/** `billing` in the list of `pt`'s commands (../flags.ts). */
export const billingListing = listing('billing', billingCommand);
Object.assign(billingCommand.subCommands!, { 'auto-topup': autoTopup });
/** The `pt billing` command a line names, ready to run; null when the line is for another command. */
export const readBilling = (words: string[], others: string[]): Typed | null => readStrict(words, 'billing', billingCommand, others);
