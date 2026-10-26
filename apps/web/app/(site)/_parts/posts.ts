// The log: concept entries for the switch-over preview. Every title is drawn
// from a real change in this repo's history (see `from`); the entries
// themselves are not written yet. Tagged by what we sell.

export type Tag = 'Sandboxes' | 'Volumes' | 'Inference' | 'Fleet';

export type Post = {
  slug: string;
  title: string;
  tag: Tag;
  day: string;
  month: string;
  g: string;
  seed: number;
  accent?: string;
  from: string;
};

const GO = '#4dff9a', ABORT = '#ff5b35';

export const POSTS: Post[] = [
  { slug: 'inference-ledger', title: 'Every inference request, recorded: metrics and capacity-first routing for our own GPUs', tag: 'Inference', day: '21', month: 'Oct', g: 'streaks', seed: 1844, from: '#1844' },
  { slug: 'standard-price', title: "The model maker's standard price, all hours, zero retention", tag: 'Inference', day: '21', month: 'Oct', g: 'dither', seed: 1839, from: '#1839' },
  { slug: 'aborted-streams', title: 'Billing a stream the caller walked away from', tag: 'Inference', day: '21', month: 'Oct', g: 'ridges', seed: 1843, accent: ABORT, from: '#1843' },
  { slug: 'ram-overcommit', title: 'How far a host can promise memory: per-pool RAM allocation ratios', tag: 'Fleet', day: '21', month: 'Oct', g: 'boot', seed: 1814, from: '#1814' },
  { slug: 'egress-ca', title: 'A secret bound to a running sandbox is trusted by the commands it runs', tag: 'Sandboxes', day: '20', month: 'Oct', g: 'satellite', seed: 1640, from: '#1640' },
  { slug: 'first-cell-headroom', title: "A worker's first cell is placed by headroom, not template locality", tag: 'Fleet', day: '20', month: 'Oct', g: 'swarm', seed: 2010, from: '8e99083e8' },
  { slug: 'stranded-mount', title: 'A host stranded by two restores fences its old data mount instead of paging forever', tag: 'Volumes', day: '20', month: 'Oct', g: 'contour', seed: 1641, from: '#1641' },
  { slug: 'volimg-dedup', title: 'When a dedup refresh fails, the block is stored, never the write refused', tag: 'Volumes', day: '21', month: 'Oct', g: 'lattice', seed: 1808, from: '#1808' },
  { slug: 'first-keystroke', title: 'Keystrokes typed the instant a terminal opens reach the shell', tag: 'Sandboxes', day: '19', month: 'Oct', g: 'dither', seed: 1639, accent: GO, from: '#1639' },
  { slug: 'allowlist-no-input-chain', title: 'Domain allowlists on hosts with no input chain', tag: 'Sandboxes', day: '19', month: 'Oct', g: 'circuit', seed: 1629, from: '#1629' },
  { slug: 'silent-upstream', title: 'Failing over when an upstream sends no headers for 30 seconds', tag: 'Inference', day: '18', month: 'Oct', g: 'rocket', seed: 1824, from: '#1824' },
  { slug: 'one-volume', title: 'One volume type: commit, pull, and file access with no sandbox', tag: 'Volumes', day: '02', month: 'Oct', g: 'globe', seed: 1268, from: '#1268' },
];

export const TAGS: Tag[] = ['Sandboxes', 'Volumes', 'Inference', 'Fleet'];
