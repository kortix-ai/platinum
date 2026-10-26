// Concept posts for the switch-over preview. Every title is drawn from a real
// change in this repo's history (see the `from` field); the posts themselves
// are not written yet.

import type { GenId } from '../../../_kit/gen';

export type Tag = 'RESEARCH' | 'ENGINEERING' | 'ANNOUNCEMENTS' | 'CASE STUDIES';

export type Post = {
  slug: string;
  title: string;
  cover: string;
  sub?: string;
  tag: Tag;
  date: string;
  gen: GenId;
  seed: number;
  accent: string;
  boxed?: boolean;
  from: string;
};

const V = '#8b7bff', P = '#4dff9a', C = '#3d6bff', E = '#ff5b35', B = '#e8e8ec';

export const POSTS: Post[] = [
  { slug: 'inference-ledger', title: 'Every inference request, recorded: metrics and capacity-first routing for our own GPUs', cover: 'INFERENCE\nLEDGER', sub: 'every request recorded', tag: 'ANNOUNCEMENTS', date: 'OCT 21ST, 2026', gen: 'streaks', seed: 1844, accent: P, from: '#1844' },
  { slug: 'aborted-streams', title: 'Billing a stream the caller walked away from', cover: 'ABORTED\nSTREAMS', tag: 'ENGINEERING', date: 'OCT 21ST, 2026', gen: 'ridges', seed: 1843, accent: E, from: '#1843' },
  { slug: 'standard-price', title: "The model maker's standard price, all hours, zero retention", cover: 'ZERO\nRETENTION', tag: 'ANNOUNCEMENTS', date: 'OCT 21ST, 2026', gen: 'dither', seed: 1839, accent: C, from: '#1839' },
  { slug: 'ram-overcommit', title: 'Per-pool RAM allocation ratios: how far a host can promise memory', cover: 'RAM\nOVERCOMMIT', sub: 'per-pool allocation ratio', tag: 'RESEARCH', date: 'OCT 21ST, 2026', gen: 'boot', seed: 1814, accent: V, from: '#1814' },
  { slug: 'stranded-mount', title: 'A host stranded by two restores fences its old data mount instead of paging forever', cover: 'STRANDED\nMOUNT', tag: 'ENGINEERING', date: 'OCT 20TH, 2026', gen: 'contour', seed: 1641, accent: E, boxed: true, from: '#1641' },
  { slug: 'egress-ca', title: 'A secret bound to a running sandbox is trusted by the commands it runs', cover: 'EGRESS CA', sub: 'secrets at the boundary', tag: 'RESEARCH', date: 'OCT 20TH, 2026', gen: 'circuit', seed: 1640, accent: V, from: '#1640' },
  { slug: 'silent-upstream', title: 'Failing over when an upstream sends no headers for 30 seconds', cover: '30 S\nFAILOVER', tag: 'ENGINEERING', date: 'OCT 21ST, 2026', gen: 'streaks', seed: 1824, accent: E, from: '#1824' },
  { slug: 'first-keystroke', title: 'Keystrokes typed the instant a terminal opens reach the shell', cover: 'FIRST\nKEYSTROKE', tag: 'ENGINEERING', date: 'OCT 19TH, 2026', gen: 'dither', seed: 1639, accent: P, boxed: true, from: '#1639' },
  { slug: 'first-cell-headroom', title: "A Worker's first cell is placed by headroom, not template locality", cover: 'HEADROOM', sub: 'placement', tag: 'RESEARCH', date: 'OCT 20TH, 2026', gen: 'lattice', seed: 2010, accent: V, from: 'api: first-cell placement' },
  { slug: 'allowlist-no-input-chain', title: 'Domain allowlists on hosts with no input chain', cover: 'ALLOWLIST', tag: 'ENGINEERING', date: 'OCT 19TH, 2026', gen: 'circuit', seed: 1629, accent: C, boxed: true, from: '#1629' },
  { slug: 'volimg-dedup', title: 'When a dedup refresh fails, the block is stored, never the write refused', cover: 'VOLIMG\nDEDUP', tag: 'ENGINEERING', date: 'OCT 21ST, 2026', gen: 'contour', seed: 1808, accent: C, from: '#1808' },
  { slug: 'eval-v7', title: 'Replay-safe eval trials, statistically unit-aware', cover: 'EVAL V7', sub: 'replay-safe trials', tag: 'RESEARCH', date: 'OCT 21ST, 2026', gen: 'ridges', seed: 1825, accent: B, from: '#1825' },
  { slug: 'one-volume', title: 'One volume type: commit, pull, and file access with no sandbox', cover: 'ONE VOLUME', tag: 'ANNOUNCEMENTS', date: 'OCT 2ND, 2026', gen: 'globe', seed: 1268, accent: V, from: '#1268' },
  { slug: 'recorded-timelines', title: 'Real recorded timelines in Metrics', cover: 'TIMELINES', tag: 'ANNOUNCEMENTS', date: 'OCT 20TH, 2026', gen: 'ridges', seed: 1807, accent: P, from: '#1807' },
];

export const TAGS: Tag[] = ['RESEARCH', 'ENGINEERING', 'ANNOUNCEMENTS', 'CASE STUDIES'];
