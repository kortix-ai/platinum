// Zero live manifests means two opposite things, and both used to page someone.
//
//   the live-set query is broken → every chunk in the store classifies as an
//                                  orphan. This is the disaster the guard exists
//                                  for and it must stay loud.
//   the environment is empty     → nothing ever built a chunked template here.
//                                  Zero is the truth. There is nothing to
//                                  reclaim and nothing is degraded.
//
// A fresh dev or staging namespace sits in the second state permanently, so it
// paged daily about a system with nothing in it. That is how an alert gets
// muted by the people reading it — and this is the alert that must never be
// muted, because the state it really guards is silent, unbounded chunk growth.
//
// The refusal to sweep is identical either way. Only the reporting changed.
import { describe, test, expect } from 'bun:test';
import { EMPTY_NAMESPACE_REASON } from './casGC';

const SRC = await Bun.file('src/casGC.ts').text();

describe('an empty namespace is not a lost capability', () => {
  test('the benign reason is treated as benign by the abort reporter', () => {
    // BENIGN_ABORT is module-private; assert on the source so the two cannot
    // drift apart without this failing.
    const i = SRC.indexOf('const BENIGN_ABORT');
    expect(i).toBeGreaterThan(-1);
    const decl = SRC.slice(i, i + 400);
    expect(decl).toContain('EMPTY_NAMESPACE_REASON');
    expect(decl).toContain('another cas sweep is already running');
  });

  test('the reason says what it means without needing the code open', () => {
    expect(EMPTY_NAMESPACE_REASON).toContain('no live manifests');
    expect(EMPTY_NAMESPACE_REASON).toContain('no chunks');
  });

  test('a broken live set with chunks present is still LOUD', () => {
    // The original wording must survive for the dangerous branch: manifests
    // gone while chunks remain is the one that would sweep the whole bucket.
    expect(SRC).toContain('live set empty (0 manifests) — refusing to sweep');
  });

  test('the store is consulted before the reason is chosen', () => {
    // Choosing purely on manifests.length === 0 is what conflated the two.
    const guard = SRC.slice(SRC.indexOf('if (manifests.length === 0)'));
    const decide = guard.slice(0, guard.indexOf('live set empty (0 manifests)'));
    expect(decide).toContain('chunkStoreIsEmpty');
  });

  test('an unreadable store is NOT called empty', () => {
    // A namespace we cannot read is not a namespace we can call empty — that
    // would turn the staging credential failure into silence.
    const fn = SRC.slice(SRC.indexOf('async function chunkStoreIsEmpty'));
    expect(fn.slice(0, fn.indexOf('\n}'))).toContain('return null');
    const guard = SRC.slice(SRC.indexOf('const emptyChunkStore = await chunkStoreIsEmpty'));
    // Strict === true, so null (unknown) falls through to the loud reason.
    expect(guard.slice(0, 200)).toContain('=== true');
  });

  test('it still refuses to sweep — only the reporting changed', () => {
    // Both branches return without reaching the quarantine phase.
    const guard = SRC.slice(SRC.indexOf('if (manifests.length === 0)'));
    const body = guard.slice(0, guard.indexOf('// 2)'));
    expect(body).not.toContain('quarantineInBatches');
    expect((body.match(/return \{ \.\.\.base/g) ?? []).length).toBe(2);
  });
});
