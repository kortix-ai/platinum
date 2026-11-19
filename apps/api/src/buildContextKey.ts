// Build-context keys, bound to the org that asked for them.
//
// POST /v1/templates/from-build/presign mints the object key a client uploads a
// build context (or a /from-patch file) to; /from-build, /from-patch and an
// app's `source` take that key back. They took ANY build-contexts/ key, so an
// org that learned another org's key (it is in that org's presign response and
// its audit rows) could build or patch from the other org's upload.
//
// A key minted now names its org without saying which:
//
//   build-contexts/<ulid>-<tag>.tar.gz
//   tag = first 16 hex of HMAC-SHA256(K, orgId + ':' + ulid)
//
// K is derived from PT_BAUTH_SECRET under its own label: the root and the
// domain-separation discipline workerStorage.ts and inferenceModels.ts use, so
// every CP process that shares the secret derives the same tag and nothing is
// stored. Rotating PT_BAUTH_SECRET refuses tagged keys minted before it, which
// includes the source of an app built from one: redeploy it from a new upload.
//
// A LEGACY key, build-contexts/<ulid>.tar.gz with no tag, is still accepted
// from any org: it is 80 random bits, and existing apps store one as their
// source. The binding applies to keys minted from this change on. Every other
// key under build-contexts/ is accepted as before, except one with a "/" or a
// ".." after the prefix, which no presign ever minted.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ulid } from 'ulid';
import { z } from 'zod';

export const BUILD_CONTEXT_PREFIX = 'build-contexts/';
const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
export const TAGGED_CONTEXT_RE = new RegExp(`^build-contexts/(${ULID})-([0-9a-f]{16})\\.tar\\.gz$`);
export const LEGACY_CONTEXT_RE = new RegExp(`^build-contexts/${ULID}\\.tar\\.gz$`);

/** The refusal body for a tagged key minted for another org. */
export const FOREIGN_CONTEXT_KEY = { error: 'build context key does not belong to this organization', code: 'bad_request' } as const;

const LABEL = 'platinum/build-context-key/v1';
const DEV_ROOT = 'dev-build-context-root-change-in-production';
function tagKey(): Buffer {
  const s = process.env.PT_BAUTH_SECRET;
  if (s) return createHmac('sha256', s).update(LABEL).digest();
  if (process.env.PT_PRODUCTION === '1') throw new Error('PT_BAUTH_SECRET is required to mint build-context keys');
  return createHmac('sha256', DEV_ROOT).update(LABEL).digest();
}

export function buildContextTag(orgId: string, id: string): string {
  return createHmac('sha256', tagKey()).update(`${orgId}:${id}`).digest('hex').slice(0, 16);
}

/** A new upload key for `orgId`. */
export function mintBuildContextKey(orgId: string, id: string = ulid()): string {
  return `${BUILD_CONTEXT_PREFIX}${id}-${buildContextTag(orgId, id)}.tar.gz`;
}

/**
 * True when `key` is a tagged key minted for an org other than the caller's.
 * Admins may name any key. Untagged keys are not checked (header).
 */
export function isForeignBuildContextKey(auth: { orgId?: string | null; role?: string | null }, key: string): boolean {
  if (auth.role === 'admin') return false;
  const m = TAGGED_CONTEXT_RE.exec(key);
  if (!m) return false;
  const want = Buffer.from(buildContextTag(String(auth.orgId ?? ''), m[1]!));
  return !timingSafeEqual(want, Buffer.from(m[2]!));
}

/** The zod field for a build-context key: the prefix, then no "/" and no "..". */
export function buildContextKeyField(prefixMessage?: string) {
  return z.string().min(1).max(256)
    .regex(/^build-contexts\//, prefixMessage)
    .refine((k) => !k.slice(BUILD_CONTEXT_PREFIX.length).includes('/'), 'must not contain "/" after build-contexts/')
    .refine((k) => !k.includes('..'), 'must not contain ".."');
}
