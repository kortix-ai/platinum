// Element 78 log entries. Every title is a real merged change in this repo
// (the `from` field); the write-ups do not exist yet. Each entry is a
// numbered sample (PT-78/0nn) with one plate and one accent.

import type { PlateId } from '../gen78';

export type Area = 'Sandboxes' | 'Volumes' | 'Inference' | 'Infrastructure';

export type Entry = { cat: string; title: string; area: Area; date: string; draw: PlateId; accent: string; seed: number; from: string };

const E = '#ff4f2e', C = '#3157ff', G = '#c6f432', M = '#d4d4da';

export const ENTRIES: Entry[] = [
  { cat: 'PT-78/024', title: 'Every inference request, recorded: metrics and capacity-first routing', area: 'Inference', date: 'Oct 21, 2026', draw: 'tray', accent: G, seed: 1844, from: '#1844' },
  { cat: 'PT-78/023', title: 'Billing a stream the caller walked away from', area: 'Inference', date: 'Oct 21, 2026', draw: 'spectrum', accent: E, seed: 1843, from: '#1843' },
  { cat: 'PT-78/022', title: "The model maker's standard price, all hours, zero retention", area: 'Inference', date: 'Oct 21, 2026', draw: 'ingot', accent: M, seed: 1839, from: '#1839' },
  { cat: 'PT-78/021', title: 'A host stranded by two restores fences its old data mount', area: 'Infrastructure', date: 'Oct 20, 2026', draw: 'powder', accent: E, seed: 1641, from: '#1641' },
  { cat: 'PT-78/020', title: 'A secret bound to a running sandbox is trusted by the commands it runs', area: 'Sandboxes', date: 'Oct 20, 2026', draw: 'jar', accent: C, seed: 1640, from: '#1640' },
  { cat: 'PT-78/019', title: 'Keystrokes typed the instant a terminal opens reach the shell', area: 'Sandboxes', date: 'Oct 19, 2026', draw: 'spectrum', accent: G, seed: 1639, from: '#1639' },
  { cat: 'PT-78/018', title: 'Domain allowlists on hosts with no input chain', area: 'Infrastructure', date: 'Oct 19, 2026', draw: 'lattice', accent: C, seed: 1629, from: '#1629' },
  { cat: 'PT-78/017', title: 'When a dedup refresh fails, the block is stored, never the write refused', area: 'Volumes', date: 'Oct 18, 2026', draw: 'ingot', accent: G, seed: 1808, from: '#1808' },
  { cat: 'PT-78/016', title: 'One volume type: commit, pull, and file access with no sandbox', area: 'Volumes', date: 'Oct 2, 2026', draw: 'lattice', accent: E, seed: 1268, from: '#1268' },
  { cat: 'PT-78/015', title: 'Failing over when an upstream sends no headers for 30 seconds', area: 'Inference', date: 'Oct 1, 2026', draw: 'powder', accent: C, seed: 1824, from: '#1824' },
];

export const AREAS: Area[] = ['Sandboxes', 'Volumes', 'Inference', 'Infrastructure'];
