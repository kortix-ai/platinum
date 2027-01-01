// Long-poll command delivery, end to end against real Postgres.
//
// WHAT THIS REPLACES. Host agents busy-poll for work every 25 ms and every poll is a
// WRITE transaction (SELECT ... FOR UPDATE SKIP LOCKED feeding UPDATE ... RETURNING).
// Measured on prod 2026-08-02: that one endpoint is 55.6% of all database table-scan
// load and ~50 of 57 tx/s. Worse, the loop is self-clocked — sleep(25 ms) + round trip —
// so its cost scales with database RTT rather than with how much work exists. A US
// control plane on the EU database would pin most of a pooled connection per host just
// asking "anything yet?", and three US hosts would exhaust the 25-backend budget before
// serving one customer request.
//
// THE CONTRACT UNDER TEST — and it is deliberately weak on the wakeup:
//
//     a missed wakeup costs one wait window of LATENCY, never a lost COMMAND.
//
// Correctness stays entirely in the claim query and the wait timeout. The in-process bus
// is only the fast path, so the tests below prove the slow path works with the bus
// bypassed entirely — that is the case that actually ships during a blue-green swap,
// when the other colour enqueues and our waiter never hears about it.

import { expect, beforeAll, afterAll, afterEach, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { armWork, wakeHost, waitForWork, resetWaiters, waitingHostCount } from './commandWake';
import { claimHostCommands } from './hostCommandClaim';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '', sbxId = '';
const cmdIds: string[] = [];
const pendingWaits = new Map<AbortController, Promise<unknown>>();

/** The production claim. Long-polling changed WHEN it runs, never what it returns. */
const claim = (host: string, max = 4) => claimHostCommands(host, max);

/** Insert a command WITHOUT touching the wakeup bus — i.e. as another CP colour would. */
async function enqueueSilently(host: string, op = 'sandbox.stop'): Promise<string> {
  const id = 'cmd_test_' + Math.abs(Date.now() ^ (cmdIds.length * 7919)).toString(36) + cmdIds.length;
  cmdIds.push(id);
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
            VALUES (${id}, ${host}, ${sbxId}, ${op}, ${pg!.json({ sandboxId: sbxId })}, 'pending', now())`;
  return id;
}

/** Keep cancellation AND completion owned until teardown has joined the work. */
function ownWait<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const completion = run(controller.signal);
  pendingWaits.set(controller, completion);
  const finished = () => {
    pendingWaits.delete(controller);
    signal?.removeEventListener('abort', abort);
  };
  void completion.then(finished, finished);
  return completion;
}

/** The route arms BEFORE claiming; waiting proves the first claim was empty. */
function startPoll(host: string, waitMs: number, signal?: AbortSignal) {
  const armed = armWork(host);
  let markWaiting!: (waiting: boolean) => void;
  const waiting = new Promise<boolean>((resolve) => { markWaiting = resolve; });
  const polling = ownWait(async (ownedSignal) => {
    try {
      const first = await claim(host);
      if (first.length) return first;
      const wake = armed.wait(waitMs, ownedSignal);
      markWaiting(true);
      await wake;
      if (ownedSignal.aborted) return [];
      return await claim(host);
    } finally {
      markWaiting(false);
      armed.cancel();
    }
  }, signal);
  return { polling, waiting };
}

async function finishTestWork(): Promise<void> {
  const work = [...pendingWaits];
  for (const [controller] of work) controller.abort();
  await Promise.allSettled(work.map(([, completion]) => completion));
  // Claimed commands deliberately remain unacked WITHIN a test. They must not
  // become a later test's 3-second redeliveries and fill its four-row claim.
  if (pg && hostId) await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  expect(waitingHostCount()).toBe(0);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  sbxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
});
afterEach(async () => {
  if (DB_READY) await finishTestWork();
});
afterAll(async () => {
  if (!pg) return;
  await finishTestWork();
  resetWaiters();
  if (sbxId) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbxId}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sbxId}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) {
    await cleanupOrg(pg, orgId);
    // Hard deletes retain history after the fixture organization is gone.
    await pg`DELETE FROM sandbox_deletions WHERE org_id = ${orgId}`;
  }
  await pg.end();
});

describe('the fast path: enqueue wakes a waiting host', () => {
  dbTest('a command enqueued during the wait is delivered promptly, not at timeout', async () => {
    const { polling, waiting } = startPoll(hostId, 20_000);
    expect(await waiting).toBe(true);
    const t0 = performance.now();
    const id = await enqueueSilently(hostId);
    wakeHost(hostId);                          // what enqueueHostCommand does after INSERT

    const rows = await polling;
    const elapsed = performance.now() - t0;
    expect(rows.map((r: any) => r.id)).toContain(id);
    expect(elapsed).toBeLessThan(1_000);       // woken, not waited out
  });

  dbTest('work already queued returns immediately — no wait at all', async () => {
    const id = await enqueueSilently(hostId);
    const t0 = performance.now();
    const rows = await startPoll(hostId, 20_000).polling;
    expect(rows.map((r: any) => r.id)).toContain(id);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('failure modes — the ones that actually ship', () => {
  dbTest('MISSED WAKEUP: the command is still delivered, one wait window late', async () => {
    // THE BLUE-GREEN CASE. The other CP colour ran the INSERT, so our in-process bus
    // never fires. This is the single most important test in the file: it proves the
    // wakeup is an optimisation and the timeout is the correctness backstop.
    const { polling, waiting } = startPoll(hostId, 400); // short window standing in for 25 s
    expect(await waiting).toBe(true);
    const id = await enqueueSilently(hostId);    // deliberately NO wakeHost()

    const rows = await polling;
    expect(rows.map((r: any) => r.id)).toContain(id);
  });

  dbTest('CLIENT DISCONNECT mid-wait loses nothing — the row stays claimable', async () => {
    const ac = new AbortController();
    const { polling, waiting } = startPoll(hostId, 20_000, ac.signal);
    expect(await waiting).toBe(true);
    const id = await enqueueSilently(hostId);
    ac.abort();                                   // agent died / proxy dropped the request

    expect(await polling).toEqual([]);            // returns empty, claims nothing

    // THE POINT: the row must still be PENDING, immediately claimable by the agent's
    // next poll. Without the abort guard the dead request claimed it, marked it
    // in_progress, and nobody could touch it until the 3 s redelivery window — turning
    // every dropped connection into a 3 s delivery penalty.
    const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${id}`;
    expect(row.status).toBe('pending');
    expect((await claim(hostId)).map((r: any) => r.id)).toContain(id);
  });

  dbTest('a spurious wakeup with no work returns empty rather than spinning', async () => {
    const { polling, waiting } = startPoll(hostId, 20_000);
    expect(await waiting).toBe(true);
    wakeHost(hostId);                             // woken, but nothing was enqueued
    expect(await polling).toEqual([]);
  });

  dbTest('a wake before the first empty claim completes is remembered', async () => {
    const { polling, waiting } = startPoll(hostId, 20_000);
    wakeHost(hostId); // synchronous: the first database claim has not completed
    expect(await waiting).toBe(true);
    expect(await polling).toEqual([]);
  });

  dbTest('ENQUEUE-BEFORE-COMMIT: waking early is harmless', async () => {
    // Model an actual uncommitted INSERT, not two sleeps around an autocommit.
    const { polling, waiting } = startPoll(hostId, 600);
    expect(await waiting).toBe(true);
    const id = `cmd_early_${hostId}`;
    cmdIds.push(id);
    await ownWait(() => pg!.begin(async (tx) => {
      await tx`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
               VALUES (${id}, ${hostId}, ${sbxId}, 'sandbox.stop',
                       ${tx.json({ sandboxId: sbxId })}, 'pending', now())`;
      wakeHost(hostId);
      // The early wake must complete without seeing the uncommitted command.
      expect(await polling).toEqual([]);
    }));
    // The agent's next poll sees exactly the now-committed command.
    const rows = await startPoll(hostId, 600).polling;
    expect(rows.map(row => row.id)).toEqual([id]);
  });
});

describe('the claim itself is unchanged', () => {
  dbTest('claiming marks in_progress, and a second poller gets nothing', async () => {
    const id = await enqueueSilently(hostId);
    const mine = await claim(hostId);
    expect(mine.map((r: any) => r.id)).toContain(id);
    expect(mine.find((r: any) => r.id === id).status).toBe('in_progress');
    expect((await claim(hostId)).map((r: any) => r.id)).not.toContain(id);
  });

  dbTest('an unacked command is redelivered after 3 s, as before', async () => {
    const id = await enqueueSilently(hostId);
    await claim(hostId);
    await pg!`UPDATE host_commands SET picked_at = now() - interval '5 seconds' WHERE id = ${id}`;
    expect((await claim(hostId)).map((r: any) => r.id)).toContain(id);
  });

  dbTest('a finished command is never redelivered', async () => {
    const id = await enqueueSilently(hostId);
    await pg!`UPDATE host_commands SET status='done', finished_at=now() WHERE id = ${id}`;
    expect((await claim(hostId)).map((r: any) => r.id)).not.toContain(id);
  });

  dbTest('one host never receives another host\'s commands', async () => {
    const other = await makeHost(pg!, { state: 'ready' });
    try {
      const id = await enqueueSilently(hostId);
      expect((await claim(other)).map(row => row.id)).not.toContain(id);
    } finally {
      await pg!`DELETE FROM hosts WHERE id = ${other}`;
    }
  });
});

describe('sandbox.delete is a causal fence', () => {
  dbTest('one poll delivers a pending backup before its delete, then delete becomes claimable', async () => {
    const fence = `sbx_delete_fence_${Date.now()}`;
    const backup = `cmd_fence_backup_${Date.now()}`;
    const del = `cmd_fence_delete_${Date.now()}`;
    cmdIds.push(backup, del);
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${backup}, ${hostId}, ${fence}, 'sandbox.backup', ${pg!.json({ sandboxId: fence })},
                      'pending', now() - interval '2 seconds')`;
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${del}, ${hostId}, ${fence}, 'sandbox.delete', ${pg!.json({ sandboxId: fence })},
                      'pending', now())`;

    const first = await claim(hostId);
    expect(first.map((r: any) => r.id)).toContain(backup);
    expect(first.map((r: any) => r.id)).not.toContain(del);
    await pg!`UPDATE host_commands SET status='done', finished_at=now() WHERE id=${backup}`;
    expect((await claim(hostId)).map((r: any) => r.id)).toContain(del);
  });

  dbTest('only the oldest pending delete for a sandbox is claimed', async () => {
    const fence = `sbx_delete_order_${Date.now()}`;
    const first = `cmd_fence_first_${Date.now()}`;
    const second = `cmd_fence_second_${Date.now()}`;
    cmdIds.push(first, second);
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${first}, ${hostId}, ${fence}, 'sandbox.delete', ${pg!.json({ sandboxId: fence })},
                      'pending', now() - interval '2 seconds')`;
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${second}, ${hostId}, ${fence}, 'sandbox.delete', ${pg!.json({ sandboxId: fence })},
                      'pending', now())`;

    const rows = await claim(hostId);
    expect(rows.map((r: any) => r.id)).toContain(first);
    expect(rows.map((r: any) => r.id)).not.toContain(second);
  });

  dbTest('tied commands respect the sandbox fence without blocking global work or crossing hosts', async () => {
    let subject = '', other = '', sandbox = '';
    try {
      subject = await makeHost(pg!, { state: 'ready' });
      other = await makeHost(pg!, { state: 'ready' });
      sandbox = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: subject }, { state: 'stopped' });
      const prefix = `cmd_tied_fence_${subject}`;
      const backup = `${prefix}_a_backup`, del = `${prefix}_b_delete`, stop = `${prefix}_c_stop`;
      const global = `${prefix}_gc`, foreign = `${prefix}_foreign`;
      const payload = pg!.json({ sandboxId: sandbox });
      // now() is identical throughout this INSERT: id breaks the sandbox ties.
      // The foreign delete models work left on a sandbox's previous host.
      await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
                VALUES (${backup}, ${subject}, ${sandbox}, 'sandbox.backup', ${payload}, 'pending', now()),
                       (${del}, ${subject}, ${sandbox}, 'sandbox.delete', ${payload}, 'pending', now()),
                       (${stop}, ${subject}, ${sandbox}, 'sandbox.stop', ${payload}, 'pending', now()),
                       (${global}, ${subject}, NULL, 'cas.gc', '{}', 'pending', now()),
                       (${foreign}, ${other}, ${sandbox}, 'sandbox.delete', ${payload}, 'pending',
                        now() - interval '1 second')`;

      const first = await claim(subject, 8);
      const firstIds = first.map(row => row.id).sort();
      expect(firstIds).toEqual([backup, global].sort());
      // Keep the host-wide command held while the sandbox fence advances.
      await pg!`UPDATE host_commands SET acked_at=now() WHERE id = ANY(${firstIds})`;
      await pg!`UPDATE host_commands SET status='done', finished_at=now() WHERE id=${backup}`;
      expect((await claim(subject, 8)).map(row => row.id)).toEqual([del]);
      await pg!`UPDATE host_commands SET status='done', finished_at=now() WHERE id=${del}`;
      expect((await claim(subject, 8)).map(row => row.id)).toEqual([stop]);
      const [foreignRow] = await pg!`SELECT status, finished_at FROM host_commands WHERE id=${foreign}`;
      expect(foreignRow).toEqual({ status: 'pending', finished_at: null });
    } finally {
      if (sandbox) {
        await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${sandbox}`;
        await pg!`DELETE FROM sandboxes WHERE id=${sandbox}`;
      }
      await pg!`DELETE FROM hosts WHERE id IN (${subject}, ${other})`;
    }
  });
});

describe('visibility: a wakeup is only emitted when the row is COMMITTED', () => {
  // THE RULE. enqueueHostCommand signals a waiting host, but a signal is only useful if
  // the reader can SEE the row. Inside a caller's transaction the INSERT is invisible
  // until COMMIT, so a wakeup fired there is CONSUMED before the data exists: the waiter
  // claims nothing, re-arms for a fresh window, and the now-committed command waits that
  // whole window out. That is a LOST wakeup, not a late one — the "random 30s create"
  // failure shape this system has been bitten by before.
  //
  // Hence: wake when there is no transaction (the INSERT autocommits), stay silent when
  // there is one, and let that caller signal after it commits. Exactly one call site in
  // the codebase enqueues inside a transaction (reconciler.ts, wedged-build re-dispatch)
  // and it does exactly that.

  dbTest('NO transaction: the enqueue wakes a waiting host', async () => {
    const { enqueueHostCommand } = await import('./hostCommandPolicy');
    const waiter = ownWait(signal => waitForWork(hostId, 5_000, signal));
    await enqueueHostCommand({ hostId, sandboxId: sbxId, op: 'sandbox.stop', payload: { sandboxId: sbxId } });
    expect(await waiter).toBe(true);                 // woken, and the row is visible
    expect((await claim(hostId)).length).toBeGreaterThan(0);
  });

  dbTest('INSIDE a transaction: NO wakeup is emitted', async () => {
    // The decisive assertion. If this regresses, delivery still works — the wait timeout
    // catches it — but a create can silently stall for a whole wait window, which is
    // exactly the bug class we are avoiding.
    const { enqueueHostCommand } = await import('./hostCommandPolicy');
    const { db } = await import('./db/client');

    const waiter = ownWait(signal => waitForWork(hostId, 700, signal));
    await ownWait(() => db.transaction(async (tx) => {
      await enqueueHostCommand({ hostId, sandboxId: sbxId, op: 'sandbox.stop', payload: { sandboxId: sbxId } }, tx);
    }));
    // No signal was emitted, so the waiter runs out its (short) window rather than being
    // woken mid-transaction into an empty claim.
    expect(await waiter).toBe(false);

    // …and the command is still delivered: the timeout is the correctness backstop.
    expect((await claim(hostId)).length).toBeGreaterThan(0);
  });

  dbTest('a transactional caller CAN wake explicitly after committing', async () => {
    // The pattern reconciler.ts uses: enqueue in the tx, signal once it has committed.
    const { enqueueHostCommand } = await import('./hostCommandPolicy');
    const { db } = await import('./db/client');

    const waiter = ownWait(signal => waitForWork(hostId, 5_000, signal));
    await ownWait(() => db.transaction(async (tx) => {
      await enqueueHostCommand({ hostId, sandboxId: sbxId, op: 'sandbox.stop', payload: { sandboxId: sbxId } }, tx);
    }));
    wakeHost(hostId);                                 // post-commit, as the real caller does
    expect(await waiter).toBe(true);
    expect((await claim(hostId)).length).toBeGreaterThan(0);
  });
});
