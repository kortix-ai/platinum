// The topup_attempts state machine: the one place its states and legal moves
// are written down.
//
//   pending ──► processing ──► succeeded
//      │            │  ▲ (unknown outcome: stays processing)
//      │            ├──┘
//      │            ├──► requires_action ──► failed | canceled | succeeded
//      │            ├──► failed ───────────► succeeded
//      └────────────┴──► canceled ─────────► succeeded
//
// succeeded is the only state with no way out. failed and canceled have exactly
// one: Stripe proving the charge went through after all (a reaper read, a late
// payment_intent.succeeded). That is not a regression, it is the record catching
// up with money that already moved, and the ledger key `topup:<attempt>` grants
// it exactly once. Everything else that arrives after a terminal state (a stale
// decline, a transient error surfacing after the webhook settled the attempt) is
// refused here, in SQL, so no caller has to remember to check.
//
// The in-flight states (pending, processing) are the ones the partial unique
// topup_attempts_one_inflight_idx covers. Moving an attempt back into them from
// anywhere outside them would re-hold the org's one slot for a charge that is
// already settled, which is why processing accepts only itself and pending.

import { sql, type SQL } from 'drizzle-orm';

export const TOPUP_ATTEMPT_STATES = [
  'pending', 'processing', 'succeeded', 'failed', 'requires_action', 'canceled',
] as const;
export type AttemptState = (typeof TOPUP_ATTEMPT_STATES)[number];

/** The states that hold the org's one in-flight slot (topup_attempts_one_inflight_idx). */
export const IN_FLIGHT_STATES: readonly AttemptState[] = ['pending', 'processing'];

/** Legal predecessors of each state. pending has none: it is only ever INSERTed. */
export const ALLOWED_FROM: Record<AttemptState, readonly AttemptState[]> = {
  pending: [],
  processing: ['pending', 'processing'],
  requires_action: ['pending', 'processing', 'requires_action'],
  failed: ['pending', 'processing', 'requires_action'],
  canceled: ['pending', 'processing', 'requires_action'],
  succeeded: ['pending', 'processing', 'requires_action', 'failed', 'canceled'],
};

export function isAttemptState(s: unknown): s is AttemptState {
  return typeof s === 'string' && (TOPUP_ATTEMPT_STATES as readonly string[]).includes(s);
}

export function canMoveAttempt(from: AttemptState, to: AttemptState): boolean {
  return ALLOWED_FROM[to].includes(from);
}

// States are rendered as LITERALS, not bind parameters. They come from the closed
// set above (asserted at runtime too), so this cannot inject, and it keeps the
// statements readable in pg_stat_statements and in the unit suites' SQL matchers.
function lit(s: AttemptState): SQL {
  if (!isAttemptState(s)) throw new Error(`not a topup attempt state: ${String(s)}`);
  return sql.raw(`'${s}'`);
}

/** `'a', 'b'` for an IN list. */
export function attemptStateList(states: readonly AttemptState[]): SQL {
  if (!states.length) throw new Error('empty topup attempt state list');
  return sql.join(states.map(lit), sql`, `);
}

type Executor = { execute: (q: any) => Promise<any> };

/**
 * Move one attempt to `to`, but only from a legal predecessor (narrowed further
 * by `opts.from` when the caller knows more). `set` is the extra assignments, as
 * a fragment ending in a comma or empty; it must not read `state` (the row is
 * joined to its own locked previous version, so a bare `state` is ambiguous).
 *
 * Returns whether the row moved and the state it moved from. Not moving is not an
 * error: it means the attempt was already somewhere this move may not follow.
 */
export async function moveAttempt(
  x: Executor, attemptId: string, to: AttemptState, set: SQL = sql``,
  opts: { from?: readonly AttemptState[]; where?: SQL } = {},
): Promise<{ moved: boolean; prev: AttemptState | null }> {
  const from = (opts.from ?? ALLOWED_FROM[to]).filter((s) => ALLOWED_FROM[to].includes(s));
  if (!from.length) return { moved: false, prev: null };
  const rows = await x.execute(sql`
    WITH prev AS (SELECT state FROM topup_attempts WHERE id = ${attemptId} FOR UPDATE)
    UPDATE topup_attempts t
       SET state = ${lit(to)}, ${set} updated_at = now()
      FROM prev
     WHERE t.id = ${attemptId}
       AND prev.state IN (${attemptStateList(from)})
       ${opts.where ? sql`AND ${opts.where}` : sql``}
    RETURNING t.id, prev.state AS prev_state
  `) as any[];
  if (!rows.length) return { moved: false, prev: null };
  const prev = rows[0].prev_state;
  return { moved: true, prev: isAttemptState(prev) ? prev : null };
}
