// Owner tags on browsers and saved profiles.
//
// A platform customer runs all of its own users under one organization and one
// API key, so nothing in a browser or a profile says which of its users it
// belongs to. `metadata` is that link: free-form string tags set at create,
// returned on every read, and the `metadata[key]=value` filter both lists take,
// so one end user's browsers and profiles are one list call away.
//
// The size cap is the one sandboxes' metadata has (callerMetadata.ts); keys and
// values are strings, so a tag reads back exactly as it was written and a
// filter is an exact match.

import { z } from 'zod';
import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { METADATA_TOO_LARGE, metadataFits } from '../callerMetadata';

export const METADATA_MAX_KEYS = 50;
export const METADATA_KEY_MAX = 64;
export const METADATA_VALUE_MAX = 512;
/** A list filters on at most this many keys at once. */
export const METADATA_FILTER_MAX_KEYS = 5;

const KEY_RE = /^[A-Za-z0-9_.:-]+$/;
const KEY_MSG = `a metadata key is 1-${METADATA_KEY_MAX} of A-Z a-z 0-9 _ . : -`;
// Not empty: clients drop an empty query value, and a filter dropped on the way lists every row.
const VALUE_MSG = `a metadata value is 1-${METADATA_VALUE_MAX} characters`;

export type Metadata = Record<string, string>;

const MetadataKey = z.string().min(1, KEY_MSG).max(METADATA_KEY_MAX, KEY_MSG).regex(KEY_RE, KEY_MSG);

/** What a create (or a profile update) may carry as `metadata`. */
export const MetadataBody = z.record(MetadataKey, z.string().min(1, VALUE_MSG).max(METADATA_VALUE_MAX, VALUE_MSG))
  .refine((m) => Object.keys(m).length <= METADATA_MAX_KEYS, { message: `at most ${METADATA_MAX_KEYS} metadata keys` })
  .refine(metadataFits, { message: METADATA_TOO_LARGE });

/**
 * Keys only the SDK compatibility layer writes (compat/browsers/core/mapping.ts BOOK): a vendor
 * session's bookkeeping, such as the profile its release saves into. A native create or profile
 * update carrying one is refused, so no browser holds compat state the compat layer did not set;
 * the layer's own requests are in-process (internalRequest.ts) and pass.
 */
export const RESERVED_METADATA_PREFIX = 'pt.compat.';
export const reservedMetadataKeys = (m: Metadata | null | undefined): string[] =>
  Object.keys(m ?? {}).filter((k) => k.startsWith(RESERVED_METADATA_PREFIX));
export const reservedMetadataRefusal = (keys: string[]) => ({
  error: `metadata: keys starting with "${RESERVED_METADATA_PREFIX}" are reserved for the SDK compatibility layer (${keys.slice(0, 5).join(', ')})`,
  code: 'bad_request',
});

/** The stored tags as reads show them: `{}` for a row that has none. */
export const metadataView = (m: Metadata | null | undefined): Metadata => m ?? {};

/**
 * The `metadata[key]=value` pairs of a list's query (Hono's `c.req.queries()`):
 * a row is listed only when its metadata has every pair, each value exactly.
 * Any other spelling of a metadata parameter is refused, never ignored: a filter
 * dropped in silence would answer with every user's rows.
 */
export function metadataFilter(queries: Record<string, string[]>): { match: Metadata } | { error: string } {
  const match: Metadata = {};
  for (const [name, values] of Object.entries(queries)) {
    if (name !== 'metadata' && !name.startsWith('metadata[')) continue;
    const key = /^metadata\[(.*)\]$/.exec(name)?.[1];
    if (key === undefined) return { error: `${name}: filter on metadata as metadata[key]=value` };
    if (!MetadataKey.safeParse(key).success) return { error: `metadata[${key}]: ${KEY_MSG}` };
    if (values.length !== 1) return { error: `metadata[${key}]: give one value` };
    if (!values[0] || values[0].length > METADATA_VALUE_MAX) return { error: `metadata[${key}]: ${VALUE_MSG}` };
    match[key] = values[0];
  }
  if (Object.keys(match).length > METADATA_FILTER_MAX_KEYS) {
    return { error: `at most ${METADATA_FILTER_MAX_KEYS} metadata filters at once` };
  }
  return { match };
}

/** The condition a match adds to a list's WHERE (jsonb containment), or undefined for none. */
export function metadataWhere(column: AnyColumn, match: Metadata): SQL | undefined {
  return Object.keys(match).length ? sql`${column} @> ${JSON.stringify(match)}::jsonb` : undefined;
}
