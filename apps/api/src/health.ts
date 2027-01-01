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

// `extra` adds fields that describe this process without deciding its status
// code: `global_db` (db/global.ts globalDbHealth), so a process that cannot use
// the global database while its own database answers can be told from outside
// (alert-cron, globalDbAlert.ts).
export function healthHandler(probe: () => Promise<{ ok: boolean; err: string }>, build: BuildInfo,
  extra: () => Record<string, unknown> = () => ({})) {
  return async (c: Context) => {
    const r = await probe();
    let more: Record<string, unknown> = {};
    try { more = extra(); } catch { /* a description must never fail the liveness answer */ }
    if (!r.ok) return c.json({ status: 'error', error: r.err, ...build, ...more }, 500);
    return c.json({ status: 'ok', ts: new Date().toISOString(), ...build, ...more });
  };
}
