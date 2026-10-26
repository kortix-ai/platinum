// The long-form articles on the log: metadata only. Bodies live in
// ./content/<slug>.tsx and are written from this repo's docs and source
// (docs/volumes.md, billing.md, snapshots.md, networking.md, inference.md,
// LIMITATIONS.md, FEATURES.md; app/_landing/economics.tsx;
// apps/api/src/config.ts and inferenceModels.ts).

import type { GenId } from '../../brand/_kit/gen';

export type Product = 'Sandboxes' | 'Volumes' | 'Inference';

export type Article = {
  slug: string;
  title: string;
  dek: string;
  /** short, for the cover's viewfinder */
  cover: string;
  tag: Product | 'Pricing';
  date: string;
  minutes: number;
  gen: GenId;
  seed: number;
  light: string;
  sections: { id: string; title: string }[];
};

const V = '#8b7bff', C = '#3d6bff', P = '#4dff9a', METAL = '#e8e8ec';

export const ARTICLES: Article[] = [
  {
    slug: 'volumes', title: 'Volumes, explained', cover: 'Volumes, explained',
    dek: 'A persistent disk any sandbox can mount, readable with no sandbox running, with every version kept.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 3, gen: 'lattice', seed: 1268, light: C,
    sections: [
      { id: 'mount', title: 'Create it, mount it' },
      { id: 'modes', title: 'Two ways to share' },
      { id: 'files', title: 'Files without a sandbox' },
      { id: 'limits', title: 'Limits' },
    ],
  },
  {
    slug: 'volumes-under-the-hood', title: 'One volume, hundreds of sandboxes', cover: 'Under the hood',
    dek: 'Every mount is a private local disk; the sharing happens in content-addressed storage, one merge per volume and a change log.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 4, gen: 'circuit', seed: 1653, light: C,
    sections: [
      { id: 'disk', title: 'Every mount is its own disk' },
      { id: 'commit', title: 'How a write becomes a version' },
      { id: 'fanout', title: 'How changes reach everyone' },
      { id: 'next', title: 'Behind a flag' },
    ],
  },
  {
    slug: 'volumes-shared-state', title: 'Shared state: always in sync, or commit and pull', cover: 'Shared state',
    dek: 'When one agent sees another’s writes, and what happens when two change the same file, in both sync modes.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 4, gen: 'swarm', seed: 1304, light: C,
    sections: [
      { id: 'sync', title: 'Always in sync' },
      { id: 'conflicts', title: 'Conflicts keep both' },
      { id: 'commit-pull', title: 'Commit and pull' },
      { id: 'choose', title: 'Guarantees, and which to pick' },
    ],
  },
  {
    slug: 'volumes-history-branching', title: 'History, restore and branching', cover: 'History and branching',
    dek: 'Every commit is a version of the whole volume: read the past, pin it, restore it, or fork it into a new volume.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 3, gen: 'contour', seed: 1036, light: C,
    sections: [
      { id: 'history', title: 'History and tags' },
      { id: 'restore', title: 'Restore' },
      { id: 'fork', title: 'Fork is branching' },
      { id: 'swarms', title: 'Patterns for agent swarms' },
    ],
  },
  {
    slug: 'cold-start', title: 'How a sandbox starts', cover: 'Zero to running',
    dek: 'No warm pools: every sandbox starts on demand, from a snapshot baked on every host or a real boot. How both paths work.',
    tag: 'Sandboxes', date: 'Oct 20, 2026', minutes: 3, gen: 'rocket', seed: 400, light: V,
    sections: [
      { id: 'bake', title: 'Bake once, restore on demand' },
      { id: 'boot', title: 'The boot path' },
      { id: 'why', title: 'Why no pool' },
    ],
  },
  {
    slug: 'snapshot-fork', title: 'Snapshot and fork: one state into many agents', cover: 'One state, many agents',
    dek: 'Snapshot a prepared sandbox once, scrub it, then clone it per task. What each operation keeps.',
    tag: 'Sandboxes', date: 'Oct 18, 2026', minutes: 3, gen: 'swarm', seed: 1773, light: V,
    sections: [
      { id: 'ops', title: 'Four operations' },
      { id: 'scrub', title: 'Scrub before you share' },
      { id: 'fanout', title: 'One state into many agents' },
      { id: 'survives', title: 'What survives what' },
    ],
  },
  {
    slug: 'egress-architecture', title: 'How traffic leaves a sandbox', cover: 'How egress works',
    dek: 'Three layers between an agent and the internet: the bridge, the sandbox’s own chain, and a proxy that reads names in the clear.',
    tag: 'Sandboxes', date: 'Oct 22, 2026', minutes: 4, gen: 'circuit', seed: 1640, light: V,
    sections: [
      { id: 'chain', title: 'Addresses: the sandbox’s chain' },
      { id: 'names', title: 'Names: the proxy' },
      { id: 'live', title: 'Changing a live policy' },
      { id: 'blocked', title: 'What blocked looks like' },
    ],
  },
  {
    slug: 'egress-ca-secrets', title: 'Secrets a sandbox spends but never holds', cover: 'Spend, never hold',
    dek: 'A per-sandbox certificate authority, a header written on the way out, and leases that withdraw a credential in seconds.',
    tag: 'Sandboxes', date: 'Oct 22, 2026', minutes: 4, gen: 'lattice', seed: 1640, light: V,
    sections: [
      { id: 'ca', title: 'A CA per sandbox' },
      { id: 'trust', title: 'How commands trust it' },
      { id: 'lease', title: 'Leases' },
      { id: 'limits', title: 'Limits' },
    ],
  },
  {
    slug: 'egress-recipes', title: 'Egress recipes for agent fleets', cover: 'Fence the agent',
    dek: 'A model key the agent cannot read, install-then-fence, offline evaluation fleets, and the audit trail.',
    tag: 'Sandboxes', date: 'Oct 22, 2026', minutes: 3, gen: 'swarm', seed: 1652, light: V,
    sections: [
      { id: 'key', title: 'The model key as a secret' },
      { id: 'fence', title: 'Install open, then fence' },
      { id: 'offline', title: 'No route out' },
      { id: 'observe', title: 'What changed' },
    ],
  },
  {
    slug: 'inference-zero-retention', title: 'Inference: models from China, with zero data retention', cover: 'Zero retention',
    dek: 'DeepSeek V4.1 Flash and GLM 5.3 Flash behind one OpenAI-compatible API: one price per model, nothing stored.',
    tag: 'Inference', date: 'Oct 22, 2026', minutes: 3, gen: 'streaks', seed: 1839, light: P,
    sections: [
      { id: 'models', title: 'Two models, one price each' },
      { id: 'retention', title: 'Zero data retention' },
      { id: 'use', title: 'Using it' },
      { id: 'sandbox', title: 'From inside a sandbox' },
    ],
  },
  {
    slug: 'pricing', title: 'How Platinum prices compute', cover: 'How we price compute',
    dek: 'Per-second CPU and memory, an hourly disk rate, nothing for a stopped box’s compute. The arithmetic and the comparison.',
    tag: 'Pricing', date: 'Oct 21, 2026', minutes: 4, gen: 'boot', seed: 909, light: METAL,
    sections: [
      { id: 'units', title: 'Three units' },
      { id: 'states', title: 'What each state costs' },
      { id: 'fleet', title: 'A worked fleet' },
      { id: 'limits', title: 'Limits and a zero balance' },
      { id: 'better', title: 'Where it can still improve' },
    ],
  },
];

/** Old slugs that now live inside another article. */
export const ALIASES: Record<string, string> = { 'egress-secrets': 'egress-architecture' };

export const TAGS = ['Sandboxes', 'Volumes', 'Inference', 'Pricing'] as const;
export const TAG_LIGHT: Record<string, string> = { Sandboxes: V, Volumes: C, Inference: P, Pricing: METAL };

export function article(slug: string) {
  return ARTICLES.find((a) => a.slug === slug);
}
