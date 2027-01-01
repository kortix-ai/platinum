// Moving this computer onto the home volume (agents, logins, configs) and
// moving repositories onto a box.
//
// Home: every chosen kind's files are uploaded to the volume at the same path
// relative to $HOME. Text configs have the local home path rewritten to
// /home/dev, so an agent's settings that name ~/... keep working.
//
// Repos: the box clones from the remote (datacenter bandwidth, not yours), then
// receives only what the remote does not have: a bundle of local-only commits,
// the uncommitted diff, untracked files, and ignored secrets-like files such as
// .env.local. Nothing heavy (node_modules, builds) moves; the box reinstalls.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { Ctx } from '../../context';
import { sdk, viaSdk } from '../../util';
import { type Box, type ExecResult, exec, runLong } from './api';
import { type Found, type HistoryWindow, DEFAULT_HISTORY_DAYS, homeDir, source, walkKind } from './scan';
import { HOME_MOUNT, WORK, homeVolume } from './spec';

const TEXT = /\.(json|toml|ya?ml|md|txt|ini|cfg|conf|sh|zsh|env)$|(^|\/)(config|settings|credentials|hosts|\.?[a-z]+rc)$/i;
const REWRITE_MAX = 4 * 1024 * 1024;

export interface HomeReport { kind: string; files: number; bytes: number; ms: number; skipped?: string }

/** Upload the chosen kinds to the home volume. Values are read here, in-process, and never leave as an argument. */
export async function migrateHome(ctx: Ctx, chosen: Found[], onStatus: (s: string) => void, days: HistoryWindow = DEFAULT_HISTORY_DAYS): Promise<HomeReport[]> {
  const vol = await viaSdk(() => sdk(ctx).volumes.open(homeVolume()));
  const reports: HomeReport[] = [];
  const localHome = homeDir().replace(/\/+$/, '');
  for (const f of chosen) {
    const t0 = Date.now();
    let files = 0, bytes = 0;
    onStatus(`moving ${f.kind.id}`);
    const r = await viaSdk(() => vol.files.upload((up) => {
      walkKind(f.kind, days, (fileAbs, dst, size, mode) => {
        files++; bytes += size;
        if (size <= REWRITE_MAX && TEXT.test(fileAbs)) {
          const text = readFileSync(fileAbs).toString('utf8');
          if (text.includes(localHome)) {
            up.file(Buffer.from(text.split(localHome + '/').join(HOME_MOUNT + '/').split(localHome).join(HOME_MOUNT)), dst, { mode });
            return;
          }
        }
        up.file(fileAbs, dst, { mode });
      });
      for (const g of f.kind.generated ?? []) {
        const v = g.read();
        if (!v) continue;
        files++; bytes += v.length;
        up.file(v, '/' + g.to, { mode: g.mode });
      }
    }, { overwrite: true }));
    reports.push({ kind: f.kind.id, files, bytes: Number((r as any)?.uploaded_bytes ?? bytes), ms: Date.now() - t0 });
  }
  return reports;
}

export async function readManifest(ctx: Ctx): Promise<any> {
  const vol = await viaSdk(() => sdk(ctx).volumes.open(homeVolume()));
  try { return JSON.parse(await vol.files.readText('/.pt/manifest.json')); } catch { return null; }
}

export async function writeManifest(ctx: Ctx, patch: (m: any) => void): Promise<void> {
  const vol = await viaSdk(() => sdk(ctx).volumes.open(homeVolume()));
  const now = new Date().toISOString();
  const m = (await readManifest(ctx)) ?? { version: 1, created_at: now, source: source(), imported: [], repos: [] };
  patch(m);
  m.updated_at = now;
  await viaSdk(() => vol.files.write('/.pt/manifest.json', JSON.stringify(m, null, 2) + '\n'));
}

// ── repositories ─────────────────────────────────────────────────────────────

const git = (cwd: string, args: string[], input?: Buffer) => {
  const r = spawnSync('git', args, { cwd, input, maxBuffer: 1 << 30, encoding: 'buffer' });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0), err: (r.stderr ?? Buffer.alloc(0)).toString() };
};

/** Every git repository at or below `root` (not descending into a repo, node_modules or dot dirs). */
export function findRepos(root: string, depth = 4): string[] {
  const out: string[] = [];
  const visit = (dir: string, d: number) => {
    try {
      const g = statSync(join(dir, '.git'));
      // A linked worktree (.git is a file) belongs to its main repo: see findWorktrees.
      if (g.isDirectory()) out.push(dir);
      return;
    } catch { /* not a repo */ }
    if (d <= 0) return;
    let ents: string[] = [];
    try { ents = readdirSync(dir); } catch { return; }
    for (const e of ents) {
      if (e.startsWith('.') || e === 'node_modules') continue;
      const p = join(dir, e);
      try { if (statSync(p).isDirectory()) visit(p, d - 1); } catch { /* unreadable */ }
    }
  };
  visit(root, depth);
  return out;
}

// Ignored files that are configuration, not output: these are what a fresh
// clone lacks and a developer would otherwise copy by hand.
const KEEP_IGNORED = /(^|\/)(\.env(\.[\w.-]+)?|\.dev\.vars|[\w.-]*\.local(\.[\w]+)?|\.npmrc|\.tool-versions|\.mise\.toml|\.secrets?(\.[\w]+)?)$/;
const HEAVY = /(^|\/)(node_modules|\.next|dist|build|out|target|\.turbo|\.venv|venv|__pycache__|\.cache|coverage|\.git)(\/|$)/;

/** Linked worktrees of a main repo that live under `root`. */
export function findWorktrees(main: string, root: string): string[] {
  const out = git(main, ['worktree', 'list', '--porcelain']).out.toString();
  return out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length))
    .filter((p) => p !== main && (p + '/').startsWith(root.replace(/\/+$/, '') + '/') && existsSync(p));
}

export interface RepoPlan {
  path: string;
  /** Set for a linked worktree: the box path of its main repo, which moves first. */
  worktreeOf?: string;
  name: string;
  dest: string;
  remote: string | null;
  branch: string;
  head: string;
  localOnlyCommits: number;
  dirty: number;
  untracked: string[];
  ignoredKept: string[];
}

export function planWorktree(path: string, base: string, main: RepoPlan): RepoPlan {
  return { ...planRepo(path, base), worktreeOf: main.dest, remote: main.remote, localOnlyCommits: 0 };
}

export function planRepo(path: string, base: string): RepoPlan {
  const rel = relative(base, path) || basename(path);
  const remote = git(path, ['remote', 'get-url', 'origin']).out.toString().trim() || null;
  const branch = git(path, ['rev-parse', '--abbrev-ref', 'HEAD']).out.toString().trim();
  const head = git(path, ['rev-parse', 'HEAD']).out.toString().trim();
  const localOnly = remote ? git(path, ['rev-list', '--count', '--all', '--not', '--remotes']).out.toString().trim() : '0';
  const dirty = git(path, ['status', '--porcelain', '--untracked-files=no']).out.toString().split('\n').filter(Boolean).length;
  const untracked = git(path, ['ls-files', '-z', '-o', '--exclude-standard']).out.toString().split('\0').filter((f) => f && !HEAVY.test(f));
  const ignoredKept = git(path, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory', '--no-empty-directory']).out.toString().split('\0')
    // --directory collapses an ignored directory to one entry (`dist/`): only files are candidates.
    .filter((f) => f && !f.endsWith('/') && KEEP_IGNORED.test(f) && !HEAVY.test(f))
    .filter((f) => { try { return statSync(join(path, f)).size < 1 << 20; } catch { return false; } });
  return {
    path, name: basename(path), dest: `${WORK}/${rel}`, remote, branch, head,
    localOnlyCommits: Number(localOnly) || 0, dirty, untracked, ignoredKept,
  };
}

export interface RepoReport { name: string; dest: string; ms: { stage: number; restore: number }; stagedBytes: number; result: ExecResult }

/** Stage a repo's local-only state on the home volume, then rebuild it on the box under /work. */
export async function moveRepo(ctx: Ctx, box: Box, plan: RepoPlan, onStatus: (s: string) => void): Promise<RepoReport> {
  const vol = await viaSdk(() => sdk(ctx).volumes.open(homeVolume()));
  const stage = `/.pt/transfer/${plan.name}-${Date.now().toString(36)}`;
  const tmp = mkdtempSync(join(tmpdir(), 'pt-move-'));
  const t0 = Date.now();
  let stagedBytes = 0;
  try {
    onStatus(`${plan.name}: packing local state`);
    // Commits and refs the remote lacks (all of them when there is no remote).
    const bundle = join(tmp, 'local.bundle');
    const bArgs = plan.remote && plan.localOnlyCommits === 0 ? null
      : plan.remote ? ['bundle', 'create', bundle, '--all', '--not', '--remotes'] : ['bundle', 'create', bundle, '--all'];
    let hasBundle = false;
    // A worktree's commits are its main repo's: that bundle already carried them.
    if (bArgs && !plan.worktreeOf) hasBundle = git(plan.path, bArgs).ok;
    const diff = git(plan.path, ['diff', '--binary', 'HEAD']).out;
    const stashes = git(plan.path, ['stash', 'list', '--format=%H']).out.toString().split('\n').filter(Boolean);
    const refs = git(plan.path, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/stash']).out;
    onStatus(`${plan.name}: uploading ${plan.untracked.length + plan.ignoredKept.length} local files`);
    const r = await viaSdk(() => vol.files.upload((up) => {
      if (hasBundle) up.file(bundle, `${stage}/local.bundle`);
      up.file(diff, `${stage}/worktree.diff`);
      up.file(refs, `${stage}/refs`);
      up.file(Buffer.from(JSON.stringify({ ...plan, stashes, path: undefined, untracked: undefined, ignoredKept: undefined }, null, 2)), `${stage}/plan.json`);
      for (const f of [...plan.untracked, ...plan.ignoredKept]) {
        let st; try { st = statSync(join(plan.path, f)); } catch { continue; }
        if (!st.isFile()) continue;
        up.file(join(plan.path, f), `${stage}/files/${f}`, { mode: st.mode & 0o777 });
      }
    }, { overwrite: true }));
    stagedBytes = Number((r as any)?.uploaded_bytes ?? 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const staged = Date.now();
  onStatus(`${plan.name}: rebuilding on ${box.name}`);
  // A running box's home mount only sees new commits after a pull, which open
  // files block. A fresh read-only mount of the volume always sees the head:
  // attach one for the copy, detach it after.
  const mnt = `/mnt/pt-transfer-${Date.now().toString(36)}`;
  const att: any = await ctx.client.post(`/v1/sandboxes/${box.id}/volumes/_`, { volume: homeVolume(), mount_path: mnt, read_only: true });
  const mountId = att?.id ?? att?.mount?.id;
  for (let i = 0; i < 60 && att?.state === 'pending'; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const ms: any = await ctx.client.get(`/v1/sandboxes/${box.id}/volumes`);
    const m = (Array.isArray(ms) ? ms : ms.data ?? ms.mounts ?? []).find((x: any) => x.id === mountId);
    if (m?.state && m.state !== 'pending') break;
  }
  const S = `${mnt}${stage}`;
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const script = [
    'set -e',
    `D=${q(plan.dest)}; S=${q(S)}`,
    'mkdir -p "$(dirname "$D")"',
    plan.worktreeOf
      ? `[ -e "$D/.git" ] || git -C ${q(plan.worktreeOf)} worktree add -f --no-checkout ${plan.branch === 'HEAD' ? '--detach ' : ''}"$D" ${q(plan.branch === 'HEAD' ? plan.head : plan.branch)}`
      : plan.remote
        ? `[ -d "$D/.git" ] || git clone --no-checkout ${q(plan.remote)} "$D"`
        : `[ -d "$D/.git" ] || git init -q "$D"`,
    'cd "$D"',
    '[ -f "$S/local.bundle" ] && git fetch -q "$S/local.bundle" "refs/*:refs/pt-local/*" || true',
    // Local branches point where they pointed on the laptop (a worktree shares its main's).
    plan.worktreeOf ? ': ' : 'while read -r ref sha; do case "$ref" in refs/heads/*) git update-ref "$ref" "$sha" 2>/dev/null || true;; esac; done < "$S/refs"',
    plan.worktreeOf ? ': ' : `git checkout -q -f ${q(plan.branch === 'HEAD' ? plan.head : plan.branch)} 2>/dev/null || git checkout -q -f ${q(plan.head)}`,
    `git reset -q --hard ${q(plan.head)}`,
    '[ -s "$S/worktree.diff" ] && git apply --whitespace=nowarn "$S/worktree.diff"',
    '[ -d "$S/files" ] && cp -a "$S/files/." "$D/"',
    'git for-each-ref --format="%(refname)" refs/pt-local | xargs -r -n1 git update-ref -d',
    'echo "moved $(git rev-parse --short HEAD) $(git status --porcelain | wc -l) changed"',
  ].join('\n');
  let result: ExecResult;
  try {
    result = await runLong(ctx, box, `su - dev -s /bin/bash -c ${q(script)}`, (l) => onStatus(`${plan.name}: ${l.slice(0, 80)}`));
  } finally {
    if (mountId) await ctx.client.del(`/v1/sandboxes/${box.id}/volumes/${mountId}`, { commit: 'false' }).catch(() => {});
    await vol.files.remove(stage, { recursive: true }).catch(() => {});
  }
  return { name: plan.name, dest: plan.dest, ms: { stage: staged - t0, restore: Date.now() - staged }, stagedBytes, result };
}

/** Claude Code keys its per-project memory and sessions by the project's absolute path. Re-key the moved ones. */
export async function rekeyAgentProjects(ctx: Ctx, box: Box, moves: Array<{ from: string; to: string }>): Promise<ExecResult> {
  const py = String.raw`
import json, os, sys
moves = json.loads(sys.argv[1])
home = "/home/dev"
key = lambda p: p.replace("/", "-").replace(".", "-")
proj = os.path.join(home, ".claude", "projects")
for m in moves:
    src, dst = os.path.join(proj, key(m["local"])), os.path.join(proj, key(m["to"]))
    if os.path.isdir(src) and not os.path.exists(dst):
        os.rename(src, dst)
cj = os.path.join(home, ".claude.json")
if os.path.isfile(cj):
    d = json.load(open(cj))
    ps = d.get("projects") or {}
    for m in moves:
        if m["from"] in ps and m["to"] not in ps:
            ps[m["to"]] = ps.pop(m["from"])
    d["projects"] = ps
    tmp = cj + ".pt"
    json.dump(d, open(tmp, "w"), indent=2)
    os.replace(tmp, cj)
print("ok")
`;
  // The local paths were already rewritten from $HOME to /home/dev on upload.
  const local = homeDir().replace(/\/+$/, '');
  const rewritten = moves.map((m) => ({ local: m.from, from: m.from.startsWith(local) ? HOME_MOUNT + m.from.slice(local.length) : m.from, to: m.to }));
  const b64 = Buffer.from(py).toString('base64');
  const arg = Buffer.from(JSON.stringify(rewritten)).toString('base64');
  return exec(ctx, box.id, `su - dev -s /bin/sh -c "python3 -c \\"\\$(echo ${b64} | base64 -d)\\" \\"\\$(echo ${arg} | base64 -d)\\""`);
}

/** Every repo under `root` to move, main repos first, then (with `worktrees`) their linked worktrees under `root`. */
export function planFolder(root: string, opts: { worktrees?: boolean } = {}): RepoPlan[] {
  const base = dirname(root);
  const mains = findRepos(root).map((p) => planRepo(p, base));
  if (!opts.worktrees) return mains;
  const wts = mains.flatMap((m) => findWorktrees(m.path, root).map((w) => planWorktree(w, base, m)));
  return [...mains, ...wts];
}
