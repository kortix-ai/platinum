// Fixture computers for the PTXP E2E suite: a HOME with a FAKE credential and
// config for every kind onboarding moves, stub CLIs on PATH, and a repository
// with every kind of local state. Generated per run (never committed: the
// values are per-run markers, and the secret gate rightly refuses .env files).
//
// Every fake secret contains `PTXPFAKE-<id>`, so one grep proves none leaked
// into ptxp's output, its metrics or a file that must not move.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const REPO_URL = 'https://github.com/octocat/Hello-World.git';

/** Claude Code keys a project's memory and sessions by its path, `/` and `.` → `-`. */
export const claudeKey = (p: string) => p.replace(/[/.]/g, '-');

export interface RepoFixture {
  /** The main checkout and its linked worktree, both under `<home>/Projects`. */
  path: string;
  wt: string;
  /** Where onboarding rebuilds them: /work/<path relative to the repos folder's parent>. */
  dest: string;
  wtDest: string;
  remote: string | null;
  branch: string;
  wtBranch: string;
}

/** Fake Keychain items the stub `security` answers (move-secret --keychain). */
export interface KeychainFixture { service: string; value: string; acctService: string; account: string; acctValue: string }

/** A repo's ignored env files (R23): home-relative to the repo, with the class each must get. */
export interface EnvFixture { file: string; cls: 'dev' | 'staging' | 'prod'; body: string; /** keys over dev+staging (held back by --skip-prod) */ prodKeys: string[] }

export interface HomeFixture {
  id: string;
  /** realpath'd: git reports /private/var/…, and a HOME of /var/… would rewrite nothing. */
  root: string;
  home: string;
  bin: string;
  /** Stubs append here: open.log, notify.log, clipboard, exec-ran, stub-calls.log. */
  logs: string;
  marker: string;
  ghToken: string;
  ghLogin: string;
  /** Every kind, for `--only` (desktop and gcloud are off by default). */
  kinds: string[];
  /** Home-relative paths that must arrive on the box, per kind. */
  expect: Record<string, string[]>;
  /** Credentials: owned by dev and 0600 on the box. */
  secretFiles: string[];
  /** Home-relative paths that must NOT arrive (caches, other machines' state, old history). */
  notMoved: string[];
  /** Text configs that name the local home: on the box they name /home/dev. */
  rewritten: string[];
  repo: RepoFixture | null;
  /** The env files in repo.path (all classes). */
  env: EnvFixture[];
  /** A second repo outside ~/Projects, the same kinds of env files, for `ptxp move --skip-prod`. */
  skipRepo: { path: string; env: EnvFixture[] };
  keychain: KeychainFixture;
}

const mac = process.platform === 'darwin';

function put(home: string, rel: string, body: string, mode = 0o644): void {
  const p = join(home, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body, { mode });
  chmodSync(p, mode);
}

function age(home: string, rel: string, days: number): void {
  const t = (Date.now() - days * 86_400_000) / 1000;
  utimesSync(join(home, rel), t, t);
}

/** A run's scratch root (realpath, so every tool agrees on the spelling). */
export function fixtureRoot(id: string, base = process.env.PTXP_E2E_TMP || tmpdir()): string {
  const root = join(realpathSync(base), `ptxp-e2e-${id}`);
  mkdirSync(root, { recursive: true });
  return root;
}

/** Stub CLIs first on PATH. `gh` answers like a logged-in gh; the macOS
 *  helpers (security, open, osascript, pbcopy/pbpaste) record instead of
 *  touching the real Keychain, browser or clipboard, so a binary that ignores
 *  the PT_LINK_* hooks or the keychain switch still cannot reach them. */
function stubs(bin: string, logs: string, ghToken: string, ghLogin: string, keychain: KeychainFixture): void {
  mkdirSync(bin, { recursive: true });
  mkdirSync(logs, { recursive: true });
  const L = JSON.stringify(logs);
  const sh = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n# ptxp e2e stub\necho "${name} $*" >> ${L}/stub-calls.log\n${body}\n`, { mode: 0o755 });
  };
  sh('gh', [
    'case "$1 $2" in',
    `  "auth token") printf '%s\\n' '${ghToken}' ;;`,
    `  "auth status") echo "Logged in to github.com account ${ghLogin}" >&2 ;;`,
    `  "api user") printf '%s\\n' '${ghLogin}' ;;`,
    '  *) echo "gh stub: $*" >&2; exit 1 ;;',
    'esac',
  ].join('\n'));
  // The real Keychain holds the author's Claude login: never let a test read it.
  // Two fake items answer (move-secret --keychain); everything else is absent.
  sh('security', [
    's=; a=',
    'while [ $# -gt 0 ]; do case "$1" in -s) s=$2; shift 2 ;; -a) a=$2; shift 2 ;; *) shift ;; esac; done',
    'case "$s@$a" in',
    `  ${JSON.stringify(keychain.service + '@')}) printf '%s\\n' ${JSON.stringify(keychain.value)} ;;`,
    `  ${JSON.stringify(keychain.acctService + '@' + keychain.account)}) printf '%s\\n' ${JSON.stringify(keychain.acctValue)} ;;`,
    '  *) exit 44 ;;',
    'esac',
  ].join('\n'));
  sh('open', `printf '%s\\n' "$*" >> ${L}/open-path.log`);
  sh('xdg-open', `printf '%s\\n' "$*" >> ${L}/open-path.log`);
  sh('osascript', `printf '%s\\n' "$*" >> ${L}/notify-path.log`);
  sh('pbcopy', `cat > ${L}/clipboard-path`);
  sh('pbpaste', `cat ${L}/clipboard-path 2>/dev/null`);
  // The hooks the link daemon is pointed at (PT_LINK_OPEN_CMD, …).
  sh('record-open', `printf '%s\\n' "$1" >> ${L}/open.log`);
  sh('record-notify', `printf '%s\\n' "$*" >> ${L}/notify.log`);
  sh('record-clipboard', [
    'case "$1" in',
    `  copy) cat > ${L}/clipboard ;;`,
    `  paste) cat ${L}/clipboard 2>/dev/null ;;`,
    // The computer's clipboard as types and a PNG (R30: xclip/wl-paste on a box).
    `  targets) cat ${L}/clip-targets 2>/dev/null ;;`,
    `  paste-image) cat ${L}/clip-image ;;`,
    '  *) exit 2 ;;',
    'esac',
  ].join('\n'));
}

function git(cwd: string, home: string, args: string[]): string {
  // The fixture's own HOME, and no system config: the author's ~/.gitconfig
  // (signing, hooks, helpers) must not shape the fixture.
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', LANG: 'C' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  return r.stdout.trim();
}

/** Ignored env files of every class (fake values, each carrying the marker). */
export function envFiles(marker: string, tag: string): EnvFixture[] {
  return [
    { file: '.env.keys', cls: 'prod', prodKeys: ['DOTENV_PRIVATE_KEY_PROD'], body: `#/ private keys\nDOTENV_PRIVATE_KEY_DEV="${marker}-${tag}-key-dev"\nDOTENV_PRIVATE_KEY_STAGING="${marker}-${tag}-key-stg"\nDOTENV_PRIVATE_KEY_PROD="${marker}-${tag}-key-prod"\n` },
    { file: '.env.staging', cls: 'staging', prodKeys: [], body: `API_URL=https://api-staging.example.invalid\nSTRIPE_SECRET=${marker}-${tag}-stg\n` },
    { file: '.env.armor', cls: 'prod', prodKeys: ['DOTENVX_ARMOR_TOKEN'], body: `DOTENVX_ARMOR_TOKEN=${marker}-${tag}-armor\n` },
    { file: '.vercel/.env.production.local', cls: 'prod', prodKeys: ['VERCEL_OIDC_TOKEN'], body: `VERCEL_OIDC_TOKEN=${marker}-${tag}-vercel\n` },
  ];
}
export const ENV_IGNORE = '.env.local\n.env.keys\n.env.staging\n.env.armor\n.vercel/\nnode_modules/\n';
/** A tracked, encrypted dev profile (its public key only: nothing secret). */
export const ENV_PROFILE = '#/ public key, encrypted values\nDOTENV_PUBLIC_KEY_DEV="03e2e0fixture"\nAPI_URL="encrypted:e2e"\n';

/** Projects/hello-world: a public clone + a local-only commit, an uncommitted
 *  change, an untracked file, an ignored .env.local; Projects/hello-world-wt: a
 *  linked worktree on its own local branch with its own change and file.
 *  Offline (or `repoUrl: null`) it is a repo without a remote. */
function repos(home: string, id: string, repoUrl: string | null): RepoFixture {
  const projects = join(home, 'Projects');
  const path = join(projects, 'hello-world');
  const wt = join(projects, 'hello-world-wt');
  mkdirSync(projects, { recursive: true });
  let remote: string | null = null;
  if (repoUrl && spawnSync('git', ['clone', '-q', repoUrl, path], { env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: 'ignore', timeout: 60_000 }).status === 0) {
    remote = repoUrl;
  } else {
    mkdirSync(path, { recursive: true });
    git(path, home, ['init', '-q', '-b', 'master']);
    writeFileSync(join(path, 'README'), 'Hello World!\n');
    git(path, home, ['add', 'README']);
    git(path, home, ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', 'commit', '-q', '-m', 'initial']);
  }
  const who = ['-c', 'user.name=PTXP E2E', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false'];
  // Committed, so the box ignores .env.local too and `git status` can match.
  writeFileSync(join(path, '.gitignore'), ENV_IGNORE);
  // The tracked dotenvx profile .env.keys opens (a key file nothing opens is only listed, never moved).
  writeFileSync(join(path, '.env.dev'), ENV_PROFILE);
  git(path, home, ['add', '.gitignore', '.env.dev']);
  git(path, home, [...who, 'commit', '-q', '-m', `e2e ${id}: a local-only commit`]);
  const branch = git(path, home, ['rev-parse', '--abbrev-ref', 'HEAD']);
  writeFileSync(join(path, 'README'), `Hello World!\nuncommitted ${id}\n`);
  writeFileSync(join(path, 'notes.md'), `untracked ${id}\n`);
  writeFileSync(join(path, '.env.local'), `API_URL=http://localhost:3000\nFEATURE=${id}\n`);
  for (const e of envFiles(`PTXPFAKE-${id}`, 'hw')) put(path, e.file, e.body, 0o600);
  mkdirSync(join(path, 'node_modules', 'left-pad'), { recursive: true });
  writeFileSync(join(path, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
  const wtBranch = `e2e-wt-${id}`;
  git(path, home, ['worktree', 'add', '-q', wt, '-b', wtBranch]);
  writeFileSync(join(wt, 'README'), `Hello World!\nworktree ${id}\n`);
  writeFileSync(join(wt, 'wt-notes.md'), `worktree untracked ${id}\n`);
  return { path, wt, dest: '/work/Projects/hello-world', wtDest: '/work/Projects/hello-world-wt', remote, branch, wtBranch };
}

/** The onboarding fixture: every kind, stubs, repos, files the link may reach. */
export function buildHome(root: string, id: string, opts: { repoUrl?: string | null } = {}): HomeFixture {
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const logs = join(root, 'logs');
  mkdirSync(home, { recursive: true });
  const marker = `PTXPFAKE-${id}`;
  const fake = (kind: string) => `${marker}-${kind}`;
  const ghToken = fake('gh');
  const ghLogin = `ptxp-e2e-${id}`;
  const keychain: KeychainFixture = { service: `ptxp-e2e-${id}-svc`, value: fake('keychain'), acctService: `ptxp-e2e-${id}-acct`, account: 'e2e-acct', acctValue: fake('keychain-acct') };
  stubs(bin, logs, ghToken, ghLogin, keychain);
  const repoUrl = opts.repoUrl === undefined ? REPO_URL : opts.repoUrl;
  const repo = repos(home, id, repoUrl);
  const repoKey = claudeKey(repo.path);
  // Outside the code folder: only `ptxp move` takes it (R23 --skip-prod).
  const skipPath = join(home, 'other', 'skiprepo');
  mkdirSync(skipPath, { recursive: true });
  git(skipPath, home, ['init', '-q', '-b', 'main']);
  writeFileSync(join(skipPath, 'README'), `skip ${id}\n`);
  writeFileSync(join(skipPath, '.gitignore'), ENV_IGNORE);
  writeFileSync(join(skipPath, '.env.dev'), ENV_PROFILE);
  git(skipPath, home, ['add', 'README', '.gitignore', '.env.dev']);
  git(skipPath, home, ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'skip']);
  const skipEnv = envFiles(marker, 'skip');
  for (const e of skipEnv) put(skipPath, e.file, e.body, 0o600);
  const S = 0o600;

  // claude
  put(home, '.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: fake('claude'), refreshToken: fake('claude-refresh'), expiresAt: 4102444800000, scopes: ['user:inference'] } }) + '\n', S);
  put(home, '.claude/settings.json', JSON.stringify({ statusLine: { type: 'command', command: `${home}/.claude/statusline.sh` }, permissions: { allow: ['Bash(git status)'] } }, null, 2) + '\n');
  put(home, '.claude/statusline.sh', 'echo e2e\n', 0o755);
  put(home, '.claude/CLAUDE.md', `# e2e ${id}\n`);
  put(home, '.claude/skills/e2e/SKILL.md', `---\nname: e2e\ndescription: fixture\n---\n`);
  put(home, `.claude/projects/${repoKey}/memory/MEMORY.md`, `- remember ${id}\n`);
  put(home, `.claude/projects/${repoKey}/recent-session.jsonl`, '{"type":"user","message":"hi"}\n');
  put(home, `.claude/projects/${repoKey}/old-session.jsonl`, '{"type":"user","message":"old"}\n');
  age(home, `.claude/projects/${repoKey}/old-session.jsonl`, 90);
  put(home, '.claude/statsig/cache.json', '{}\n');
  put(home, '.claude/shell-snapshots/snap.sh', 'echo snapshot\n');
  put(home, '.claude.json', JSON.stringify({ userID: `e2e-${id}`, projects: { [repo.path]: { hasTrustDialogAccepted: true, allowedTools: [] } } }, null, 2) + '\n');
  // codex
  put(home, '.codex/auth.json', JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: fake('codex'), refresh_token: fake('codex-refresh') } }) + '\n', S);
  put(home, '.codex/config.toml', `model = "gpt-5"\n\n[projects."${repo.path}"]\ntrust_level = "trusted"\n`);
  put(home, '.codex/AGENTS.md', `# codex e2e ${id}\n`);
  put(home, '.codex/prompts/e2e.md', 'Say hi.\n');
  put(home, '.codex/sessions/2026/10/24/rollout-e2e.jsonl', '{"type":"session_meta"}\n');
  put(home, '.codex/log/codex-tui.log', 'log\n');
  // A copy an older ptxp left where Codex lists it twice: onboarding removes it from the home volume (R25).
  put(home, '.codex/skills/ptxp/SKILL.md', `---\nname: ptxp\ndescription: an older build\n---\nold ${id}\n`);
  // opencode
  put(home, '.config/opencode/opencode.json', JSON.stringify({ $schema: 'https://opencode.ai/config.json', theme: 'system' }) + '\n');
  put(home, '.local/share/opencode/auth.json', JSON.stringify({ anthropic: { type: 'api', key: fake('opencode') } }) + '\n', S);
  // pi
  put(home, '.pi/agent/auth.json', JSON.stringify({ anthropic: { type: 'api_key', key: fake('pi') } }) + '\n', S);
  put(home, '.pi/agent/settings.json', JSON.stringify({ defaultProvider: 'anthropic' }) + '\n');
  // git: identity and aliases stay; every line naming this machine goes.
  put(home, '.gitconfig', [
    '[user]', '\tname = PTXP E2E', '\temail = e2e@example.invalid',
    '[alias]', '\tst = status -sb',
    '[init]', '\tdefaultBranch = main',
    '[core]', `\texcludesfile = ${home}/.gitignore_global`, '\teditor = code --wait',
    '[credential]', '\thelper = osxkeychain',
    '[gpg "ssh"]', '\tprogram = /Applications/1Password.app/Contents/MacOS/op-ssh-sign',
    '[safe]', `\tdirectory = ${home}/tmp`,
    '[diff]', '\ttool = opendiff',
    '[difftool "opendiff"]', '\tcmd = opendiff "$LOCAL" "$REMOTE"',
    '',
  ].join('\n'));
  put(home, '.gitignore_global', '.DS_Store\n');
  // aws
  put(home, '.aws/config', '[default]\nregion = eu-west-1\noutput = json\n');
  put(home, '.aws/credentials', `[default]\naws_access_key_id = ${fake('aws-id')}\naws_secret_access_key = ${fake('aws')}\n`, S);
  put(home, '.aws/cli/cache/x.json', '{}\n');
  // gcloud
  put(home, '.config/gcloud/application_default_credentials.json', JSON.stringify({ type: 'authorized_user', client_id: 'e2e', refresh_token: fake('gcloud') }) + '\n', S);
  put(home, '.config/gcloud/configurations/config_default', '[core]\naccount = e2e@example.invalid\nproject = ptxp-e2e\n');
  put(home, '.config/gcloud/logs/2026.10.24/x.log', 'log\n');
  // npm
  put(home, '.npmrc', `//registry.npmjs.org/:_authToken=${fake('npm')}\n`, S);
  // vercel, cloudflare: macOS keeps them under ~/Library; the box under XDG.
  put(home, mac ? 'Library/Application Support/com.vercel.cli/auth.json' : '.local/share/com.vercel.cli/auth.json', JSON.stringify({ token: fake('vercel') }) + '\n', S);
  put(home, mac ? 'Library/Preferences/.wrangler/config/default.toml' : '.config/.wrangler/config/default.toml', `oauth_token = "${fake('cloudflare')}"\n`, S);
  // supabase
  put(home, '.supabase/access-token', fake('supabase') + '\n', S);
  // shell: aliases move to ~/.zshrc.local; a secret export and machine lines stay here.
  put(home, '.zshrc', [
    '# e2e zshrc',
    'export PATH="/opt/homebrew/bin:$PATH"',
    "alias gs='git status'",
    "alias ll='ls -la'",
    'export EDITOR=vim',
    `export OPENAI_API_KEY=${fake('shell')}`,
    `export GITHUB_TOKEN=${fake('shell-gh')}`,
    'alias o="open -a Finder ."',
    '',
  ].join('\n'));
  put(home, '.zsh_history', `: 1729700000:0;echo e2e-history-${id}\n`, S);
  // Desktop
  put(home, 'Desktop/notes.txt', `desktop ${id}\n`);
  put(home, 'Desktop/plans/plan.md', '# plan\n');
  // What `ptxp local` may reach (policy files: ["~"]), and a symlink out of it.
  put(home, 'linkfiles/hello.txt', `hello from the computer ${id}\n`);
  if (!existsSync(join(home, 'linkfiles/escape'))) symlinkSync('/etc', join(home, 'linkfiles/escape'));

  const expect: Record<string, string[]> = {
    claude: ['.claude/.credentials.json', '.claude/settings.json', '.claude/CLAUDE.md', '.claude/skills/e2e/SKILL.md', '.claude.json'],
    codex: ['.codex/auth.json', '.codex/config.toml', '.codex/AGENTS.md', '.codex/prompts/e2e.md', '.codex/sessions/2026/10/24/rollout-e2e.jsonl'],
    opencode: ['.config/opencode/opencode.json', '.local/share/opencode/auth.json'],
    pi: ['.pi/agent/auth.json', '.pi/agent/settings.json'],
    gh: ['.config/gh/hosts.yml'],
    git: ['.gitconfig', '.gitignore_global'],
    aws: ['.aws/config', '.aws/credentials'],
    gcloud: ['.config/gcloud/application_default_credentials.json', '.config/gcloud/configurations/config_default'],
    npm: ['.npmrc'],
    vercel: ['.local/share/com.vercel.cli/auth.json'],
    cloudflare: ['.config/.wrangler/config/default.toml'],
    supabase: ['.supabase/access-token'],
    shell: ['.zsh_history', '.zshrc.local'],
    desktop: ['Desktop/notes.txt', 'Desktop/plans/plan.md'],
  };
  return {
    id, root, home, bin, logs, marker, ghToken, ghLogin,
    kinds: Object.keys(expect),
    expect,
    secretFiles: [
      '.claude/.credentials.json', '.codex/auth.json', '.local/share/opencode/auth.json', '.pi/agent/auth.json',
      '.config/gh/hosts.yml', '.aws/credentials', '.config/gcloud/application_default_credentials.json', '.npmrc',
      '.local/share/com.vercel.cli/auth.json', '.config/.wrangler/config/default.toml', '.supabase/access-token',
    ],
    notMoved: [
      `.claude/projects/${repoKey}/old-session.jsonl`, '.claude/statsig/cache.json', '.claude/shell-snapshots/snap.sh',
      '.codex/log/codex-tui.log', '.aws/cli/cache/x.json', '.config/gcloud/logs/2026.10.24/x.log', 'linkfiles/hello.txt',
      'Projects', 'Library',
    ],
    rewritten: ['.claude/settings.json', '.codex/config.toml', '.claude.json'],
    repo,
    env: [{ file: '.env.local', cls: 'dev', prodKeys: [], body: '' }, ...envFiles(marker, 'hw')],
    skipRepo: { path: skipPath, env: skipEnv },
    keychain,
  };
}

/** A bare computer for login tests: stubs on PATH, nothing signed in. */
export function buildLoginHome(root: string): { home: string; bin: string } {
  const home = join(root, 'login-home');
  mkdirSync(home, { recursive: true });
  return { home, bin: join(root, 'bin') };
}

/** A heavy home for the scan budget (20k files in agent history). */
export function buildHeavyHome(root: string, files = 20_000): string {
  const home = join(root, 'heavy-home');
  if (existsSync(join(home, '.done'))) return home;
  const per = 200;
  for (let d = 0; d * per < files; d++) {
    const dir = join(home, '.claude', 'projects', `-work-p${d}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < per && d * per + f < files; f++) writeFileSync(join(dir, `s${f}.jsonl`), '{"type":"user"}\n');
  }
  put(home, '.claude.json', '{}\n');
  put(home, '.gitconfig', '[user]\n\tname = heavy\n');
  writeFileSync(join(home, '.done'), '');
  return home;
}
