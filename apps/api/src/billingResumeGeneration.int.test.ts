// A sampler must discard a candidate when a disabled -> enabled transition
// completes after its snapshot.  Comparing only the mode misses an
// events -> disabled -> events round-trip; the persisted resume epoch is the
// generation fence that keeps the pre-pause interval out of the new ledger.
import { expect, afterAll, afterEach, beforeAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sampleUptime, billingReadDb } from './billing';
import { db } from './db/client';
import { K, loadConfig, setConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

beforeAll(async () => { if (DB_READY) pg = intPg(); });
beforeEach(async () => {
  if (!pg) return;
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config
                             WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT}, ${K.BILL_STORAGE})` as any;
});
afterEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT}, ${K.BILL_STORAGE})`;
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg!.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
});
afterAll(async () => { if (pg) await pg.end(); });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

dbTest('a sampler snapshot from before a disabled-to-events round trip cannot claim the new generation', async () => {
  const orgId = await makeOrg(pg!);
  const templateId = await makeTemplate(pg!);
  const sandboxId = await makeSandbox(pg!, { orgId, templateId }, { state: 'running' });
  try {
    await pg!`UPDATE sandboxes SET started_at = now() - interval '2 hours' WHERE id = ${sandboxId}`;
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = now() - interval '1 hour',
                     storage_billed_through = now() - interval '1 hour',
                     finalized_at = NULL
               WHERE sandbox_id = ${sandboxId}`;
    await pg!`DELETE FROM billing_events WHERE sandbox_id = ${sandboxId}`;
    await setConfig(K.BILL_STORAGE, false, 'billing-resume-generation-test');
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'billing-resume-generation-test');
    // A previous test or operator may have left the mode disabled.  That setup
    // transition records an epoch at "now", which would make a just-read
    // candidate naturally zero-second and turn this into a vacuous stale-claim
    // test.  Give this generation an honest minute to owe before snapshotting.
    await pg!`UPDATE app_config
                 SET value = to_jsonb((clock_timestamp() - interval '60 seconds')::text),
                     updated_at = clock_timestamp()
               WHERE key = ${K.BILLING_RESUME_AT}`;

    const [before] = await pg!`SELECT billed_through::text AS anchor_txt,
                                      storage_billed_through::text AS storage_anchor_txt,
                                      open_ver::text AS open_ver_txt,
                                      updated_at::text AS updated_at_txt
                                 FROM sandbox_billing_watermark
                                WHERE sandbox_id = ${sandboxId}` as any[];
    const [beforeEvents] = await pg!`SELECT count(*)::int AS count
                                      FROM billing_events WHERE sandbox_id = ${sandboxId}` as any[];

    // Intercept exactly our candidate query after it has produced the snapshot,
    // then complete the round trip before the sampler reaches its claim. The
    // candidate scan reads on the sampler's own client (billing.ts
    // billingReadDb); the claim it races against stays on `db`.
    const readDb = billingReadDb();
    const dbAny = readDb as any;
    const originalExecute = dbAny.execute;
    const execute = originalExecute.bind(readDb);
    let intercepted = false;
    let candidateOwedMs: number | null = null;
    try {
      dbAny.execute = async (query: unknown) => {
        const result = await execute(query);
        if (!intercepted && Array.isArray(result)
          && result.some((row: any) => row?.id === sandboxId && row?.anchor_txt === before.anchor_txt)) {
          const candidate = result.find((row: any) => row?.id === sandboxId && row?.anchor_txt === before.anchor_txt);
          // Statement-wide values (resume epoch, now()) ride on the first row only.
          const head = result[0] as any;
          const floor = Math.max(new Date(candidate.anchor_txt).getTime(), new Date(head.resume_txt).getTime());
          candidateOwedMs = new Date(head.sampled_at).getTime() - floor;
          intercepted = true;
          await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'billing-resume-generation-test');
          await setConfig(K.BILLING_WRITE_MODE, 'events', 'billing-resume-generation-test');
        }
        return result;
      };
      await sampleUptime(undefined, { sandboxId });
    } finally {
      // A failed assertion must not leave later integration tests with a patched
      // database client.
      dbAny.execute = originalExecute;
    }

    expect(intercepted, 'the test must actually transition after the candidate snapshot').toBe(true);
    expect(candidateOwedMs, 'the intercepted candidate must contain billable pre-round-trip time').toBeGreaterThan(1_000);
    const [stale] = await pg!`SELECT billed_through::text AS anchor_txt,
                                     storage_billed_through::text AS storage_anchor_txt,
                                     open_ver::text AS open_ver_txt,
                                     updated_at::text AS updated_at_txt
                                FROM sandbox_billing_watermark
                               WHERE sandbox_id = ${sandboxId}` as any[];
    const [staleEvents] = await pg!`SELECT count(*)::int AS count
                                     FROM billing_events WHERE sandbox_id = ${sandboxId}` as any[];
    expect(stale, 'the stale candidate must not advance either watermark or segment version').toEqual(before);
    expect(staleEvents.count, 'the stale candidate must not write usage evidence').toBe(beforeEvents.count);

    const [epoch] = await pg!`SELECT value #>> '{}' AS at FROM app_config WHERE key = ${K.BILLING_RESUME_AT}` as any[];
    const resumeAt = new Date(epoch.at);
    expect(Number.isFinite(resumeAt.getTime()), 'the round trip must persist a resume epoch').toBe(true);

    // The public sampler has no clock injection.  Waiting just over one second
    // creates a positive, bounded post-epoch interval without fabricating a
    // future watermark that could make later tests bill backwards.
    await sleep(1_100);
    await sampleUptime(undefined, { sandboxId });
    const maxPostEpochSeconds = Math.ceil((Date.now() - resumeAt.getTime()) / 1_000) + 2;

    const events = await pg!`SELECT ts, quantity::text AS quantity, size_class
                               FROM billing_events
                              WHERE sandbox_id = ${sandboxId} AND event_type = 'sandbox.uptime'
                              ORDER BY ts, size_class` as any[];
    expect(events, 'only the post-epoch winner writes CPU and RAM usage').toHaveLength(2);
    for (const event of events) {
      expect(new Date(event.ts).getTime()).toBeGreaterThanOrEqual(resumeAt.getTime());
      expect(Number(event.quantity)).toBeGreaterThan(0);
      expect(Number(event.quantity)).toBeLessThanOrEqual(maxPostEpochSeconds);
    }
  } finally {
    await pg!`DELETE FROM billing_events WHERE sandbox_id = ${sandboxId}`;
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
    await pg!`DELETE FROM templates WHERE id = ${templateId}`;
    await cleanupOrg(pg!, orgId);
  }
});
