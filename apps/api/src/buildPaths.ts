// Paths a tenant names INSIDE a build context: the `dockerfile` of
// /v1/templates/from-build and /from-git (and the apps `source` that feeds
// them), and the git build's `subdir`.
//
// LM1 (security review 2026-10-22): `dockerfile` was any 1-256 char string, and
// the host joined it onto the extracted context and ran `podman build -f` on
// it as root. `../../<host path>` made podman open a host file outside the
// context (reproduced on a Dev host: a root-only file was parsed, and a missing
// one answered "no such file or directory" in build_logs, an existence oracle).
// The host now refuses it too (host-agent buildpath.go, which also catches a
// symlinked Dockerfile the API cannot see); this is the early, readable 400.
//
// Every legitimate value is relative and stays inside the context once
// normalised: `Dockerfile`, `./Dockerfile`, `docker/Dockerfile.prod`, and for a
// git build `../../Dockerfile` from a monorepo `subdir` (the dockerfile is
// relative to the subdir, the context is the repo root).

import { posix } from 'node:path';

// buildPathError returns why `value` (resolved against `base`, itself relative
// to the context root) would leave the build context, or null when it stays
// inside.
export function buildPathError(value: string, base = ''): string | null {
  for (const s of [value, base]) {
    // NUL truncates a path in the host's syscalls; control characters have no
    // business in a file name and only obscure what reaches the build log.
    if (/[\u0000-\u001f\u007f]/.test(s)) return 'must not contain control characters';
    if (s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(s)) {
      return 'must be a path relative to the build context, not an absolute path';
    }
  }
  const resolved = posix.normalize(posix.join('.', base, value));
  if (resolved === '..' || resolved.startsWith('../')) {
    return 'must stay inside the build context (no ../ escape)';
  }
  return null;
}
