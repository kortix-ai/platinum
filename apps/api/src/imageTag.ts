// The tag an image reference builds, and whether it is pinned. One parser for
// every path that takes an image ref: a named template build (pickBuildHost in
// api/templates.ts, behind /from-image and /from-spec), an inline sandbox image
// (POST /v1/sandboxes `image`, through the same pickBuildHost), and an app's
// image source (api/apps.ts).
//
// The tag was read as `ref.split(':')[1]`. That is undefined for `alpine`, so an
// untagged image skipped the floating-tag guard and built an implicit :latest
// (prod 2026-11-17: `{"image":{"base_image":"alpine","steps":[]}}` answered 201).
// It is also wrong for a registry with a port: `localhost:5000/img` read the tag
// as `5000/img`.
//
// Docker's grammar: the tag follows the last ':' only when that ':' comes after
// the last '/' (a ':' before it is a registry port); no tag means `latest`. A
// digest (`@sha256:...`, optionally after a tag) pins the image whatever the tag.

// Tags that mean "give me whatever's current": they re-resolve over time and
// destroy build reproducibility. An untagged image is `latest`, so it is one.
export const FLOATING_TAGS = new Set(['latest', 'lts', 'stable', 'main', 'master', 'edge', 'rolling']);

// OCI digest: algorithm ":" encoded (image-spec descriptor.md).
const DIGEST_RE = /^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[a-zA-Z0-9=_-]+$/;

// { pinned by a digest, the explicit tag (null when there is none) }.
function parse(ref: string): { digest: boolean; tag: string | null } {
  const at = ref.indexOf('@');
  if (at !== -1 && DIGEST_RE.test(ref.slice(at + 1))) return { digest: true, tag: null };
  const name = at === -1 ? ref : ref.slice(0, at);
  const colon = name.lastIndexOf(':');
  return { digest: false, tag: colon > name.lastIndexOf('/') ? name.slice(colon + 1) || null : null };
}

/** The tag `ref` builds: the explicit tag, or 'latest' when it has none. null
 *  when a digest pins it. */
export function imageRefTag(ref: string): string | null {
  const { digest, tag } = parse(ref);
  return digest ? null : tag ?? 'latest';
}

const PIN_HINT = 'Pin a tag like alpine:3.20, or a @sha256 digest';

/** Why `ref` is refused as a build input (the 400 body every build path
 *  answers), or null when it is pinned. */
export function floatingImageRefusal(ref: string): { error: string; code: 'floating_tag_rejected'; rejected: string } | null {
  const { digest, tag } = parse(ref);
  if (digest || (tag !== null && !FLOATING_TAGS.has(tag.toLowerCase()))) return null;
  return {
    error: tag === null
      ? `image tag must be pinned: "${ref}" has no tag, so it builds :latest, which moves. ${PIN_HINT}`
      : `image tag must be pinned: ":${tag}" moves. ${PIN_HINT}`,
    code: 'floating_tag_rejected',
    rejected: ref,
  };
}
