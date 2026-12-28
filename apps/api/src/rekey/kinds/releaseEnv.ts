// The variables each release of an app was made from: it can be gone back to for as long as it is there.
import { appDeployments } from '../../apps/schema';
import type { AppEnvValue } from '../../apps/schema';
import { kind } from '../rekey';
import { envAgain } from './appEnv';

type Env = Record<string, AppEnvValue | string>;
export default kind<{ run: Env | null; build: Env | null }>({
  name: 'release-env', places: ['app_deployments.env_snapshot', 'app_deployments.build_env'], scope: 'regional', table: appDeployments, id: appDeployments.id,
  columns: { run: appDeployments.envSnapshot, build: appDeployments.buildEnv }, sealed: ['run', 'build'],
  again: ({ run, build }, again) => ({ run: run && envAgain(run, again), build: build && envAgain(build, again) }),
});
