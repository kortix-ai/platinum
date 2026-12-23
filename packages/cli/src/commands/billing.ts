import { defineCommand } from 'citty';
import { writeFileSync } from 'node:fs';
import { GLOBAL_ARGS, handler, note } from '../util';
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

/** One threshold field of the PUT body: an amount, or null to clear it (`--limit ""`). */
const threshold = (flag: 'limit' | 'alert', typed: string): number | null => (typed === '' ? null : usdAmount(flag, typed));

/** The row count a token spells, for `ledger` and `invoices`. Not money — a bad one cannot
 *  move a threshold. It still cannot do anything useful though: the API parses
 *  `?limit=` with finiteInt, which treats garbage as absent and answers with
 *  the default page, so a typo silently returns 50 rows as if the flag had
 *  worked. The API clamps the top end (`max`), so only the floor is checked. */
function rowCount(raw: string, max: number): number {
  const n = decimal(raw);
  if (n === undefined || !Number.isInteger(n) || n < 1) {
    throw new CliError(`--limit must be a positive whole number of rows (got ${JSON.stringify(raw)})`,
      `e.g. --limit 100 (the API caps it at ${max})`);
  }
  return n;
}

/** Row count for `ledger` and `invoices`. `--limit ""` asks for the default page, as no flag does: there is nothing to clear here, and
 *  `ledger --limit "$ROWS"` with ROWS unset has to keep listing. */
const rowLimit = (typed: string | undefined, max = 500): number | undefined => (typed ? rowCount(typed, max) : undefined);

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

/** Rows to skip. The API reads garbage as 0, so a typo would show the first page again. */
function rowOffset(typed: string | undefined): number | undefined {
  if (typed === undefined) return undefined;
  const n = decimal(typed);
  if (n === undefined || !Number.isInteger(n) || n < 0) {
    throw new CliError('--offset must be a whole number of rows to skip', 'e.g. --offset 10');
  }
  return n;
}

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
    offset: { type: 'string', description: 'Rows to skip' },
  },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get('/v1/billing/invoices', { limit: rowLimit(args.limit, 100), offset: rowOffset(args.offset) });
    // Whoever has one of these links can open the invoice, so they stay out of the output.
    const rows = r.invoices.map(({ hosted_url: _page, pdf_url: _pdf, ...row }: any) => row);
    if (ctx.output !== 'table') return render({ ...r, invoices: rows }, ctx.output);
    render(rows, ctx.output, INVOICE_COLS);
    if (r.has_more) note(ctx, `showing ${rows.length} of ${r.total}; next page: --offset ${r.offset + rows.length}`);
  }),
});

// The route redirects to a link that works now; the one the API stores goes stale. The key goes to the API
// alone: fetch drops it when a redirect leaves the origin.
const invoicePdf = defineCommand({
  meta: { name: 'invoice-pdf', description: 'Write an invoice\'s PDF to a file (owner/admin only).' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Invoice id (in_…), from `pt billing invoices`' },
    out: { type: 'string', description: 'File to write (default <invoice id>.pdf)' },
  },
  run: handler(async (ctx, args) => {
    const pdf = await ctx.client.getBuffer(`/v1/billing/invoices/${args.id}/pdf`);
    // An invoice with no PDF redirects to its web page instead.
    if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new CliError(`${args.id} has no PDF, so nothing was written`, `its web page is in the dashboard: ${ctx.webUrl}/dashboard#billing`);
    }
    const file: string = args.out ?? `${args.id}.pdf`;
    writeFileSync(file, pdf);
    if (ctx.output !== 'table') return render({ id: args.id, file, bytes: pdf.length }, ctx.output);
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

const billingCommand = defineCommand({
  meta: { name: 'billing', description: 'View billing account, usage, ledger, invoices, and limits.' },
  subCommands: { account, usage, ledger, invoices, 'invoice-pdf': invoicePdf, limits },
});

/** `billing` in the list of `pt`'s commands (../flags.ts). */
export const billingListing = listing('billing', billingCommand);
/** The `pt billing` command a line names, ready to run; null when the line is for another command. */
export const readBilling = (words: string[], others: string[]): Typed | null => readStrict(words, 'billing', billingCommand, others);
