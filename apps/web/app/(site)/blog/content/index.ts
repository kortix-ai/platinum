// Article bodies by slug (metadata lives in ../articles.ts).

import type { ComponentType } from 'react';
import ColdStart from './cold-start';
import EgressArchitecture from './egress-architecture';
import EgressCaSecrets from './egress-ca-secrets';
import EgressRecipes from './egress-recipes';
import Inference from './inference-zero-retention';
import Pricing from './pricing';
import SnapshotFork from './snapshot-fork';
import Volumes from './volumes';
import VolumesHistoryBranching from './volumes-history-branching';
import VolumesSharedState from './volumes-shared-state';
import VolumesUnderTheHood from './volumes-under-the-hood';

export const BODIES: Record<string, ComponentType> = {
  volumes: Volumes,
  'volumes-under-the-hood': VolumesUnderTheHood,
  'volumes-shared-state': VolumesSharedState,
  'volumes-history-branching': VolumesHistoryBranching,
  pricing: Pricing,
  'cold-start': ColdStart,
  'snapshot-fork': SnapshotFork,
  'inference-zero-retention': Inference,
  'egress-architecture': EgressArchitecture,
  'egress-ca-secrets': EgressCaSecrets,
  'egress-recipes': EgressRecipes,
};
