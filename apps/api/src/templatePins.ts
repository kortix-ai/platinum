// One source of truth for "which sandboxes PIN a template", shared by
// DELETE /v1/templates/:id and the reconciler's retention sweep so the refusal
// and the reaper can never drift into disagreeing about the same row.
//
// WHY THIS EXISTS (template-quota deadlock, 2026-09-21). The delete guard
// counted EVERY non-deleted sandbox as a pin. Measured on prod that day, one
// organization (50/50 base templates, quota exhausted, every deploy refused with
// 429 org_template_quota_exceeded) could not delete a single one of its 41 app
// templates: each was held by exactly one sandbox, 33 of them ARCHIVED. The
// fleet-wide shape was the same — 746 of 1085 ready templates (69%) were pinned
// only by sandboxes that were not running, locking 12 TB.
//
// A sandbox pins its template only while it could still need the template's
// ROOTFS. Creation reflinks that rootfs into vms/<id>/; from that moment the box
// owns its own inode and the template dir is dead weight to it. Two classes
// provably never read it again, and neither may hold a quota slot hostage:
//
//   1. failed-start rows that NEVER ran (started_at IS NULL) — corpses kept for
//      audit, no disk, not retryable. Pre-existing carve-out, unchanged.
//   2. ARCHIVED rows. An archive is SELF-CONTAINED: `sandbox.unarchive`
//      downloads archive/<id>.tar.zst and extracts it straight into vms/<id>/,
//      and never opens the template — see the `case "sandbox.unarchive"` block
//      in hosts/host-agent/cmd/host-agent/main.go. gc.go's pinLocal note reaches
//      the same conclusion from the chunk side and PROVED it on dev 2026-08-03:
//      5,053 chunks / 5 GiB physically deleted underneath an archived box, then
//      restored — marker file intact.
//
// WHAT A DELETE STILL LEAVES INTACT, which is why (2) is safe rather than merely
// convenient: the template ROW survives as state='deprecated'. Billing, audit and
// every templateId lookup still resolve it — including the reconciler's
// phantom-restore, which selects the row by id with no state filter. Only the
// rootfs DIR is evicted from hosts, and an archived box has no claim on it.
//
// NOT carved out, deliberately: `stopped`. A stopped box's disk-only stop leaves
// its rootfs in vms/<id>/ on a specific host and its resume path is a different
// animal from unarchive. It is a small population (2 of the 41 above) and there
// is no equivalent proof for it, so it keeps pinning until someone produces one.

import { sql } from 'drizzle-orm';
import { TEMPLATE_RECOVERABLE_RUNTIMES } from './cellStorage';

// Sandbox states that never need the template rootfs again. Exported as data so
// a test can assert the list rather than re-parse the SQL.
export const NON_PINNING_SANDBOX_STATES = ['archived'] as const;

const NON_PINNING_SQL = sql.join(
  NON_PINNING_SANDBOX_STATES.map((s) => sql`${s}`),
  sql`, `,
);

// Drizzle predicate over the bare `sandboxes` table: true for a row that PINS
// its template. Compose as:
//   WHERE template_id = ${id} AND ${SANDBOX_PINS_TEMPLATE}
// Unqualified column names, so the caller must not alias the table.
export const SANDBOX_PINS_TEMPLATE = sql`(
  deleted_at IS NULL
  AND state NOT IN (${NON_PINNING_SQL})
  AND NOT (state = 'failed-start' AND started_at IS NULL)
)`;

// WHAT AN EXPLICIT DELETE COUNTS: the same, minus CELLS.
//
// A cell's rootfs is a cache: its state lives in its fleet's bucket folder, and
// every fresh boot it can get (POST /v1/sandboxes/:id/recreate, the reconciler's
// host-loss recreate) boots the CURRENT runner template, not the one it was
// created from (cellRecreate.ts). A running or stopped cell boots its own
// reflinked disk, which a template eviction does not touch. So a cell never
// needs its template's rootfs again, and counting it as a pin made a runner
// impossible to replace: prod 2026-11-14, the global pt-celld could not be
// deleted while its one cell lived, and only one live global row per name is
// allowed (templates_global_name_live_idx), so the fixed celld could not be
// built beside it either.
//
// ONLY for DELETE /v1/templates/:id, a deliberate act. The retention sweep keeps
// SANDBOX_PINS_TEMPLATE: an automatic sweep must never retire an org's only
// runner template while its cells run, because that org's next cell would then
// get a different runner (or none) without anyone having decided it.
export const SANDBOX_PINS_TEMPLATE_AGAINST_DELETE = sql`(
  ${SANDBOX_PINS_TEMPLATE}
  AND runtime NOT IN (${sql.join(TEMPLATE_RECOVERABLE_RUNTIMES.map((r) => sql`${r}`), sql`, `)})
)`;
