// Short changelog entries under the articles. Each title is a real change in
// this repo's history (`from` is the PR or commit); dates are the merge day.

export type Entry = { title: string; tag: 'Sandboxes' | 'Volumes' | 'Inference' | 'Fleet'; date: string; from: string };

export const CHANGELOG: Entry[] = [
  { title: 'Every inference request, recorded: metrics and capacity-first routing for our own GPUs', tag: 'Inference', date: 'Oct 21', from: '#1844' },
  { title: "The model maker's standard price, all hours, zero retention", tag: 'Inference', date: 'Oct 21', from: '#1839' },
  { title: 'Billing a stream the caller walked away from', tag: 'Inference', date: 'Oct 21', from: '#1843' },
  { title: 'How far a host can promise memory: per-pool RAM allocation ratios', tag: 'Fleet', date: 'Oct 21', from: '#1814' },
  { title: 'When a dedup refresh fails, the block is stored, never the write refused', tag: 'Volumes', date: 'Oct 21', from: '#1808' },
  { title: 'A secret bound to a running sandbox is trusted by the commands it runs', tag: 'Sandboxes', date: 'Oct 20', from: '#1640' },
  { title: 'A host stranded by two restores fences its old data mount instead of paging forever', tag: 'Volumes', date: 'Oct 20', from: '#1641' },
  { title: "A worker's first cell is placed by headroom, not template locality", tag: 'Fleet', date: 'Oct 20', from: '8e99083e8' },
  { title: 'Keystrokes typed the instant a terminal opens reach the shell', tag: 'Sandboxes', date: 'Oct 19', from: '#1639' },
  { title: 'Domain allowlists on hosts with no input chain', tag: 'Sandboxes', date: 'Oct 19', from: '#1629' },
  { title: 'Failing over when an upstream sends no headers for 30 seconds', tag: 'Inference', date: 'Oct 18', from: '#1824' },
  { title: 'One volume type: commit, pull, and file access with no sandbox', tag: 'Volumes', date: 'Oct 02', from: '#1268' },
];
