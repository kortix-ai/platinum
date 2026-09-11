// The guard's own logic, without a database. The catalogue rows are the shapes
// PostgreSQL actually produces — see billingLedgerGuards.int.test.ts, which
// drives the same states against a real server.
import { test, expect } from 'bun:test';
import { probeLedgerGuards, describeBreach, LEDGER_GUARDS, type GuardReport } from './billingLedgerGuards';

type Row = { tbl: string; idx: string; is_unique: boolean; is_ready: boolean; is_live: boolean; is_valid: boolean };

const healthy = (): Row[] =>
  LEDGER_GUARDS.map((g) => ({ tbl: g.table, idx: g.index, is_unique: true, is_ready: true, is_live: true, is_valid: true }));

const ex = (rows: Row[]) => ({ execute: async () => rows });
const probe = (rows: Row[]): Promise<GuardReport> => probeLedgerGuards(ex(rows));

test('a fully built catalogue reports ok', async () => {
  const r = await probe(healthy());
  expect(r.ok).toBe(true);
  expect(r.breached).toEqual([]);
  expect(r.degraded).toEqual([]);
  expect(r.guards).toHaveLength(LEDGER_GUARDS.length);
});

test('a missing silent-failure key breaches', async () => {
  const rows = healthy().filter((r) => r.idx !== 'credit_ledger_idempotency_key_key');
  const r = await probe(rows);
  expect(r.ok).toBe(false);
  expect(r.breached.map((g) => g.index)).toEqual(['credit_ledger_idempotency_key_key']);
  expect(describeBreach(r)[0]).toContain('MISSING');
});

// THE BUG THIS MODULE EXISTS FOR. An interrupted CREATE INDEX CONCURRENTLY
// leaves indisready=false. pg_indexes still lists it, so the old presence probe
// said "ready"; it does not arbitrate ON CONFLICT, so every money write applied
// again on replay.
test('an index that exists but is not maintained on insert breaches', async () => {
  const rows = healthy().map((r) =>
    r.idx === 'credit_ledger_idempotency_key_key' ? { ...r, is_ready: false, is_valid: false } : r);
  const r = await probe(rows);
  expect(r.ok).toBe(false);
  expect(r.breached.map((g) => g.index)).toEqual(['credit_ledger_idempotency_key_key']);
  expect(r.breached[0].present).toBe(true);
  expect(describeBreach(r)[0]).toContain('NOT ENFORCING');
  // The operator has to be told that a re-run will not fix it, and HOW to fix it.
  // Both halves were learned by running the repair for real: CREATE ... IF NOT
  // EXISTS silently skips this state, and DROP INDEX is refused because a
  // CONSTRAINT owns the index — the first attempt failed on exactly that.
  const msg = describeBreach(r)[0];
  expect(msg).toContain('IF NOT EXISTS SKIPS it');
  expect(msg).toContain('DROP CONSTRAINT');
  // And that duplicates admitted in the meantime block the rebuild.
  expect(msg).toContain('reconciled first');
});

// indisvalid=false with indisready=true is a DIFFERENT and much milder state:
// inserts still maintain the index, so uniqueness holds. Refusing money over it
// would be an outage for a read-path problem.
test('an index left unreadable but still maintained is degraded, not breached', async () => {
  const rows = healthy().map((r) =>
    r.idx === 'credit_ledger_idempotency_key_key' ? { ...r, is_valid: false } : r);
  const r = await probe(rows);
  expect(r.ok).toBe(true);
  expect(r.degraded.map((g) => g.index)).toEqual(['credit_ledger_idempotency_key_key']);
  expect(describeBreach(r)[0]).toContain('INVALID');
});

test('an index being dropped stops counting as enforcing', async () => {
  const rows = healthy().map((r) =>
    r.idx === 'topup_attempts_idem_key' ? { ...r, is_live: false } : r);
  expect((await probe(rows)).ok).toBe(false);
});

// A non-unique index cannot arbitrate ON CONFLICT no matter how healthy it is.
test('a same-named index that is not UNIQUE breaches', async () => {
  const rows = healthy().map((r) =>
    r.idx === 'billing_refund_requests_idem_key' ? { ...r, is_unique: false } : r);
  const r = await probe(rows);
  expect(r.ok).toBe(false);
  expect(describeBreach(r)[0]).toContain('NOT UNIQUE');
});

// A loud-failure key raises 42P10 and rolls back, so its absence is reported but
// must not gate money — refusing over it would trade a self-healing error for a
// deliberate outage.
test('a loud-failure key that is missing is reported but does not breach', async () => {
  const rows = healthy().filter((r) => r.idx !== 'credit_accounts_pkey');
  const r = await probe(rows);
  expect(r.ok).toBe(true);
  expect(r.guards.find((g) => g.index === 'credit_accounts_pkey')!.enforcing).toBe(false);
});

test('a missing checkout compatibility index is repair-owed, never a money gate', async () => {
  const rows = healthy().filter((r) => r.idx !== 'credit_ledger_purchase_checkout_session_idx');
  const r = await probe(rows);
  expect(r.ok).toBe(true);
  expect(r.breached).toEqual([]);
  expect(r.degraded.map((g) => g.index)).toEqual(['credit_ledger_purchase_checkout_session_idx']);
  expect(describeBreach(r)[0]).toContain('does not gate money writes');
});

test('a non-unique checkout compatibility index is healthy when it is planner-usable', async () => {
  const rows = healthy().map((r) =>
    r.idx === 'credit_ledger_purchase_checkout_session_idx' ? { ...r, is_unique: false } : r);
  const r = await probe(rows);
  expect(r.ok).toBe(true);
  expect(r.degraded).toEqual([]);
  expect(r.guards.find((g) => g.index === 'credit_ledger_purchase_checkout_session_idx')!.enforcing).toBe(false);
});

test('an incomplete checkout compatibility build is repair-owed without gating money', async () => {
  for (const state of [
    { is_ready: false, is_valid: false },
    { is_live: false, is_valid: false },
    { is_valid: false },
  ]) {
    const rows = healthy().map((r) =>
      r.idx === 'credit_ledger_purchase_checkout_session_idx' ? { ...r, ...state } : r);
    const report = await probe(rows);
    expect(report.ok).toBe(true);
    expect(report.degraded.map((g) => g.index)).toEqual(['credit_ledger_purchase_checkout_session_idx']);
  }
});

test('every declared guard names what it protects and how it fails', () => {
  for (const g of LEDGER_GUARDS) {
    expect(g.protects.length).toBeGreaterThan(20);
    expect(['silent', 'loud', 'performance']).toContain(g.mode);
  }
  // The claim INSERT is targetless, so BOTH credit_ledger unique keys are part
  // of the dedup domain and both must be declared.
  const ledger = LEDGER_GUARDS.filter((g) => g.table === 'credit_ledger' && g.mode === 'silent');
  expect(ledger.map((g) => g.index).sort()).toEqual(
    ['credit_ledger_idempotency_key_key', 'credit_ledger_stripe_event_id_key']);
});

// The harness says it once, up front, so the person who runs any other suite
// against a half-migrated database gets a diagnosis instead of a cryptic
// `Expected: false / Received: true` three files away. Two people lost an
// afternoon to that before it existed.
test('the integration harness warns when the money path has no replay protection', async () => {
  const src = await Bun.file(new URL('./test/integration.ts', import.meta.url)).text();
  expect(src).toContain('credit_ledger_idempotency_key_key');
  expect(src).toContain('indisready');           // presence is not the question
  expect(src).toContain('migrations/*.sql');     // and it names the fix
  // A warning, never a throw: the harness is loaded by every int suite, most of
  // which never touch money.
  const fn = src.slice(src.indexOf('async function warnIfMoneyPathUnprotected'));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  expect(body).toContain('console.warn');
  expect(/\bthrow\b/.test(body), 'the harness must not fail suites over a local database state').toBe(false);
  expect(body).toContain('catch');
});
