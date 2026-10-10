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
import { db } from './db/client';
import { billingSinks, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';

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
  const enforced = await debitScope([b.orgId], 'build-billing');
  const keys = await db.transaction((tx) => recordCharge(tx, {
    key: `template-build:${b.commandId}`,
    meter: 'template_build', kind: 'build',
    orgId: b.orgId!, userId: b.userId, sandboxId: null,
    eventType: 'template.build', sizeClass: 'build_seconds',
    quantity: seconds, unitPriceMicros: meterPrice(K.BUILD_MINUTE_PRICE), ts: b.finishedAt,
    metadata: { templateId: b.templateId, op: b.op, commandId: b.commandId, outcome: b.outcome },
  }, { enforced: enforced(b.orgId!), accumulators: sinks.accumulators }));
  if (keys.length) await shipKeys(keys);
}
