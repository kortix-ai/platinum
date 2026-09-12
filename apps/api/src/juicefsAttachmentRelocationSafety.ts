/**
 * A host move is permitted only for desired exports that cannot still be
 * changing on the source.  In particular, a detach that has crossed the host
 * boundary must never be rewritten to `pending`: a late successful detach
 * would otherwise be followed by a fresh target attach and resurrect a mount
 * the caller removed.
 *
 * `operationCommandId` intentionally remains on a successfully attached row
 * as durable receipt evidence, so an attached row is movable only when that
 * exact operation is terminal-successful.  An undispatched desired attach is
 * safe to carry to the target because no host has seen it yet.
 */
export function canRelocateJuicefsAttachment(input: {
  state: unknown;
  operationCommandId: unknown;
  operationState: unknown;
}): boolean {
  if (input.state === 'pending') return input.operationCommandId == null;
  return input.state === 'attached'
    && typeof input.operationCommandId === 'string'
    && input.operationCommandId.length > 0
    && input.operationState === 'succeeded';
}
