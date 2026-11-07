// A route that CLAIMS a sandbox, then WAITS, must re-check the claim before it
// acts on it.
//
// THE BUG THIS KEEPS FIXED (prod 2026-09-02, both of that day's failed_start
// pages and the only two in fourteen days):
//
//   /start claims the row with `deleted_at IS NULL`, enqueues sandbox.unarchive,
//   and waits up to 45 s for it. A DELETE lands inside that window — tombstone
//   written, sandbox.delete queued. The wait returns, and the unconditional
//   `SET state='starting'` overwrites the tombstone and queues a start behind
//   the delete. The host then runs delete-then-start and fails with whichever
//   half it had already torn down:
//
//     read stop-meta: open …/stop-snap/stop-meta.json: no such file or directory
//     resume sbx_…: guest IP 10.42.2.26 is already reserved on this host
//
// WHY A SOURCE LINT AND NOT ONLY THE INTEGRATION TESTS.
//
// The integration suite proves the three routes that exist today are correct.
// It cannot fail for the FOURTH one somebody adds next month, and this defect is
// invisible until it happens: the claim looks correct where it is written, the
// wait looks correct where it is written, and the gap between them is not a
// place anyone looks. It also cannot be found by reading a diff — the wait and
// the write can be four hundred lines apart, as they are in /start.
//
// Nothing fails when a new claim→wait→act path forgets the re-check. So the
// omission has to fail here instead. Same argument, and the same shape, as
// sandboxes.cache-invalidation.test.ts.
//
// Pure source analysis: no DB, no server, runs in CI on every push.

import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const LINES = SRC.split('\n');

/**
 * An INLINE WAIT: this request blocks on a host command finishing. Everything
 * before it describes a world that may no longer exist when it returns.
 */
const WAIT = /\bawait waitForCommand\(/;

/**
 * Handing work to a host is the ACT that must not happen on a stale claim. A
 * command carries the sandbox id to a machine that will touch its files.
 *
 * A command split with prepareHostCommand (hostCommandPolicy.ts) is handed over
 * by its `insert()`, not by the prepare: the prepare only sends the row's reads,
 * so /start can send them beside its claim re-check and insert after it.
 */
const ENQUEUE = /\bawait enqueueHostCommand\(|\bawait writeWithVsockCid\(|\bawait \w+\.insert\(\)/;

/**
 * What a re-check looks like. Either form is accepted because both are used and
 * both are correct:
 *
 *   • a conditional claim  — `WHERE … deleted_at IS NULL` on the UPDATE that
 *     re-takes the row, so the write and the check are one statement (/start,
 *     /resume, and the migrate hand-off);
 *   • an explicit re-read  — `deletedAt` tested on a row loaded AFTER the wait
 *     (/fork, which does not re-claim: it clones FROM the source).
 *
 * A `deleted_at IS NULL` inside a transaction that also enqueues counts too —
 * that is /restore's shape, where there is no gap to race through.
 */
const RECHECK = /deleted_at\s+IS\s+NULL|\.deletedAt\b|deletedAt:/;

/** Route boundaries, so a wait in one handler cannot be paired with an enqueue
 *  in the next one. `.post('/…'` / `.get('/…'` at two spaces of indent. */
function routeStarts(): number[] {
  const out: number[] = [];
  for (let i = 0; i < LINES.length; i++) {
    if (/^\s{2}\.(post|get|put|patch|delete)\(['"]/.test(LINES[i])) out.push(i);
  }
  return out;
}

/** The [start, end) line range of the route containing `line`. */
function routeAround(line: number): { start: number; end: number } {
  const starts = routeStarts();
  let start = 0;
  for (const s of starts) { if (s <= line) start = s; else break; }
  const end = starts.find((s) => s > line) ?? LINES.length;
  return { start, end };
}

/**
 * Every route that waits inline and then hands work to a host.
 *
 * SCOPED PER ROUTE, NOT PER (wait, act) PAIR, and that is a deliberate trade.
 * Pairing each wait with the next enqueue is the more precise question and it
 * cannot be answered by reading lines: /start's unarchive wait and its
 * fetch_snap enqueue sit on `needsUnarchive` and `!needsUnarchive`, so they are
 * mutually exclusive and no re-check between them could ever run. A lint that
 * reports that as a defect is wrong, and a wrong lint gets deleted by the next
 * person who trips over it — which costs more than the precision buys.
 *
 * So the question asked is the one that has no false positives: does a route
 * that waits and then acts re-check the tombstone ANYWHERE between its first
 * wait and its last hand-off? Forgetting entirely — the actual 2026-09-02
 * defect, and the shape a new route will have — still fails. Checking on one
 * branch and forgetting another does not, and the integration suites are what
 * cover that.
 */
function waitThenActRoutes(): Array<{ route: string; firstWait: number; lastAct: number }> {
  const out: Array<{ route: string; firstWait: number; lastAct: number }> = [];
  const starts = routeStarts();
  for (let r = 0; r < starts.length; r++) {
    const start = starts[r];
    const end = starts[r + 1] ?? LINES.length;
    let firstWait = -1;
    let lastAct = -1;
    for (let i = start; i < end; i++) {
      if (firstWait < 0 && WAIT.test(LINES[i])) firstWait = i;
      if (firstWait >= 0 && i > firstWait && ENQUEUE.test(LINES[i])) lastAct = i;
    }
    if (firstWait >= 0 && lastAct > firstWait) {
      out.push({ route: LINES[start].trim(), firstWait: firstWait + 1, lastAct: lastAct + 1 });
    }
  }
  return out;
}

describe('a claim must survive its own wait', () => {
  test('every route that waits then hands work to a host re-checks the tombstone', () => {
    const offenders: string[] = [];
    for (const r of waitThenActRoutes()) {
      const between = LINES.slice(r.firstWait, r.lastAct - 1).join('\n');
      if (!RECHECK.test(between)) {
        offenders.push(
          `${r.route}\n` +
          `      waits at sandboxes.ts:${r.firstWait}, hands work to a host at :${r.lastAct},\n` +
          `      and never re-checks deleted_at in between. A DELETE that lands inside\n` +
          `      that wait will have its tombstone ignored, exactly as on 2026-09-02.\n` +
          `      Fix: re-take the claim with 'AND deleted_at IS NULL' and bail on 0 rows,\n` +
          `      or re-read the row and test .deletedAt before enqueueing.`,
        );
      }
    }
    expect(offenders.join('\n\n') || 'none').toBe('none');
  });

  test('the lint actually has routes to check — a silent zero would prove nothing', () => {
    // A refactor that renamed waitForCommand or enqueueHostCommand would make
    // the test above pass by matching nothing at all — the failure mode of every
    // guard that is never asked what it found. Pin that it is still looking at
    // real code: /start, /resume and /fork all have this shape today.
    const routes = waitThenActRoutes().map((r) => r.route);
    expect(routes.length).toBeGreaterThanOrEqual(3);
    expect(routes.some((r) => r.includes("/:id/start"))).toBe(true);
    expect(routes.some((r) => r.includes("/:id/resume"))).toBe(true);
    expect(routes.some((r) => r.includes("/:id/fork"))).toBe(true);
  });

  test('and it can still SEE the defect it was written for', () => {
    // Feed it the 2026-09-02 code and confirm it fails. Without this, a lint
    // whose regexes have drifted apart from the source reads as a clean bill of
    // health for ever — the failure mode of every guard that is never proven to
    // fail. The lines are the real ones, with the fix removed.
    const broken = [
      "  .post('/:id/start', async (c) => {",
      '    const cmd = await waitForCommand(unCmd, UNARCHIVE_INLINE_WAIT_MS);',
      "    await db.update(sandboxes).set({ state: 'starting' }).where(eq(sandboxes.id, id));",
      '    await enqueueHostCommand({ hostId, sandboxId: id, op: 0 });',
      '  })',
    ];
    // Same analysis, run over the injected source rather than the file.
    const waits = broken.findIndex((l) => WAIT.test(l));
    const acts  = broken.findIndex((l) => ENQUEUE.test(l));
    expect(waits).toBeGreaterThanOrEqual(0);
    expect(acts).toBeGreaterThan(waits);
    expect(RECHECK.test(broken.slice(waits + 1, acts).join('\n'))).toBe(false);
  });
});

describe('the three routes that carried it', () => {
  const routeHas = (name: string, needle: RegExp) => {
    const i = LINES.findIndex((l) => l.includes(`.post('/:id/${name}'`));
    expect(i).toBeGreaterThan(-1);
    const { end } = routeAround(i);
    return needle.test(LINES.slice(i, end).join('\n'));
  };

  test('/start re-claims on the tombstone', () => {
    // /start re-claims on its own claim (state + token), which implies the tombstone check.
    expect(routeHas('start', /\$\{startClaimHeld\(claim\)\} AND deleted_at IS NULL/)).toBe(true);
  });

  test('/resume re-claims on the tombstone', () => {
    // Like /start: on its own claim (state + token), which implies the tombstone check.
    expect(routeHas('resume', /\$\{startClaimHeld\(claim\)\} AND deleted_at IS NULL/)).toBe(true);
  });

  test('/fork re-reads the SOURCE before cloning from it', () => {
    // /fork is the one that does not re-claim — it clones FROM the source, so
    // what it needs to know is that the source's files are still there.
    expect(routeHas('fork', /stillThere\.deletedAt/)).toBe(true);
  });
});
