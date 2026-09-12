// stability-report.ts — what production reliability ACTUALLY is, from real traffic.
//
// alert-cron answers "is something on fire right now" against thresholds.
// perf-probe answers "how fast is the CP" with synthetic requests. Neither
// answers "what fraction of real customer operations succeeded this week, and
// is that getting better or worse" — which is the question you actually want
// before promising anyone stability. Until now that meant hand-writing SQL,
// which is how you end up reading a number wrong.
//
// THE POINT OF THIS FILE IS THE CLASSIFICATION, not the SQL.
//
// A naive query over host_commands on 2026-07-30 reports:
//
//     sandbox.archive           54.8% failed   (289 of 527)
//     template.build_from_spec  61.1% failed   (22 of 36)
//
// Both are false, and both would send you chasing an outage that never
// happened. Of those archive "failures", 240 were an operator re-driving a
// backlog by hand during a disk cleanup, and 18 of the build ones were an
// engineer's own e2e fixtures being torn down. The real archive failure rate
// over the last three days is zero.
//
// So this report splits every failure into three buckets and NEVER silently
// drops any of them:
//
//   customer  — a real operation that really failed. This is the SLI.
//   operator  — we did it to ourselves on purpose (bulk re-drive, cleanup).
//   test      — an e2e fixture. Not traffic.
//
// Operator and test rows are reported separately, with counts, so the honest
// number is visible AND the noise stays auditable. A report that quietly
// excluded them would flatter itself, which is worse than the naive query.
//
//   bun scripts/stability-report.ts [--days 7] [--json] [--fail-under 99.0]
//
// --fail-under exits non-zero when a customer-facing SLI drops below the floor,
// so this can gate a release or run as a cron.

import postgres from 'postgres';
import { isBenignCommandFailure } from '../src/buildRetry';

export type Bucket = 'customer' | 'operator' | 'test' | 'benign';

/** Rows whose failure was DELIBERATE. Anchored on wording we ourselves emit, so
 *  a genuine host error can never land here — the default is always `customer`,
 *  which is the direction that keeps the number honest. */
const OPERATOR = [
  'throttled: queued behind',          // bulk re-drive during a disk cleanup
  're-driven at a paced rate',
  '[reconcile:',                       // a reconciler deliberately terminalising
];
const TEST = [
  'e2e cleanup',                       // an engineer's fixture teardown
  'orphaned build for deleted template',
];

/** Classify one failed command. Pure, so it is testable without a database —
 *  and it is the only place a failure can be excused from the SLI. */
export function classifyFailure(errorMessage: string | null | undefined, op?: string | null): Bucket {
  const s = (errorMessage ?? '').toLowerCase();
  if (!s) return 'customer';                       // no evidence ⇒ counts against us
  if (TEST.some((m) => s.includes(m))) return 'test';
  if (OPERATOR.some((m) => s.includes(m))) return 'operator';
  // Known-benign races, using the SAME predicate the ingest path uses to decide
  // this must not page (hosts.ts → cmd_failed_benign). That classification was
  // only ever applied to the host_events timeline; host_commands.status stays
  // 'failed', so every SLI computed from the queue still counted them. A backup
  // whose sandbox stopped before the host got to it is not a product failure —
  // 13 of these in 7 days were dragging sandbox.backup to 99.65%.
  //
  // Imported, never re-implemented: two copies of a rule like this drift, and
  // the copy that drifts is the one that quietly starts excusing real failures.
  if (isBenignCommandFailure(op, errorMessage)) return 'benign';
  return 'customer';
}

/** Operations a customer waits on. Everything else is background work: it
 *  matters, but a slow archive is not a broken product. */
export const CUSTOMER_FACING = new Set([
  'sandbox.create', 'sandbox.start', 'sandbox.stop', 'sandbox.delete',
  'sandbox.clone', 'sandbox.unarchive',
]);

/** Operations whose SUCCESSES never reach host_commands, so a success rate
 *  computed from this table is meaningless for them.
 *
 *  sandbox.exec goes DIRECT to the in-VM agent over vsock (p50 5-30ms) and only
 *  enqueues a command when that fast path throws and it falls back. The queue
 *  therefore records exec's failures and none of its successes: the first run of
 *  this report scored it `0.000% — 0 ok, 3 failed` and called it the worst
 *  customer-facing SLI in the fleet, which is an artifact, not an outage.
 *
 *  Reported as a raw count instead of a rate. Do NOT "fix" the 0% by moving this
 *  back into CUSTOMER_FACING — the number would still be wrong, just quieter. */
export const FALLBACK_ONLY = new Set(['sandbox.exec']);

export type OpStat = {
  op: string; total: number; ok: number;
  customer: number; operator: number; test: number; benign: number;
  successPct: number; p50: number; p95: number;
};

/** Roll raw rows into per-op stats. Separated from the query so the arithmetic
 *  is testable — an off-by-one in a success rate is exactly the kind of thing
 *  that reads plausible and is wrong. */
export function summarize(
  rows: Array<{ op: string; status: string; error_message: string | null; dur: number | null }>,
): OpStat[] {
  const by = new Map<string, { ok: number; c: number; o: number; t: number; b: number; d: number[] }>();
  for (const r of rows) {
    const e = by.get(r.op) ?? { ok: 0, c: 0, o: 0, t: 0, b: 0, d: [] };
    if (r.status === 'done') e.ok++;
    else {
      const k = classifyFailure(r.error_message, r.op);
      if (k === 'customer') e.c++;
      else if (k === 'operator') e.o++;
      else if (k === 'benign') e.b++;
      else e.t++;
    }
    if (r.dur != null && Number.isFinite(r.dur)) e.d.push(r.dur);
    by.set(r.op, e);
  }
  const pct = (arr: number[], q: number) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  };
  return [...by.entries()].map(([op, e]) => {
    // The DENOMINATOR excludes operator + test rows: they are not attempts a
    // customer made, so counting them would understate a healthy system just as
    // badly as hiding real failures would overstate it.
    const attempts = e.ok + e.c;
    return {
      op, total: e.ok + e.c + e.o + e.t + e.b, ok: e.ok,
      customer: e.c, operator: e.o, test: e.t, benign: e.b,
      successPct: attempts ? (100 * e.ok) / attempts : 100,
      p50: pct(e.d, 0.5), p95: pct(e.d, 0.95),
    };
  }).sort((a, b) => b.total - a.total);
}

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(k);
  return i > -1 ? process.argv[i + 1] : d;
};

export async function main() {
  const days = Number(arg('--days', '7'));
  const floor = Number(arg('--fail-under', '0'));
  const asJson = process.argv.includes('--json');
  const url = process.env.DATABASE_URL;
  if (!url) { console.error('DATABASE_URL is required'); process.exit(2); }
  const sql = postgres(url, { max: 2, prepare: false, idle_timeout: 10 });

  const rows = await sql<Array<{ op: string; status: string; error_message: string | null; dur: number | null }>>`
    SELECT op, status, error_message,
           EXTRACT(EPOCH FROM (finished_at - picked_at))::float8 AS dur
      FROM host_commands
     WHERE created_at > now() - make_interval(days => ${days})
       AND finished_at IS NOT NULL`;

  const daily = await sql<Array<{ d: string; op: string; n: number; f: number }>>`
    SELECT date_trunc('day', created_at)::date::text AS d, op,
           count(*)::int AS n,
           count(*) FILTER (WHERE status = 'failed')::int AS f
      FROM host_commands
     WHERE created_at > now() - make_interval(days => ${days})
     GROUP BY 1, 2 ORDER BY 1`;

  const stats = summarize(rows);
  const customerOps = stats.filter((s) => CUSTOMER_FACING.has(s.op));
  const fallbackOps = stats.filter((s) => FALLBACK_ONLY.has(s.op));
  const worst = customerOps.reduce((a, s) => Math.min(a, s.successPct), 100);

  if (asJson) {
    console.log(JSON.stringify({ days, stats, worstCustomerSuccessPct: worst, daily }, null, 2));
  } else {
    const line = (s: OpStat) => {
      const bits = [
        s.operator ? `${s.operator} operator` : '',
        s.test ? `${s.test} test` : '',
        s.benign ? `${s.benign} benign race` : '',
      ].filter(Boolean);
      const noise = bits.length ? `  (excluded: ${bits.join(', ')})` : '';
      return `  ${s.op.padEnd(28)} ${s.successPct.toFixed(3).padStart(8)}%  ` +
        `${String(s.ok).padStart(5)} ok  ${String(s.customer).padStart(4)} failed  ` +
        `p50 ${s.p50.toFixed(2)}s  p95 ${s.p95.toFixed(2)}s${noise}`;
    };
    console.log(`\nPlatinum stability — last ${days}d\n`);
    console.log('CUSTOMER-FACING  (this is the SLI)');
    customerOps.forEach((s) => console.log(line(s)));
    if (fallbackOps.length) {
      console.log('\nFALLBACK-ONLY  (successes bypass this table — counts, not rates)');
      fallbackOps.forEach((s) => console.log(
        `  ${s.op.padEnd(28)} ${String(s.customer).padStart(5)} fallback failure(s)  p50 ${s.p50.toFixed(2)}s`));
    }
    console.log('\nBACKGROUND');
    stats.filter((s) => !CUSTOMER_FACING.has(s.op) && !FALLBACK_ONLY.has(s.op))
      .forEach((s) => console.log(line(s)));
    const excluded = stats.reduce((a, s) => a + s.operator + s.test + s.benign, 0);
    if (excluded) {
      console.log(`\n${excluded} failure(s) excluded as operator/test/benign-race noise — shown per-op above, never hidden.`);
    }
    console.log(`\nWorst customer-facing success rate: ${worst.toFixed(3)}%`);
  }

  await sql.end();
  if (floor > 0 && worst < floor) {
    console.error(`\nFAIL: worst customer-facing success ${worst.toFixed(3)}% < floor ${floor}%`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
