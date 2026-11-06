// The dashboard's sandbox list polls fast only while a row on the page is
// between states. Every poll re-reads up to `limit` full sandbox rows from the
// production database (~2.9 KB each), which PlanetScale bills as egress, and a
// dashboard left open on a settled page polled every 4 s for nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isSettledState } from '../lib/sandbox-state.ts';

const src = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const start = src.indexOf('function Sandboxes(');
const sandboxes = src.slice(start, src.indexOf('const onSpawnCreated', start));

test('the list asks every 4 s while a row is in motion and at most every 15 s once all have settled, on one fixed tick', () => {
  assert.ok(sandboxes.includes('usePolling(listTick, 4000, [listTick])'));
  assert.ok(!sandboxes.includes('usePolling(refresh, 4000, [refresh])'));
  // The interval never follows the rows: a restart per flip would ask again at once.
  assert.ok(!/usePolling\([^)]*listPollMs/.test(sandboxes));
  assert.match(sandboxes, /if \(Date\.now\(\) - listAskedAt\.current < \(listSettled\.current \? 15_000 : 3_500\)\) return;/);
  // A filter, page or org change still asks at once.
  assert.ok(sandboxes.includes("useEffect(() => { if (document.visibilityState === 'visible') refresh(); }, [refresh]);"));
  assert.match(sandboxes, /listSettled\.current = rows\.every\(\(s\) => isSettledState\(s\?\.state\)\)/);
});

test('the settled states are the resting ones; a transition keeps the fast poll', () => {
  for (const s of ['running', 'stopped', 'archived', 'failed', 'failed-start', 'deleted']) assert.ok(isSettledState(s), s);
  // Resting faults: one lost row on the page used to keep the list polling fast forever.
  for (const s of ['lost', 'failed-provision']) assert.ok(isSettledState(s), s);
  for (const s of ['pending', 'provisioning', 'starting', 'resuming', 'stopping', 'migrating', 'archiving', 'unarchiving', 'restoring', 'something-new'])
    assert.ok(!isSettledState(s), s);
  // The dashboard keeps no second list of its own.
  assert.ok(!src.includes('SETTLED_SANDBOX_STATES'));
});

test('only the newest list ask is applied: a slow answer for an old page, filter or org is dropped', () => {
  assert.ok(sandboxes.includes('const seq = ++listSeq.current;'));
  assert.ok(sandboxes.includes('if (seq !== listSeq.current) return;'));
  assert.ok(sandboxes.includes('if (seq === listSeq.current) setErr('));
  // The drop sits between the await and the first state write.
  const at = sandboxes.indexOf('await api.get(`/v1/sandboxes?${params}`)');
  assert.ok(at > 0 && sandboxes.indexOf('if (seq !== listSeq.current) return;') > at);
  assert.ok(sandboxes.indexOf('if (seq !== listSeq.current) return;') < sandboxes.indexOf('setData({ rows: visible'));
});
