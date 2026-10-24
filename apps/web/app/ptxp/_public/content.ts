// Copy for /ptxp that is data: what moves, the measured numbers, the FAQ.
// Every claim traces to docs/internal/ptxp.md; every number to
// reports/experience/bench-run4-2026-10-24.md (one run, not a percentile
// unless it says p50/p90). Change the spec or rerun the bench first.

export const RUN = {
  label: 'Bench run 4',
  date: '2026-10-24',
  where: 'api.platinum.dev · eu-west',
  box: 'box 4 vCPU · 8 GB',
  note: 'One run of verify/experience/bench.ts against production. Node share off: boxes see each other’s home after a sync.',
};

export interface Stat { v: string; unit: string; k: string; d: string }

/** The headline tiles. */
export const STATS: Stat[] = [
  { v: '87', unit: 'ms', k: 'Keystroke echo, p50', d: 'p90 175 ms over 40 keys, from the client to the box and back' },
  { v: '11.8', unit: 's', k: 'Onboarding to a working box', d: 'home volume, home move, box CLI and skill, boot, setup; repos not included' },
  { v: '769', unit: 'ms', k: 'Boot the box', d: 'then 392 ms of box setup' },
  { v: '14.2', unit: 's', k: 'Scale to 3, in parallel', d: 'three forks of main, every one running' },
];

/** The full run, phase by phase. */
export const PHASES: { k: string; v: string; d?: string }[] = [
  { k: 'Home volume', v: '560 ms' },
  { k: 'Box image', v: '151 ms', d: 'already built' },
  { k: 'Move home', v: '3.2 s', d: 'GitHub + git' },
  { k: 'Box CLI + skill', v: '2.6 s' },
  { k: 'Boot box', v: '769 ms' },
  { k: 'Box setup', v: '392 ms' },
  { k: 'Onboarding total', v: '11.8 s', d: 'no repos' },
  { k: 'Keystroke echo', v: '87 ms', d: 'p50 · p90 175 ms · p99 349 ms · n = 40' },
  { k: 'Terminal attach → shell', v: '6.8 s', d: 'cold, the first window' },
  { k: 'Fork one box', v: '12.8 s' },
  { k: 'Scale 3', v: '14.2 s', d: 'parallel forks' },
  { k: 'Resize 4c/8g → 8c/16g', v: '5.9 s', d: 'stop, resize, start' },
  { k: 'Stop → start', v: '7.2 s', d: 'cold boot of the root volume' },
  { k: 'Home write → visible on another box', v: '8.5 s', d: 'private mounts' },
];

export interface Kind { name: string; what: string; on: boolean }

/** What onboarding moves, as the scan lists it. ○ is off until you say yes. */
export const KINDS: { group: string; items: Kind[] }[] = [
  {
    group: 'Agents',
    items: [
      { name: 'Claude Code', what: 'login, settings, skills, plugins, agents, memory, sessions', on: true },
      { name: 'Codex', what: 'login, config, AGENTS.md, prompts, sessions', on: true },
      { name: 'opencode', what: 'login and config', on: true },
      { name: 'pi', what: 'login and config', on: true },
    ],
  },
  {
    group: 'Logins',
    items: [
      { name: 'GitHub', what: 'your gh login, and git over https', on: true },
      { name: 'git', what: 'identity, aliases, global ignore', on: true },
      { name: 'AWS', what: 'config, credentials, SSO cache', on: true },
      { name: 'npm', what: 'registry tokens', on: true },
      { name: 'Vercel', what: 'CLI login', on: true },
      { name: 'Cloudflare', what: 'wrangler login', on: true },
      { name: 'Supabase', what: 'CLI login', on: true },
      { name: 'Google Cloud', what: 'gcloud config and logins', on: false },
    ],
  },
  {
    group: 'Everything else',
    items: [
      { name: 'Shell', what: 'history, and your aliases', on: true },
      { name: 'Repositories', what: 'clone + local-only commits + uncommitted diff + untracked + env files; worktrees stay worktrees', on: true },
      { name: 'Desktop', what: 'the files on your Desktop', on: false },
    ],
  },
];

export const FAQ: { q: string; a: string }[] = [
  {
    q: 'What is PTXP?',
    a: 'The Platinum Experience: your development machine, on Platinum. One command moves your coding agents, logins and repositories onto a box. From then on every new terminal window opens on the box, its ports are on your localhost, and one box or thirty share one home.',
  },
  {
    q: 'Do I have to change how I work?',
    a: 'No. A small block in ~/.zshrc opens each new interactive window on your box and falls back to a local shell on any failure. It stays out of SSH sessions, VS Code, Cursor and JetBrains terminals, tmux and agent subshells. PT_LOCAL=1 gives you a local shell any time.',
  },
  {
    q: 'Who guides the onboarding?',
    a: 'Your own coding agent, if you have one: Claude Code, Codex, opencode or pi gets the ptxp skill and drives the same commands, asking you as it goes. Or pick "do it right here" and answer a few questions in the terminal.',
  },
  {
    q: 'What happens to my credentials?',
    a: 'ptxp asks for each kind first. A yes reads the values in-process, never into a command argument, a log or a report, and uploads them through the volume files API to your home volume, which is private to your organization. The box gets a scoped key of its own; ptxp logout --everywhere revokes it.',
  },
  {
    q: 'Can the box reach my computer?',
    a: 'Only as far as you allowed at onboarding. Files under the roots you chose (read, and write if you said so), opening links in your browser, the clipboard and notifications. Running commands on your computer is off unless you turn it on. Every request carries a per-link secret.',
  },
  {
    q: 'What survives a crash?',
    a: 'Everything. The box’s whole disk is a volume: stop and start, a lost host and a fork all keep every package you installed. Your home is its own volume, mounted on every box. ptxp save keeps the machine as a versioned reference that new boxes start from.',
  },
  {
    q: 'How many boxes can I run?',
    a: 'ptxp scale N forks main N times, up to 30 and more, all on the same home. Your plan sets the ceiling: 30 boxes of 4 vCPU and 8 GB need tier 2 or above.',
  },
  {
    q: 'What does it cost?',
    a: 'Platinum’s per-second prices while a box runs: $0.0324 per vCPU-hour and $0.0108 per GB of RAM-hour, so a 4 vCPU / 8 GB box is $0.216 per running hour. A stopped box costs only its disk.',
  },
  {
    q: 'What runs ptxp?',
    a: 'One static binary for macOS (Apple silicon and Intel) and Linux (x86_64 and arm64). It needs no Node. The box runs the same binary.',
  },
];
