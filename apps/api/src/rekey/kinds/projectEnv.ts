// The variables that a project shares with its apps (apps/projects.ts). Its apps' releases have a copy, which is theirs:
// kinds/releaseEnv.ts.
import { appProjects } from '../../apps/schema';
import type { AppEnvValue } from '../../apps/schema';
import { kind } from '../rekey';
import { envAgain } from './appEnv';

type Env = Record<string, AppEnvValue>;
export default kind<{ run?: Env; build?: Env }>({
  name: 'project-env', places: ['app_projects.runtime_env', 'app_projects.build_env'], scope: 'global', table: appProjects, id: appProjects.id,
  columns: { run: appProjects.runtimeEnv, build: appProjects.buildEnv }, sealed: ['run', 'build'],
  again: ({ run, build }, again) => ({ run: envAgain(run, again), build: envAgain(build, again) }),
});
