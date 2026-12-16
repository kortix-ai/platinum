// The stop claim and its host command must commit atomically.  This also races
// concurrent callers to prove that the one winning state transition produces
// exactly one command.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { K, __setConfigValueForTest } from '../config';
import { ulid } from 'ulid';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let otherOrgId = '';
let hostId = '';
let templateId = '';
let sandboxId = '';
const sandboxIds: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  orgId = await makeOrg(pg);
  otherOrgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(sandboxId);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sandboxIds) await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  for (const id of sandboxIds) await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await cleanupOrg(pg, otherOrgId);
  await pg.end();
});

dbTest('concurrent stop admissions commit one stopping row with one command', async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, () => claimAndEnqueueSandboxStop(db, { sandboxId, hostId })),
  );
  expect(results.filter(Boolean)).toHaveLength(1);

  const [sandbox] = await pg!`SELECT state FROM sandboxes WHERE id=${sandboxId}`;
  const commands = await pg!`
    SELECT id, status FROM host_commands
     WHERE sandbox_id=${sandboxId} AND op='sandbox.stop'`;
  expect(sandbox.state).toBe('stopping');
  expect(commands).toHaveLength(1);
  expect(commands[0].status).toBe('pending');
  expect(commands[0].id).toBe(results.find(Boolean));
});

dbTest('the exact 134ms incident window cannot expose stopping without its command', async () => {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(id);
  await makeHostCommand(pg!, { hostId, sandboxId: id }, {
    op: 'sandbox.stop', status: 'done', finishedAt: new Date(Date.now() - 1_000),
  });

  // Hold the command INSERT after the state UPDATE has executed. This creates
  // the widest possible version of production's 134ms claim/enqueue gap. The
  // trigger is target-scoped so unrelated lifecycle tests remain unaffected.
  const lockKey = 751134;
  const blocker = intPg(1);
  await pg!`CREATE TABLE test_stop_admission_block_targets (sandbox_id text PRIMARY KEY)`;
  await pg!`INSERT INTO test_stop_admission_block_targets VALUES (${id})`;
  await pg!.unsafe(`
    CREATE FUNCTION test_block_stop_command_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.op = 'sandbox.stop' AND EXISTS (
        SELECT 1 FROM test_stop_admission_block_targets WHERE sandbox_id = NEW.sandbox_id
      ) THEN
        PERFORM pg_advisory_xact_lock(751134);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_block_stop_command_insert
      BEFORE INSERT ON host_commands FOR EACH ROW
      EXECUTE FUNCTION test_block_stop_command_insert();
  `);
  let admitted: Promise<string | null> | undefined;
  let lockHeld = false;
  try {
    await blocker`SELECT pg_advisory_lock(${lockKey})`;
    lockHeld = true;
    admitted = claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId });
    let insertIsBlocked = false;
    for (let attempt = 0; attempt < 100 && !insertIsBlocked; attempt++) {
      const [waiting] = await pg!`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks
           WHERE locktype = 'advisory' AND classid = 0 AND objid = ${lockKey} AND NOT granted
        ) AS yes`;
      insertIsBlocked = waiting.yes;
      if (!insertIsBlocked) await Bun.sleep(5);
    }
    expect(insertIsBlocked).toBe(true);

    await Bun.sleep(134);
    const [during] = await pg!`SELECT state FROM sandboxes WHERE id = ${id}`;
    const [duringCommands] = await pg!`
      SELECT count(*)::int AS n FROM host_commands
       WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`;
    // The reconciler's statement snapshot sees the old coherent world, never
    // `stopping` plus the previous terminal command that caused the duplicate.
    expect(during.state).toBe('running');
    expect(duringCommands.n).toBe(1);
    await blocker`SELECT pg_advisory_unlock(${lockKey})`;
    lockHeld = false;

    const commandId = await admitted;
    expect(commandId).not.toBeNull();
    await Bun.sleep(134);
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId })).toBeNull();
    const [after] = await pg!`SELECT state FROM sandboxes WHERE id = ${id}`;
    const [afterCommands] = await pg!`
      SELECT count(*)::int AS n FROM host_commands
       WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`;
    expect(after.state).toBe('stopping');
    expect(afterCommands.n).toBe(2); // one historical terminal + exactly one new stop
  } finally {
    if (lockHeld) await blocker`SELECT pg_advisory_unlock(${lockKey})`.catch(() => {});
    if (admitted) await admitted.catch(() => {});
    await blocker.end();
    await pg!.unsafe('DROP TRIGGER IF EXISTS test_block_stop_command_insert ON host_commands');
    await pg!.unsafe('DROP FUNCTION IF EXISTS test_block_stop_command_insert()');
    await pg!.unsafe('DROP TABLE IF EXISTS test_stop_admission_block_targets');
  }
});

dbTest("the stop command carries the sandbox's runtime — a host whose memory of a cell is gone still stops it disk-only", async () => {
  const cell = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running', runtime: 'cell' } as any);
  const id = await claimAndEnqueueSandboxStop(db, { sandboxId: cell, hostId });
  expect(id).toBeTruthy();
  const [cmd] = await pg!`SELECT payload FROM host_commands WHERE id = ${id}`;
  const payload = typeof cmd.payload === 'string' ? JSON.parse(cmd.payload) : cmd.payload;
  expect(payload).toMatchObject({ sandboxId: cell, runtime: 'cell' });
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${cell}`;   // this test's own rows, before the shared afterAll
  await pg!`DELETE FROM sandboxes WHERE id = ${cell}`;
});

/** A running sandbox; `browser` tags it as the browsers service does (metadata browser_id). */
async function runningBox(browser: boolean, org = orgId): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: org, templateId, hostId }, { state: 'running' });
  sandboxIds.push(id);
  if (browser) await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ browser_id: `brw_${ulid()}` })} WHERE id = ${id}`;
  return id;
}

const stopPayloads = async (ids: string[]): Promise<Record<string, any>> => {
  const rows = await pg!`SELECT sandbox_id, payload FROM host_commands WHERE op='sandbox.stop' AND sandbox_id IN ${pg!(ids)}`;
  return Object.fromEntries(rows.map((r) => [r.sandbox_id, typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload]));
};

dbTest('a browser keeps its memory only when asked or when the flag says so, and never with discard or a hung guest', async () => {
  const keep = await runningBox(true);
  const both = await runningBox(true);
  const hung = await runningBox(true);
  const plain = await runningBox(true);
  const notBrowser = await runningBox(false);
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: keep, hostId, hints: { keepForkMemory: true } })).toBeTruthy();
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: both, hostId, hints: { keepForkMemory: true, discardMemory: true } })).toBeTruthy();
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: hung, hostId, hints: { keepForkMemory: true, guestHung: true } })).toBeTruthy();
  // flags.fork_stop_keeps_memory is off by default: a plain stop asks nothing.
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: plain, hostId })).toBeTruthy();
  // Asked, but not a browser: other warm forks (Kortix pool forks) keep disk-only stops unless
  // their org has stopKeepsForkMemory (off here), which the caller's word does not replace.
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: notBrowser, hostId, hints: { keepForkMemory: true } })).toBeTruthy();
  const byId = await stopPayloads([keep, both, hung, plain, notBrowser]);
  expect(byId[keep]).toMatchObject({ sandboxId: keep, keepForkMemory: true });
  expect(byId[both]).toMatchObject({ discardMemory: true });
  expect(byId[both]).not.toHaveProperty('keepForkMemory');
  expect(byId[hung]).not.toHaveProperty('keepForkMemory');
  expect(byId[plain]).not.toHaveProperty('keepForkMemory');
  expect(byId[notBrowser]).toMatchObject({ sandboxId: notBrowser });
  expect(byId[notBrowser]).not.toHaveProperty('keepForkMemory');
});

dbTest('with flags.fork_stop_keeps_memory on, a browser\'s stop carries keepForkMemory and a plain sandbox\'s does not', async () => {
  __setConfigValueForTest(K.FORK_STOP_KEEPS_MEMORY, true);
  try {
    const browser = await runningBox(true);
    const plain = await runningBox(false);
    const discard = await runningBox(true);
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: browser, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: plain, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: discard, hostId, hints: { discardMemory: true } })).toBeTruthy();
    const byId = await stopPayloads([browser, plain, discard]);
    expect(byId[browser]).toMatchObject({ sandboxId: browser, keepForkMemory: true });
    expect(byId[plain]).toMatchObject({ sandboxId: plain });
    expect(byId[plain]).not.toHaveProperty('keepForkMemory');
    expect(byId[discard]).toMatchObject({ discardMemory: true });
    expect(byId[discard]).not.toHaveProperty('keepForkMemory');
  } finally {
    __setConfigValueForTest(K.FORK_STOP_KEEPS_MEMORY, undefined);
  }
});

dbTest('with stopKeepsForkMemory for its org, any sandbox\'s stop carries keepForkMemory, never with discard, a hung guest or keepForkMemory false; browsers and other orgs are as they were', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { stopKeepsForkMemory: true } });
  try {
    const plain = await runningBox(false);
    const discard = await runningBox(false);
    const hung = await runningBox(false);
    const withheld = await runningBox(false);
    // flags.fork_stop_keeps_memory is off: the org setting does not reach a browser.
    const browser = await runningBox(true);
    const otherOrg = await runningBox(false, otherOrgId);
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: plain, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: discard, hostId, hints: { discardMemory: true } })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: hung, hostId, hints: { guestHung: true } })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: withheld, hostId, hints: { keepForkMemory: false } })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: browser, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: otherOrg, hostId })).toBeTruthy();
    const byId = await stopPayloads([plain, discard, hung, withheld, browser, otherOrg]);
    expect(byId[plain]).toMatchObject({ sandboxId: plain, keepForkMemory: true });
    expect(byId[discard]).toMatchObject({ discardMemory: true });
    expect(byId[hung]).toMatchObject({ guestHung: true });
    for (const id of [discard, hung, withheld, browser, otherOrg]) {
      expect(byId[id]).toMatchObject({ sandboxId: id });
      expect(byId[id]).not.toHaveProperty('keepForkMemory');
    }
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  }
});

dbTest('flags.sandbox_fork_stop_keeps_memory turns it on for every org but one whose override is false; a browser still follows flags.fork_stop_keeps_memory', async () => {
  __setConfigValueForTest(K.SANDBOX_FORK_STOP_KEEPS_MEMORY, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { stopKeepsForkMemory: false } });
  try {
    const optedOut = await runningBox(false);
    const plain = await runningBox(false, otherOrgId);
    const browser = await runningBox(true, otherOrgId);
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: optedOut, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: plain, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: browser, hostId })).toBeTruthy();
    const byId = await stopPayloads([optedOut, plain, browser]);
    expect(byId[plain]).toMatchObject({ sandboxId: plain, keepForkMemory: true });
    expect(byId[optedOut]).not.toHaveProperty('keepForkMemory');
    expect(byId[browser]).not.toHaveProperty('keepForkMemory');

    // Both on: the browser keeps it (as before), and the org that opted out still does not.
    __setConfigValueForTest(K.FORK_STOP_KEEPS_MEMORY, true);
    const browser2 = await runningBox(true, otherOrgId);
    const optedOut2 = await runningBox(false);
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: browser2, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: optedOut2, hostId })).toBeTruthy();
    const byId2 = await stopPayloads([browser2, optedOut2]);
    expect(byId2[browser2]).toMatchObject({ sandboxId: browser2, keepForkMemory: true });
    expect(byId2[optedOut2]).not.toHaveProperty('keepForkMemory');

    // Overrides both ways under the flag (the statement's granted-or-not-opted-out branch).
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { stopKeepsForkMemory: true }, [otherOrgId]: { stopKeepsForkMemory: false } });
    const granted = await runningBox(false);
    const optedOut3 = await runningBox(false, otherOrgId);
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: granted, hostId })).toBeTruthy();
    expect(await claimAndEnqueueSandboxStop(db, { sandboxId: optedOut3, hostId })).toBeTruthy();
    const byId3 = await stopPayloads([granted, optedOut3]);
    expect(byId3[granted]).toMatchObject({ sandboxId: granted, keepForkMemory: true });
    expect(byId3[optedOut3]).toMatchObject({ sandboxId: optedOut3 });
    expect(byId3[optedOut3]).not.toHaveProperty('keepForkMemory');
  } finally {
    __setConfigValueForTest(K.SANDBOX_FORK_STOP_KEEPS_MEMORY, undefined);
    __setConfigValueForTest(K.FORK_STOP_KEEPS_MEMORY, undefined);
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  }
});

dbTest('a stop asked to discard memory tells the host so; a plain stop does not', async () => {
  const plain = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const discard = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(plain, discard);

  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: plain, hostId })).toBeTruthy();
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: discard, hostId, hints: { discardMemory: true } })).toBeTruthy();

  const payloads = await pg!`
    SELECT sandbox_id, payload FROM host_commands
     WHERE op='sandbox.stop' AND sandbox_id IN ${pg!([plain, discard])}`;
  const byId = Object.fromEntries(payloads.map((r) => [r.sandbox_id, r.payload]));
  expect(byId[discard]).toMatchObject({ sandboxId: discard, discardMemory: true });
  expect(byId[plain]).toMatchObject({ sandboxId: plain });
  expect(byId[plain]).not.toHaveProperty('discardMemory');
});

// Burst RAM (sandboxes.burst_ram_mb): the host writes and prefaults the guest's whole memory, so the stop's deadline
// is sized from the guest's RAM, never the smaller ram_mb it was billed at.
dbTest("a burst RAM sandbox's stop deadline is sized from its guest RAM", async () => {
  const plain = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const burst = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(plain, burst);
  await pg!`UPDATE sandboxes SET ram_mb = 1024, burst_ram_mb = NULL WHERE id = ${plain}`;
  await pg!`UPDATE sandboxes SET ram_mb = 1024, burst_ram_mb = 16384 WHERE id = ${burst}`;
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: plain, hostId })).toBeTruthy();
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: burst, hostId })).toBeTruthy();
  const rows = await pg!`SELECT sandbox_id, visibility_timeout_s FROM host_commands
                          WHERE op='sandbox.stop' AND sandbox_id IN ${pg!([plain, burst])}`;
  const s = Object.fromEntries(rows.map((r) => [r.sandbox_id, Number(r.visibility_timeout_s)]));
  const { stopVisibilityTimeoutS } = await import('../hostCommandPolicy');
  expect([s[plain], s[burst]]).toEqual([stopVisibilityTimeoutS(1024), stopVisibilityTimeoutS(16384)]);
  expect(s[burst]).toBeGreaterThan(s[plain]);
});

dbTest("a browser sandbox's stop leaves its CDP exposure as it is: a URL a client holds keeps working", async () => {
  const make = async (metadata: Record<string, unknown>) => {
    const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
    sandboxIds.push(id);
    await pg!`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb, metadata = ${pg!.json(metadata as any)} WHERE id = ${id}`;
    return id;
  };
  const row = async (id: string) => (await pg!`SELECT exposed_ports, metadata FROM sandboxes WHERE id = ${id}`)[0];
  const exposure = { exposures: { 3000: { public: false, has_token: true, generation: 2 } }, revoked_generations: { 3000: 2 } };
  const browser = await make({ browser_id: 'brw_stop', ...exposure });
  const plain = await make({ ...exposure, owner: 'someone' });
  const before = { browser: await row(browser), plain: await row(plain) };
  for (const id of [browser, plain]) expect(await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId })).toBeTruthy();
  expect(await row(browser)).toEqual(before.browser);
  expect(await row(plain)).toEqual(before.plain);
});
