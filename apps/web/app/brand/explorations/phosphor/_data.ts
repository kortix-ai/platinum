// Phosphor's copy and log entries. Facts are Platinum's own (vetted for the
// lab concept against docs/ and merged PRs); every log title comes from a
// real change, its source kept in `from`. Phosphor by product: green
// sandboxes, amber volumes, ice inference.

import type { GenId } from '../../_kit/gen';

export const G = '#4dff88', A = '#ffb02e', I = '#9fe8ff';

export type Product = 'Sandboxes' | 'Volumes' | 'Inference';
export const PHOSPHOR: Record<Product, string> = { Sandboxes: G, Volumes: A, Inference: I };

export const SPECS = [
  { v: '400 MS', k: 'Cold start, create to running' },
  { v: '1 S', k: 'Billed by the second' },
  { v: 'PAUSE', k: 'Stop at any time, resume where it was' },
  { v: 'FORK', k: 'One snapshot, many identical runs' },
  { v: 'EGRESS', k: 'Allowlists; secrets reach only their host' },
  { v: 'OWN KERNEL', k: 'A Cloud Hypervisor microVM per sandbox' },
  { v: 'ANY HARNESS', k: 'Codex, Claude Code, OpenCode, Pi' },
  { v: 'ANY IMAGE', k: 'Templates from an image or a Dockerfile' },
  { v: 'TS · PY', k: 'SDKs, plus the pt CLI' },
  { v: 'PORTS', k: 'Signed preview URLs per port' },
];

export const FEATURES = [
  { n: '01', h: 'Boot', p: 'A full microVM, not a container: its own kernel, its own disk, running in 400 ms.', pts: ['Hardware isolation per sandbox', 'Templates from any image or Dockerfile', 'CPU, RAM and disk sized per sandbox'], cta: 'Create a sandbox' },
  { n: '02', h: 'Pause & resume', p: 'Stop a sandbox when the agent thinks. Resume it when it acts. Pay only while it runs.', pts: ['Pause, resume, stop, start, archive', 'Per-second billing for running time', 'Exposed ports wake a paused sandbox'], cta: 'Read the lifecycle' },
  { n: '03', h: 'Snapshot & fork', p: 'Freeze one state and fork it into identical parallel runs for evals and search.', pts: ['Point-in-time disk snapshots', 'Fork a running sandbox', 'Clone or restore from any snapshot'], cta: 'Fork a sandbox' },
  { n: '04', h: 'Egress control', p: 'Decide what a sandbox can reach. Bind a secret and only its exact HTTPS host ever sees it.', pts: ['Allowlists by host, CIDR or wildcard', 'Secrets bound per sandbox', 'Signed preview URLs per port'], cta: 'Lock down egress' },
];

export type Post = { slug: string; title: string; cover: string; product: Product; kind: 'Research' | 'Engineering' | 'Release'; date: string; gen: GenId; seed: number; from: string };

export const POSTS: Post[] = [
  { slug: 'inference-ledger', title: 'Every inference request, recorded: metrics and capacity-first routing for our own GPUs', cover: 'Every request,\nrecorded', product: 'Inference', kind: 'Release', date: 'Oct 21, 2026', gen: 'streaks', seed: 1844, from: '#1844' },
  { slug: 'standard-price', title: "The model maker's standard price, all hours, zero retention", cover: 'Zero\nretention', product: 'Inference', kind: 'Release', date: 'Oct 21, 2026', gen: 'dither', seed: 1839, from: '#1839' },
  { slug: 'aborted-streams', title: 'Billing a stream the caller walked away from', cover: 'Aborted\nstreams', product: 'Inference', kind: 'Engineering', date: 'Oct 21, 2026', gen: 'ridges', seed: 1843, from: '#1843' },
  { slug: 'egress-ca', title: 'A secret bound to a running sandbox is trusted by the commands it runs', cover: 'A secret bound\nto one sandbox', product: 'Sandboxes', kind: 'Research', date: 'Oct 20, 2026', gen: 'circuit', seed: 1640, from: '#1640' },
  { slug: 'stranded-mount', title: 'A host stranded by two restores fences its old data mount instead of paging forever', cover: 'Fencing a\nstranded mount', product: 'Volumes', kind: 'Engineering', date: 'Oct 20, 2026', gen: 'contour', seed: 1641, from: '#1641' },
  { slug: 'ram-overcommit', title: 'Per-pool RAM allocation ratios: how far a host can promise memory', cover: 'RAM\novercommit', product: 'Sandboxes', kind: 'Research', date: 'Oct 21, 2026', gen: 'boot', seed: 1814, from: '#1814' },
  { slug: 'volimg-dedup', title: 'When a dedup refresh fails, the block is stored, never the write refused', cover: 'Store the\nblock', product: 'Volumes', kind: 'Engineering', date: 'Oct 21, 2026', gen: 'contour', seed: 1808, from: '#1808' },
  { slug: 'first-keystroke', title: 'Keystrokes typed the instant a terminal opens reach the shell', cover: 'First\nkeystroke', product: 'Sandboxes', kind: 'Engineering', date: 'Oct 19, 2026', gen: 'satellite', seed: 1639, from: '#1639' },
  { slug: 'first-cell-headroom', title: "A Worker's first cell is placed by headroom, not template locality", cover: 'Placed by\nheadroom', product: 'Sandboxes', kind: 'Research', date: 'Oct 20, 2026', gen: 'lattice', seed: 2010, from: 'api: first-cell placement' },
  { slug: 'allowlist-no-input-chain', title: 'Domain allowlists on hosts with no input chain', cover: 'Allowlists,\nno input chain', product: 'Sandboxes', kind: 'Engineering', date: 'Oct 19, 2026', gen: 'swarm', seed: 1629, from: '#1629' },
  { slug: 'one-volume', title: 'One volume type: commit, pull, and file access with no sandbox', cover: 'Volumes that\nmerge per file', product: 'Volumes', kind: 'Release', date: 'Oct 2, 2026', gen: 'globe', seed: 1268, from: '#1268' },
  { slug: 'silent-upstream', title: 'Failing over when an upstream sends no headers for 30 seconds', cover: '30 s\nfailover', product: 'Inference', kind: 'Engineering', date: 'Oct 21, 2026', gen: 'rocket', seed: 1824, from: '#1824' },
];
