// The sandbox lifecycle (`sandboxes.state`): the one list of its states, the
// named subsets the code keys on, and the transitions it allows.
//
// The column is bare text with no CHECK, written from dozens of sites (route
// claims and rollbacks, host completions, reconciler reapers). Each site used to
// carry its own idea of the alphabet, and the public API enum promised three
// states nothing ever writes. This module is that idea, once. A write that moves
// a row out of a state it read earlier goes through transitionSandboxState, which
// re-checks that state (and the tombstone) in the UPDATE itself: a rollback that
// only says `WHERE id` overwrites whoever moved the row in between (prod
// 2026-10-13: a failed relocation wrote 'stopped' unconditionally; a DELETE
// landing mid-request was turned back into a 'stopped'+deleted zombie).

import { sql } from 'drizzle-orm';
import { sandboxes } from './db/schema';

/** Every state a sandbox row is written with. */
export const SANDBOX_STATES = [
  'provisioning', 'starting', 'running', 'stopping', 'stopped', 'resuming', 'restoring',
  'migrating', 'archiving', 'archived', 'unarchiving', 'failed-start', 'deleted',
] as const;
export type SandboxState = (typeof SANDBOX_STATES)[number];

/**
 * In the public API's state enum, and never written to a row. They stay in the
 * enum because published SDKs match on them (failed-provision and lost are
 * terminal in the TS and Python clients): dropping them is a breaking change
 * for nothing. A consumer can simply never see them.
 */
export const API_ONLY_SANDBOX_STATES = ['pending', 'failed-provision', 'lost'] as const;

/** The public enum (openapi/registry.ts), in its published order. */
export const API_SANDBOX_STATES = [
  'pending', 'provisioning', 'starting', 'running', 'stopping',
  'stopped', 'resuming', 'restoring', 'migrating', 'archiving',
  'archived', 'unarchiving', 'failed-provision',
  'failed-start', 'lost', 'deleted',
] as const;

const WRITTEN: ReadonlySet<string> = new Set(SANDBOX_STATES);
export const isSandboxState = (s: unknown): s is SandboxState => typeof s === 'string' && WRITTEN.has(s);

/** A cell's celld runs, or is about to (workerFleetHost.ts). A stopped box holds nothing live. */
export const LIVE_SANDBOX_STATES = [
  'provisioning', 'starting', 'running', 'resuming', 'restoring', 'migrating',
] as const satisfies readonly SandboxState[];

/**
 * Compute is billed: the guest is up. 'stopping' too, deliberately — the guest
 * lives until the host confirms the stop (billingFinalize.ts).
 */
export const BILLABLE_COMPUTE_STATES = ['running', 'stopping'] as const satisfies readonly SandboxState[];

/**
 * No further transition is expected without a caller acting. 'deleted' is the
 * only true end (and even it can be undone by restore-from-backup);
 * 'failed-start' waits for a /start, a restore or the sweep. The API-only
 * failure states are terminal for the clients that know them.
 */
export const TERMINAL_SANDBOX_STATES = ['failed-start', 'deleted'] as const satisfies readonly SandboxState[];
export const TERMINAL_API_SANDBOX_STATES = ['failed-provision', 'failed-start', 'lost', 'deleted'] as const;

/**
 * /start claims a row from these. 'failed-start' only when it once ran
 * (started_at set): a box that never booted has nothing to start from. The SQL
 * claim carries that extra clause; this list is the state part of it.
 */
export const STARTABLE_SANDBOX_STATES = ['stopped', 'archived', 'failed-start'] as const satisfies readonly SandboxState[];

/** /resume claims a row from these. */
export const RESUMABLE_SANDBOX_STATES = ['stopped', 'archived'] as const satisfies readonly SandboxState[];

/** A start is in flight: a second /start joins it. */
export const START_JOINABLE_STATES = ['starting', 'unarchiving', 'resuming'] as const satisfies readonly SandboxState[];

/** Transient: a /start is told to retry once it settles. */
export const START_TRANSIENT_STATES = ['stopping', 'archiving', 'migrating', 'provisioning'] as const satisfies readonly SandboxState[];

/**
 * from -> the states a write may move it to. Every writer in the tree is one of
 * these edges; the comment on each names who takes it. Two edges hold from
 * every state and are folded in below rather than repeated: DELETE (-> stopping,
 * or -> deleted when nothing runs) and restore-from-backup (-> restoring).
 */
const EDGES: Record<SandboxState, readonly SandboxState[]> = {
  // create completion, the reconciler's never-transitioned reap, failover
  provisioning: ['running', 'failed-start', 'stopped', 'provisioning'],
  // start completion, claim give-backs (to the state the claim came from),
  // reapers, a root-volume start's cold boot (-> provisioning)
  starting: ['running', 'stopped', 'archived', 'failed-start', 'starting', 'provisioning'],
  // clone/fork/snapshot-restore completion, reapers
  resuming: ['running', 'stopped', 'failed-start'],
  // restore completion, the restore-exhausted reap
  restoring: ['running', 'failed-start', 'stopped', 'provisioning'],
  // stop admission, migration, crash detection, host completions
  running: ['stopping', 'migrating', 'failed-start', 'running', 'stopped'],
  // stop completion; a failed stop leaves the guest running
  stopping: ['stopped', 'running', 'failed-start', 'stopping'],
  // /start, /resize, /resume claims, archive admission, migration; a late boot completion
  stopped: ['starting', 'archiving', 'migrating', 'running', 'failed-start', 'stopped'],
  // migrateSandbox's writeLive and the 900 s reaper
  migrating: ['migrating', 'stopped', 'starting', 'running', 'failed-start'],
  // archive completion and reaper
  archiving: ['archived', 'stopped'],
  // /start and /resume claims
  archived: ['unarchiving', 'archived'],
  // the restore landed (-> stopped), a give-back, the re-claim to start, a
  // root-volume start's cold boot
  unarchiving: ['stopped', 'archived', 'starting', 'failed-start', 'provisioning'],
  // a /start of a box that once ran, /resize, the IP-conflict convert, a late boot
  'failed-start': ['starting', 'stopped', 'running', 'failed-start'],
  // a tombstone is converged, or undone by restore-from-backup (below)
  deleted: ['deleted'],
};

export const SANDBOX_TRANSITIONS: Readonly<Record<SandboxState, ReadonlySet<SandboxState>>> = Object.fromEntries(
  SANDBOX_STATES.map((from) => [from, new Set<SandboxState>([...EDGES[from], 'stopping', 'deleted', 'restoring'])]),
) as any;

export const canTransition = (from: string, to: string): boolean =>
  isSandboxState(from) && isSandboxState(to) && SANDBOX_TRANSITIONS[from].has(to);

/** Every state `to` may be entered from. */
export const statesInto = (to: SandboxState): SandboxState[] =>
  SANDBOX_STATES.filter((from) => SANDBOX_TRANSITIONS[from].has(to));

/** What a host may report in a command completion (the host agent writes no other). */
export const HOST_REPORTED_SANDBOX_STATES = ['running', 'stopped', 'failed-start', 'archived', 'deleted'] as const satisfies readonly SandboxState[];

/**
 * The states a host's completion report may move a row out of. The host's word
 * is about the VM it ran, so it may not move a row whose bytes it no longer
 * holds: an archive (S3 owns the image; only the archive's own completion,
 * fenced to that command, ends 'archiving'), or a tombstone (except to confirm
 * it as 'deleted'). Everything else is the existing per-op fences' job.
 */
export function hostReportFromStates(to: string): SandboxState[] | null {
  if (!(HOST_REPORTED_SANDBOX_STATES as readonly string[]).includes(to)) return null;
  if (to === 'deleted') return [...SANDBOX_STATES];
  if (to === 'archived') return ['archiving'];
  return statesInto(to as SandboxState).filter((s) => s !== 'archiving' && s !== 'archived' && s !== 'deleted');
}

export type SandboxTransition = {
  /** The state(s) the caller read or claimed. The row moves only while it is still in one. */
  from: SandboxState | readonly SandboxState[];
  to: SandboxState;
  /** A start claim's token: extract(epoch from lifecycle_claimed_at)::text as the claim returned it. */
  claimToken?: string;
  /** Default true: a tombstoned row is not moved (DELETE owns it). */
  live?: boolean;
  /** Further columns written in the same UPDATE. */
  set?: Record<string, unknown>;
};

/**
 * Move one sandbox row from `from` to `to`, and only if it is still in `from`
 * (and live, and still holding `claimToken` when given). Returns whether it
 * moved. A false means someone else owns the row now: write nothing more.
 *
 * Throws when an edge is not in SANDBOX_TRANSITIONS: that is a programming
 * error, not a race.
 */
export async function transitionSandboxState(dbOrTx: any, id: string, t: SandboxTransition): Promise<boolean> {
  const from = (typeof t.from === 'string' ? [t.from] : [...t.from]) as SandboxState[];
  for (const f of from) {
    if (!canTransition(f, t.to)) throw new Error(`sandbox transition ${f} -> ${t.to} is not allowed`);
  }
  const extra = Object.entries(t.set ?? {}).map(([col, v]) => {
    const column = (sandboxes as any)[col];
    if (!column?.name) throw new Error(`transitionSandboxState: unknown sandboxes column ${col}`);
    return sql`, ${sql.identifier(column.name)} = ${v}`;
  });
  const rows = await dbOrTx.execute(sql`
    UPDATE ${sandboxes} SET state = ${t.to} ${sql.join(extra, sql``)}
     WHERE id = ${id}
       AND state IN (${sql.join(from.map((f) => sql`${f}`), sql`, `)})
       ${t.live === false ? sql`` : sql`AND deleted_at IS NULL`}
       ${t.claimToken === undefined ? sql`` : sql`AND extract(epoch from lifecycle_claimed_at)::text = ${t.claimToken}`}
    RETURNING id`) as unknown as unknown[];
  return rows.length > 0;
}
