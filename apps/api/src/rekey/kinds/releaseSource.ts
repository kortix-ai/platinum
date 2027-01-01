// The same token in each release that was made with it: a release that is built again needs it.
import { appDeployments } from '../../apps/schema';
import type { AppSource } from '../../apps/schema';
import { kind } from '../rekey';
import { sourceAgain } from './appSource';

export default kind<{ source: AppSource }>({
  name: 'release-source', places: ['app_deployments.source'], scope: 'regional', table: appDeployments, id: appDeployments.id,
  columns: { source: appDeployments.source }, sealed: ['source'],
  again: ({ source }, again) => ({ source: sourceAgain(source, again) }),
});
