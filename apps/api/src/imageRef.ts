// The schema for an OCI image reference a caller names (template from-image,
// from-spec base, inline sandbox base, an app's image source).
//
// It was any string of 1-256 characters. No valid reference holds whitespace,
// a control character or an invisible format character, and one that held a
// newline reached the host agent's journal as a second, forged line
// (templates.go logs `image=%s`; review 2026-11-16). Prod had none in 90 days.
// The full reference grammar is left to the registry: a stricter check here
// could refuse a reference podman accepts.
import { z } from 'zod';

/** The longest reference a build takes, as it is sent there. */
export const IMAGE_REF_MAX = 256;
export const imageRefZ = z.string().min(1).max(IMAGE_REF_MAX)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u, 'an image reference has no spaces or control characters');

// The full grammar (the distribution project's), for where the answer must be certain: a
// login is given to one repository, and must go to no other.
const REGISTRY = /^(?:[a-z0-9]|[a-z0-9][a-z0-9-]*[a-z0-9])(?:\.(?:[a-z0-9]|[a-z0-9][a-z0-9-]*[a-z0-9]))*(?::[0-9]{1,5})?$/;
const PATH = /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^(?:sha256:[a-f0-9]{64}|sha512:[a-f0-9]{128})$/;

/**
 * What a reference names, written out in the one way all its spellings share: the
 * repository, `registry[:port]/path`, and the image in it. Of a tag and a digest the digest
 * counts. null for one that is not certain, or that names no tag and no digest.
 */
export function namedImage(ref: string): { repository: string; image: string } | null {
  const at = ref.indexOf('@'), digest = at < 0 ? null : ref.slice(at + 1);
  const name = at < 0 ? ref : ref.slice(0, at);
  const colon = name.lastIndexOf(':'), tagged = colon > name.lastIndexOf('/');
  const tag = tagged ? name.slice(colon + 1) : null, untagged = tagged ? name.slice(0, colon) : name;
  // The first part is a registry when no path could start so.
  const slash = untagged.indexOf('/'), first = slash < 0 ? '' : untagged.slice(0, slash);
  const own = /[.:]/.test(first) || first.toLowerCase() === 'localhost';
  let registry = own ? first.toLowerCase() : 'docker.io', path = own ? untagged.slice(slash + 1) : untagged;
  if (registry === 'index.docker.io') registry = 'docker.io';
  if (registry === 'docker.io' && !path.includes('/')) path = `library/${path}`;
  if (!REGISTRY.test(registry) || !PATH.test(path) || (tag !== null && !TAG.test(tag)) || (digest !== null && !DIGEST.test(digest))) return null;
  if (tag === null && digest === null) return null;
  const repository = `${registry}/${path}`;
  return { repository, image: digest ? `${repository}@${digest}` : `${repository}:${tag}` };
}
