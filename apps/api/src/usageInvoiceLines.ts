// What a month of usage looks like on paper: the lines of a usage statement.
//
// Pure functions only. The input is the usage readers' own shape, a map of
// `event_type/size_class` to { units, micros } (getOrgPeriodUsage's by_event),
// summed across every region that metered the org. The output is what the
// Stripe invoice prints: one line per resource with its quantity in words and
// its amount in cents, the small ones folded into "Other usage", and one
// negative line that brings the total to exactly $0.
//
// WHY $0. A usage statement says what the credit balance was charged for. The
// money itself is already on paper: every purchase and every top-up raises its
// own invoice. Invoicing the usage for a positive amount would put the same
// dollars on two documents.

export type UsageAmounts = Record<string, { units: number; micros: number }>;

export interface StatementLine {
  /** What the customer reads, quantity included: "Compute: 6,689 vCPU-hours". */
  description: string;
  /** Integer cents. Negative only on the balance line. */
  amount_cents: number;
  /** The usage keys this line sums, for the operator's dry run. */
  keys: string[];
}

export const BALANCE_LINE = 'Charged to your Platinum credit balance';
export const OTHER_LINE = 'Other usage';

const HOUR = 3600;
const MONTH_HOURS = 730;          // the GiB-month every storage price on the pricing page uses
const GIB = 1024 * 1024 * 1024;

interface Group {
  label: string;
  /** Turn summed units into the quantity printed. Absent: no quantity is printed. */
  per?: number;
  unit?: string;
}

/**
 * Usage key → the line it lands on. Matched in order; the first hit wins. A key
 * no rule names lands on "Other usage": a new meter must never make a
 * statement disagree with the balance, only read less specifically until a
 * rule is added for it.
 */
const RULES: Array<{ match: (eventType: string, cls: string) => boolean; group: Group }> = [
  { match: (e, c) => e === 'sandbox.uptime' && c === 'cpu', group: { label: 'Compute', per: HOUR, unit: 'vCPU-hours' } },
  { match: (e, c) => e === 'sandbox.uptime' && c === 'gpu', group: { label: 'GPU compute', per: HOUR, unit: 'GPU-hours' } },
  { match: (e, c) => e === 'sandbox.uptime' && c === 'ram_gib', group: { label: 'Memory', per: HOUR, unit: 'GiB-hours' } },
  { match: (e, c) => e === 'sandbox.uptime' && c === 'storage', group: { label: 'Sandbox disk', per: HOUR * MONTH_HOURS, unit: 'GiB-months' } },
  // Volume receipts report GiB-hours already (volumeMeteringUsage.ts).
  { match: (e, c) => e === 'volume.storage' && c === 'volume', group: { label: 'Volumes', per: MONTH_HOURS, unit: 'GiB-months' } },
  { match: (e, c) => e === 'volume.storage' && c === 'volume_snapshot', group: { label: 'Volume snapshots', per: MONTH_HOURS, unit: 'GiB-months' } },
  { match: (e, c) => e === 'volume.storage' && c === 'scratch', group: { label: 'Scratch disks', per: MONTH_HOURS, unit: 'GiB-months' } },
  { match: (e, c) => e === 'volume.storage' && c === 'worker_storage', group: { label: 'Worker storage', per: MONTH_HOURS, unit: 'GiB-months' } },
  { match: (e) => e === 'volume.storage', group: { label: 'Storage', per: MONTH_HOURS, unit: 'GiB-months' } },
  { match: (e, c) => e === 'sandbox.egress' && c === 'egress_bytes', group: { label: 'Network egress', per: GIB, unit: 'GiB' } },
  { match: (e, c) => e === 'sandbox.residential_proxy' && c === 'residential_bytes', group: { label: 'Residential proxy traffic', per: GIB, unit: 'GiB' } },
  { match: (e, c) => e === 'worker.storage' && c === 'worker_storage_bytes', group: { label: 'Worker storage writes', per: GIB, unit: 'GiB' } },
  { match: (e, c) => e === 'template.build' && c === 'build_seconds', group: { label: 'Template builds', per: 60, unit: 'build-minutes' } },
  { match: (e, c) => e === 'inference.tokens' && c.endsWith('_mtok'), group: { label: 'AI inference', per: 1, unit: 'tokens' } },
  { match: (e) => e === 'inference.tokens', group: { label: 'AI audio' } },
  { match: (e) => e === 'browser.captcha_solve', group: { label: 'Captcha solves', per: 1, unit: 'solves' } },
  { match: (e) => e === 'sandbox.snapshot', group: { label: 'Snapshots' } },
  { match: (e) => e === 'sandbox.requests', group: { label: 'Requests', per: 1, unit: 'requests' } },
];

function groupFor(key: string): Group | null {
  const slash = key.indexOf('/');
  const e = slash < 0 ? key : key.slice(0, slash);
  const c = slash < 0 ? '' : key.slice(slash + 1);
  for (const r of RULES) if (r.match(e, c)) return r.group;
  return null;
}

/** 6688.9 → "6,689", 12.43 → "12.4", 0.237 → "0.24". */
export function fmtQty(n: number): string {
  const abs = Math.abs(n);
  const digits = abs >= 100 ? 0 : abs >= 1 ? 1 : 2;
  return n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

/** Micro-dollars → whole cents, half away from zero. */
export const microsToCents = (micros: number): number => Math.round(micros / 10_000);

/** Sum several regions' usage maps key by key. Non-finite values count as 0. */
export function mergeUsage(parts: UsageAmounts[]): UsageAmounts {
  const out: UsageAmounts = {};
  for (const p of parts) {
    for (const [k, v] of Object.entries(p ?? {})) {
      const units = Number(v?.units), micros = Number(v?.micros);
      const e = out[k] ?? (out[k] = { units: 0, micros: 0 });
      e.units += Number.isFinite(units) ? units : 0;
      e.micros += Number.isFinite(micros) ? micros : 0;
    }
  }
  return out;
}

/** Total micro-dollars of a usage map. */
export const usageMicros = (u: UsageAmounts): number =>
  Object.values(u).reduce((s, v) => s + (Number.isFinite(v.micros) ? v.micros : 0), 0);

/**
 * The statement's lines, in the order printed: resources by amount, largest
 * first; "Other usage" after them; the balance line last. The lines always sum
 * to exactly 0 cents.
 *
 * Rounding is per printed line, and the balance line is minus the sum of the
 * ROUNDED lines, so what the PDF adds up is what it says, to the cent.
 */
export function statementLines(usage: UsageAmounts): { lines: StatementLine[]; usage_cents: number } {
  type Acc = { group: Group; units: number; micros: number; keys: string[] };
  const byLabel = new Map<string, Acc>();
  const other: Acc = { group: { label: OTHER_LINE }, units: 0, micros: 0, keys: [] };
  for (const [key, v] of Object.entries(usage).sort(([a], [b]) => a.localeCompare(b))) {
    // Nothing at all is skipped; a NEGATIVE amount (an adjustment) is counted,
    // or the lines would overstate what the balance was charged.
    if (!v.micros && !v.units) continue;
    const g = groupFor(key);
    const acc = g ? (byLabel.get(g.label) ?? byLabel.set(g.label, { group: g, units: 0, micros: 0, keys: [] }).get(g.label)!) : other;
    acc.units += v.units;
    acc.micros += v.micros;
    acc.keys.push(key);
  }

  const lines: StatementLine[] = [];
  for (const acc of byLabel.values()) {
    const cents = microsToCents(acc.micros);
    // Under a cent (or below zero) it would print as noise: fold it.
    if (cents < 1) {
      other.micros += acc.micros;
      other.keys.push(...acc.keys);
      continue;
    }
    const qty = acc.group.per ? `: ${fmtQty(acc.units / acc.group.per)} ${acc.group.unit}` : '';
    lines.push({ description: `${acc.group.label}${qty}`, amount_cents: cents, keys: acc.keys });
  }
  lines.sort((a, b) => b.amount_cents - a.amount_cents || a.description.localeCompare(b.description));

  const otherCents = microsToCents(other.micros);
  if (otherCents !== 0) lines.push({ description: OTHER_LINE, amount_cents: otherCents, keys: other.keys });

  const usageCents = lines.reduce((s, l) => s + l.amount_cents, 0);
  if (usageCents > 0) lines.push({ description: BALANCE_LINE, amount_cents: -usageCents, keys: [] });
  return { lines, usage_cents: usageCents };
}

// ── months ────────────────────────────────────────────────────────────────

/** "2026-11" → Date.UTC(2026, 10, 1). Null for anything else. */
export function parseMonth(s: unknown): number | null {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})$/.exec(s) : null;
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]);
  if (y < 2020 || y > 2100 || mo < 1 || mo > 12) return null;
  return Date.UTC(y, mo - 1, 1);
}

/** The UTC month start containing `ms`. */
export function monthOf(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** The month after the one starting at `monthMs`. */
export function nextMonth(monthMs: number): number {
  const d = new Date(monthMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** The month before the one containing `nowMs`. */
export function previousMonth(nowMs: number): number {
  const d = new Date(monthOf(nowMs));
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
}

/** Date.UTC(2026, 10, 1) → "2026-11". */
export function monthKey(monthMs: number): string {
  const d = new Date(monthMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Date.UTC(2026, 10, 1) → "November 2026". */
export function monthLabel(monthMs: number): string {
  return new Date(monthMs).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Date.UTC(2026, 10, 1) → "2026-11-01 to 2026-11-30 (UTC)". */
export function monthRange(monthMs: number): string {
  const last = new Date(nextMonth(monthMs) - 86_400_000).toISOString().slice(0, 10);
  return `${new Date(monthMs).toISOString().slice(0, 10)} to ${last} (UTC)`;
}
