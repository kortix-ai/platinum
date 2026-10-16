// How a sandbox's env reaches a command, including the keys a PATCH removed.
//
// /exec, /processes and /run-code layer the sandbox's stored env over the
// guest's boot environment (/etc/pt-env, which the in-VM agent inherited when
// it started). That made a PATCH's adds and changes reach the next command at
// once, but a removal could not: the key was gone from the stored env, yet the
// boot environment still carried it, so every command kept seeing the old value
// until the next cold boot (giga env.patch_merges_and_reaches_new_exec,
// 2026-10-16). Half-applied semantics for a route whose main use is rotating and
// revoking credentials.
//
// So PATCH /env records each key it removes in metadata.envUnset, and the
// command paths unset those keys (`env -u K`) before applying the stored env.
// A key PATCHed back in leaves the list. Unsetting a key the boot environment
// never had is a no-op, so the list needs no clearing at a cold boot.

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Bound on the tombstone list; a PATCH that would pass it keeps the newest keys. */
export const ENV_UNSET_MAX = 256;

/** The keys to unset for a command: removed by PATCH, valid, and not set again since. */
export function envUnsetKeys(metadata: unknown, env: Record<string, string> = {}): string[] {
  const raw = (metadata as { envUnset?: unknown } | null | undefined)?.envUnset;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((k): k is string => typeof k === 'string' && ENV_KEY_RE.test(k) && !(k in env)))].sort();
}

/** metadata.envUnset after a PATCH: the old list, plus what it removed, minus what it set. */
export function nextEnvUnset(metadata: unknown, patch: Record<string, string | null>): string[] {
  const raw = (metadata as { envUnset?: unknown } | null | undefined)?.envUnset;
  const out = new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && ENV_KEY_RE.test(k)) : []);
  for (const [k, v] of Object.entries(patch)) {
    if (!ENV_KEY_RE.test(k)) continue;
    out.delete(k);            // re-added at the end when removed again: oldest first
    if (v === null) out.add(k);
  }
  return [...out].slice(-ENV_UNSET_MAX);
}

/** `env -u K … -- K=V …`, or [] when there is nothing to change. Throws on a key env(1) would misparse. */
export function envArgv(env: Record<string, string>, unset: string[]): string[] {
  const keys = Object.keys(env);
  if (!keys.length && !unset.length) return [];
  const argv = ['env'];
  for (const k of unset) argv.push('-u', k);
  // `--`: a value starting with `-` must never be read as an env(1) option.
  argv.push('--');
  for (const k of keys) {
    const v = env[k];
    if (!ENV_KEY_RE.test(k)) throw new EnvKeyError(`invalid env var key: ${k}`);
    if (typeof v !== 'string') throw new EnvKeyError(`invalid env var value for ${k}`);
    argv.push(`${k}=${v}`);
  }
  return argv;
}

export class EnvKeyError extends Error {}
