// Template build meter: the wall-clock of a build's FINAL attempt, from the
// moment its host picked the command up to the completion that ratified it,
// capped at the time the host reports the build actually ran (buildActiveMs:
// from acquiring a build slot to the result, so the wait for a slot is free).
// An agent too old to report it is billed the wall-clock.
//
// Called from the command-completion ratify block (api/hosts.ts) for a build
// that ended ready, or failed on the tenant's own input (their RUN step, an
// unusable image reference); from the cancel handler (api/templates.ts) when a
// user SIGKILLs a build they started; and from the stall reaper (reconciler.ts)
// when an in-flight build is terminalized past its visibility timeout AND the
// log its host streamed shows the tenant's own step failed (see
// meterStalledBuildCommands). A start→cancel loop is billed; a hang is not free
// either: the host kills it at its own deadline and reports that through
// /commands/complete. Still
// forgiven: platform faults, retried attempts (a retry reuses the command, and
// only the last attempt's picked_at..finished window is billed), a build whose
// command was never claimed (picked_at NULL → nothing ran → nothing to bill),
// dedup/adopt and global templates, and the first rebuild of an image a guest
// contract raise causes (contractRebuild.ts).
//
// Idempotent on the command id across ALL three callers: the billing_events id
// and every outbox key derive from it, so whichever of ratify / cancel / stall
// records the charge first wins and the others are no-ops. A cancel terminalizes
// the command (finished_at set) so /commands/complete short-circuits and the
// ratify path never double-bills; the same key makes it safe even if it did.
//
// One-shot: nothing re-meters a build once its completion is ratified, so the
// write is RETRIED in process (as inference.ts does), with the key and the
// timestamp fixed before the first attempt. An attempt whose commit landed but
// whose reply was lost replays as a no-op. Never throws: the completion route
// calls this off its response path, and only the last failure gives up, loudly.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { captureMessage } from './observability';
import { billingSinks, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';
import { isBuildProducingOp } from './buildOps';
import { isTenantBuildFault } from './buildRetry';
import { buildIsOnUs } from './contractRebuild';

const METER_ATTEMPTS = 4;
const METER_BACKOFF_MS = [250, 1_000, 4_000];

export async function meterTemplateBuild(b: {
  commandId: string; op: string; templateId: string;
  orgId: string | null; userId: string | null;
  pickedAt: Date | null; finishedAt: Date; outcome: 'ready' | 'tenant_fault' | 'cancelled' | 'stalled';
  activeMs?: unknown;
}): Promise<void> {
  if (!b.orgId || !b.pickedAt) return;
  if (!configLoaded()) {
    console.error(`[build-billing] config not loaded yet; build ${b.commandId} not metered`);
    return;
  }
  const sinks = billingSinks();
  if (!sinks.metering) return;
  const wallMs = b.finishedAt.getTime() - b.pickedAt.getTime();
  const activeMs = typeof b.activeMs === 'number' && Number.isFinite(b.activeMs) && b.activeMs >= 0 ? b.activeMs : Infinity;
  const seconds = Math.round(Math.min(wallMs, activeMs) / 1000);
  if (!(seconds > 0)) return;
  const charge = {
    key: `template-build:${b.commandId}`,
    meter: 'template_build' as const, kind: 'build' as const,
    orgId: b.orgId, userId: b.userId, sandboxId: null,
    eventType: 'template.build', sizeClass: 'build_seconds',
    quantity: seconds, unitPriceMicros: meterPrice(K.BUILD_MINUTE_PRICE), ts: b.finishedAt,
    metadata: { templateId: b.templateId, op: b.op, commandId: b.commandId, outcome: b.outcome },
  };
  let keys: string[] = [];
  for (let attempt = 1; ; attempt++) {
    try {
      if (await buildIsOnUs(b.templateId)) return;
      // Inside the retry: an enforcement lookup that fails (debitEnabledFor
      // throws rather than forgive) is retried like the write.
      const enforced = await debitScope([charge.orgId], 'build-billing');
      keys = await db.transaction((tx) => recordCharge(tx, charge,
        { enforced: enforced(charge.orgId), accumulators: sinks.accumulators }));
      break;
    } catch (e: any) {
      if (attempt >= METER_ATTEMPTS) {
        const msg = `template build usage LOST after ${attempt} attempts: build ran but was not metered`;
        console.error(`[build-billing] ${msg} cmd=${b.commandId} org=${charge.orgId} seconds=${seconds}: ${e?.message ?? e}`);
        captureMessage(msg, 'error', { alertKey: 'build.metering_lost', orgId: charge.orgId, commandId: b.commandId, seconds });
        return;
      }
      console.warn(`[build-billing] metering attempt ${attempt} failed cmd=${b.commandId}, retrying: ${e?.message ?? e}`);
      await Bun.sleep(METER_BACKOFF_MS[attempt - 1] ?? METER_BACKOFF_MS[METER_BACKOFF_MS.length - 1]);
    }
  }
  // Committed. Anything that does not ship now stays in the outbox for the
  // shipper loop.
  if (keys.length) await shipKeys(keys);
}

// Bill the terminally-stalled template builds among the commands the §3.1
// reaper (hostCommandReaper.ts) just terminalized — ONLY those whose failure is
// the tenant's own.
//
// The host enforces the build deadlines itself (buildActiveCeiling 45 min,
// buildWallCeiling 90 min, buildio.go) and reports every outcome, a timeout
// included, through /commands/complete; the visibility timeout (6000 s,
// hostCommandPolicy.ts) sits above them on purpose. So a build reaches the
// reaper only when its host never reported: the agent crashed, the host died,
// or the completion was lost. That is a platform fault, and platform faults do
// not bill (docs/billing.md, "Template builds"). Before 2026-11-01 every such
// build was billed. The one stall that is the tenant's is a build whose own
// step had already failed when the result was lost: the log the host streamed
// (templates.build_logs, POST /:id/build-logs) shows it, judged by the same
// isTenantBuildFault the ratify path uses. Everything else is skipped, and the
// host_commands rollup still counts it as absorbed work (internalCosts.ts).
//
// Each command must carry {id, op, began, payload.templateId}; a non-build
// command, or one that never began (buildOps.ts RUN_BEGAN_SQL), is skipped.
// Wall-clock began→now (no host-reported active window survives the stall).
// `templates` is global (db/ownership.ts); its org/creator come from dbGlobal.
// Idempotent on the command id (meterTemplateBuild), so a build the cancel path
// or a racing completion also metered is never double-billed. Never throws —
// the reconciler fires it off its sweep.
export async function meterStalledBuildCommands(
  cmds: Array<{ id: string; op: string; began: unknown; payload: unknown }>,
): Promise<void> {
  const finishedAt = new Date();
  for (const cmd of cmds) {
    if (!isBuildProducingOp(cmd.op) || !cmd.began) continue;
    const templateId = (cmd.payload as { templateId?: string } | null)?.templateId;
    if (!templateId) continue;
    try {
      const rows = await dbGlobal.execute(sql`
        SELECT org_id, created_by, build_logs FROM templates WHERE id = ${templateId} LIMIT 1`) as any[];
      const t = rows[0];
      if (!t?.org_id) continue;
      if (!isTenantBuildFault(null, t.build_logs ?? null)) {
        console.log(`[build-billing] stalled build ${cmd.id} not billed: its host never reported and its log shows no failure of the tenant's own step (platform fault)`);
        continue;
      }
      await meterTemplateBuild({
        commandId: cmd.id, op: cmd.op, templateId,
        orgId: t.org_id, userId: t.created_by ?? null,
        pickedAt: new Date(cmd.began as string | number | Date), finishedAt, outcome: 'stalled',
      });
    } catch (e: any) {
      console.error(`[build-billing] stalled build ${cmd.id} not metered: ${e?.message ?? e}`);
    }
  }
}
