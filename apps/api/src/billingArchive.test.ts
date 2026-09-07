// The archive format, without a database. Integrity has to be checkable from the
// file alone — that is the whole reason it carries its own hash and its own
// accounting totals — so these drive it as bytes.
import { test, expect } from 'bun:test';
import { ArchiveWriter, verifyArchive, archiveRows, CLASSES, RECEIPT_REPLAY_FENCE_DAYS,
         type ArchiveHeader } from './billingArchive';

const header = (): ArchiveHeader => ({
  kind: 'platinum-billing-archive', version: 1, class: 'usage_events',
  table: 'billing_events', cutoff: '2026-01-01T00:00:00.000Z', startedAt: '2026-09-08T00:00:00.000Z',
});

function build(rows: Array<Record<string, unknown>>): string {
  const w = new ArchiveWriter(header());
  for (const r of rows) {
    w.add(r, { quantity: r.quantity as number, micros: (r.quantity as number) * (r.unit_price_micros as number) });
  }
  return w.finish().text;
}

const row = (id: string, quantity = 60, unit_price_micros = 10) =>
  ({ id, org_id: 'org_a', quantity, unit_price_micros, ts: '2025-12-01T00:00:00.000Z' });

test('a complete archive verifies and reports its own totals', () => {
  const v = verifyArchive(build([row('bill_1'), row('bill_2', 30)]));
  expect(v.ok).toBe(true);
  expect(v.rows).toBe(2);
  expect(v.trailer!.quantity).toBe(90);
  expect(v.trailer!.micros).toBe(900);
  expect(v.trailer!.lastId).toBe('bill_2');
});

test('the rows come back exactly as they went in', () => {
  const rows = [row('bill_1'), row('bill_2', 30, 7)];
  expect(archiveRows(build(rows))).toEqual(rows);
});

// The failure that matters: a file that is trusted and is not what it claims.
test('a tampered row is caught by the content hash', () => {
  const text = build([row('bill_1'), row('bill_2')]);
  const tampered = text.replace('"quantity":60,"unit_price_micros":10,"ts":"2025-12-01T00:00:00.000Z"}',
                                '"quantity":6,"unit_price_micros":10,"ts":"2025-12-01T00:00:00.000Z"}');
  expect(tampered).not.toBe(text);
  const v = verifyArchive(tampered);
  expect(v.ok).toBe(false);
  expect(v.problems.join(' ')).toContain('content hash does not match');
});

test('a truncated archive is refused rather than read as short', () => {
  const text = build([row('bill_1'), row('bill_2'), row('bill_3')]);
  const lines = text.trimEnd().split('\n');
  const v = verifyArchive(lines.slice(0, -1).join('\n') + '\n');   // trailer lost
  expect(v.ok).toBe(false);
  expect(v.problems.join(' ')).toMatch(/not a trailer|interrupted/);
});

test('a row deleted from the middle is caught by the row count as well as the hash', () => {
  const text = build([row('bill_1'), row('bill_2'), row('bill_3')]);
  const lines = text.trimEnd().split('\n');
  const v = verifyArchive([lines[0], lines[1], lines[3], lines[4]].join('\n') + '\n');
  expect(v.ok).toBe(false);
  expect(v.problems.join(' ')).toContain('trailer claims 3 rows, file has 2');
});

test('a forged trailer total is caught even when the hash is recomputed', () => {
  // The strongest attack on a self-describing file: rewrite the totals AND the
  // hash. The money total is derived from the rows independently, so it still
  // disagrees.
  const w = new ArchiveWriter(header());
  w.add(row('bill_1'), { quantity: 60, micros: 600 });
  const { text } = w.finish();
  const lines = text.trimEnd().split('\n');
  const t = JSON.parse(lines[lines.length - 1]);
  t.micros = 1;                                        // claim less money left
  const v = verifyArchive([...lines.slice(0, -1), JSON.stringify(t)].join('\n') + '\n');
  expect(v.ok).toBe(false);
  expect(v.problems.join(' ')).toContain('money total');
});

test('a file that is not one of ours is refused', () => {
  expect(verifyArchive('{"kind":"something-else"}\n{"kind":"trailer"}\n').ok).toBe(false);
  expect(verifyArchive('').ok).toBe(false);
  expect(verifyArchive('not json\n').ok).toBe(false);
});

test('an empty but complete archive is valid', () => {
  const v = verifyArchive(build([]));
  expect(v.ok).toBe(true);
  expect(v.rows).toBe(0);
  expect(v.trailer!.lastId).toBeNull();
});

// The three classes are not interchangeable, and the refusals are the design.
test('the financial record is not deletable and the receipts carry a replay fence', () => {
  expect(CLASSES.credit_ledger.deletable).toBe(false);
  expect(CLASSES.usage_events.deletable).toBe(true);
  expect(CLASSES.request_receipts.deletable).toBe(true);
  expect(RECEIPT_REPLAY_FENCE_DAYS).toBeGreaterThanOrEqual(7);
  // Every class says what it is, so an operator reading the inventory is not
  // guessing from a table name.
  for (const c of Object.values(CLASSES)) expect(c.what.length).toBeGreaterThan(20);
});
