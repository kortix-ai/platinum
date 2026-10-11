// Template build meter: the wall-clock of a build's FINAL attempt, from the
// moment its host picked the command up to the completion that ratified it,
// capped at the time the host reports the build actually ran (buildActiveMs:
// from acquiring a build slot to the result, so the wait for a slot is free).
// An agent too old to report it is billed the wall-clock.
//
// Called from the command-completion ratify block (api/hosts.ts) only for a
// build that ended ready, or failed on the tenant's own input (their RUN step,
// an unusable image reference). Everything else is forgiven: platform faults,
// retried attempts (a retry gets a fresh command, and only the last one is
// billed), cancels and stall-reaped builds (no completion reaches the ratify
// block), dedup/adopt and global templates.
//
// Idempotent on the command id: the billing_events id and every outbox key
// derive from it, so a replayed completion records nothing.
//
// One-shot: nothing re-meters a build once its completion is ratified, so the
// write is RETRIED in process (as inference.ts does), with the key and the
// timestamp fixed before the first attempt. An attempt whose commit landed but
// whose reply was lost replays as a no-op. Never throws: the completion route
// calls this off its response path, and only the last failure gives up, loudly.
import { db } from './db/client';
import { captureMessage } from './observability';
import { billingSinks, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';

const METER_ATTEMPTS = 4;
const METER_BACKOFF_MS = [250, 1_000, 4_000];

export async function meterTemplateBuild(b: {
  commandId: string; op: string; templateId: string;
  orgId: string | null; userId: string | null;
  pickedAt: Date | null; finishedAt: Date; outcome: 'ready' | 'tenant_fault';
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
