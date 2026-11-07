// node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { activePromoCredit } from '../lib/promo-credit';

const now = Date.parse('2026-11-07T00:00:00Z');
const row = (id: string, expires_at: string | null, expired_at: string | null = null) => ({ id, amount_usd: 100, expires_at, expired_at });

test('only credit with an end date still ahead, soonest first', () => {
  const rows = [
    row('later', '2026-11-20T00:00:00Z'),
    row('soon', '2026-11-08T00:00:00Z'),
    row('never', null),
    row('past', '2026-11-01T00:00:00Z'),
    row('taken', '2026-11-09T00:00:00Z', '2026-11-06T00:00:00Z'),
  ];
  assert.deepEqual(activePromoCredit(rows, now).map((r) => r.id), ['soon', 'later']);
  assert.deepEqual(activePromoCredit(undefined, now), []);
});
