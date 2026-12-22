// What onboarding can move from this computer onto the home volume.
//
// One registry: each kind names the files it brings (relative to $HOME, which
// is also the volume root), how to find them, and anything it has to read out
// of a keychain or a CLI instead of a file. Detection never reads a value; the
// values are only read by collect(), after the user said yes to that kind.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, hostname, platform, userInfo } from 'node:os';
import { join } from 'node:path';

export type KindId =
  | 'claude' | 'codex' | 'opencode' | 'pi' | 'gh' | 'git' | 'aws' | 'gcloud' | 'npm'
  | 'vercel' | 'cloudflare' | 'supabase' | 'shell' | 'desktop';

/** A file or tree to copy from $HOME (relative path) to the volume (same relative path). */
export interface PathItem { rel: string; to?: string }
/** A value produced in-process (keychain, CLI), written to the volume as a file. */
export interface Generated { to: string; mode: number; read: () => Buffer | null }

export interface Kind {
  id: KindId;
  label: string;
  /** Agents and logins are on by default; heavier or riskier things ask. */
  defaultOn: boolean;
  secret: boolean;
  paths: PathItem[];
  generated?: Generated[];
  /** Below these directory names nothing is copied (caches, builds, other machines' state). */
  skip?: string[];
  /** Session history under these prefixes moves only when newer than the history window;
   *  a `memory/` directory inside them always moves. */
  history?: string[];
  note?: string;
}

/** $HOME, read on each call (tests and `HOME=… pt` change it after load). */
export const homeDir = () => process.env.HOME || homedir();
const mac = platform() === 'darwin';

function run(cmd: string, args: string[]): string | null {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
  return r.status === 0 ? r.stdout : null;
}
export function have(cmd: string): boolean {
  return spawnSync('sh', ['-c', 'command -v -- "$1"', '_', cmd], { stdio: 'ignore' }).status === 0;
}

function macKeychain(service: string): Buffer | null {
  if (!mac) return null;
  const out = run('security', ['find-generic-password', '-s', service, '-w']);
  return out ? Buffer.from(out.trim()) : null;
}

function ghHosts(): Buffer | null {
  if (!have('gh')) return null;
  const token = run('gh', ['auth', 'token'])?.trim();
  if (!token) return null;
  const login = run('gh', ['api', 'user', '--jq', '.login'])?.trim() || '';
  return Buffer.from(`github.com:\n    user: ${login}\n    oauth_token: ${token}\n    git_protocol: https\n`);
}

// A local .gitconfig carries machine-specific helpers (osxkeychain, signing
// programs under /Applications, safe.directory entries for local temp dirs, GUI
// diff tools). Keep identity, aliases and behaviour; drop every line that names
// this machine, and let gh be the credential helper.
const MACHINE = /\/Users\/|\/var\/folders|\/private\/var|\/Applications\/|\/opt\/homebrew|\/Library\/|osxkeychain|1Password|op-ssh-sign|code --wait|--wait --diff|opendiff|Kaleidoscope|smerge/i;
function portableGitconfig(): Buffer | null {
  const p = join(homeDir(), '.gitconfig');
  if (!existsSync(p)) return null;
  const out: string[] = [];
  let section = '';
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec) section = sec[1].toLowerCase();
    if (section.startsWith('credential') || /^(difftool|mergetool)\b/.test(section) || MACHINE.test(line)) continue;
    out.push(line);
  }
  // Sections a filter emptied would be harmless; drop them anyway for a readable file.
  const tidy = out.join('\n').replace(/^\s*\[[^\]]+\]\s*\n(?=\s*\[|\s*$)/gm, '');
  return Buffer.from(tidy.replace(/\n+$/, '') + '\n[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/\n');
}

export const KINDS: Kind[] = [
  {
    id: 'claude', label: 'Claude Code: login, settings, skills, agents, memory, sessions', defaultOn: true, secret: true,
    paths: [{ rel: '.claude' }, { rel: '.claude.json' }],
    generated: [{ to: '.claude/.credentials.json', mode: 0o600, read: () => macKeychain('Claude Code-credentials') }],
    skip: ['shell-snapshots', 'statsig', 'ide', 'local', 'debug', 'todos'],
    history: ['projects', 'jobs', 'file-history', 'transcripts'],
  },
  {
    id: 'codex', label: 'Codex: login, config, AGENTS.md, prompts, sessions', defaultOn: true, secret: true,
    paths: [{ rel: '.codex' }], skip: ['log', 'tmp', 'packages', '.tmp'],
    history: ['sessions', 'archived_sessions', 'artifacts'],
  },
  {
    id: 'opencode', label: 'opencode: login and config', defaultOn: true, secret: true,
    paths: [{ rel: '.config/opencode' }, { rel: '.local/share/opencode/auth.json' }],
  },
  { id: 'pi', label: 'pi: login and config', defaultOn: true, secret: true, paths: [{ rel: '.pi' }], skip: ['sessions-cache'], history: ['agent/sessions'] },
  {
    id: 'gh', label: 'GitHub: your gh login (also git push/pull over https)', defaultOn: true, secret: true,
    paths: [], generated: [{ to: '.config/gh/hosts.yml', mode: 0o600, read: ghHosts }],
  },
  {
    id: 'git', label: 'git: identity, aliases, global ignore', defaultOn: true, secret: false,
    paths: [{ rel: '.gitignore_global' }, { rel: '.config/git/ignore' }],
    generated: [{ to: '.gitconfig', mode: 0o644, read: portableGitconfig }],
  },
  { id: 'aws', label: 'AWS: config, credentials, SSO cache', defaultOn: true, secret: true, paths: [{ rel: '.aws' }], skip: ['cli/cache'] },
  {
    id: 'gcloud', label: 'Google Cloud: gcloud config and logins', defaultOn: false, secret: true,
    paths: [{ rel: '.config/gcloud' }], skip: ['logs', 'virtenv'],
  },
  { id: 'npm', label: 'npm: registry tokens (~/.npmrc)', defaultOn: true, secret: true, paths: [{ rel: '.npmrc' }] },
  {
    id: 'vercel', label: 'Vercel CLI login', defaultOn: true, secret: true,
    paths: mac
      ? [{ rel: 'Library/Application Support/com.vercel.cli', to: '.local/share/com.vercel.cli' }]
      : [{ rel: '.local/share/com.vercel.cli' }],
  },
  {
    id: 'cloudflare', label: 'Cloudflare wrangler login', defaultOn: true, secret: true,
    paths: mac
      ? [{ rel: 'Library/Preferences/.wrangler/config', to: '.config/.wrangler/config' }]
      : [{ rel: '.config/.wrangler/config' }],
  },
  { id: 'supabase', label: 'Supabase CLI login', defaultOn: true, secret: true, paths: [{ rel: '.supabase/access-token' }] },
  {
    id: 'shell', label: 'Shell: history, and your aliases into ~/.zshrc.local', defaultOn: true, secret: false,
    paths: [{ rel: '.zsh_history' }],
    generated: [{ to: '.zshrc.local', mode: 0o644, read: portableAliases }],
  },
  {
    id: 'desktop', label: 'Desktop: the files on your Desktop', defaultOn: false, secret: false,
    paths: [{ rel: 'Desktop' }], skip: ['node_modules', '.git'],
    note: 'copied, not moved: your local Desktop is untouched',
  },
];

// Aliases and exported variables that make sense on any machine. Anything
// that mentions a macOS path, Homebrew or a GUI app stays local.
function portableAliases(): Buffer | null {
  const lines: string[] = [];
  for (const f of ['.zshrc', '.zsh_aliases', '.aliases', '.bash_aliases']) {
    const p = join(homeDir(), f);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!/^\s*(alias\s+\w|export\s+[A-Z_][A-Z0-9_]*=)/.test(line)) continue;
      if (/\/Users\/|\/opt\/homebrew|\/Applications|\/Library\/|brew |open -a|pbcopy|pbpaste|PATH=|_HOME=|TOKEN|SECRET|KEY=|PASSWORD/i.test(line)) continue;
      lines.push(line);
    }
  }
  if (!lines.length) return null;
  return Buffer.from(`# Imported from ${hostname()} by the Platinum Experience.\n${[...new Set(lines)].join('\n')}\n`);
}

export interface Found {
  kind: Kind;
  files: number;
  bytes: number;
  /** Generated items that produced a value at scan time are counted, never read here. */
  present: string[];
}

const DEFAULT_SKIP = new Set(['node_modules', '.DS_Store', '.Trash', 'Cache', 'Caches', 'cache', '.cache', 'GPUCache', 'Code Cache']);

/** Walk a tree, calling `visit` for every regular file. Symlinks are not followed. */
export function walkFiles(root: string, skip: string[], visit: (abs: string, rel: string, size: number, mode: number, mtimeMs: number) => void, rel = ''): void {
  let st;
  try { st = lstatSync(root); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) { visit(root, rel, st.size, st.mode & 0o777, st.mtimeMs); return; }
  if (!st.isDirectory()) return;
  let ents: string[];
  try { ents = readdirSync(root); } catch { return; }
  for (const e of ents) {
    if (DEFAULT_SKIP.has(e)) continue;
    const r = rel ? `${rel}/${e}` : e;
    if (skip.some((s) => r === s || r.startsWith(s + '/') || e === s)) continue;
    walkFiles(join(root, e), skip, visit, r);
  }
}

/** `null` = all history, 0 = none, n = the last n days. */
export type HistoryWindow = number | null;
export const DEFAULT_HISTORY_DAYS = 30;

/** Whether one file of a kind moves under the history window. */
export function keepFile(kind: Kind, rel: string, mtimeMs: number, days: HistoryWindow): boolean {
  if (days === null || !kind.history?.some((h) => rel === h || rel.startsWith(h + '/'))) return true;
  if (/(^|\/)memory(\/|$)/.test(rel)) return true;
  return days > 0 && mtimeMs >= Date.now() - days * 86_400_000;
}

/** Walk one kind's files that move under the history window. */
export function walkKind(kind: Kind, days: HistoryWindow, visit: (abs: string, dst: string, size: number, mode: number) => void): void {
  for (const p of kind.paths) {
    walkFiles(join(homeDir(), p.rel), kind.skip ?? [], (abs, rel, size, mode, mtime) => {
      if (!keepFile(kind, rel, mtime, days)) return;
      visit(abs, '/' + (rel ? `${p.to ?? p.rel}/${rel}` : (p.to ?? p.rel)), size, mode);
    });
  }
}

/** Sizes everything onboarding could bring. Reads no values. */
export function scan(days: HistoryWindow = DEFAULT_HISTORY_DAYS): Found[] {
  const out: Found[] = [];
  for (const kind of KINDS) {
    let files = 0, bytes = 0;
    const present: string[] = [];
    for (const p of kind.paths) if (existsSync(join(homeDir(), p.rel))) present.push(p.rel);
    walkKind(kind, days, (_a, _d, size) => { files++; bytes += size; });
    for (const g of kind.generated ?? []) {
      // Presence only: the keychain and gh are asked in collect(), after a yes.
      const probe = g.to === '.claude/.credentials.json' ? mac && run('security', ['find-generic-password', '-s', 'Claude Code-credentials']) !== null
        : g.to === '.config/gh/hosts.yml' ? have('gh') && run('gh', ['auth', 'status']) !== null
        : g.to === '.gitconfig' ? existsSync(join(homeDir(), '.gitconfig'))
        : g.to === '.zshrc.local' ? existsSync(join(homeDir(), '.zshrc'))
        : false;
      if (probe) { present.push(g.to); files++; }
    }
    if (present.length) out.push({ kind, files, bytes, present });
  }
  return out;
}

export interface Agent { id: 'claude' | 'codex' | 'opencode' | 'pi'; bin: string; label: string }
export const AGENTS: Agent[] = [
  { id: 'claude', bin: 'claude', label: 'Claude Code' },
  { id: 'codex', bin: 'codex', label: 'Codex' },
  { id: 'opencode', bin: 'opencode', label: 'opencode' },
  { id: 'pi', bin: 'pi', label: 'pi' },
];
export function localAgents(): Agent[] {
  return AGENTS.filter((a) => have(a.bin));
}

export function source() {
  return { hostname: hostname(), os: platform(), user: userInfo().username };
}


export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}

export function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
