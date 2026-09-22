// ONE SWITCH: which system meters and bills.
//
// The operator asked for a single control choosing native or the external
// aggregator, and the honest version of that control has to admit what the
// integration can actually do today. In Phase 1 the aggregator is OBSERVE-ONLY:
// events are exported after native settlement has already committed, nothing
// downstream reads the aggregator's totals, and no price, credit, wallet or
// enforcement decision is derived from them. A switch that let an operator
// select it anyway would be a switch that quietly changes nothing while
// claiming to change everything -- which is worse than no switch at all.
//
// So the value is a real, persisted, audited configuration key, and the set of
// values it will ACCEPT is computed from what the running build can support.
// Today that set is ['native']. When a later phase makes the aggregator
// authoritative, `OPENMETER_CAN_BE_AUTHORITATIVE` flips, the same key starts
// accepting 'openmeter', and the same control in the admin panel becomes live.
// Nothing about the control, the key, or its audit trail changes with it.

// NO IMPORTS. This module is the leaf both the configuration registry (which
// validates the key) and the admin surface (which renders the control) depend
// on. `meteringSource()`, the reader, lives in config.ts with the other
// configuration readers so that dependency stays one-directional.

/** The closed set of metering sources this key can ever name. */
export const METERING_SOURCES = ['native', 'openmeter'] as const;
export type MeteringSource = typeof METERING_SOURCES[number];

/** Can the shadow integration be the source of truth for money?
 *
 * NO, and this is a build-time constant rather than a configuration row on
 * purpose: it is a statement about what the CODE does, not about what an
 * operator wants. Phase 1 exports one meter (`requests`), exports it AFTER the
 * native transaction has already priced and debited it, and has no reader
 * anywhere that consults the aggregator for a balance, an invoice, a spend
 * limit or a quota. Making this `true` without building those readers would
 * hand an operator a switch that silently keeps native billing in charge.
 *
 * What has to exist before it may flip:
 *  * producers for every billed meter, not only requests;
 *  * an aggregator read path that is authoritative for a period total;
 *  * a reconciliation record showing sustained parity for those meters;
 *  * a defined answer for what happens to money while the aggregator is down.
 */
export const OPENMETER_CAN_BE_AUTHORITATIVE = false;

/** Why the aggregator cannot be selected. Shown verbatim in the admin panel, so
 *  it says what is missing rather than only that something is. */
export const OPENMETER_UNAVAILABLE_REASON =
  'OpenMeter is observe-only in this build. Usage is exported after native settlement has already '
  + 'priced and debited it, only the requests meter has a producer, and nothing reads the aggregator '
  + 'for a balance, an invoice or a limit. Selecting it would not move billing.';

/** Values the key will accept right now. */
export function availableMeteringSources(): MeteringSource[] {
  return OPENMETER_CAN_BE_AUTHORITATIVE ? ['native', 'openmeter'] : ['native'];
}

/** Registry validator. Refuses a source this build cannot honour, and says why.
 *
 * Refusing at WRITE time rather than coercing at read time is deliberate: a
 * coerced value leaves the table holding a setting the fleet is not obeying,
 * and the admin panel would then display 'openmeter' over native billing. */
export function validateMeteringSource(v: unknown): string | null {
  const s = String(v ?? '');
  if (!(METERING_SOURCES as readonly string[]).includes(s)) {
    return `must be one of ${METERING_SOURCES.join(' | ')}, got ${JSON.stringify(v)}`;
  }
  if (!availableMeteringSources().includes(s as MeteringSource)) {
    return `${s} is not available in this build. ${OPENMETER_UNAVAILABLE_REASON}`;
  }
  return null;
}

/** Resolve a stored value to the source actually in effect. Falls back to
 *  native on anything unexpected: the one direction this may fail in is
 *  "native keeps billing". Called by `meteringSource()` in config.ts. */
export function resolveMeteringSource(raw: unknown): MeteringSource {
  const s = String(raw ?? '').trim();
  return availableMeteringSources().includes(s as MeteringSource) ? (s as MeteringSource) : 'native';
}

export type MeteringSourceStatus = {
  /** What is in effect. */
  source: MeteringSource;
  /** What the switch will accept. */
  available: MeteringSource[];
  /** Whether the switch is live at all. */
  locked: boolean;
  /** Why, when locked. Empty when not. */
  lockedReason: string;
  /** What the shadow integration is doing under the current source, so the
   *  panel can say "observing" rather than implying "billing". */
  shadow: { captureEnabled: boolean; deliveryEnabled: boolean; reconcileEnabled: boolean; meters: readonly string[] };
};

/** Everything the admin control needs, in one read. No secrets, no endpoint,
 *  no token: the panel shows what is in charge, not how to reach anything. */
export function meteringSourceStatus(deps: {
  source: MeteringSource;
  captureEnabled: boolean; deliveryEnabled: boolean; reconcileEnabled: boolean; meters: readonly string[];
}): MeteringSourceStatus {
  const available = availableMeteringSources();
  const locked = available.length < 2;
  return {
    source: deps.source,
    available,
    locked,
    lockedReason: locked ? OPENMETER_UNAVAILABLE_REASON : '',
    shadow: {
      captureEnabled: deps.captureEnabled,
      deliveryEnabled: deps.deliveryEnabled,
      reconcileEnabled: deps.reconcileEnabled,
      meters: deps.meters,
    },
  };
}
