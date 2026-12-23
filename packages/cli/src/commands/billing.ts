import { defineCommand } from 'citty';
import { spawn } from 'node:child_process';
import { GLOBAL_ARGS, handler, noFlag, note } from '../util';
import { CliError } from '../context';
import { render, termSafe, type Column } from '../output';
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
  meta: { name: 'billing', description: 'View billing account, usage, ledger, and limits, and buy credits.' },
  subCommands: { account, usage, ledger, limits, packs, buy },
});
Object.assign(billingCommand.subCommands!, { checkout });

/** `billing` in the list of `pt`'s commands (../flags.ts). */
export const billingListing = listing('billing', billingCommand);
/** The `pt billing` command a line names, ready to run; null when the line is for another command. */
export const readBilling = (words: string[], others: string[]): Typed | null => readStrict(words, 'billing', billingCommand, others);
