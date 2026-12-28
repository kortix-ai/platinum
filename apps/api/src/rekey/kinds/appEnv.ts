// The variables of an app, for running and for building it, and those its owner chose for its previews. What an app has is
// compared with what its release was made from by value (apps/env.ts sameEnv), so to seal one of them again is no edit.
import { apps } from '../../apps/schema';
import type { AppEnvValue, AppPreviews } from '../../apps/schema';
import { type Again, kind } from '../rekey';

type Env = Record<string, AppEnvValue | string>;
/** The map with its secrets sealed again. What is not a secret stays as it is, a plain string of an old row too. */
export const envAgain = <E extends Env>(env: E, again: Again): E =>
  Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v !== 'string' && 'secret' in v ? { ...v, secret: again(v.secret) } : v])) as E;

export default kind<{ run: Env; build: Env; previews: AppPreviews | null }>({
  name: 'app-env', places: ['apps.runtime_env', 'apps.build_env', 'apps.previews'], scope: 'global', table: apps, id: apps.id,
  columns: { run: apps.runtimeEnv, build: apps.buildEnv, previews: apps.previews }, sealed: ['run', 'build', 'previews'],
  again: ({ run, build, previews: p }, again) => ({
    run: envAgain(run, again), build: envAgain(build, again),
    previews: p && { ...p, ...(p.runtime_env ? { runtime_env: envAgain(p.runtime_env, again) } : {}), ...(p.build_env ? { build_env: envAgain(p.build_env, again) } : {}) },
  }),
});
