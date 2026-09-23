// One command, many volumes, and the fences that make that safe.
//
// Usage sampling was one host command per volume, and the command queue is PER
// HOST, so a tenant holding a few hundred volumes crowded deletes and attaches
// off its own host's queue. Bounding the rate fixed the crowding by paying for
// it in staleness. Batching breaks that trade -- but it makes
// `juicefs_volume_operations.command_id` 1:N for this one op, and everything
// below is about the consequences of that.
//
// Run: `bun test src/reconciler.juicefsUsageBatch.int.test.ts`
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';

const FINGERPRINT = 'b'.repeat(64), BOOTSTRAP = 'a'.repeat(64);
const priorEnv = {
  PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT,
  PT_JUICEFS_USAGE_BATCH_DISABLED: process.env.PT_JUICEFS_USAGE_BATCH_DISABLED,
};
// BEFORE the modules load. The flag cache is populated on first import and
// refreshed on a timer, so rows written afterwards are invisible to the
// dispatcher for the whole run.
Object.assign(process.env, {
  PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev',
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: BOOTSTRAP,
});
delete process.env.PT_JUICEFS_USAGE_BATCH_DISABLED;

const {
  reconcileJuicefsVolumeOperations, reconcileScheduledJuicefsUsage,
  replayUncertainJuicefsOperations, __resetJuicefsUsageBatchSpacing, __resetJuicefsUsageBackoff,
} = await import('./reconciler');
const { JUICEFS_USAGE_BATCH_WIRE_VERSION, JUICEFS_VOLUME_WIRE_VERSION } = await import('./juicefsHostCapability');
const { loadConfig } = await import('./config');
const { DB_READY, dbTest, intPg } = await import('./test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('./test/factories');

let pg: ReturnType<typeof postgres>;
let orgId: string, hostId: string;
let sequence = 0;
const unique = (kind: string) => `jfub_${kind}_${process.pid}_${sequence++}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development'`;
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${BOOTSTRAP}, ${FINGERPRINT}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
  // Sampling is gated on the org's JuiceFS grant and the evidence flag; without
  // both, the dispatcher correctly schedules nothing at all.
  // pg.json(true), not a 'true' string cast to jsonb: the registry validates
  // these as booleans, and a JSON string is rejected -- which a database that
  // already held the right values hid locally and a fresh one did not.
  for (const key of ['flags.volumes_enabled', 'flags.juicefs_volumes_enabled',
    'flags.juicefs_billing_evidence_enabled'] as const) {
    await pg`INSERT INTO app_config (key, value) VALUES (${key}, ${pg.json(true)})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }
  await pg`INSERT INTO app_config (key, value)
    VALUES ('limits.org_overrides', ${pg.json({ [orgId]: { juicefsVolumes: true } })})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  // The flag cache is loaded once at import and refreshed on a timer, so the
  // rows above are invisible to the dispatcher until it is reloaded.
  await loadConfig();
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development'`;
  await reset();
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

/** A FRESH HOST PER CASE. Both the one-in-flight fence and the dispatch spacing
 * are keyed by host, so a case that reused a host would inherit the previous
 * case's answer to "may this host be dispatched to right now". */
async function reset(batchCapable = true) {
  // TEAR DOWN CHILDREN BEFORE PARENTS, or the deletes trip a foreign key and
  // the whole case fails before it has asserted anything -- which is exactly
  // how this file looked while the host was being dropped first.
  //
  // Evidence rows reference the operation that produced them (outbox -> samples
  // -> operations), operations and volumes reference the org, and commands and
  // operations both reference the host. So the host goes LAST.
  await pg`DELETE FROM juicefs_usage_evidence_outbox WHERE sample_id IN (
    SELECT id FROM juicefs_usage_evidence_samples
     WHERE source_operation_id IN (SELECT id FROM juicefs_volume_operations WHERE org_id = ${orgId}))`;
  await pg`DELETE FROM juicefs_usage_evidence_samples
    WHERE source_operation_id IN (SELECT id FROM juicefs_volume_operations WHERE org_id = ${orgId})`;
  // Watermarks point at the operation that last advanced them, so they come out
  // BEFORE operations, not after.
  await pg`DELETE FROM juicefs_usage_evidence_watermarks WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  // The host is reused, and its two pieces of per-host state are cleared
  // explicitly instead: its commands (the one-in-flight fence) and the
  // in-process dispatch spacing at the end of this function.
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`UPDATE hosts SET last_heartbeat = now(), state = 'ready',
    juicefs_volume_v = ${JUICEFS_VOLUME_WIRE_VERSION}, juicefs_config_fingerprint = ${FINGERPRINT},
    juicefs_usage_batch_v = ${batchCapable ? JUICEFS_USAGE_BATCH_WIRE_VERSION : 0}
    WHERE id = ${hostId}`;
  __resetJuicefsUsageBatchSpacing();
  __resetJuicefsUsageBackoff();
}

/** Volumes that are due for a sample: never observed, so NULLS FIRST puts them
 * at the head of the queue exactly as a real never-sampled volume would be. */
async function seedDueVolumes(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = unique('vol');
    await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation,
      inode_quota, storage_config_fingerprint, usage_reconciled_at)
      VALUES (${id}, ${orgId}, 1, 'available', ${id}, 'shared', 'juicefs', 1,
              10000, ${FINGERPRINT}, NULL)`;
    ids.push(id);
  }
  return ids;
}

const batchCommand = async () => (await pg`SELECT id, op, payload, status FROM host_commands
  WHERE host_id = ${hostId} AND op = 'volume.juicefs_usage_batch' ORDER BY created_at DESC LIMIT 1`)[0];
const opsFor = async (commandId: string) => pg`SELECT id, volume_id, state, attempt, error
  FROM juicefs_volume_operations WHERE command_id = ${commandId} ORDER BY id`;
const vol = async (id: string) => (await pg`SELECT state, usage_bytes, usage_inodes, usage_reconciled_at,
  juicefs_usage_operation_id FROM volumes WHERE id = ${id}`)[0];

/** Complete the batch command with a host result the CP will fan out. */
async function completeBatch(commandId: string, entries: Array<Record<string, unknown>>, status = 'done') {
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE id = ${commandId}`;
  await pg`UPDATE host_commands SET status = ${status}, finished_at = now(),
    result = ${pg.json({ batchId: (cmd.payload as any).batchId, version: JUICEFS_USAGE_BATCH_WIRE_VERSION,
                         organizationId: orgId, entries } as any)}
    WHERE id = ${commandId}`;
  await reconcileJuicefsVolumeOperations();
}

const sampled = (op: any, over: Record<string, unknown> = {}) => ({
  operationId: op.id, volumeId: op.volume_id, status: 'sampled', volumeGeneration: '1',
  logicalBytes: 4096, inodes: 1, quotaBytes: 1024 ** 3, inodeQuota: 10000, ...over,
});

dbTest('a batch-capable host gets ONE command carrying every due volume', async () => {
  await reset();
  const ids = await seedDueVolumes(3);

  expect(await reconcileScheduledJuicefsUsage()).toBe(3);

  // One command, not three. That is the entire point of the change.
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands
    WHERE host_id = ${hostId} AND op LIKE 'volume.juicefs_usage%'`;
  expect(n).toBe(1);

  const cmd = await batchCommand();
  expect((cmd.payload as any).version).toBe(JUICEFS_USAGE_BATCH_WIRE_VERSION);
  expect((cmd.payload as any).organizationId).toBe(orgId);
  expect((cmd.payload as any).entries.length).toBe(3);

  // Every volume still has its OWN operation row, its own claim and its own
  // fence. Only the command is shared.
  const ops = await opsFor(cmd.id);
  expect(ops.length).toBe(3);
  expect(ops.every((o: any) => o.state === 'dispatched')).toBe(true);
  expect(new Set(ops.map((o: any) => o.volume_id)).size).toBe(3);
  for (const id of ids) expect((await vol(id)).juicefs_usage_operation_id).not.toBeNull();

  // No tenant coordinate rides along: the payload names volumes the CP already
  // knows and nothing about WHERE they live. Matched on full coordinate shapes,
  // not bare substrings -- 's3' alone occurs inside perfectly ordinary ULIDs.
  const wire = JSON.stringify(cmd.payload).toLowerCase();
  for (const leak of ['/mnt', 'postgres://', 'http://', 'https://', '.amazonaws', 'scw.cloud', 'mountpath', 'password']) {
    expect(wire, `the batch payload carries ${leak}`).not.toContain(leak);
  }
  // And it carries ONLY the fields the host needs per entry.
  for (const entry of (cmd.payload as any).entries) {
    expect(Object.keys(entry).sort()).toEqual(
      ['inodeQuota', 'operationId', 'quotaBytes', 'volumeGeneration', 'volumeId']);
  }
});

dbTest('every sampled entry lands on its own volume, with its own evidence', async () => {
  await reset();
  await seedDueVolumes(3);
  await reconcileScheduledJuicefsUsage();
  const cmd = await batchCommand();
  const ops = await opsFor(cmd.id);

  await completeBatch(cmd.id, ops.map((o: any, i: number) =>
    sampled(o, { logicalBytes: (i + 1) * 4096, inodes: i + 1 })));

  for (const [i, op] of ops.entries()) {
    const settled = (await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${op.id}`)[0];
    expect(settled.state).toBe('succeeded');
    const v = await vol(op.volume_id);
    expect(Number(v.usage_bytes)).toBe((i + 1) * 4096);
    expect(Number(v.usage_inodes)).toBe(i + 1);
    expect(v.usage_reconciled_at).not.toBeNull();
    expect(v.juicefs_usage_operation_id).toBeNull();
  }
  // Per-volume evidence, one watermark per volume -- batching must not collapse
  // three readings into one billing record.
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM juicefs_usage_evidence_watermarks
    WHERE volume_id IN ${pg(ops.map((o: any) => o.volume_id))}`;
  expect(n).toBe(3);
});

dbTest('one failed entry costs only its own volume', async () => {
  await reset();
  await seedDueVolumes(3);
  await reconcileScheduledJuicefsUsage();
  const cmd = await batchCommand();
  const ops = await opsFor(cmd.id);

  await completeBatch(cmd.id, [
    sampled(ops[0]),
    { operationId: ops[1].id, volumeId: ops[1].volume_id, status: 'failed', reason: 'sample_failed' },
    sampled(ops[2]),
  ]);

  expect((await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${ops[0].id}`)[0].state).toBe('succeeded');
  expect((await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${ops[2].id}`)[0].state).toBe('succeeded');

  const failed = (await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${ops[1].id}`)[0];
  expect(failed.state).toBe('failed');
  const v = await vol(ops[1].volume_id);
  // Its claim is released so it can be sampled again, but usage_reconciled_at
  // is PUBLIC and means "last COMPLETED reconciliation" -- a failure is not one.
  expect(v.juicefs_usage_operation_id).toBeNull();
  expect(v.usage_reconciled_at).toBeNull();
});

dbTest('an entry the host never answered for is not a reading', async () => {
  await reset();
  await seedDueVolumes(2);
  await reconcileScheduledJuicefsUsage();
  const cmd = await batchCommand();
  const ops = await opsFor(cmd.id);

  // Only the first entry comes back at all.
  await completeBatch(cmd.id, [sampled(ops[0])]);

  expect((await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${ops[1].id}`)[0].state).toBe('failed');
  expect((await vol(ops[1].volume_id)).usage_reconciled_at).toBeNull();
});

// THE 1:N HAZARD, AS A TEST. The re-drive path redelivers a command's whole
// payload once per operation row. If a batch row ever reached `uncertain`, N
// rows would mint N duplicate batch commands and orphan N-1 of them.
dbTest('an ambiguous batch terminalises every row and NOTHING is re-driven', async () => {
  await reset();
  await seedDueVolumes(3);
  await reconcileScheduledJuicefsUsage();
  const cmd = await batchCommand();
  const ops = await opsFor(cmd.id);

  // The host crossed the side-effect boundary and told us nothing.
  await pg`UPDATE host_commands SET status = 'retryable', finished_at = now(), result = NULL WHERE id = ${cmd.id}`;
  await reconcileJuicefsVolumeOperations();

  const settled = await opsFor(cmd.id);
  expect(settled.length).toBe(3);
  expect(settled.every((o: any) => o.state === 'failed'), 'a batch row reached a non-terminal state').toBe(true);
  for (const op of settled) {
    expect((await vol(op.volume_id)).juicefs_usage_operation_id).toBeNull();
    expect((await vol(op.volume_id)).usage_reconciled_at).toBeNull();
  }

  // And the replayer must find nothing to do, so no duplicate batch is minted.
  await replayUncertainJuicefsOperations();
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands
    WHERE host_id = ${hostId} AND op = 'volume.juicefs_usage_batch'`;
  expect(n, 'the replayer redelivered the whole batch per row').toBe(1);
});

dbTest('a second batch is not dispatched while one is in flight', async () => {
  await reset();
  await seedDueVolumes(40);

  expect(await reconcileScheduledJuicefsUsage()).toBeGreaterThan(0);
  __resetJuicefsUsageBatchSpacing(); // remove the rate limit, leaving only the fence
  expect(await reconcileScheduledJuicefsUsage()).toBe(0);

  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands
    WHERE host_id = ${hostId} AND op = 'volume.juicefs_usage_batch' AND finished_at IS NULL`;
  expect(n).toBe(1);
});

dbTest('a batch never exceeds its entry bound', async () => {
  await reset();
  await seedDueVolumes(40);
  await reconcileScheduledJuicefsUsage();
  expect((await batchCommand().then((c: any) => c.payload.entries)).length).toBe(32);
});

// A mixed fleet must keep working. A host that does not advertise the
// capability gets exactly what it got before this change.
dbTest('a host that cannot batch still receives one command per volume', async () => {
  await reset(false);
  await seedDueVolumes(2);

  expect(await reconcileScheduledJuicefsUsage()).toBeGreaterThan(0);
  expect(await batchCommand()).toBeUndefined();
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands
    WHERE host_id = ${hostId} AND op = 'volume.juicefs_usage'`;
  expect(n).toBeGreaterThan(0);
});

dbTest('a volume whose fence moved under the batch is refused, not applied', async () => {
  await reset();
  await seedDueVolumes(2);
  await reconcileScheduledJuicefsUsage();
  const cmd = await batchCommand();
  const ops = await opsFor(cmd.id);

  // Someone resized it while the host was sampling.
  await pg`UPDATE volumes SET generation = 9 WHERE id = ${ops[0].volume_id}`;
  await completeBatch(cmd.id, ops.map((o: any) => sampled(o)));

  expect((await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${ops[0].id}`)[0].state).toBe('failed');
  expect((await vol(ops[0].volume_id)).usage_reconciled_at).toBeNull();
  // Its sibling is untouched by that refusal.
  expect((await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${ops[1].id}`)[0].state).toBe('succeeded');
});


// STARVATION, FOUND BY THIS FILE. The head of the sampling queue is chosen
// across the whole fleet, and a volume whose org may not be sampled used to
// take it: the cycle dispatched nothing, then did the same again next cycle,
// for as long as that volume sat there. One ineligible tenant could hold up
// every eligible tenant behind it indefinitely, on both paths.
dbTest('an org that may not be sampled does not block the orgs behind it', async () => {
  await reset();
  // Another org's volume, older than everything of ours, so NULLS FIRST puts it
  // at the very head of the global queue. It has no evidence grant: every tier
  // now grants JuiceFS, so the org is withheld explicitly, which is the only way
  // an organization is ineligible for sampling while the flags are on.
  const strangerOrg = await makeOrg(pg);
  await pg`UPDATE app_config SET value = ${pg.json({ [orgId]: { juicefsVolumes: true }, [strangerOrg]: { juicefsVolumes: false } })}
    WHERE key = 'limits.org_overrides'`;
  await loadConfig();
  const strangerVol = unique('vol_stranger');
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation,
    inode_quota, storage_config_fingerprint, usage_reconciled_at)
    VALUES (${strangerVol}, ${strangerOrg}, 1, 'available', ${strangerVol}, 'shared', 'juicefs', 1,
            10000, ${FINGERPRINT}, NULL)`;
  const ours = await seedDueVolumes(2);

  try {
    expect(await reconcileScheduledJuicefsUsage(), 'the ineligible head starved the queue').toBeGreaterThan(0);
    const cmd = await batchCommand();
    expect(cmd).toBeDefined();
    // And it sampled OUR volumes, never the org it may not sample.
    const entryVolumes = (cmd.payload as any).entries.map((e: any) => e.volumeId).sort();
    expect(entryVolumes).toEqual([...ours].sort());
  } finally {
    await pg`UPDATE app_config SET value = ${pg.json({ [orgId]: { juicefsVolumes: true } })}
      WHERE key = 'limits.org_overrides'`;
    await loadConfig();
    await pg`DELETE FROM volumes WHERE org_id = ${strangerOrg}`;
    await cleanupOrg(pg, strangerOrg);
  }
});
