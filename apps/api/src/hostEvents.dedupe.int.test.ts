// The host-event dedupe window against a REAL Postgres — the suppression is
// pure SQL, so only a real DB can prove what it swallows.
//
// The window is keyed on (host_id, kind, sandbox_id). It used to be keyed on
// (host_id, kind) alone, which meant a PER-SANDBOX event was really per-host:
// reconciler.ts emits vm_disk_pressure per sandbox with dedupeWithinMinutes=60,
// so on a host running 29 boxes the first sandbox over the threshold muted
// every other one for an hour. Found 2026-07-31 while checking whether one
// 100%-full sandbox was genuinely the only one.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { insertEvent } from './hostEvents';

let pg: ReturnType<typeof intPg>;
let orgId: string;
let templateId: string;
let hostId: string;
let sbxA: string;
let sbxB: string;

const countEvents = async (kind: string, sandboxId?: string) => {
  const rows = sandboxId
    ? await pg`SELECT count(*)::int n FROM host_events WHERE kind = ${kind} AND sandbox_id = ${sandboxId}`
    : await pg`SELECT count(*)::int n FROM host_events WHERE kind = ${kind} AND host_id = ${hostId}`;
  return rows[0].n as number;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  hostId = await makeHost(pg);
  sbxA = await makeSandbox(pg, { orgId, templateId, hostId });
  sbxB = await makeSandbox(pg, { orgId, templateId, hostId });
});

afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${sbxA}, ${sbxB})`;
  await pg`DELETE FROM sandboxes WHERE id IN (${sbxA}, ${sbxB})`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  // Teardown deletes only what this fixture created. cleanupOrg() sweeps the
  // whole billing surface, which this suite never touches and which would make
  // the teardown fail on any schema missing a billing table.
  await pg`DELETE FROM bauth_organization WHERE id = ${orgId}`;
  await pg.end();
});

describe('insertEvent dedupe scope', () => {
  // THE REGRESSION. Fails against the old (host_id, kind) predicate: sandbox B's
  // event is swallowed and the second assertion sees 0.
  dbTest('two sandboxes on ONE host each get their own event in the same window', async () => {
    const kind = 'vm_disk_pressure';
    await insertEvent({
      hostId, sandboxId: sbxA, kind, severity: 'error',
      message: 'in-VM rootfs 100% used (critical)',
      context: { usedPct: 100 }, dedupeWithinMinutes: 60,
    });
    await insertEvent({
      hostId, sandboxId: sbxB, kind, severity: 'error',
      message: 'in-VM rootfs 100% used (critical)',
      context: { usedPct: 100 }, dedupeWithinMinutes: 60,
    });

    expect(await countEvents(kind, sbxA)).toBe(1);
    expect(await countEvents(kind, sbxB)).toBe(1); // ← 0 before the fix
  });

  // The point of the window: the SAME sandbox stays deduped.
  dbTest('the same sandbox is still suppressed inside the window', async () => {
    const kind = 'invm_unreachable';
    for (let i = 0; i < 3; i++) {
      await insertEvent({
        hostId, sandboxId: sbxA, kind, severity: 'warn',
        message: 'guest did not answer', dedupeWithinMinutes: 60,
      });
    }
    expect(await countEvents(kind, sbxA)).toBe(1);
  });

  // Host-scoped kinds pass sandboxId=null: null must match null, or they would
  // stop deduping entirely (IS NOT DISTINCT FROM, not `=`).
  dbTest('host-scoped events (no sandbox) still dedupe against each other', async () => {
    const kind = 'host_recovered';
    for (let i = 0; i < 3; i++) {
      await insertEvent({ hostId, kind, severity: 'info', message: 'host back', dedupeWithinMinutes: 60 });
    }
    const rows = await pg`SELECT count(*)::int n FROM host_events
                           WHERE kind = ${kind} AND host_id = ${hostId} AND sandbox_id IS NULL`;
    expect(rows[0].n).toBe(1);
  });

  // A host-scoped event must not mute a per-sandbox one of the same kind.
  dbTest('a null-sandbox event does not suppress a sandbox-scoped event', async () => {
    const kind = 'ch_died';
    await insertEvent({ hostId, kind, severity: 'error', message: 'host-wide', dedupeWithinMinutes: 60 });
    await insertEvent({ hostId, sandboxId: sbxA, kind, severity: 'error', message: 'per-sandbox', dedupeWithinMinutes: 60 });
    expect(await countEvents(kind, sbxA)).toBe(1);
  });

  // Undedupe'd events are untouched by any of this.
  dbTest('without a window every event lands', async () => {
    const kind = 'cmd_failed';
    for (let i = 0; i < 3; i++) {
      await insertEvent({ hostId, sandboxId: sbxA, kind, severity: 'error', message: `fail ${i}` });
    }
    expect(await countEvents(kind, sbxA)).toBe(3);
  });

  // The context object must survive the raw-SQL dedupe path (the 2026-07-23
  // jsonb-binding bug silently dropped EVERY dedupe'd event carrying context).
  dbTest('a context object still round-trips through the dedupe path', async () => {
    const kind = 'disk_pressure_archive';
    await insertEvent({
      hostId, sandboxId: sbxB, kind, severity: 'warn',
      message: 'host fs >= 85% full', context: { threshold: 0.85, nested: { a: 1 } },
      dedupeWithinMinutes: 60,
    });
    const rows = await pg`SELECT context FROM host_events WHERE kind = ${kind} AND sandbox_id = ${sbxB}`;
    expect(rows.length).toBe(1);
    expect(rows[0].context).toEqual({ threshold: 0.85, nested: { a: 1 } });
  });
});
