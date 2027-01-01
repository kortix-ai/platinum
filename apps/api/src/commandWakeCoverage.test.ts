// Every enqueue that runs INSIDE a transaction must wake the host after it commits.
//
// WHY THIS TEST EXISTS — it caught a live regression. enqueueHostCommand signals a
// long-polling host, but a signal is only useful once the row is VISIBLE. Inside a
// caller's transaction the INSERT is invisible until COMMIT, so a wakeup fired there is
// consumed against an empty claim; the waiter re-arms and the now-committed command
// waits out a whole window.
//
// So enqueueHostCommand stays silent when handed a transaction, and the caller signals
// after committing. Miss that at ONE site and nothing fails — delivery still works via
// the wait timeout — the command just arrives a full window late. Measured on dev when
// the sandbox-create site was missing its wake:
//
//     sandbox.create  p50 19,994 ms   (== pollWaitMs, i.e. never woken)
//     sandbox.delete  p50      2 ms   (woken normally)
//
// A silent 20 s stall on create is exactly the "random 30s create" failure this codebase
// has been bitten by before. Hence a structural test: adding a sixth transactional
// enqueue without a post-commit wake fails here, in CI, rather than in production.

import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FILES = ['api/sandboxes.ts', 'reconciler.ts', 'seedBaker.ts', 'hostCommandPolicy.ts', 'sandboxArchiveAdmission.ts'];

/** Byte offsets of every `enqueueHostCommand(...)` call that passes a transaction. */
function transactionalEnqueues(src: string): number[] {
  const out: number[] = [];
  for (let i = src.indexOf('enqueueHostCommand('); i >= 0; i = src.indexOf('enqueueHostCommand(', i + 1)) {
    let depth = 1, j = i + 'enqueueHostCommand('.length;
    while (j < src.length && depth > 0) {
      if (src[j] === '(') depth++;
      else if (src[j] === ')') depth--;
      j++;
    }
    // `}, tx)` / `}, trx)` — a transaction handed in as the second argument.
    if (/,\s*(tx|trx)\s*\)$/.test(src.slice(i, j).replace(/\s+/g, ' ').trim())) out.push(i);
  }
  // The spawn tail is selected through enqueueBoot, including its legacy
  // collapsed-write branch. Both owe the same route-level wake.
  for (let at = src.indexOf('const enqueueWrite = enqueueBoot('); at >= 0; at = src.indexOf('const enqueueWrite = enqueueBoot(', at + 1)) out.push(at);
  // The explicit delete-only helper commits its transaction itself but still
  // deliberately does not wake. Its caller owes the same postcommit signal.
  for (const call of src.matchAll(/\breturn\s+enqueueDeleteWithTombstone\s*\(/g)) out.push(call.index);
  return out;
}

// A growing handler must not borrow a wake from the next route, even when
// its own transaction/retry cleanup needs a longer source window.
function wakeWindow(src: string, at: number): string {
  // 24000: the create handler's spawn tail reaches its wake at +18195 chars
  // (main: +17288) after the per-org create settings; the next-route cut below
  // is what keeps a handler from borrowing another route's wake.
  const tail = src.slice(at, at + 24000);
  const nextRoute = tail.search(/\n  \.(?:get|post|put|patch|delete)\(/);
  return nextRoute < 0 ? tail : tail.slice(0, nextRoute);
}

describe('post-commit wake coverage', () => {
  test('every transactional enqueue has a wakeHost() after it', () => {
    const missing: string[] = [];
    for (const rel of FILES) {
      const src = readFileSync(join(import.meta.dir, rel), 'utf8');
      for (const at of transactionalEnqueues(src)) {
        // The wake must appear after the enqueue, once the enclosing transaction has
        // closed. The window is generous because the create path's wake sits past the
        // whole post-transaction block — the spawn-admission shed, the deferred
        // capacity recompute and a long catch — measured 8,094 chars downstream, the
        // next-worst being 1,802. It is still bounded, so a wake belonging to some
        // unrelated later function does not count as cover.
        //
        // RAISED from 8,000, which the create path had grown past. Note what that
        // failure looked like: a source-distance guard reports a MISSING WAKE when the
        // wake is present and merely further away, so the number is load-bearing in
        // both directions — too small and it cries wolf, too large and it stops
        // distinguishing this handler from the next one.
        //
        // RAISED from 12,000 (#2591), then 13,000: insert-time identity's
        // name-index race now resolves the authoritative actor-scoped replay
        // after rollback. The real-DB plain-identity suite also proves the wake
        // observes the committed row, anchor and command. Cap at the next route
        // as well, so the larger window cannot borrow another handler's wake.
        // Terminal admission adds rollback-only gate classification to this
        // handler; its committed host wake is now 16,224 chars downstream.
        // The real-DB terminal-gates suite proves command/watermark visibility
        // before this wake; retain the next-route boundary and a finite cap.
        const window = wakeWindow(src, at);
        if (!window.includes('wakeHost(')) {
          missing.push(`${rel} @${src.slice(0, at).split('\n').length}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test('there are transactional enqueues to cover — the detector still works', () => {
    // Guards the guard: if the detector silently stops matching (a refactor renames the
    // parameter, say), the test above would pass vacuously forever.
    const found = FILES.flatMap((rel) =>
      transactionalEnqueues(readFileSync(join(import.meta.dir, rel), 'utf8')),
    );
    expect(found.length).toBeGreaterThanOrEqual(5);
  });

  test('enqueueHostCommand only wakes when there is NO transaction', () => {
    const src = readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8');
    // The whole scheme rests on this one line.
    expect(src).toContain('if (!tx) wakeHost(');
    // One bare wake is allowed: insertStartIfClaim's statement autocommits on
    // db, never a caller's transaction, so its row is visible when it fires.
    expect(src.match(/^\s*wakeHost\(args\.hostId\);\s*$/gm) ?? []).toHaveLength(1);
    const fenced = src.slice(src.indexOf('insertStartIfClaim: async'));
    const beforeWake = fenced.slice(0, fenced.indexOf('wakeHost(args.hostId);'));
    // SQL construction is shared with the post-COMMIT terminal tail now;
    // publication still autocommits and completes before this bare wake.
    expect(beforeWake).toContain('await db.execute(await publicationSQL(');
    expect(beforeWake).toContain('try { rows = await publish(heldSnapshot); }');
    expect(beforeWake).not.toContain('tx.execute');
  });
});

test('the wake window cannot borrow a wake from the next route', () => {
  const enqueue = 'const enqueueWrite = enqueueBoot(args, tx);';
  const unrelated = `${enqueue}\n  .post('/other', async () => { wakeHost(host); });`;
  expect(wakeWindow(unrelated, 0)).not.toContain('wakeHost(');
  expect(wakeWindow(`${enqueue}\n${' '.repeat(13500)}wakeHost(host);`, 0)).toContain('wakeHost(');
  expect(wakeWindow(`${enqueue}\n${' '.repeat(16500)}wakeHost(host);`, 0)).toContain('wakeHost(');
  expect(wakeWindow(`${enqueue}\n${' '.repeat(18500)}wakeHost(host);`, 0)).toContain('wakeHost(');
  expect(wakeWindow(`${enqueue}\n${' '.repeat(24000)}wakeHost(host);`, 0)).not.toContain('wakeHost(');
});

// This return-form terminal helper must not silently drop out of coverage.
test('the delete terminal return is covered, not just await-form enqueues', () => {
  expect(transactionalEnqueues('return enqueueDeleteWithTombstone({ op: "sandbox.delete" }, tx, tombstone);')).toHaveLength(1);
});
