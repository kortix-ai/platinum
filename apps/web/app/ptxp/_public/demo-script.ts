// The terminal demo as data: four chapters of the real flow, and a pure
// render(chapter, t) → screen. Pure in t so a jump, a replay and reduced
// motion (t = the end) are the same call. The output mirrors ptxp's own
// (ptxp-ui: ✓ steps, braille spinners, Dim details, one accent) and the
// reference CLI's onboarding prompts. No timings are shown: measured numbers
// live in the Numbers section, labelled with their run.

/** '' text · d dim · f faint · a accent · s strong · p prompt */
export type ToneKey = '' | 'd' | 'f' | 'a' | 's' | 'p';
export type Seg = readonly [ToneKey, string];
export type Line = readonly Seg[];

export type Flag = 'home' | 'toast' | 'browser' | 'fleet';

type Op =
  | { k: 'type'; prompt: Line; text: string }
  | { k: 'out'; lines: Line[]; gap?: number }
  | { k: 'wait'; ms: number }
  | { k: 'tasks'; items: { label: string; ms: number; done: Line }[]; stagger?: number }
  | { k: 'flag'; flag: Flag };

export interface Chapter {
  id: string;
  label: string;
  title: string;
  ops: Op[];
  /** The prompt left waiting once the chapter has played; none while a server runs. */
  idle?: Line;
}

const CHAR_MS = 34;
const AFTER_TYPE_MS = 420;
const LINE_MS = 70;
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const TAIL_MS = 3200;

const L = (...segs: Seg[]): Line => segs;
const ok = (label: string, detail = ''): Line => L(['', '  '], ['a', '✓'], ['', ` ${label.padEnd(16)}`], ['d', detail]);
const local: Line = L(['d', '~ '], ['p', '$ ']);
const onBox = (dir = '~'): Line => L(['a', 'dev@main'], ['d', ` ${dir} `], ['p', '$ ']);

export const CHAPTERS: Chapter[] = [
  {
    id: 'onboard',
    label: 'Onboard',
    title: '~ — zsh',
    idle: local,
    ops: [
      { k: 'type', prompt: local, text: 'curl -fsSL https://www.platinum.dev/ptxp/install.sh | sh' },
      {
        k: 'tasks',
        stagger: 0,
        items: [{ label: 'downloading ptxp', ms: 700, done: ok('ptxp', 'darwin-arm64 · sha256 verified') }],
      },
      { k: 'out', lines: [ok('installed', '~/.local/bin/ptxp')] },
      { k: 'wait', ms: 300 },
      { k: 'type', prompt: local, text: 'ptxp' },
      {
        k: 'out',
        lines: [
          L(['s', '  PTXP'], ['d', '  the Platinum Experience · cloud-first development']),
          L(),
          L(['d', '  on this computer:']),
          L(['', '  '], ['a', '●'], ['', ' Claude Code   '], ['d', 'login, settings, skills, memory, sessions']),
          L(['', '  '], ['a', '●'], ['', ' Codex         '], ['d', 'login, config, AGENTS.md, sessions']),
          L(['', '  '], ['a', '●'], ['', ' GitHub        '], ['d', 'your gh login']),
          L(['', '  '], ['a', '●'], ['', ' git · AWS     '], ['d', 'identity, aliases, credentials']),
          L(['', '  '], ['f', '○'], ['', ' Desktop       '], ['d', 'the files on your Desktop']),
          L(),
          L(['a', '  ?'], ['s', ' How do you want to do this?']),
          L(['', '    1) let Claude Code guide me'], ['d', '  (recommended)']),
          L(['', '    2) do it right here']),
        ],
      },
      { k: 'type', prompt: L(['a', '  ›'], ['', ' ']), text: '2' },
      { k: 'type', prompt: L(['a', '  ?'], ['', ' move everything marked ● to your home? '], ['d', '(Y/n) ']), text: 'y' },
      { k: 'type', prompt: L(['a', '  ?'], ['', ' open every new terminal on your box? '], ['d', '(Y/n) ']), text: 'y' },
      { k: 'flag', flag: 'home' },
      {
        k: 'tasks',
        stagger: 0,
        items: [
          { label: 'home volume', ms: 500, done: ok('home volume', 'home · private to your org') },
          { label: 'moving your home', ms: 1300, done: ok('move home', 'claude, codex, gh, git, aws') },
          { label: 'booting main', ms: 800, done: ok('boot box', 'main · 4 vCPU · 8 GB') },
          { label: 'box setup', ms: 500, done: ok('box setup', 'tmux, the link, your shell') },
        ],
      },
      { k: 'out', lines: [ok('shell hook', '~/.zshrc'), L(), L(['', '  open a new terminal window: it is on '], ['s', 'main'], ['', '.'])] },
    ],
  },
  {
    id: 'window',
    label: 'New window',
    title: 'main — ptxp',
    idle: onBox(),
    ops: [
      { k: 'wait', ms: 500 },
      { k: 'type', prompt: onBox(), text: 'gh auth status' },
      {
        k: 'out',
        lines: [
          L(['', 'github.com']),
          L(['', '  '], ['a', '✓'], ['', ' Logged in to github.com account '], ['s', 'you']),
          L(['d', '  - Active account: true']),
        ],
      },
      { k: 'type', prompt: onBox(), text: 'ls ~/code' },
      { k: 'out', lines: [L(['s', 'platinum'], ['', '  '], ['s', 'suna'], ['', '  '], ['s', 'web'])] },
      { k: 'type', prompt: onBox(), text: 'ls ~/.claude/projects | wc -l' },
      { k: 'out', lines: [L(['', '      42'])] },
      { k: 'type', prompt: onBox(), text: 'claude --continue' },
      { k: 'out', lines: [L(['d', '  resuming your last session in '], ['', '~/code/web'])] },
    ],
  },
  {
    id: 'ports',
    label: 'localhost:3000',
    title: 'main — ptxp',
    ops: [
      { k: 'type', prompt: onBox('~/code/web'), text: 'bun run dev' },
      {
        k: 'out',
        gap: 120,
        lines: [
          L(['d', '$ next dev']),
          L(['s', '  ▲ Next.js']),
          L(['', '  - Local:   '], ['a', 'http://localhost:3000']),
          L(),
          L(['', '  '], ['a', '✓'], ['', ' Ready']),
        ],
      },
      { k: 'wait', ms: 450 },
      { k: 'flag', flag: 'toast' },
      { k: 'wait', ms: 900 },
      { k: 'flag', flag: 'browser' },
      { k: 'wait', ms: 500 },
      { k: 'out', lines: [L(['', '  GET / '], ['a', '200'])] },
      { k: 'wait', ms: 900 },
      { k: 'out', lines: [L(['', '  GET /_next/webpack-hmr '], ['a', '101'])] },
    ],
  },
  {
    id: 'scale',
    label: 'ptxp scale 5',
    title: 'main — ptxp',
    idle: onBox(),
    ops: [
      { k: 'type', prompt: onBox(), text: 'ptxp scale 5' },
      { k: 'flag', flag: 'fleet' },
      {
        k: 'tasks',
        stagger: 220,
        items: [1, 2, 3, 4, 5].map((n) => ({
          label: `main-${n}  forking main`,
          ms: 1500 + ((n * 37) % 5) * 160,
          done: ok(`main-${n}`, 'running · /work and your home'),
        })),
      },
      {
        k: 'out',
        lines: [
          L(),
          L(['', '  '], ['s', '6 boxes'], ['', ', one home. '], ['d', 'ptxp attach main-3']),
        ],
      },
    ],
  },
];

interface Ev { at: number; apply: (s: Screen, t: number) => void }

export interface Screen {
  lines: Line[];
  flags: Set<Flag>;
  /** The line being typed shows a cursor. */
  cursor: boolean;
  /** Set once everything has played: the waiting prompt. */
  idle: Line | null;
}

/** Compiles a chapter into timed events; returns them with the chapter's length. */
function compile(ch: Chapter): { evs: Ev[]; last: number; end: number } {
  const evs: Ev[] = [];
  let t = 0;
  for (const op of ch.ops) {
    if (op.k === 'type') {
      const start = t;
      const dur = op.text.length * CHAR_MS;
      evs.push({
        at: start,
        apply: (s, now) => {
          const n = Math.min(op.text.length, Math.floor((now - start) / CHAR_MS));
          s.lines.push([...op.prompt, ['', op.text.slice(0, n)]]);
          s.cursor = now < start + dur + AFTER_TYPE_MS;
        },
      });
      t += dur + AFTER_TYPE_MS;
      evs.push({ at: t, apply: (s) => { s.cursor = false; } });
    } else if (op.k === 'out') {
      const gap = op.gap ?? LINE_MS;
      op.lines.forEach((line, i) => evs.push({ at: t + i * gap, apply: (s) => { s.lines.push(line); } }));
      t += op.lines.length * gap;
    } else if (op.k === 'wait') {
      t += op.ms;
    } else if (op.k === 'flag') {
      evs.push({ at: t, apply: (s) => { s.flags.add(op.flag); } });
    } else {
      // tasks: sequential when stagger is 0, otherwise all running at once
      const start = t;
      const seq = !op.stagger;
      const starts: number[] = [];
      let acc = start;
      op.items.forEach((it, i) => { starts.push(seq ? acc : start + i * (op.stagger ?? 0)); acc += it.ms; });
      const ends = op.items.map((it, i) => starts[i] + it.ms);
      evs.push({
        at: start,
        apply: (s, now) => {
          op.items.forEach((it, i) => {
            if (now < starts[i]) return;
            if (now >= ends[i]) s.lines.push(it.done);
            else s.lines.push(L(['', '  '], ['a', SPIN[Math.floor(now / 80) % SPIN.length]], ['', ` ${it.label}`]));
          });
        },
      });
      t = Math.max(...ends) + 120;
    }
  }
  return { evs, last: t, end: t + TAIL_MS };
}

const COMPILED = CHAPTERS.map(compile);

/** Length of chapter `i` in ms, the pause after its last line included. */
export function chapterMs(i: number): number {
  return COMPILED[i].end;
}

/** The screen of chapter `i` at `t` ms. */
export function render(i: number, t: number): Screen {
  const c = COMPILED[i];
  const s: Screen = { lines: [], flags: new Set(), cursor: false, idle: null };
  for (const ev of c.evs) if (ev.at <= t) ev.apply(s, t);
  if (t >= c.last && !s.cursor) s.idle = CHAPTERS[i].idle ?? null;
  return s;
}
