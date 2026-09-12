import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler } from '../util';
import { CliError } from '../context';
import { render } from '../output';

/** What the user actually typed after `--<flag>`, straight out of argv.
 *
 *  citty's parser yields the EMPTY STRING for both `--limit ""` and
 *  `--limit -50`: a token starting with `-` is read as the next flag, and a
 *  string flag left without a value collapses to "". Empty is this command's
 *  "clear the threshold" sentinel, so the two must not be confused — a
 *  mistyped negative would remove the spend cap instead of being refused.
 *  argv is the only place the difference survives. Scanned in full (not
 *  sliced): no launcher path can look like `--limit`, and that keeps this
 *  correct under `bun src/main.ts`, `node dist/pt.js` and the compiled binary
 *  alike. It stops at `--` though: past the end-of-options marker a token that
 *  spells the flag is a positional, and reading it would let
 *  `--limit "" -- --limit 999` set a cap where a clear was asked for.
 *
 *  Last-occurrence-wins is this scan's own rule, not the parser's — main.ts
 *  hoistGlobalFlags() reorders argv before citty parses it, and citty answers a
 *  repeated flag with an array rather than picking a winner. Repeats are
 *  refused before anything calls this, so there is only ever one to find. */
function typedValue(flag: string): string | undefined {
  const argv = process.argv;
  const term = argv.indexOf('--');
  for (let i = (term === -1 ? argv.length : term) - 1; i >= 0; i--) {
    // `--limit --` carries no value: the marker is not a token typed as one.
    if (argv[i] === `--${flag}`) return argv[i + 1] === '--' ? undefined : argv[i + 1];
    if (argv[i].startsWith(`--${flag}=`)) return argv[i].slice(flag.length + 3);
  }
  return undefined;
}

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

/** citty (mri) collects a repeated flag into an array, and String() would join
 *  it on a comma — so `--limit 100 --limit 200` came back as a complaint about
 *  the thousands separator in "100,200", a value nobody typed. Name the actual
 *  mistake instead, and refuse rather than guess which one was meant. */
function rejectRepeated(flag: 'limit' | 'alert', parsed: unknown): void {
  if (!Array.isArray(parsed)) return;
  throw new CliError(`--${flag} was given ${parsed.length} times`,
    `pass it once — got ${parsed.map((v) => JSON.stringify(String(v))).join(', ')}`);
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

/** One threshold field of the PUT body: an amount, or null to clear it. */
function threshold(flag: 'limit' | 'alert', parsed: unknown): number | null {
  rejectRepeated(flag, parsed);
  if (parsed !== '') return usdAmount(flag, String(parsed));
  const typed = typedValue(flag);
  if (typed === '') return null;                    // `--limit ""` / `--limit=` — the deliberate clear
  // Otherwise the parser swallowed the token after the flag, or there was none
  // at all. A swallowed token that reads as a number was meant as the amount
  // (`--limit -50`), so judge it as one; anything else was genuinely the next
  // flag (`--limit --debug`), leaving this one with no value.
  if (typed !== undefined && !Number.isNaN(Number(typed))) return usdAmount(flag, typed);
  throw new CliError(`--${flag} needs a value`,
    `an amount, e.g. --${flag} 100 — or --${flag} "" to clear the threshold`);
}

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

/** Row count for `ledger`, or undefined to ask for the default page.
 *
 *  "The flag was never typed" and "the flag was typed with no value" are
 *  different mistakes and must not collapse into each other. Only the first is
 *  a request for the default page:
 *
 *    (absent)        → default page. Nothing was asked for.
 *    --limit ""      → default page. Unlike `limits` this command has nothing
 *                      to clear, so an empty value carries no meaning, and
 *                      `ledger --limit "$ROWS"` with ROWS unset has to keep
 *                      listing rather than abort a read-only call.
 *    --limit         → refused. The flag was typed, so answering with the
 *                      default page is the same silent no-op this guard exists
 *                      to stop. Same for `--limit --`, where the marker is a
 *                      terminator rather than a value.
 *    --limit -5      → judged as the row count it was meant to be. The parser
 *                      swallows a `-`-leading token, so typedValue recovers it. */
function rowLimit(parsed: unknown): number | undefined {
  if (parsed === undefined) return undefined;
  rejectRepeated('limit', parsed);
  if (parsed !== '') return rowCount(String(parsed));
  const typed = typedValue('limit');
  if (typed === '') return undefined;
  if (typed === undefined) {
    throw new CliError('--limit needs a value',
      'a row count, e.g. --limit 100 — or drop the flag for the default page');
  }
  return rowCount(typed);
}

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
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Max rows' } },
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
    limit: { type: 'string', description: 'Monthly usage limit in USD (empty = clear)' },
    alert: { type: 'string', description: 'Usage alert threshold in USD (empty = clear)' },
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

export const billingCommand = defineCommand({
  meta: { name: 'billing', description: 'View billing account, usage, ledger, and limits.' },
  subCommands: { account, usage, ledger, limits },
});
