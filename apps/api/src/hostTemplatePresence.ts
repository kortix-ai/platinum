// A HOST'S TEMPLATE PRESENCE IN ITS OWN COLUMN (flags.host_template_presence_column, off by default).
//
// WHY. The heartbeat's templatePresence (every template directory on the host, with
// hasRootfs) is nearly all of hosts.metadata: prod us-east 2026-12-22, 191,342 of the
// ~197,000 characters on one host. Postgres stores a jsonb value as one datum, so every
// statement that reads ANY metadata key (the reservation's pick and apply, its RETURNING
// host facts, the spawn's placed reads, the ranking, the health gates) unpacks the whole
// thing, and every beat rewrites it all (cpu_used_at changes each beat). Local PG16 with
// 1,300 presence entries: a 16-reservation batch took 22 ms of server time, 4 ms with the
// presence out of the metadata.
//
// WHAT. With the flag, a beat that carries templatePresence writes it to
// hosts.template_presence and removes it from metadata, in the same UPDATE; without
// it, the beat writes it into metadata as before and clears the column. Every reader
// reads the presence through templatePresenceSql / templatePresenceOf: the metadata
// key when it is there, else the column.
//
// WHY METADATA FIRST, AND WHY THIS IS SAFE WHILE CONTROL PLANES DIFFER (a rolling
// deploy, or us-east's two nodes briefly on different releases). Exactly one of the
// two holds a fresh presence after any beat:
//  - a beat through this release with the flag on: the column, and metadata has none;
//  - a beat through this release with the flag off: metadata, and the column is NULL;
//  - a beat through an older release: metadata (fresh); the column, if a flag-on beat
//    left one, is older, and metadata wins.
// A beat that carries no presence leaves both alone (an older release merges only the
// keys it changed, and never re-adds the key). So a reader of this release always sees
// the newest presence. A reader of an OLDER release reads metadata only: it sees no
// presence on a host whose last presence beat went through a flag-on node. So the flag
// is turned on only once every control-plane node runs this release, and off before a
// node is rolled back below it; turning it off moves each host's presence back into
// metadata on its next presence beat (~30 s).
import { sql, type SQL } from 'drizzle-orm';

/** The host row's template presence (jsonb, or NULL), from `metadata` (its jsonb) or `column` (template_presence). */
export const templatePresenceSql = (metadata: SQL, column: SQL): SQL =>
  sql`COALESCE(${metadata}->'templatePresence', ${column})`;

/** The same rule for a host row read into the process. */
export function templatePresenceOf(metadata: unknown, column: unknown): unknown {
  const m = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).templatePresence : undefined;
  return m ?? column ?? undefined;
}

/** A host row's metadata with its template presence in it, wherever it is stored (for responses that show metadata). */
export function metadataWithPresence(metadata: unknown, column: unknown): Record<string, unknown> {
  const m = metadata && typeof metadata === 'object' ? { ...(metadata as Record<string, unknown>) } : {};
  const p = templatePresenceOf(metadata, column);
  if (p !== undefined && p !== null) m.templatePresence = p;
  return m;
}
