// host_commands.status: the one place that says which values exist.
//
//   pending ──claim──▶ in_progress ──completion──▶ done | failed
//      ▲                    │
//      └── reaper / agent-restart release (attempts left) ──┘
//                           └── reaper / agent-restart release (none left) ──▶ failed
//   pending ──a start takes back its sandbox's archive──▶ cancelled
//
// The claim (hostCommandClaim.ts) is the only pending -> in_progress writer.
// A failed completion with attempts left re-queues under a ROTATED id
// (POST /commands/complete), so a stale report for the old id matches nothing.

import { sql } from 'drizzle-orm';


/**
 * Statuses that end a command, for READERS. 'cancelled' is written for an archive
 * that a start took back before a host was handed it (sandboxArchiveAdmission.ts).
 * 'timeout' is no longer written by anything, but a row older than this module
 * may hold it, so readers keep treating it as terminal.
 */
const HOST_COMMAND_TERMINAL_STATUSES = ['done', 'failed', 'timeout', 'cancelled'] as const;

/** `('done','failed','timeout','cancelled')`, for `status IN ${...}`. */
export const HOST_COMMAND_TERMINAL_SQL = sql.raw(`(${HOST_COMMAND_TERMINAL_STATUSES.map((s) => `'${s}'`).join(',')})`);
