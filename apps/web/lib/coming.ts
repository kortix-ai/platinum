// What is coming to Platinum, in one list: shipped behind a switch (Early access) or not built yet (Planned). The
// home page's More products section, the site header's Products menu and the README's Coming next table say the
// same, so change them together.

export type ComingStage = 'Early access' | 'Planned';

export const COMING: readonly { t: string; d: string; stage: ComingStage }[] = [
  { t: 'Managed PI', stage: 'Early access', d: 'Hosted PI coding agents. Sessions over REST, their messages and files on your volumes.' },
  { t: 'Apps', stage: 'Early access', d: 'Long-running services on a stable URL, deployed from an image or a build.' },
  { t: 'Workers', stage: 'Early access', d: 'Managed Cloudflare Workers: run Workers projects unmodified on Platinum hosts, next to your sandboxes.' },
  { t: 'Node management', stage: 'Planned', d: 'Add any machine, CPU or GPU, as a compute node and manage the whole fleet from the control plane.' },
  { t: 'Managed GPU', stage: 'Planned', d: 'GPU machines and GPU sandboxes, scheduled next to everything else.' },
  { t: 'Inference', stage: 'Planned', d: 'Serve open models on your own GPUs, behind the AI Gateway.' },
  { t: 'Hybrid inference', stage: 'Planned', d: 'Split each model’s traffic between your GPUs and API providers.' },
  { t: 'Managed PI Cloud', stage: 'Planned', d: 'Managed PI for every organization, on by default.' },
];
