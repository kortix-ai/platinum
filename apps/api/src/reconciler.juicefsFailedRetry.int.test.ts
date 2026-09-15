// The stranded-operation defect, end to end.
//
// BEFORE THIS CHANGE every assertion about re-drive in this file failed:
// `reconcileJuicefsVolumeOperations` selected `state='dispatched'`,
// `replayUncertainJuicefsOperations` selected `'uncertain'`, and nothing
// anywhere selected `'failed'`. One clean host failure on a `volume.juicefs_delete`
// carrying `max_attempts = 1` put the operation in an absorbing state -- volume
// back to `available` with `deletion_error`, operation `failed attempt=1` -- with
// no retry, no alert, and no operator surface. 13 of 200 concurrent deletes
// (6.5%) landed there on the two-host rig.
//
// The four properties under test are the four this file is named for:
//   1. a transient failure re-drives and converges;
//   2. a deterministic refusal does not loop;
//   3. the bound is enforced;
//   4. the terminal state is surfaced -- released resource, alert, admin row.
// Plus the two that keep it from becoming its own incident: durable
// idempotency must not fork, and the herd must not wake in lockstep.

import { afterAll, beforeAll, expect, mock } from 'bun:test';
import type postgres from 'postgres';

const alerts: Array<{ message: string; level: string; context: Record<string, unknown> | undefined }> = [];
// Mocked before the reconciler is imported so the alert is asserted as a real
// call, not inferred from a state change. Terminal loudness is the point of the
// change; a test that only checked the row would pass with the alert deleted.
mock.module('./observability', () => ({
  captureMessage: (message: string, level: string, context?: Record<string, unknown>) => {
    alerts.push({ message, level, context });
  },
  captureException: () => {},
  observabilityEnabled: () => true,
}));

const {
  reconcileJuicefsVolumeOperations, replayUncertainJuicefsOperations, retireExhaustedJuicefsOperations,
} = await import('./reconciler');
const { JUICEFS_OPERATION_MAX_ATTEMPTS, JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, JUICEFS_RETRY_STUCK_ALERT_KEY } =
  await import('./juicefsOperationRetry');
const { DB_READY, dbTest, intPg } = await import('./test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('./test/factories');

let pg: ReturnType<typeof postgres>;
let orgId: string, hostId: string;
let sequence = 0;
const unique = (kind: string) => `jfretry_${kind}_${process.pid}_${sequence++}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await reset();
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

/** Every case owns the whole org graph: the retirement sweep is fleet-wide by
 * design, so a leftover row from a previous case would be swept by the next
 * one and make its assertions read as passing for the wrong reason. */
async function reset() {
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM juicefs_usage_evidence_watermarks WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM volume_snapshots WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  alerts.length = 0;
}

/** The exact durable shape the campaign measured: a JuiceFS volume mid-delete,
 * one dispatched operation, one terminally failed single-attempt command. */
async function seedFailedDelete(opts: { errorMessage?: string; attempt?: number } = {}) {
  await reset();
  const volumeId = unique('vol'), operationId = unique('op'), commandId = unique('cmd');
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation, deletion_started_at)
    VALUES (${volumeId}, ${orgId}, 1, 'deleting', ${volumeId}, 'shared', 'juicefs', 1, now())`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, error_message, finished_at, attempts, max_attempts)
    VALUES (${commandId}, ${hostId}, NULL, 'volume.juicefs_delete',
      ${pg.json({ operationId, volumeId, organizationId: orgId, volumeGeneration: 1, deleteLeaseId: operationId })},
      'failed', ${opts.errorMessage ?? 'JuiceFS command failed'}, now(), 1, 1)`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, command_id, attempt, expected)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${hostId}, 'delete', ${operationId}, ${'b'.repeat(64)},
      'dispatched', ${commandId}, ${opts.attempt ?? 1}, ${pg.json({ volumeGeneration: 1 })})`;
  return { volumeId, operationId, commandId };
}

/** The same volume mid-delete, but with a command whose outcome NOBODY KNOWS:
 * reaped for its visibility lease, completed `retryable` (the host crossed the
 * side-effect boundary), or a status probe whose host cannot find the receipt.
 * This is the shape that actually reaches the attempt bound in production --
 * a clean `failed` is terminalized in-line long before retirement sees it. */
async function seedUnknownDelete(opts: { status?: string; commandOp?: string; errorMessage?: string | null; priorState?: string } = {}) {
  await reset();
  const volumeId = unique('vol'), operationId = unique('op'), commandId = unique('cmd');
  const commandOp = opts.commandOp ?? 'volume.juicefs_delete';
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation, deletion_started_at)
    VALUES (${volumeId}, ${orgId}, 1, 'deleting', ${volumeId}, 'shared', 'juicefs', 1, now())`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, error_message, finished_at, attempts, max_attempts)
    VALUES (${commandId}, ${hostId}, NULL, ${commandOp},
      ${pg.json({ operationId, volumeId, organizationId: orgId, volumeGeneration: 1, deleteLeaseId: operationId })},
      ${opts.status ?? 'timeout'}, ${opts.errorMessage ?? null}, now(), 1, 1)`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, command_id, attempt, expected)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${hostId}, 'delete', ${operationId}, ${'c'.repeat(64)},
      'uncertain', ${commandId}, ${JUICEFS_OPERATION_MAX_ATTEMPTS},
      ${pg.json(opts.priorState ? { volumeGeneration: 1, priorState: opts.priorState } : { volumeGeneration: 1 })})`;
  await pg`UPDATE juicefs_volume_operations SET updated_at = now() - interval '1 hour' WHERE id = ${operationId}`;
  return { volumeId, operationId, commandId };
}

const op = async (id: string) => (await pg`SELECT state, attempt, command_id, error, manual_required_at, manual_resolution
  FROM juicefs_volume_operations WHERE id = ${id}`)[0];
const vol = async (id: string) => (await pg`SELECT state, deletion_error, deleted_at, deletion_started_at
  FROM volumes WHERE id = ${id}`)[0];

dbTest('a clean host failure is re-driven with its fence held, and converges', async () => {
  const seeded = await seedFailedDelete();
  await reconcileJuicefsVolumeOperations();

  // BEFORE: state 'failed', volume 'available' with deletion_error, for ever.
  const readmitted = await op(seeded.operationId);
  expect(readmitted.state).toBe('uncertain');
  // The fence is HELD, not released and re-armed. Re-arming a released
  // deletion is what could resurrect a delete a tenant had been told was over.
  expect(await vol(seeded.volumeId)).toMatchObject({ state: 'deleting', deletion_error: null, deleted_at: null });

  await pg`UPDATE juicefs_volume_operations SET updated_at = now() - interval '5 minutes' WHERE id = ${seeded.operationId}`;
  await replayUncertainJuicefsOperations();
  const replayed = await op(seeded.operationId);
  expect(replayed.state).toBe('dispatched');
  expect(replayed.attempt).toBe(2);
  expect(replayed.command_id).not.toBe(seeded.commandId);

  // IDEMPOTENCY MUST HOLD. The re-drive is never a second destructive command:
  // it is a status probe carrying the SAME host operationId, which lands on the
  // durable `started` receipt the first attempt left behind.
  const [probe] = await pg`SELECT op, payload FROM host_commands WHERE id = ${replayed.command_id}`;
  expect(probe.op).toBe('volume.juicefs_status');
  expect(probe.payload).toMatchObject({ operationId: seeded.operationId, kind: 'delete' });
  const [deleteCommands] = await pg`SELECT count(*)::int AS n FROM host_commands
    WHERE op = 'volume.juicefs_delete' AND payload->>'operationId' = ${seeded.operationId}`;
  expect(deleteCommands.n).toBe(1);
  // ...and exactly one durable operation row still owns this idempotency key.
  const [forks] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations
    WHERE org_id = ${orgId} AND kind = 'delete' AND idempotency_key = ${seeded.operationId}`;
  expect(forks.n).toBe(1);

  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    operationId: seeded.operationId, kind: 'delete', state: 'succeeded', commandOp: 'volume.juicefs_delete',
    organizationId: orgId, volumeId: seeded.volumeId, volumeGeneration: 1,
    result: { volumeId: seeded.volumeId, volumeGeneration: 1, deleted: true },
  })} WHERE id = ${replayed.command_id}`;
  await reconcileJuicefsVolumeOperations();

  expect((await op(seeded.operationId)).state).toBe('succeeded');
  const converged = await vol(seeded.volumeId);
  expect(converged.state).toBe('deleted');
  expect(converged.deleted_at).not.toBeNull();
});

dbTest('a deterministic host refusal terminalizes immediately and does not loop', async () => {
  const seeded = await seedFailedDelete({ errorMessage: 'invalid JuiceFS command payload' });
  await reconcileJuicefsVolumeOperations();

  const refused = await op(seeded.operationId);
  expect(refused.state).toBe('failed');
  expect(refused.attempt).toBe(1); // never re-dispatched
  // The resource is released exactly as it was before bounded retry existed,
  // so the tenant can re-issue the request themselves.
  expect(await vol(seeded.volumeId)).toMatchObject({ state: 'available', deletion_error: 'juicefs_host_command_failed' });

  // Nothing selects it again, in either direction.
  await replayUncertainJuicefsOperations();
  await retireExhaustedJuicefsOperations();
  expect((await op(seeded.operationId)).attempt).toBe(1);

  // Terminal is still LOUD: silence was the original defect, and a refusal we
  // decline to retry is exactly as invisible as one we never retried.
  const raised = alerts.filter((a) => a.context?.operationId === seeded.operationId);
  expect(raised.length).toBe(1);
  expect(raised[0].level).toBe('error');
  expect(raised[0].context).toMatchObject({ alertKey: JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, reason: 'deterministic_refusal' });
});

dbTest('the bound is enforced: a spent budget is never replayed again', async () => {
  const seeded = await seedFailedDelete();
  await pg`UPDATE juicefs_volume_operations SET state = 'uncertain', attempt = ${JUICEFS_OPERATION_MAX_ATTEMPTS},
    updated_at = now() - interval '1 hour' WHERE id = ${seeded.operationId}`;
  const [before] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId}`;

  await replayUncertainJuicefsOperations();

  const [after] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId}`;
  expect(after.n).toBe(before.n); // no probe enqueued
  expect((await op(seeded.operationId)).attempt).toBe(JUICEFS_OPERATION_MAX_ATTEMPTS);
});

dbTest('the bound is enforced: one attempt below it is still replayed', async () => {
  const seeded = await seedFailedDelete();
  await pg`UPDATE juicefs_volume_operations SET state = 'uncertain', attempt = ${JUICEFS_OPERATION_MAX_ATTEMPTS - 1},
    updated_at = now() - interval '1 hour' WHERE id = ${seeded.operationId}`;
  await replayUncertainJuicefsOperations();
  const replayed = await op(seeded.operationId);
  expect(replayed.state).toBe('dispatched');
  expect(replayed.attempt).toBe(JUICEFS_OPERATION_MAX_ATTEMPTS);
});

dbTest('backoff holds a fresh failure back and releases it once due', async () => {
  const seeded = await seedFailedDelete();
  await reconcileJuicefsVolumeOperations();
  expect((await op(seeded.operationId)).state).toBe('uncertain');

  // Younger than the first 15s interval: not yet due, even with zero jitter.
  await replayUncertainJuicefsOperations();
  expect((await op(seeded.operationId)).state).toBe('uncertain');

  // Older than 15s + the widest possible jitter.
  await pg`UPDATE juicefs_volume_operations SET updated_at = now() - interval '2 minutes' WHERE id = ${seeded.operationId}`;
  await replayUncertainJuicefsOperations();
  expect((await op(seeded.operationId)).state).toBe('dispatched');
});

dbTest('backoff grows with the attempt, so a late retry is not a tight loop', async () => {
  const seeded = await seedFailedDelete();
  // attempt 4 asks for a 120s interval; 60s of age must not be enough.
  await pg`UPDATE juicefs_volume_operations SET state = 'uncertain', attempt = 4,
    updated_at = now() - interval '60 seconds' WHERE id = ${seeded.operationId}`;
  await replayUncertainJuicefsOperations();
  expect((await op(seeded.operationId)).state).toBe('uncertain');

  await pg`UPDATE juicefs_volume_operations SET updated_at = now() - interval '200 seconds' WHERE id = ${seeded.operationId}`;
  await replayUncertainJuicefsOperations();
  expect((await op(seeded.operationId)).state).toBe('dispatched');
});

dbTest('a burst does not wake in lockstep', async () => {
  // 13 operations stranded by one host blip share an updated_at to the
  // millisecond. The replayer's per-operation jitter is what stops them from
  // all firing into the same host queue the instant it recovers.
  const ids = Array.from({ length: 40 }, (_, i) => `jfretry_jitter_${process.pid}_${i}`);
  const offsets = await pg`SELECT (hashtext(x)::bigint & 31)::int AS jitter FROM unnest(${pg.array(ids)}::text[]) AS x`;
  const distinct = new Set(offsets.map((r: any) => r.jitter));
  expect(distinct.size).toBeGreaterThan(8);
  expect(Math.min(...distinct)).toBeGreaterThanOrEqual(0);
  expect(Math.max(...distinct)).toBeLessThanOrEqual(31);
  // Stable, not random per cycle: an operation must not be able to jump the
  // queue or starve by re-rolling its offset on every pass.
  const again = await pg`SELECT (hashtext(x)::bigint & 31)::int AS jitter FROM unnest(${pg.array(ids)}::text[]) AS x`;
  expect(again.map((r: any) => r.jitter)).toEqual(offsets.map((r: any) => r.jitter));
});

dbTest('a dead host does not burn the attempt budget', async () => {
  const seeded = await seedFailedDelete();
  await pg`UPDATE juicefs_volume_operations SET state = 'uncertain', attempt = 1,
    updated_at = now() - interval '1 hour' WHERE id = ${seeded.operationId}`;
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '30 minutes' WHERE id = ${hostId}`;
  try {
    await replayUncertainJuicefsOperations();
    // A host outage must not manufacture stuck operations out of an incident
    // that already has its own alerting.
    expect((await op(seeded.operationId)).attempt).toBe(1);
    await retireExhaustedJuicefsOperations();
    expect((await op(seeded.operationId)).manual_required_at).toBeNull();
  } finally {
    await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`;
  }
});

dbTest('the exhausted terminal is loud, releases the resource, and is admin-visible -- when the host PROVED the delete did not happen', async () => {
  const seeded = await seedFailedDelete();
  await pg`UPDATE juicefs_volume_operations SET state = 'uncertain', attempt = ${JUICEFS_OPERATION_MAX_ATTEMPTS},
    updated_at = now() - interval '1 hour' WHERE id = ${seeded.operationId}`;

  expect(await retireExhaustedJuicefsOperations()).toBe(1);

  const retired = await op(seeded.operationId);
  expect(retired.state).toBe('failed');
  expect(retired.error).toBe('juicefs_host_command_failed');
  // Identical to the pre-change terminal state: the tenant keeps their own
  // escape hatch instead of needing an operator to unstick the volume.
  expect(await vol(seeded.volumeId)).toMatchObject({
    state: 'available', deletion_error: 'juicefs_host_command_failed', deletion_started_at: null,
  });

  const raised = alerts.filter((a) => a.context?.operationId === seeded.operationId);
  expect(raised.length).toBe(1);
  expect(raised[0].level).toBe('error');
  expect(raised[0].context).toMatchObject({
    alertKey: JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, kind: 'delete', budgetSpent: true,
    maxAttempts: JUICEFS_OPERATION_MAX_ATTEMPTS,
  });
  // One alertKey per CLASS, never per operation id: a burst must be N events
  // on one issue, which is the difference between an alert and a muted alert.
  expect(raised[0].context?.alertKey).toBe(JUICEFS_RETRY_EXHAUSTED_ALERT_KEY);

  // Idempotent: a second pass must not re-alert or re-terminalize.
  expect(await retireExhaustedJuicefsOperations()).toBe(0);
  expect(alerts.filter((a) => a.context?.operationId === seeded.operationId).length).toBe(1);
});

dbTest('an operation whose fence moved on becomes an operator fence, not a guessed rollback', async () => {
  const seeded = await seedFailedDelete();
  await pg`UPDATE juicefs_volume_operations SET state = 'uncertain', attempt = ${JUICEFS_OPERATION_MAX_ATTEMPTS},
    updated_at = now() - interval '1 hour' WHERE id = ${seeded.operationId}`;
  // Someone else advanced the volume's generation while the retry was running.
  await pg`UPDATE volumes SET generation = 7 WHERE id = ${seeded.volumeId}`;

  expect(await retireExhaustedJuicefsOperations()).toBe(1);

  const fenced = await op(seeded.operationId);
  // Never invent a rollback for a resource this operation no longer owns.
  expect(fenced.state).toBe('uncertain');
  expect(fenced.manual_required_at).not.toBeNull();
  // An EXISTING taxonomy value on purpose -- widening the CHECK constraint
  // would mean a hand-numbered migration off a base four fix branches share.
  // "the retry loop gave up" is carried by the error constant and the alert.
  expect(fenced.manual_resolution).toBe('namespace_mutation');
  expect(fenced.error).toBe('JuiceFS operation exhausted its bounded retries and requires manual recovery');
  expect((await vol(seeded.volumeId)).state).toBe('deleting');
  const raised = alerts.filter((a) => a.context?.operationId === seeded.operationId);
  expect(raised.length).toBe(1);
  expect(raised[0].context).toMatchObject({ alertKey: JUICEFS_RETRY_STUCK_ALERT_KEY });

  // It is now countable on the surface an operator already reads.
  const [counts] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations
    WHERE state = 'uncertain' AND manual_required_at IS NOT NULL
      AND error = 'JuiceFS operation exhausted its bounded retries and requires manual recovery'
      AND id = ${seeded.operationId}`;
  expect(counts.n).toBe(1);

  // A durable operator fence is never re-driven behind the operator's back.
  await replayUncertainJuicefsOperations();
  expect((await op(seeded.operationId)).attempt).toBe(JUICEFS_OPERATION_MAX_ATTEMPTS);
});

dbTest('an operation whose volume moved on is terminalized by its own fence, not retried', async () => {
  const seeded = await seedFailedDelete();
  // The retry precondition is the same predicate the delete completion branch
  // asserts. If it no longer holds, fall through to the per-kind branch, which
  // fails loudly into a manual fence rather than quietly re-driving.
  await pg`UPDATE volumes SET generation = 9 WHERE id = ${seeded.volumeId}`;
  await reconcileJuicefsVolumeOperations();
  const fenced = await op(seeded.operationId);
  expect(fenced.state).toBe('uncertain');
  expect(fenced.manual_required_at).not.toBeNull();
  expect(fenced.manual_resolution).toBe('namespace_mutation');
});

dbTest('a non-retryable kind still fails fast', async () => {
  // An attach/detach failure blocks a caller. Scope is a safety property, so
  // it is asserted, not assumed.
  await reset();
  const volumeId = unique('vol'), operationId = unique('op'), commandId = unique('cmd');
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation)
    VALUES (${volumeId}, ${orgId}, 1, 'available', ${volumeId}, 'shared', 'juicefs', 1)`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, error_message, finished_at, attempts, max_attempts)
    VALUES (${commandId}, ${hostId}, 'volume.juicefs_usage',
      ${pg.json({ operationId, volumeId, organizationId: orgId, volumeGeneration: 1 })},
      'failed', 'JuiceFS command failed', now(), 1, 1)`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, command_id, attempt, expected)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${hostId}, 'usage', ${operationId}, ${'c'.repeat(64)},
      'dispatched', ${commandId}, 1, ${pg.json({ volumeGeneration: 1 })})`;
  await reconcileJuicefsVolumeOperations();
  expect((await op(operationId)).state).toBe('failed');
  // ...and no alert: a self-healing sampler failure is not an incident, and
  // alerting on it is how the alert that matters gets muted.
  expect(alerts.length).toBe(0);
});

// THE DEFECT THIS SECTION EXISTS FOR.
//
// The release above is correct only because that seed is a host saying "I did
// not do it". Retirement applied the same release to every exhausted delete,
// including the ones where nobody knows -- and those are the only ones that
// actually reach the attempt bound, because a clean failure is terminalized
// in-line five attempts earlier. A volume whose namespace may already be
// destroyed went back to `available`: attachable, writable, re-creatable.
dbTest('a lost delete acknowledgement that exhausts its retries stays blocked until an operator resolves it', async () => {
  const seeded = await seedUnknownDelete({ status: 'timeout' });

  expect(await retireExhaustedJuicefsOperations()).toBe(1);

  // The volume is untouched: still mid-delete, still fenced, never re-offered.
  expect(await vol(seeded.volumeId)).toMatchObject({
    state: 'deleting', deleted_at: null, deletion_error: null,
  });
  expect((await vol(seeded.volumeId)).deletion_started_at).not.toBeNull();

  const held = await op(seeded.operationId);
  expect(held.state).toBe('uncertain');
  expect(held.manual_required_at).not.toBeNull();
  expect(held.manual_resolution).toBe('namespace_mutation');
  expect(held.error).toBe('JuiceFS operation exhausted its bounded retries and requires manual recovery');

  // Loud, and loud about WHY: an operator called for an unknown outcome needs
  // to know the volume is unresolved rather than broken.
  const raised = alerts.filter((a) => a.context?.operationId === seeded.operationId);
  expect(raised.length).toBe(1);
  expect(raised[0].level).toBe('error');
  expect(raised[0].context).toMatchObject({ alertKey: JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, outcomeKnown: false });

  // Held, not thrashing: no second alert, and the replayer leaves the durable
  // operator fence alone.
  expect(await retireExhaustedJuicefsOperations()).toBe(0);
  await replayUncertainJuicefsOperations();
  expect((await op(seeded.operationId)).attempt).toBe(JUICEFS_OPERATION_MAX_ATTEMPTS);
  expect(alerts.filter((a) => a.context?.operationId === seeded.operationId).length).toBe(1);
});

// Each of these is a real production shape that classifies as unknown, and
// each one released the volume before this change.
dbTest('every unknown delete verdict holds the volume, whatever shape the unknown arrives in', async () => {
  for (const seed of [
    // The host crossed the side-effect boundary and could not tell us the outcome.
    { status: 'retryable' },
    // The visibility lease expired: the agent may already have deleted it.
    { status: 'failed', errorMessage: '[reconcile: in_progress past visibility_timeout, host-agent crash?]' },
    // A status probe whose host no longer has the receipt.
    { commandOp: 'volume.juicefs_status', status: 'failed', errorMessage: 'JuiceFS operation status is unavailable' },
    // A status probe that was never answered at all.
    { commandOp: 'volume.juicefs_status', status: 'in_progress' },
  ]) {
    const seeded = await seedUnknownDelete(seed);
    expect(await retireExhaustedJuicefsOperations()).toBe(1);
    expect((await vol(seeded.volumeId)).state, `${JSON.stringify(seed)} released the volume`).toBe('deleting');
    expect((await op(seeded.operationId)).manual_required_at).not.toBeNull();
  }
});

// The discriminator must cut both ways, or the fix is just "never release".
dbTest('a proven failure receipt at the bound still releases the volume to its prior state', async () => {
  const seeded = await seedUnknownDelete({ status: 'failed', errorMessage: 'JuiceFS command failed' });

  expect(await retireExhaustedJuicefsOperations()).toBe(1);

  expect(await vol(seeded.volumeId)).toMatchObject({
    state: 'available', deletion_error: 'juicefs_host_command_failed', deletion_started_at: null,
  });
  expect((await op(seeded.operationId)).state).toBe('failed');
});

// A volume whose create failed must go back to `failed`, not be promoted to
// `available` by its own delete giving up.
dbTest('a proven failure restores the volume to the state it actually came from', async () => {
  const seeded = await seedUnknownDelete({ status: 'failed', errorMessage: 'JuiceFS command failed', priorState: 'failed' });

  expect(await retireExhaustedJuicefsOperations()).toBe(1);
  expect((await vol(seeded.volumeId)).state).toBe('failed');
});

// An operation with no command at all cannot prove anything, so it must hold.
dbTest('a delete whose command row is gone is unknown, not proven', async () => {
  const seeded = await seedUnknownDelete({ status: 'failed', errorMessage: 'JuiceFS command failed' });
  await pg`UPDATE juicefs_volume_operations SET command_id = NULL WHERE id = ${seeded.operationId}`;

  expect(await retireExhaustedJuicefsOperations()).toBe(1);
  expect((await vol(seeded.volumeId)).state).toBe('deleting');
  expect((await op(seeded.operationId)).manual_required_at).not.toBeNull();
});
