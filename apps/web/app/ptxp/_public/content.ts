// Copy for /ptxp that is data: what moves, the measured numbers, the FAQ.
// Every claim traces to docs/internal/ptxp.md. The numbers are
// reports/experience/numbers.json, which verify/experience/bench.ts rewrites
// after every all-green run, so they are the latest run's and never stale.
// Server-only (read at build, like ../install.sh/route.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Stat { v: string; unit: string; k: string; d: string }

interface Numbers {
  label: string;
  date: string;
  where: string;
  box: string;
  note: string;
  source: string;
  stats: Stat[];
  phases: { k: string; v: string; d?: string }[];
}

// A checkout without reports/ (a source tarball, the console image built from
// one) has no numbers file; a malformed one is treated the same. The page then
// renders its Numbers section empty instead of failing the build.
function loadNumbers(): Numbers {
  const empty: Numbers = { label: '', date: '', where: '', box: '', note: '', source: '', stats: [], phases: [] };
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), '..', '..', 'reports', 'experience', 'numbers.json'), 'utf8')) as Partial<Numbers>;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    return {
      label: str(raw.label), date: str(raw.date), where: str(raw.where), box: str(raw.box), note: str(raw.note), source: str(raw.source),
      stats: Array.isArray(raw.stats) ? raw.stats : [],
      phases: Array.isArray(raw.phases) ? raw.phases : [],
    };
  } catch {
    return empty;
  }
}

const NUMBERS = loadNumbers();

export const RUN = { label: NUMBERS.label, date: NUMBERS.date, where: NUMBERS.where, box: NUMBERS.box, note: NUMBERS.note };

/** The headline tiles. */
export const STATS: Stat[] = NUMBERS.stats;

/** The full run, phase by phase. */
export const PHASES: { k: string; v: string; d?: string }[] = NUMBERS.phases;

export interface Kind { name: string; what: string; on: boolean }

/** What onboarding moves, as the scan lists it: every kind found, on one plan. */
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
      { name: 'Google Cloud', what: 'gcloud config and logins', on: true },
    ],
  },
  {
    group: 'Everything else',
    items: [
      { name: 'Shell', what: 'history, and your aliases', on: true },
      { name: 'Repositories', what: 'clone + local-only commits + uncommitted diff + untracked + env files; worktrees stay worktrees', on: true },
      { name: 'Desktop', what: 'the files on your Desktop (copied; yours stays)', on: true },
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
    a: 'Your own coding agent, if you have one: paste "Set me up on PTXP: run `ptxp migrate --print` and follow it" into Claude Code, Codex, opencode or pi. It shows you one plan and does it on your yes. Without an agent, ptxp shows the same plan in the terminal: one Enter, and every choice can be changed with e or a flag.',
  },
  {
    q: 'What happens to my credentials?',
    a: 'The plan lists every kind it found, and every repository secret by class (production-grade ones marked; --skip-prod keeps them here). Your one Enter approves them. ptxp reads the values in-process, never into a command argument, a log or a report, and uploads them through the volume files API to your home volume, which is private to your organization. The boxes get a key of their own, renewed every 30 days; ptxp logout --everywhere revokes it.',
  },
  {
    q: 'Can the box reach my computer?',
    a: 'As far as ~/.config/platinum/link.json says: by default it uses everything ptxp local offers: it reads and writes your home, opens links in your browser, shares the clipboard both ways and notifications, and runs commands on your computer (each one logged). Your Platinum login, ssh keys, other logins and keys, held-back secrets and anything that runs on its own (shell startup files, login items, git hooks) are never reachable, whatever the policy says. ptxp link --deny-exec, --deny-paste and --deny-write turn parts off. Every request carries a per-link secret.',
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
    a: 'Platinum’s per-second prices while a box runs: $0.0324 per vCPU-hour and $0.0108 per GiB of RAM-hour, so a 4 vCPU / 8 GB box is $0.216 per running hour. A stopped box costs only its disk.',
  },
  {
    q: 'What runs ptxp?',
    a: 'One static binary for macOS (Apple silicon and Intel) and Linux (x86_64 and arm64). It needs no Node. The box runs the same binary.',
  },
];
