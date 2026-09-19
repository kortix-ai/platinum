// One classifier for "a LIVE volume attachment already claims this identity".
//
// WHY THIS EXISTS. `volume_attachments` carries three unique indexes that are
// not integrity checks against a bug — they are the concurrency fences the
// attach paths deliberately race against:
//
//   volume_attachments_active_sandbox_mount_uq          (sandbox, mount_path)
//   volume_attachments_active_volume_sandbox_mount_uq   (volume, sandbox, mount_path)
//   volume_attachments_one_live_rw_per_legacy_volume_uq (volume) for a live rw
//
// Losing that race is a CONFLICT, not a server fault. It is routinely reachable
// with nothing wrong anywhere: after an abrupt guest death the volume row can
// already read `available` while its attachment row is still live, so the next
// attach passes every pre-check and then collides on the index. Answering that
// with a 500 tells the caller their request broke the server, and — because
// app.onError renders `err.message` into the body — it also ships the raw
// Postgres text out of the API:
//
//   {"error":"duplicate key value violates unique constraint
//     \"volume_attachments_one_live_rw_per_legacy_volume_uq\"","code":"internal"}
//
// An index name is an internal schema identifier. It tells a client nothing it
// can act on, and it is not part of any contract we intend to keep.
//
// SCOPE, DELIBERATELY NARROW. Only the indexes above are mapped. 23505 is NOT
// blanket-mapped to 409: `volume_attachments_gateway_session_uq` means a write
// gateway session id was reused, which is a fencing failure rather than "this
// attachment already exists", and every unique index on every other table keeps
// whatever behaviour its own call site already chose. Anything unrecognised
// returns null here and falls through unchanged.

import { isUniqueViolation, pgConstraintName } from '../db/pgErrors';

/** Stable machine codes for the two conflict shapes. Clients branch on these. */
export const VOLUME_MOUNT_PATH_IN_USE = 'volume_mount_path_in_use';
export const VOLUME_IN_USE = 'volume_in_use';

type Conflict = { code: string; message: string };

// Index name -> the tenant-facing conflict it stands for. `one_live_rw_per_volume_uq`
// is the pre-0066 name of the legacy-driver rw fence; a control plane can be
// talking to a database that has not reached 0066 yet (expand-only deploys put
// code in front of migrations on the way back out), so both names are mapped.
const LIVE_ATTACHMENT_INDEXES: Record<string, Conflict> = {
  volume_attachments_active_sandbox_mount_uq: {
    code: VOLUME_MOUNT_PATH_IN_USE,
    message: 'mount path is already attached on this sandbox',
  },
  volume_attachments_active_volume_sandbox_mount_uq: {
    code: VOLUME_MOUNT_PATH_IN_USE,
    message: 'mount path is already attached on this sandbox',
  },
  volume_attachments_one_live_rw_per_legacy_volume_uq: {
    code: VOLUME_IN_USE,
    message: 'volume already has a live read-write attachment — detach it before attaching again',
  },
  volume_attachments_one_live_rw_per_volume_uq: {
    code: VOLUME_IN_USE,
    message: 'volume already has a live read-write attachment — detach it before attaching again',
  },
};

/**
 * A typed error carrying the same contract, for the paths that raise rather
 * than answer — the host command-completion replay, which has no HTTP caller
 * and whose raw driver text would otherwise land in the operator log.
 */
export class VolumeAttachmentConflictError extends Error {
  readonly code: string;
  readonly status = 409 as const;
  constructor(conflict: Conflict) {
    super(conflict.message);
    this.name = 'VolumeAttachmentConflictError';
    this.code = conflict.code;
  }
}

/**
 * The conflict a driver error stands for, or null when it is anything else.
 *
 * Reads the error through pgErrors.ts on purpose: postgres.js sets
 * `constraint_name` (not `.constraint`, not `.cause`), and a handler that
 * guesses the shape matches nothing on a real round trip while a synthetic
 * fixture keeps it green.
 *
 * Also recognises an already-classified VolumeAttachmentConflictError, so a
 * route catch answers the same 409 whether the collision reached it raw or was
 * converted at an insert site inside a shared helper.
 */
export function volumeAttachmentConflict(error: unknown): Conflict | null {
  if (error instanceof VolumeAttachmentConflictError) {
    return { code: error.code, message: error.message };
  }
  if (!isUniqueViolation(error)) return null;
  const name = pgConstraintName(error);
  if (!name) return null;
  return LIVE_ATTACHMENT_INDEXES[name] ?? null;
}

/**
 * The 409 body for a live-attachment collision, or null to leave the error on
 * its existing path. The body never carries the index name, the SQLSTATE, or
 * the driver's message.
 */
export function volumeAttachmentConflictResponse(
  error: unknown,
  extra?: Record<string, unknown>,
): { body: { error: string; code: string }; status: 409 } | null {
  const conflict = volumeAttachmentConflict(error);
  if (!conflict) return null;
  return { body: { error: conflict.message, code: conflict.code, ...(extra ?? {}) }, status: 409 };
}

/** The typed error for a live-attachment collision, or null for anything else. */
export function volumeAttachmentConflictError(error: unknown): VolumeAttachmentConflictError | null {
  const conflict = volumeAttachmentConflict(error);
  return conflict ? new VolumeAttachmentConflictError(conflict) : null;
}
