// Replays the 2026-09-25 start kills against a real migrated database, through
// the production pass (reconcileStuckTransitions) bounded to one fixture row.
//
// POST /start claims the row ('starting', lifecycle_claimed_at) before it inserts
// the start command. A pass that read the row inside that hand-off saw the stop
// from days earlier as its latest command: the revert kept the fresh claim, then
// the ping asked for a VM that did not exist yet, cmd_settled measured the old
// stop, and the row went failed-start. The host finished the boot seconds later,
// the heartbeat called the row stale, and the host killed the fresh VM. 17 of
// 2,924 prod starts that day, each 1-7 s after its POST /start.
//
// The ping is the one input faked: it answers exactly what production got for a
// VM the host has not been asked for yet.
import { afterAll, afterEach, beforeAll, expect, mock, spyOn } from 'bun:test';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { dbControl } from './db/client';
import { prepareHostCommand } from './hostCommandPolicy';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';

let ping: 'host-unreachable' | 'guest-dead' | 'alive' = 'host-unreachable';
const realInvm = await import('./invmAgent');
mock.module('./invmAgent', () => ({ ...realInvm, pingInvm: async () => ping }));
const { reconcileStuckTransitions } = await import('./reconciler');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const DAY = 24 * 3_600_000;

if (DB_READY) pg = intPg();
beforeAll(async () => {
  if (!pg) return;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { orgId: ORG } as any);
  HOST = await makeHost(pg, { state: 'ready', lastHeartbeat: new Date() });
});
afterEach(() => { ping = 'host-unreachable'; });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

/** A data-bearing box claimed for a start `claimAgoMs` ago, as POST /start leaves it. */
async function claimedStart(claimAgoMs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'starting' });
  await pg!`UPDATE sandboxes
               SET lifecycle_claimed_at = NOW() - (${claimAgoMs} || ' milliseconds')::INTERVAL,
                   started_at = NOW() - INTERVAL '3 days'
             WHERE id = ${id}`;
  return id;
}
async function stateOf(id: string): Promise<string> {
  return (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state;
}

dbTest('a start whose command is not issued yet is left to finish (the incident)', async () => {
  const id = await claimedStart(0);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.stop', status: 'done',
    createdAt: new Date(Date.now() - 3 * DAY), finishedAt: new Date(Date.now() - 3 * DAY),
  });
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('starting');
});

dbTest('a retry out of failed-start, whose latest command is the PREVIOUS start, is left to finish', async () => {
  const id = await claimedStart(0);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.start', status: 'done',
    createdAt: new Date(Date.now() - DAY), finishedAt: new Date(Date.now() - DAY),
  });
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('starting');
});

dbTest('a start that WAS issued and whose guest is dead still fails, as before', async () => {
  const id = await claimedStart(10 * 60_000);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.start', status: 'done',
    createdAt: new Date(Date.now() - 9 * 60_000), finishedAt: new Date(Date.now() - 8 * 60_000),
  });
  ping = 'guest-dead';
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('failed-start');
});

dbTest('an abandoned claim with no start command still reverts to stopped, as before', async () => {
  const id = await claimedStart(91_000);
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, {
    op: 'sandbox.stop', status: 'done',
    createdAt: new Date(Date.now() - 3 * DAY), finishedAt: new Date(Date.now() - 3 * DAY),
  });
  await reconcileStuckTransitions(id);
  expect(await stateOf(id)).toBe('stopped');
});

// A start or a resize claims the row before it queues anything. A box that lay
// still for a week has no commands left either (they are purged), so one whose
// control plane died in between had nothing the pass could join it to.
dbTest('an abandoned claim of a box with no command at all reverts to stopped: no delete, no failed start', async () => {
  const id = await claimedStart(91_000);
  ping = 'guest-dead';
  // It never ran: its snapshot, uploaded after the last stop, must still read as that stop's.
  const [{ at }] = await pg!`UPDATE sandboxes SET stopped_at = now() - interval '8 days' WHERE id = ${id} RETURNING stopped_at AS at` as any;
  await reconcileStuckTransitions(id);
  expect(await facts(id)).toMatchObject({ state: 'stopped', commands: [] });
  expect((await pg!`SELECT stopped_at AS at FROM sandboxes WHERE id = ${id}`)[0]!.at).toEqual(at);
});

dbTest('a box with no command at all is left alone while its claim is fresh, and a fork that waits for its parent always', async () => {
  const fresh = await claimedStart(0), fork = await claimedStart(SETTLED);
  await pg!`UPDATE sandboxes SET state = 'resuming' WHERE id = ${fork}`;
  for (const id of [fresh, fork]) await reconcileStuckTransitions(id);
  expect([await stateOf(fresh), await stateOf(fork)]).toEqual(['starting', 'resuming']);
});

dbTest('a box with no command at all whose start is queued once the pass has read it: it goes on', async () => {
  const id = await claimedStart(91_000);
  await passWith(id, () => makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, { op: 'sandbox.start', status: 'pending', createdAt: new Date() }));
  expect(await facts(id)).toMatchObject({ state: 'starting', commands: ['sandbox.start'] });
});

/** The pass over one sandbox, with `meanwhile` between its read and what it does about it. */
async function passWith(id: string, meanwhile: () => Promise<unknown>): Promise<void> {
  const execute = dbControl.execute.bind(dbControl);
  const read = spyOn(dbControl, 'execute').mockImplementationOnce((async (q: any) => {
    const rows = await execute(q);
    await meanwhile();
    return rows;
  }) as any);
  try { await reconcileStuckTransitions(id); } finally { read.mockRestore(); }
}

// The pass reads all its rows at once, then handles them one after another and
// pings guests on the way. A start that took longer than its claim's grace (a
// copy to another host) can send its command in between. Marked failed-start,
// its host would kill the VM as stale; marked stopped, it would run unseen.
for (const [after, op, status] of [
  ['a stop', 'sandbox.stop', 'done'], ['a failed start', 'sandbox.start', 'failed'], ['a start that worked', 'sandbox.start', 'done'],
] as const) {
  dbTest(`a slow start after ${after} sends its command once the pass has read the row: it goes on`, async () => {
    const id = await claimedStart(91_000);
    const before = new Date(Date.now() - DAY);
    await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, { op, status, createdAt: before, finishedAt: before });
    await pg!`UPDATE hosts SET cpu_allocated = 8 WHERE id = ${HOST}`;
    ping = 'guest-dead';
    await passWith(id, async () => {
      const start = prepareHostCommand({ hostId: HOST, sandboxId: id, op: 'sandbox.start', payload: { sandboxId: id } });
      expect(await start.insertStartIfClaim(sql`state = 'starting'`)).toBe(true);
    });
    expect((await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${id}`)[0]).toEqual({ state: 'starting', error_message: null });
    expect((await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${HOST}`)[0]!.cpu_allocated).toBe(8);
  });
}

// The same for everything else the pass does: whatever the sandbox does next is
// not the start, stop or restore it read.
const SETTLED = 10 * 60_000;
async function stuck(state: 'stopping' | 'starting' | 'resuming', op: string, status: string): Promise<string> {
  const id = await claimedStart(SETTLED + 60_000);
  const at = new Date(Date.now() - SETTLED);
  await pg!`UPDATE sandboxes SET state = ${state}, snap_capture_token = 'capture' WHERE id = ${id}`;
  await pg!`UPDATE hosts SET cpu_allocated = 8, last_heartbeat = now() WHERE id = ${HOST}`;
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, { op, status, createdAt: at, finishedAt: at });
  return id;
}
/** The next thing asked of the sandbox: its state and its command, and a claim unless it is a stop. */
async function next(id: string, state: string, op: string, status = 'pending'): Promise<void> {
  await pg!`UPDATE sandboxes SET state = ${state} ${op === 'sandbox.stop' ? pg!`` : pg!`, lifecycle_claimed_at = now()`} WHERE id = ${id}`;
  await makeHostCommand(pg!, { hostId: HOST, sandboxId: id }, { op, status, createdAt: new Date() });
}
/** What the host's own report of the stop does, late. */
const stopped = (id: string) => pg!.begin(async (tx) => {
  await tx`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id}`;
  await tx`UPDATE hosts SET cpu_allocated = cpu_allocated - 1 WHERE id = ${HOST}`;
});
const facts = async (id: string) => ({
  ...(await pg!`SELECT state, error_message, snap_refs_capture_token AS consumed FROM sandboxes WHERE id = ${id}`)[0],
  cpu: (await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${HOST}`)[0]!.cpu_allocated,
  commands: (await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id} ORDER BY created_at, id`).map((c) => c.op),
});

for (const [what, state, op, status, answers, meanwhile] of [
  ['a start whose guest answers, which ran, stopped and was started again', 'starting', 'sandbox.start', 'done', ['alive'],
    async (id: string) => { await next(id, 'stopping', 'sandbox.stop', 'done'); await next(id, 'starting', 'sandbox.start'); }],
  ['a start whose guest answers, which ran and is being stopped', 'starting', 'sandbox.start', 'done', ['alive', 'guest-dead'],
    (id: string) => next(id, 'stopping', 'sandbox.stop')],
  ['a stop its host finished late, after which the sandbox was started again', 'stopping', 'sandbox.stop', 'failed', ['alive', 'host-unreachable', 'guest-dead'],
    async (id: string) => { await stopped(id); await next(id, 'running', 'sandbox.start', 'done'); }],
  ['a stop its host finished late', 'stopping', 'sandbox.stop', 'failed', ['alive', 'host-unreachable', 'guest-dead'], stopped],
  ['a stop that failed for good, and a second stop', 'stopping', 'sandbox.stop', 'failed', ['alive', 'host-unreachable', 'guest-dead'],
    (id: string) => next(id, 'stopping', 'sandbox.stop')],
  ['a restore that failed, and a second restore', 'resuming', 'sandbox.restore', 'failed', ['guest-dead'],
    (id: string) => next(id, 'resuming', 'sandbox.restore')],
  ['a restore whose guest does not answer, and a second restore', 'resuming', 'sandbox.restore', 'done', ['guest-dead', 'host-unreachable', 'alive'],
    (id: string) => next(id, 'resuming', 'sandbox.restore')],
  ['a claim without a start, which was given back and taken again', 'starting', 'sandbox.stop', 'done', ['guest-dead'],
    (id: string) => pg!`UPDATE sandboxes SET lifecycle_claimed_at = now() WHERE id = ${id}`],
  ['a start that was copied to another host meanwhile', 'starting', 'sandbox.start', 'done', ['guest-dead', 'alive'],
    (id: string) => pg!`UPDATE sandboxes SET host_id = NULL WHERE id = ${id}`],
] as const) {
  for (const answer of answers) {
    dbTest(`${what}: the pass that read the first leaves it alone (${answer})`, async () => {
      const id = await stuck(state, op, status);
      let left: unknown;
      ping = answer;
      await passWith(id, async () => { await meanwhile(id); left = await facts(id); });
      expect(await facts(id)).toEqual(left as any);
    });
  }
}

dbTest('a second stop that commits while the pass waits for the row is left alone too', async () => {
  const id = await stuck('stopping', 'sandbox.stop', 'failed');
  ping = 'guest-dead';
  const held = await pg!.reserve();
  try {
    await held`BEGIN`;
    await held`UPDATE sandboxes SET last_activity_at = now() WHERE id = ${id}`;
    const pass = reconcileStuckTransitions(id);
    for (let waits = false; !waits; await Bun.sleep(5)) {
      waits = (await pg!`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${'%lifecycle_claimed_at%'}`).length > 0;
    }
    await held`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
               VALUES (${`cmd_${id}_2`}, ${HOST}, ${id}, 'sandbox.stop', '{}'::jsonb, 'pending', clock_timestamp())`;
    await held`COMMIT`;
    await pass;
  } finally { held.release(); }
  expect(await facts(id)).toMatchObject({ state: 'stopping', cpu: 8, commands: ['sandbox.stop', 'sandbox.stop'] });
});

dbTest('a stop whose host is gone is not said to be sent again', async () => {
  const id = await stuck('stopping', 'sandbox.stop', 'failed');
  await pg!`UPDATE sandboxes SET host_id = NULL WHERE id = ${id}`;
  ping = 'alive';
  const log = spyOn(console, 'log');
  try {
    await reconcileStuckTransitions(id);
    expect(log.mock.calls.map(String).filter((l) => l.includes(id))).toEqual([]);
  } finally { log.mockRestore(); }
  expect((await facts(id)).commands).toEqual(['sandbox.stop']);
});

dbTest('nothing happened meanwhile: each is converged, and room is given back once, with the state', async () => {
  for (const [state, op, status, answer, then] of [
    ['starting', 'sandbox.start', 'done', 'alive', { state: 'running', consumed: 'ran:capture', cpu: 8 }],
    ['starting', 'sandbox.start', 'failed', 'guest-dead', { state: 'failed-start', cpu: 7, commands: ['sandbox.start'] }],
    ['stopping', 'sandbox.stop', 'failed', 'guest-dead', { state: 'stopped', cpu: 7, commands: ['sandbox.stop'] }],
    ['stopping', 'sandbox.stop', 'failed', 'alive', { state: 'stopping', cpu: 8, commands: ['sandbox.stop', 'sandbox.stop'] }],
    ['stopping', 'sandbox.stop', 'failed', 'host-unreachable', { state: 'stopping', cpu: 8, commands: ['sandbox.stop', 'sandbox.stop'] }],
    ['resuming', 'sandbox.restore', 'failed', 'guest-dead', { state: 'stopped', cpu: 8 }],
    ['resuming', 'sandbox.restore', 'done', 'guest-dead', { state: 'stopped', cpu: 8 }],
  ] as const) {
    const id = await stuck(state, op, status);
    ping = answer;
    await reconcileStuckTransitions(id);
    expect({ op, status, answer, ...await facts(id) }).toMatchObject({ op, status, answer, ...then } as any);
  }
});
