import { defineCommand } from 'citty';
import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, openSync, rmSync, writeFile } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { GLOBAL_ARGS, handler, noFlag, note } from '../util';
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
    if (ctx.output !== 'table') render(r, ctx.output);
    else process.stdout.write(termSafe(r.url) + '\n');
    note(ctx, 'nothing is charged until someone pays on that page. A payment can be held for a check before its credit is added; `pt billing account` shows the balance');
    const person = process.stdin.isTTY && process.stdout.isTTY && !ctx.noInput && !process.env.CI && !process.env.SSH_CONNECTION;
    if (person && !noFlag(args, 'browser') && isCheckoutPage(r.url)) openQuietly(r.url);
  }),
});

const billingCommand = defineCommand({
  meta: { name: 'billing', description: 'View billing account, usage, ledger, invoices, and limits, and buy credits.' },
  subCommands: { account, usage, ledger, invoices, 'invoice-pdf': invoicePdf, limits, packs, buy },
});

/** `billing` in the list of `pt`'s commands (../flags.ts). */
export const billingListing = listing('billing', billingCommand);
/** The `pt billing` command a line names, ready to run; null when the line is for another command. */
export const readBilling = (words: string[], others: string[]): Typed | null => readStrict(words, 'billing', billingCommand, others);
