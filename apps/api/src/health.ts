// GET /health: liveness plus the build this process runs.
//
// `version` is the process's SOURCE_VERSION (server.ts): `git:<12-hex sha>` as
// stamped into PT_SOURCE_VERSION by infra/deploy-bundle.sh, the same string the
// private per-colour health port and `GET /` report. `commit` is the sha alone,
// (a `-dirty` bundle still names its base commit), or null when the version is not a git stamp (a `boot:<time>` fallback on a
// checkout without git). `status`, `ts` and the status codes are what deploy
// gates and monitors read; they do not change.
import type { Context } from 'hono';

export type BuildInfo = { version: string; commit: string | null };

export function buildInfo(sourceVersion: string): BuildInfo {
  const m = /^git:([0-9a-f]{7,40})(?:-dirty)?$/.exec(sourceVersion);
  return { version: sourceVersion, commit: m ? m[1] : null };
}

export function healthHandler(probe: () => Promise<{ ok: boolean; err: string }>, build: BuildInfo) {
  return async (c: Context) => {
    const r = await probe();
    if (!r.ok) return c.json({ status: 'error', error: r.err, ...build }, 500);
    return c.json({ status: 'ok', ts: new Date().toISOString(), ...build });
  };
}
