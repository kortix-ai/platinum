// Orbital Lab system constants: the four signal accents (one per product
// line, one per artifact) and the log, each entry titled from the merged
// change it describes (`src`).

import type { LabCoverSpec } from './lab-cover';

export const ACC = { phos: '#4dff9a', cob: '#3d6bff', emb: '#ff5b35', vio: '#8b7bff' } as const;

export const LINES = [
  { k: 'Sandboxes', a: ACC.phos, name: 'Phosphor', hex: ACC.phos, rule: 'Sandboxes, boot, live state, terminals.' },
  { k: 'Volumes', a: ACC.cob, name: 'Cobalt', hex: ACC.cob, rule: 'Volumes, storage, depth, anything at rest.' },
  { k: 'Inference', a: ACC.emb, name: 'Ember', hex: ACC.emb, rule: 'Inference, launches, heat, the rare alarm.' },
  { k: 'Fleet', a: ACC.vio, name: 'Violet', hex: ACC.vio, rule: 'Agent swarms, research, the brand itself.' },
];

export type LabPost = LabCoverSpec & { headline: string; date: string; src: string };

const p = (o: LabPost) => o;

export const POSTS: LabPost[] = [
  p({ gen: 'circuit', seed: 1640, accent: ACC.vio, title: 'A secret bound\nto one sandbox', fig: 'FIG. 14', kicker: 'Security', boxed: true, headline: 'A secret bound to a running sandbox is trusted by the commands it runs', date: 'Oct 16, 2026', src: '#1640' }),
  p({ gen: 'rocket', seed: 1844, accent: ACC.emb, title: 'Every inference\nrequest, recorded', sub: 'metrics · capacity-first routing', fig: 'FIG. 13', kicker: 'Inference', headline: 'Every inference request recorded, with capacity-first routing for our own GPUs', date: 'Oct 21, 2026', src: '#1844' }),
  p({ gen: 'lattice', seed: 1268, accent: ACC.cob, title: 'Volumes that\nmerge per file', sub: 'commit · pull · last writer wins', fig: 'FIG. 12', kicker: 'Volumes', headline: 'One volume type with commit and pull, and per-file last-writer-wins', date: 'Sep 25, 2026', src: '#1268' }),
  p({ gen: 'swarm', seed: 9, accent: ACC.vio, title: 'Snapshot\n& fork', sub: 'one state, a hundred agents', fig: 'FIG. 11', kicker: 'Fleet', headline: 'Snapshot one sandbox, fork it into a hundred agents', date: 'Docs', src: 'docs/cli.md' }),
  p({ gen: 'boot', seed: 400, accent: ACC.phos, title: 'Cold start\nin 400 ms', fig: 'FIG. 10', kicker: 'Sandboxes', headline: 'From create to running in 400 ms', date: 'Docs', src: 'platinum.dev' }),
  p({ gen: 'streaks', seed: 1641, accent: ACC.emb, title: 'Hosts that fence\na stranded mount', fig: 'FIG. 09', kicker: 'Infrastructure', boxed: true, headline: 'A host stranded by two restores fences its old data-mount generation', date: 'Oct 17, 2026', src: '#1641' }),
  p({ gen: 'ridges', seed: 1851, accent: ACC.emb, title: 'Time to first\ntoken, itemised', sub: 'internal phases', fig: 'FIG. 08', kicker: 'Inference', headline: "Recording where each request's time-to-first-token goes", date: 'Oct 22, 2026', src: '#1851' }),
  p({ gen: 'dither', seed: 1840, accent: ACC.emb, title: 'Nothing names\nthe upstream', fig: 'FIG. 07', kicker: 'Inference', headline: 'Nothing a caller receives names or fingerprints an upstream', date: 'Oct 21, 2026', src: '#1840' }),
  p({ gen: 'globe', seed: 1814, accent: ACC.phos, title: 'RAM overcommit,\nper pool', fig: 'FIG. 06', kicker: 'Scheduler', headline: 'A RAM allocation ratio for each host pool', date: 'Oct 21, 2026', src: '#1814' }),
  p({ gen: 'contour', seed: 1808, accent: ACC.cob, title: 'Dedup that never\nfails a write', fig: 'FIG. 05', kicker: 'Volumes', headline: 'A failed dedup refresh stores the block instead of failing the write', date: 'Oct 21, 2026', src: '#1808' }),
  p({ gen: 'satellite', seed: 1813, accent: ACC.phos, title: 'Vsock for the\nplatinum group', fig: 'FIG. 04', kicker: 'Isolation', boxed: true, headline: 'Guest vsock sockets open to the platinum group, not everyone', date: 'Oct 21, 2026', src: '#1813' }),
  p({ gen: 'swarm', seed: 1839, accent: ACC.emb, title: 'Standard price,\nzero retention', sub: 'every hour of the day', fig: 'FIG. 03', kicker: 'Inference', headline: "The model maker's standard price, all hours, zero retention", date: 'Oct 21, 2026', src: '#1839' }),
];

export const COVERS = POSTS.slice(0, 6);
