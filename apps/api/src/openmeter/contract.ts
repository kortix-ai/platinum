// The versioned usage contract exported to the external aggregator.
//
// Shadow only. Nothing here prices, bills, settles credits, or gates
// enforcement, and no consumer of this contract is authoritative for money.
//
// What must never appear in an exported event: secrets, tokens, request or
// response bodies, URLs, headers, customer code, file contents, prices, credit
// or wallet amounts, or any personal data. The payload carries opaque platform
// identifiers, a physical quantity, and the time that quantity was consumed.

/** Contract version, frozen onto every row at capture.
 *
 * A row keeps the version it was captured under. Raising this must never
 * rewrite an event that is already pending delivery: that would retroactively
 * change usage the aggregator may have already accepted under the old shape. */
export const USAGE_CONTRACT_VERSION = 1;

/** Meters this contract can carry.
 *
 * Only `requests` has a producer wired. CPU, RAM and storage are named here so
 * the contract is extensible without a schema change, but they stay unwired
 * until their native accounting boundary is stable and agreed. Declaring a
 * meter is not the same as measuring one; never emit a quantity that native
 * accounting did not commit. */
export const USAGE_METERS = ['requests', 'cpu_seconds', 'ram_gib_seconds', 'storage_gib_hours'] as const;
export type UsageMeter = typeof USAGE_METERS[number];

/** Only this meter has a settled producer today. */
export const WIRED_METERS: readonly UsageMeter[] = ['requests'];

const UNITS: Record<UsageMeter, string> = {
  requests: 'request',
  cpu_seconds: 'second',
  ram_gib_seconds: 'gib_second',
  storage_gib_hours: 'gib_hour',
};

/** Deployment lane. Follows the existing observability convention so shadow
 * usage is labelled the same way errors already are. */
export function exportEnvironment(): string {
  return process.env.PT_ENV || process.env.NODE_ENV || 'dev';
}

/** CloudEvents `source`, and half of the aggregator's deduplication identity.
 *
 * Verified against the pinned release: the same event id under a different
 * source is NOT deduplicated and lands as a second aggregate. So source has to
 * be a stable function of the deployment lane and nothing else -- never a host
 * name, process id, pod name, or anything that changes on restart or rollout,
 * or a retry after a blue-green swap would double count. */
export function exportSource(environment = exportEnvironment()): string {
  return `platinum/${environment}`;
}

/** Aggregator partition key.
 *
 * The environment is inside the subject rather than only in `data` so two lanes
 * pointing at one aggregator can never merge into a single tenant total. A
 * group-by filter would be an easy thing to forget; a partition key is not. */
export function exportSubject(environment: string, orgId: string): string {
  return `${environment}:${orgId}`;
}

/** CloudEvents `type`, which is what the meter definition filters on. */
export function exportEventType(meter: UsageMeter): string {
  return `platinum.usage.${meter}.v${USAGE_CONTRACT_VERSION}`;
}

/** The exported event identity, stable across every retry.
 *
 * `settlementRef` alone is NOT unique: it names a stream that settles many
 * times, with the cumulative bounds advancing each time. Both bounds are part
 * of the identity, mirroring the native credit idempotency key, so one
 * settlement maps to exactly one event id forever. */
export function usageEventId(meter: UsageMeter, settlementRef: string, from: number, to: number): string {
  return `${meter}:${settlementRef}:${from}:${to}`;
}

export type UsageEventInput = Readonly<{
  meter: UsageMeter;
  orgId: string;
  sandboxId: string;
  userId: string | null;
  /** The UTC hour the usage was consumed in. Not the settlement time and not
   *  the delivery time: late settlement must not move usage into a later
   *  period. */
  usageTs: string;
  /** A delta. Never a cumulative counter: the meter sums what it receives, so
   *  re-sending a growing running total would inflate the aggregate on every
   *  send. */
  quantity: number;
  settlementRef: string;
  settlementFrom: number;
  settlementTo: number;
  environment?: string;
}>;

export type UsageCloudEvent = Readonly<{
  specversion: '1.0';
  id: string;
  source: string;
  type: string;
  subject: string;
  time: string;
  datacontenttype: 'application/json';
  data: Readonly<Record<string, unknown>>;
}>;

/** Build the exact bytes to deliver. Called once, at capture, inside the native
 *  settlement transaction; the result is frozen into the outbox row and a retry
 *  re-sends it verbatim rather than rebuilding it from current configuration. */
export function buildUsageEvent(input: UsageEventInput): UsageCloudEvent {
  const environment = input.environment ?? exportEnvironment();
  if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0) throw new Error('usage quantity must be a positive integer');
  if (input.settlementTo - input.settlementFrom !== input.quantity) throw new Error('usage quantity must equal the settlement advance');
  // Parsed before normalising: `toISOString()` on an unparsable string throws
  // its own RangeError, which would escape ahead of this check and give a
  // caller a different error for what is the same mistake.
  const parsed = Date.parse(input.usageTs);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== input.usageTs) {
    throw new Error('usage timestamp must be a normalized ISO instant');
  }
  return Object.freeze({
    specversion: '1.0',
    id: usageEventId(input.meter, input.settlementRef, input.settlementFrom, input.settlementTo),
    source: exportSource(environment),
    type: exportEventType(input.meter),
    subject: exportSubject(environment, input.orgId),
    time: input.usageTs,
    datacontenttype: 'application/json',
    data: Object.freeze({
      schema_version: USAGE_CONTRACT_VERSION,
      quantity: input.quantity,
      unit: UNITS[input.meter],
      environment,
      org_id: input.orgId,
      sandbox_id: input.sandboxId,
      // Omitted, never null. Verified against the pinned release: an explicit
      // null under a path a meter groups by is rejected with 400, and internal
      // traffic legitimately has no user. Sending null would have turned every
      // unattributed request into a poison event.
      ...(input.userId === null ? {} : { user_id: input.userId }),
      // The native settlement this quantity came from, so a discrepancy can be
      // traced back to one transaction without re-deriving it.
      settlement_ref: input.settlementRef,
      settlement_from: input.settlementFrom,
      settlement_to: input.settlementTo,
    }),
  }) as UsageCloudEvent;
}

export function usageUnit(meter: UsageMeter): string { return UNITS[meter]; }
