// The variables of an app, for running and for building it, and those its owner chose for its previews. What an app has is
// compared with what its release was made from by value (apps/env.ts sameEnv), so to seal one of them again is no edit.
import { apps } from '../../apps/schema';
import type { AppEnvValue, AppPreviews } from '../../apps/schema';
import { type Again, kind } from '../rekey';

type Env = Record<string, AppEnvValue | string>;
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/**
 * The map with its secrets sealed again. What is not a secret stays as it is, a plain string of an old row too. What is no
 * map, and what is neither a value nor a secret, is given to `again`, which counts it as unreadable.
 */
export function envAgain<E extends Env | undefined>(env: E, again: Again): E {
  if (env === undefined || !isMap(env)) return again(env as any) as E;
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k,
    typeof v === 'string' || (isMap(v) && !('secret' in v) && typeof v.value === 'string') ? v
      : isMap(v) && 'secret' in v ? { ...v, secret: again(v.secret as any) } : again(v as any)])) as E;
}

type Previews = Partial<AppPreviews>;
const previewsAgain = (p: Previews | undefined, again: Again): Previews | undefined =>
  (p === undefined || !isMap(p) ? again(p as any) : { ...p, ...('runtime_env' in p ? { runtime_env: envAgain(p.runtime_env, again) } : {}), ...('build_env' in p ? { build_env: envAgain(p.build_env, again) } : {}) });

export default kind<{ run?: Env; build?: Env; previews?: Previews }>({
  name: 'app-env', places: ['apps.runtime_env', 'apps.build_env', 'apps.previews'], scope: 'global', table: apps, id: apps.id,
  columns: { run: apps.runtimeEnv, build: apps.buildEnv, previews: apps.previews }, sealed: ['run', 'build', 'previews'],
  again: ({ run, build, previews }, again) => ({ run: envAgain(run, again), build: envAgain(build, again), previews: previewsAgain(previews, again) }),
});
