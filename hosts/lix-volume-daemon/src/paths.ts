import { LixvolError } from "./errors.js";

/**
 * `/.lix` is Lix's own repository namespace (README, plugins, app_data). It is real
 * repository content, so it is never exposed as volume content and never counted
 * against a tenant's quota.
 */
export const LIX_RESERVED_PREFIX = "/.lix";

const MAX_PATH_BYTES = 4096;
const MAX_SEGMENT_BYTES = 255;

export function isReserved(path: string): boolean {
  return path === LIX_RESERVED_PREFIX || path.startsWith(`${LIX_RESERVED_PREFIX}/`);
}

/**
 * Normalizes a caller-supplied volume path to the absolute form Lix stores
 * (`/a/b/c.txt`, no trailing slash). Rejects traversal, empty segments and the
 * reserved Lix namespace outright rather than silently rewriting them.
 */
export function normalizePath(raw: string | null | undefined, field = "path"): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw LixvolError.badRequest(`${field} is required`);
  }
  if (raw.includes("\0")) {
    throw LixvolError.badRequest(`${field} must not contain a NUL byte`);
  }
  if (!raw.startsWith("/")) {
    throw LixvolError.badRequest(`${field} must be absolute and start with '/'`);
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_PATH_BYTES) {
    throw LixvolError.badRequest(`${field} exceeds ${MAX_PATH_BYTES} bytes`);
  }

  const segments = raw.split("/").filter((segment, index) => !(index === 0 && segment === ""));
  const out: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (segment === "") {
      // A single trailing slash is tolerated; an empty interior segment is not.
      if (i === segments.length - 1) continue;
      throw LixvolError.badRequest(`${field} must not contain an empty path segment`);
    }
    if (segment === "." || segment === "..") {
      throw LixvolError.badRequest(`${field} must not contain '.' or '..' segments`);
    }
    if (Buffer.byteLength(segment, "utf8") > MAX_SEGMENT_BYTES) {
      throw LixvolError.badRequest(`${field} contains a segment longer than ${MAX_SEGMENT_BYTES} bytes`);
    }
    out.push(segment);
  }

  const path = `/${out.join("/")}`;
  if (isReserved(path)) {
    throw LixvolError.badRequest(
      `${field} '${path}' is inside the reserved Lix namespace ${LIX_RESERVED_PREFIX}`,
    );
  }
  return path;
}

/** `/a/b` -> `/a/b/`; root stays `/`. Used for prefix matching. */
export function dirPrefix(path: string): string {
  return path === "/" ? "/" : `${path}/`;
}

export function parentOf(path: string): string {
  if (path === "/") return "/";
  const index = path.lastIndexOf("/");
  return index === 0 ? "/" : path.slice(0, index);
}

export function basename(path: string): string {
  if (path === "/") return "/";
  return path.slice(path.lastIndexOf("/") + 1);
}
