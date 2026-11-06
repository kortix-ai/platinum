// host_commands.status: the one place that says which values exist.
//
//   pending ──claim──▶ in_progress ──completion──▶ done | failed
//      ▲                    │
//      └── reaper / agent-restart release (attempts left) ──┘
//                           └── reaper / agent-restart release (none left) ──▶ failed
//
// The claim (hostCommandClaim.ts) is the only pending -> in_progress writer.
// A failed completion with attempts left re-queues under a ROTATED id
// (POST /commands/complete), so a stale report for the old id matches nothing.

import { sql } from 'drizzle-orm';

/** Every value a current writer puts in host_commands.status. */
export const HOST_COMMAND_STATUSES = ['pending', 'in_progress', 'done', 'failed'] as const;
export type HostCommandStatus = (typeof HOST_COMMAND_STATUSES)[number];

/**
 * Statuses that end a command, for READERS. 'timeout' and 'cancelled' are no
 * longer written by anything, but rows older than this module may hold them and
 * there is no migration rewriting those rows, so readers keep treating them as
 * terminal. Writers must use HOST_COMMAND_STATUSES.
 */
export const HOST_COMMAND_TERMINAL_STATUSES = ['done', 'failed', 'timeout', 'cancelled'] as const;

/** `('done','failed','timeout','cancelled')`, for `status IN ${...}`. */
export const HOST_COMMAND_TERMINAL_SQL = sql.raw(`(${HOST_COMMAND_TERMINAL_STATUSES.map((s) => `'${s}'`).join(',')})`);
