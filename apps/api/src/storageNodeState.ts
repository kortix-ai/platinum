// The storage-node state machine, as one table.
//
// cache_nodes has four states and no grammar: every route sets whatever it
// likes and the CHECK constraint is the only thing that notices. That works
// there because a cache node is disposable — the worst a wrong transition
// costs is a region falling through to object storage.
//
// A storage node has more lifecycle than that — a join phase, a fault phase, an
// operator-asserted absence — so the transitions are written down once, here,
// and every route asks this file rather than assigning a string. The CHECK
// constraint on storage_nodes.state admits the alphabet; this is the grammar.
//
// NONE OF THESE STATES IS ABOUT DATA SAFETY. A storage node is a disposable
// read accelerator (ADR-002): object storage holds every byte it serves, so no
// transition here can lose anything and none of them needs to wait for
// anything. That is why `draining` is not a slow state with a completion
// condition, and why `disabled` and `removed` are reachable from it at any
// moment rather than only once it has emptied.
//
//   registering  the column default. A row only ever exists after /register,
//                so nothing should observe it — it is retained so the table
//                matches cache_nodes and so a hand-inserted row is legible.
//   joining      registered, credential minted, has NOT yet proven it can
//                serve. Never a placement candidate. This is the state that
//                does not exist for cache nodes, and its absence there is why
//                a half-installed cache node enters topology as `ready` with
//                a null heartbeat and is kept out only by a freshness filter.
//   ready        serving, beating, eligible for placement.
//   degraded     serving, beating, but reporting a fault (see
//                storageNodeTopology's hysteresis). Still answering reads it
//                can serve; never a candidate for new ones.
//   draining     out of topology deliberately: no new read is routed here and
//                placements move elsewhere. NOT "flush before we lose it" —
//                there is nothing to flush, and nothing to wait for. The node
//                keeps answering requests already in flight, which is the only
//                thing a hard stop would break, and may be disabled or deleted
//                at any point during it.
//   offline      an operator asserting the box is gone. Distinct from a stale
//                heartbeat, which is an observation — this is a decision, and
//                it stops the stale watch paging about a node somebody already
//                knows about.
//   disabled     credential revocation. Terminal for the credential; the only
//                way back is a fresh enrollment token.
//   removed      retired. Retained so an id that appears in an audit row still
//                resolves to something.

export const STORAGE_NODE_STATES = [
  'registering', 'joining', 'ready', 'degraded', 'draining', 'offline', 'disabled', 'removed',
] as const;

export type StorageNodeState = typeof STORAGE_NODE_STATES[number];

export function isStorageNodeState(v: unknown): v is StorageNodeState {
  return typeof v === 'string' && (STORAGE_NODE_STATES as readonly string[]).includes(v);
}

/**
 * Every legal move. Read as "from -> the set it may become".
 *
 * Two properties are deliberate and are asserted by the tests rather than left
 * to the reader:
 *
 *   - `removed` has no outgoing edges. A retired id is never reanimated; a
 *     replacement box gets a new id, which is what keeps an audit trail
 *     answerable.
 *   - `disabled` may only become `removed`. /disable revoked every credential
 *     the node had, so any other outgoing edge would put a node back in
 *     service with nothing to authenticate as — the failure cache nodes hit,
 *     where PATCH could move a disabled node to `ready` and produce a row that
 *     looked live and could never beat.
 */
const TRANSITIONS: Record<StorageNodeState, readonly StorageNodeState[]> = {
  registering: ['joining', 'disabled', 'removed'],
  joining:     ['ready', 'degraded', 'draining', 'offline', 'disabled', 'removed'],
  ready:       ['degraded', 'draining', 'offline', 'disabled', 'removed'],
  degraded:    ['ready', 'draining', 'offline', 'disabled', 'removed'],
  draining:    ['ready', 'degraded', 'offline', 'disabled', 'removed'],
  // A box an operator marked gone can come back, but it re-enters through the
  // join phase and has to prove itself again — never straight to `ready`.
  offline:     ['joining', 'disabled', 'removed'],
  disabled:    ['removed'],
  removed:     [],
};

export function storageNodeCanTransition(from: string, to: string): boolean {
  if (!isStorageNodeState(from) || !isStorageNodeState(to)) return false;
  if (from === to) return true;                        // an idempotent re-assert
  return TRANSITIONS[from].includes(to);
}

export function storageNodeNextStates(from: StorageNodeState): readonly StorageNodeState[] {
  return TRANSITIONS[from];
}

/**
 * The states an admin may PATCH a node into directly.
 *
 * `disabled` and `removed` are absent on purpose: both are credential-bearing
 * decisions with their own routes (POST .../disable, DELETE) and their own
 * audit actions, so a generic PATCH that could reach them would make the
 * audit trail ambiguous about how a node was retired. `joining` is absent
 * because it is something registration does, not something an operator asserts.
 */
export const STORAGE_NODE_ADMIN_SETTABLE_STATES = ['ready', 'degraded', 'draining', 'offline'] as const;

/**
 * Can this node still answer a read that reaches it?
 *
 * Deliberately wider than placement eligibility, and for a narrower reason than
 * it looks. Nothing is at risk either way — object storage holds every byte
 * (ADR-002) — so this is not about availability of data, it is about not
 * failing requests that are already in flight. A draining or degraded node
 * that hung up mid-response would turn an orderly withdrawal into errors for
 * callers who could simply have been served.
 */
export function storageNodeShouldServeData(state: string): boolean {
  return state === 'ready' || state === 'degraded' || state === 'draining';
}

/**
 * Should new reads be routed here? Strictly `ready`; freshness is checked
 * separately, in storageNodeTopology.
 */
export function storageNodeAcceptsPlacement(state: string): boolean {
  return state === 'ready';
}
