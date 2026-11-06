// hosts.state: the one place that says which states exist, which of them an
// operator owns, and which moves the host's own credential may make.
//
// The column is bare text with many writers (register, heartbeat, the host's
// /state call, the operator's /hosts/:id/state, the reconciler's silent-host
// demotion and auto-drain). Each writer used to carry its own idea of which
// states were "sticky", and the gaps between those ideas are how an operator's
// quarantine came back as 'ready' with nobody touching it:
//
//   quarantined --(silent 5 min)--> lost --(next heartbeat)--> ready
//
// The demotion now records the operator state it displaced (LOST_FROM_KEY), and
// every writer that leaves 'lost' on the host's behalf goes back to THAT state
// rather than to 'ready'. 'lost' itself is unchanged, so alerting, failover and
// status counting see exactly what they saw before.

import { and, eq, sql, type SQL } from 'drizzle-orm';
import { hosts } from './db/schema';

export const HOST_STATES = ['installing', 'verifying', 'ready', 'draining', 'quarantined', 'lost', 'gone'] as const;
export type HostState = (typeof HOST_STATES)[number];

/**
 * States only a human (or the reconciler acting for one) puts a host in, and
 * only a human takes it out of. A host's own credential may never leave them,
 * and a spell in 'lost' must not either.
 */
export const OPERATOR_HELD_STATES = ['draining', 'quarantined'] as const satisfies readonly HostState[];

/**
 * hosts.metadata key the silent-host demotion stamps with the operator state it
 * displaced. Only meaningful while state = 'lost': every entry into 'lost'
 * rewrites it (or removes it), so a stale value on a host in any other state is
 * never read.
 */
export const LOST_FROM_KEY = 'lostFromState';

const sqlList = (xs: readonly string[]) => sql.join(xs.map((x) => sql`${x}::text`), sql`, `);

/**
 * The SET expression for metadata as a host enters 'lost' from `prevState`:
 * remember an operator state, forget anything else. `metadata` and `prevState`
 * are SQL so the reconciler can pass its self-join aliases.
 */
export function metadataEnteringLost(metadata: SQL, prevState: SQL): SQL {
  return sql`CASE WHEN ${prevState} IN (${sqlList(OPERATOR_HELD_STATES)})
    THEN COALESCE(${metadata}, '{}'::jsonb) || jsonb_build_object(${LOST_FROM_KEY}::text, ${prevState}::text)
    ELSE COALESCE(${metadata}, '{}'::jsonb) - ${LOST_FROM_KEY}::text END`;
}

/**
 * The state a host is really in for authorisation purposes: a 'lost' host is
 * still in the operator state it was in before it went silent.
 */
export function effectiveHostState(state: SQL = sql`${hosts.state}`, metadata: SQL = sql`${hosts.metadata}`): SQL {
  return sql`(CASE WHEN ${state} = 'lost'
      AND ${metadata}->>${LOST_FROM_KEY}::text IN (${sqlList(OPERATOR_HELD_STATES)})
    THEN ${metadata}->>${LOST_FROM_KEY}::text ELSE ${state} END)`;
}

/**
 * What a heartbeat from a 'lost' host restores: the displaced operator state if
 * there was one, else 'ready'. Any other state is left as it is.
 */
export function stateOnHeartbeat(state: SQL = sql`${hosts.state}`, metadata: SQL = sql`${hosts.metadata}`): SQL {
  return sql`CASE WHEN ${state} = 'lost' THEN
      CASE WHEN ${metadata}->>${LOST_FROM_KEY}::text IN (${sqlList(OPERATOR_HELD_STATES)})
        THEN ${metadata}->>${LOST_FROM_KEY}::text ELSE 'ready' END
    ELSE ${state} END`;
}

/**
 * The moves a host's own credential may make on POST /internal/hosts/:id/state,
 * keyed by target and listing the EFFECTIVE states they may start from.
 *
 * - ready: the self-test passed. Never out of an operator state (see
 *   SELF_QUARANTINE_LIFT for the one exception) and never out of 'gone'.
 * - quarantined: the capability probe failed. A host may take itself out of
 *   service, but not over an operator's drain and not back from retirement.
 *   'quarantined' is listed so a repeat post is an idempotent no-op.
 *
 * 'draining' and 'gone' are not host-reportable at all: they are operator
 * decisions about the machine, not observations by it.
 */
export const HOST_REPORTED_TRANSITIONS = {
  ready: ['installing', 'verifying', 'ready', 'lost'],
  quarantined: ['installing', 'verifying', 'ready', 'lost', 'quarantined'],
} as const satisfies Record<string, readonly HostState[]>;
export type HostReportedState = keyof typeof HOST_REPORTED_TRANSITIONS;

export function isHostReportedState(s: string): s is HostReportedState {
  return Object.prototype.hasOwnProperty.call(HOST_REPORTED_TRANSITIONS, s);
}

/** The quarantine a host set on itself, which its own recovery may lift. */
const SELF_QUARANTINE_LIFT = sql`(${effectiveHostState()} = 'quarantined' AND ${hosts.metadata}->>'selfQuarantined' = 'true')`;

/**
 * Move a host to `to` if, and only if, its effective state is in `from` — one
 * conditional UPDATE, so the database decides and an operator write landing
 * between a read and this write cannot be clobbered.
 *
 * Returns the row's state after the write, or null when nothing moved (the host
 * is absent or in a state `from` does not allow).
 */
export async function transitionHost(
  database: any,
  id: string,
  to: HostState,
  opts: {
    from: readonly HostState[];
    /** Also allow leaving a quarantine the host set on itself. */
    orSelfQuarantined?: boolean;
    metadata?: SQL;
  },
): Promise<string | null> {
  const fromOk = sql`${effectiveHostState()} IN (${sqlList(opts.from)})`;
  const allowed = opts.orSelfQuarantined ? sql`(${fromOk} OR ${SELF_QUARANTINE_LIFT})` : fromOk;
  const set: Record<string, unknown> = { state: to };
  if (opts.metadata) set.metadata = opts.metadata;
  const rows = await database.update(hosts).set(set)
    .where(and(eq(hosts.id, id), allowed))
    .returning({ state: hosts.state });
  return rows[0]?.state ?? null;
}
