//! Repositories onto a box. The box clones from the remote (datacenter
//! bandwidth, not yours), then gets only what the remote lacks, staged on
//! the home volume: a bundle of local-only commits and stashes, the staged
//! and unstaged diffs, untracked files and ignored env files. Nothing heavy
//! moves; the box reinstalls.

use super::git::{git, git_in, git_to, DIFF};
use ptxp_api::boxes::DevBox;
use ptxp_api::exec::{as_dev, sh_quote, ExecResult};
use ptxp_api::sandbox::{self, MountReq};
use ptxp_api::spec::{home_volume, HOME_MOUNT, WORK};
use ptxp_api::volumes::{Entry, UploadOpts, UploadResult, Uploader, Volume};
use ptxp_api::Ctx;
use ptxp_ui::Sink;
use std::collections::HashSet;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// One repository (or linked worktree) to move.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct RepoPlan {
    #[serde(skip)]
    pub path: PathBuf,
    /// A linked worktree: the box path of its main repo, which moves first.
    pub worktree_of: Option<String>,
    pub name: String,
    /// `/work/<path relative to the chosen folder's parent>`.
    pub dest: String,
    pub remote: Option<String>,
    pub branch: String,
    pub head: String,
    /// Commits on local branches that no remote-tracking ref has.
    pub local_only_commits: u64,
    /// Tracked files changed (`git status --porcelain --untracked-files=no`).
    pub dirty: u64,
    pub untracked: Vec<String>,
    /// Ignored files that are configuration (`.env*`, `*.local`, …), < 1 MiB.
    pub env_files: Vec<String>,
    /// The same files classified key by key (names and classes, never values).
    pub env: Vec<crate::envclass::EnvFile>,
    /// Keys left out of a file that moves (`--skip-prod` on a mixed `.env.keys`).
    #[serde(skip)]
    pub env_drop: Vec<(String, Vec<String>)>,
    /// What stays on this computer under `--secrets`/`--skip-prod`: whole
    /// files, or the keys left out of one (names and classes, never values).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub env_held: Vec<crate::envclass::EnvFile>,
    /// The repo's own setup the box runs after the move ([`SETUP_STEPS`]).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub setup: Vec<String>,
    /// The repo has kortix's worktree CLI (`pnpm worktree create`): moved
    /// worktrees are registered with it on the box.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub worktree_cli: bool,
    /// The bun its CI pins, when the box's default is another
    /// ([`ci_bun_pin`]): the box writes it to an excluded `mise.local.toml`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bun: Option<String>,
    /// Local services the box prepares after the move, in the background
    /// ([`prepare_script`]): `supabase` (the local Supabase and its schema),
    /// `postgres:<env file>` (a loopback `DATABASE_URL` as `pt-postgres`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub prepare: Vec<String>,
    /// Stash entries (they move too).
    pub stashes: u64,
    /// Bytes of the untracked and env files.
    pub bytes: u64,
}

/// Largest ignored file [`keeps_ignored`] brings.
const ENV_MAX: u64 = 1 << 20;

// ── finding ──────────────────────────────────────────────────────────────────

/// A git directory: `HEAD` and objects (or, for a linked worktree's,
/// `commondir`). GUI clients leave `.git` folders that are none (GitKraken's
/// `~/Projects/.git/{gk,info}`): the author's `ptxp plan` took `~/Projects`
/// for a repository and found "0 repos in ~/Projects".
pub fn is_git_dir(d: &Path) -> bool {
    d.join("HEAD").is_file() && (d.join("objects").is_dir() || d.join("commondir").is_file())
}

/// `dir` is a repository's top: `.git` a git directory, or a `gitdir:` file
/// (a linked worktree or a submodule).
pub fn is_repo(dir: &Path) -> bool {
    let g = dir.join(".git");
    match std::fs::metadata(&g) {
        Ok(m) if m.is_dir() => is_git_dir(&g),
        Ok(m) if m.is_file() => is_gitdir_file(&g),
        _ => false,
    }
}

fn is_gitdir_file(g: &Path) -> bool {
    std::fs::read(g).is_ok_and(|b| b.len() < 4096 && b.starts_with(b"gitdir:"))
}

/// The repository `dir` is in: its nearest ancestor that [`is_repo`],
/// below `stop` (the home is never a repository to move).
pub fn repo_root(dir: &Path, stop: &Path) -> Option<PathBuf> {
    dir.ancestors().take_while(|a| !stop.starts_with(a)).find(|a| is_repo(a)).map(Path::to_path_buf)
}

/// The base a box path is made from: the home for a folder under it (so a
/// repo lands at `/work/<path under ~>` whatever folder it was found from,
/// the path `ptxp attach` opens windows in), else the folder's parent.
pub fn box_base(root: &Path, home: &Path) -> PathBuf {
    if root.starts_with(home) && root != home {
        home.to_path_buf()
    } else {
        root.parent().unwrap_or(root).to_path_buf()
    }
}

/// Git repositories at or below `root` (`.git` a directory), not inside a
/// repo, node_modules or dot dirs, `depth` levels down. `root` itself may
/// also be a linked worktree or a submodule (`.git` a file).
pub fn find_repos(root: &Path, depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if root.join(".git").is_file() && is_gitdir_file(&root.join(".git")) {
        return vec![root.to_path_buf()];
    }
    let mut seen = HashSet::new();
    visit(root, depth, &mut seen, &mut out);
    out
}

fn visit(dir: &Path, depth: usize, seen: &mut HashSet<(u64, u64)>, out: &mut Vec<PathBuf>) {
    let Ok(m) = std::fs::metadata(dir) else { return };
    if !m.is_dir() || !seen.insert((m.dev(), m.ino())) {
        return;
    }
    let g = dir.join(".git");
    match std::fs::metadata(&g) {
        Ok(m) if m.is_dir() && is_git_dir(&g) => return out.push(dir.to_path_buf()),
        // A linked worktree belongs to its main repo: see find_worktrees.
        Ok(m) if m.is_file() && is_gitdir_file(&g) => return,
        // A `.git` that is no repository: look inside like any folder.
        _ => {}
    }
    if depth == 0 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut names: Vec<String> = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort_unstable();
    for n in names {
        if n.starts_with('.') || n == "node_modules" {
            continue;
        }
        visit(&dir.join(n), depth - 1, seen, out);
    }
}

fn canon(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// Linked worktrees of `main` that live under `root`.
pub fn find_worktrees(main: &Path, root: &Path) -> Vec<PathBuf> {
    let (main_c, root_c) = (canon(main), canon(root));
    let out = git(main, &["worktree", "list", "--porcelain", "-z"]);
    out.fields()
        .iter()
        .filter_map(|l| l.strip_prefix("worktree ").map(PathBuf::from))
        .filter(|p| p.is_dir() && canon(p) != main_c && canon(p).starts_with(&root_c))
        .collect()
}

/// Detached HEADs of `main`'s worktrees (itself included): commits only a
/// worktree may reach, so the main repo's bundle must carry them.
fn detached_heads(main: &Path) -> Vec<String> {
    let out = git(main, &["worktree", "list", "--porcelain", "-z"]);
    let mut head = None;
    let mut shas = Vec::new();
    for f in out.fields() {
        if let Some(s) = f.strip_prefix("HEAD ") {
            head = Some(s.to_string());
        } else if f == "detached" {
            shas.extend(head.take());
        } else if f.starts_with("worktree ") {
            head = None;
        }
    }
    shas.sort();
    shas.dedup();
    shas
}

// ── planning ─────────────────────────────────────────────────────────────────

/// Plans for every repo under `root`, mains first, then (with
/// `worktrees`) their worktrees. Repos are planned in parallel; box paths
/// are relative to this computer's home ([`box_base`]).
pub fn plan_folder(root: &Path, worktrees: bool) -> Vec<RepoPlan> {
    plan_folder_in(root, &ptxp_api::paths::home(), worktrees)
}

/// [`plan_folder`] against a given home.
pub fn plan_folder_in(root: &Path, home: &Path, worktrees: bool) -> Vec<RepoPlan> {
    plan_folders(std::slice::from_ref(&root.to_path_buf()), home, worktrees)
}

/// [`plan_folder`] over several folders (`~/Projects/kortix`, then
/// `~/Projects`): each repo planned once, in the order found, mains first,
/// then (with `worktrees`) their worktrees under the folder that found them.
pub fn plan_folders(roots: &[PathBuf], home: &Path, worktrees: bool) -> Vec<RepoPlan> {
    let mut seen = HashSet::new();
    let found: Vec<(PathBuf, usize)> = roots
        .iter()
        .enumerate()
        .flat_map(|(i, r)| find_repos(r, 4).into_iter().map(move |p| (p, i)))
        .filter(|(p, _)| seen.insert(canon(p)))
        .collect();
    let mains = parallel(found, |(p, i)| (plan_repo(p, &box_base(&roots[*i], home)), *i));
    if !worktrees {
        return mains.into_iter().map(|m| m.0).collect();
    }
    let wts: Vec<(PathBuf, usize)> = mains
        .iter()
        .enumerate()
        .flat_map(|(i, (m, r))| find_worktrees(&m.path, &roots[*r]).into_iter().map(move |w| (w, i)))
        .filter(|(w, _)| seen.insert(canon(w)))
        .collect();
    let planned = parallel(wts, |(w, i)| plan_worktree(w, &box_base(&roots[mains[*i].1], home), &mains[*i].0));
    mains.into_iter().map(|m| m.0).chain(planned).collect()
}

/// `f` over `items` on up to 8 threads, order kept.
fn parallel<T: Sync, R: Send>(items: Vec<T>, f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let n = items.len().clamp(1, 8);
    let chunk = items.len().div_ceil(n).max(1);
    std::thread::scope(|s| {
        let f = &f;
        let jobs: Vec<_> = items.chunks(chunk).map(|c| s.spawn(move || c.iter().map(f).collect::<Vec<R>>())).collect();
        jobs.into_iter().flat_map(|j| j.join().unwrap_or_default()).collect()
    })
}

/// The remote the box clones: `origin`, else the first one. (name, url)
pub fn remote_of(path: &Path) -> Option<(String, String)> {
    let names = git(path, &["remote"]).text();
    let name = names.lines().find(|n| *n == "origin").or_else(|| names.lines().next())?.to_string();
    let url = git(path, &["remote", "get-url", &name]).text();
    (!url.is_empty()).then_some((name, url))
}

/// A URL the box can clone from. A path or `file://` remote is on this computer.
pub fn cloneable(url: &str) -> bool {
    !(url.starts_with('/') || url.starts_with("file:") || url.starts_with('.') || url.starts_with('~') || url.is_empty())
}

pub fn plan_repo(path: &Path, base: &Path) -> RepoPlan {
    let rel = path.strip_prefix(base).ok().filter(|r| !r.as_os_str().is_empty()).map(|r| r.to_string_lossy().into_owned());
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "repo".into());
    let rel = rel.unwrap_or_else(|| name.clone());
    // Independent questions, asked at once.
    let (remote, head, branch, dirty, untracked, ignored, stashes, profiles) = std::thread::scope(|s| {
        let remote = s.spawn(|| {
            let r = remote_of(path);
            // On no remote at all (any remote has it: it exists elsewhere).
            let only = git(path, &["rev-list", "--count", "--branches", "--not", "--remotes"]).text();
            (r, only.parse::<u64>().unwrap_or(0))
        });
        let head = s.spawn(|| git(path, &["rev-parse", "-q", "--verify", "HEAD"]).text());
        let branch = s.spawn(|| {
            let b = git(path, &["symbolic-ref", "-q", "--short", "HEAD"]);
            if b.ok { b.text() } else { "HEAD".to_string() }
        });
        let dirty = s.spawn(|| status_count(&git(path, &["status", "--porcelain", "-z", "--untracked-files=no"]).out));
        let untracked = s.spawn(|| git(path, &["ls-files", "-z", "-o", "--exclude-standard"]).fields());
        let ignored = s.spawn(|| git(path, &["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory", "--no-empty-directory"]).fields());
        let stashes = s.spawn(|| git(path, &["stash", "list", "--format=%H"]).text().lines().count() as u64);
        // Tracked dotenvx profiles: their keys may live in Armor only.
        let profiles = s.spawn(|| git(path, &["ls-files", "-z", "--", ":(glob)**/.env", ":(glob)**/.env.*"]).fields());
        fn j<T: Default>(h: std::thread::ScopedJoinHandle<'_, T>) -> T {
            h.join().unwrap_or_default()
        }
        (j(remote), j(head), j(branch), j(dirty), j(untracked), j(ignored), j(stashes), j(profiles))
    });
    let ((remote, local_only_commits), mut bytes) = (remote, 0u64);
    let untracked: Vec<String> = untracked.into_iter().filter(|f| !is_heavy(f)).collect();
    for f in &untracked {
        bytes += path.join(f).symlink_metadata().map(|m| m.len()).unwrap_or(0);
    }
    let env_files: Vec<String> = ignored
        .into_iter()
        // --directory collapses an ignored directory to one entry (`.vercel/`):
        // a deploy tool's is looked into (its env files are secrets too).
        .flat_map(|f| if f.ends_with('/') { ignored_dir_files(path, &f) } else { vec![f] })
        .filter(|f| keeps_ignored(f) && !is_heavy(f))
        .filter(|f| match path.join(f).symlink_metadata() {
            Ok(m) if m.is_file() && m.len() < ENV_MAX => {
                bytes += m.len();
                true
            }
            _ => false,
        })
        .collect();
    let mut env = crate::envclass::classify_repo(path, &env_files);
    // Stale copies and key files nothing opens: listed, never moved.
    let mut env_held = Vec::new();
    for f in env.iter_mut() {
        f.unused = crate::envclass::not_used(&f.path, &profiles);
    }
    let (unused, mut env): (Vec<_>, Vec<_>) = env.into_iter().partition(|f| f.unused.is_some());
    let env_files: Vec<String> = env_files.into_iter().filter(|p| !unused.iter().any(|u| &u.path == p)).collect();
    for u in &unused {
        bytes = bytes.saturating_sub(path.join(&u.path).symlink_metadata().map(|m| m.len()).unwrap_or(0));
    }
    env_held.extend(unused);
    env.extend(crate::armor::candidates(path, &profiles));
    let setup = SETUP_STEPS.iter().filter(|(_, marker, _)| path.join(marker).exists()).map(|(n, _, _)| n.to_string()).collect();
    let prepare = prepare_steps(path, &env_files);
    RepoPlan {
        path: path.to_path_buf(),
        worktree_of: None,
        name,
        dest: format!("{WORK}/{rel}"),
        remote: remote.map(|r| r.1),
        branch,
        head,
        local_only_commits,
        dirty,
        untracked,
        env_files,
        env,
        env_drop: Vec::new(),
        env_held,
        setup,
        worktree_cli: has_worktree_cli(path),
        bun: ci_bun_pin(path).filter(|v| v != BOX_BUN),
        prepare,
        stashes,
        bytes,
    }
}

/// The bun every box has by default (`BUN_VERSION` in ptxp/image/setup.sh).
pub const BOX_BUN: &str = "1.4.3";

/// The bun a repo's CI runs: the most frequent exact `bun-version: X.Y.Z`
/// in `.github/workflows/*.yml` (`latest` and ranges do not count).
/// platinum pins 1.4.2 and its refused-connection tests fail on 1.4.3
/// (round 1, P13: bun 1.4.3's fetch reports `ECONNREFUSED`, 1.4.2's
/// `ConnectionRefused`); suna pins the box's own 1.4.3.
pub fn ci_bun_pin(repo: &Path) -> Option<String> {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for e in std::fs::read_dir(repo.join(".github/workflows")).ok()?.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        if !(n.ends_with(".yml") || n.ends_with(".yaml")) {
            continue;
        }
        let Ok(t) = std::fs::read_to_string(e.path()) else { continue };
        for line in t.lines() {
            let Some(i) = line.find("bun-version:") else { continue };
            let v: String = line[i + 12..].trim_start().trim_start_matches(['"', '\'']).chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
            if v.split('.').count() != 3 || v.split('.').any(str::is_empty) {
                continue;
            }
            match counts.iter_mut().find(|(x, _)| *x == v) {
                Some((_, c)) => *c += 1,
                None => counts.push((v, 1)),
            }
        }
    }
    counts.into_iter().max_by_key(|(_, c)| *c).map(|(v, _)| v)
}

/// A loopback `postgres://` `DATABASE_URL` in `text` (its host only is looked at).
pub fn loopback_database_url(text: &str) -> bool {
    text.lines().any(|l| {
        let l = l.trim_start();
        let l = l.strip_prefix("export ").unwrap_or(l).trim_start();
        let Some(v) = l.strip_prefix("DATABASE_URL").map(str::trim_start).and_then(|r| r.strip_prefix('=')) else { return false };
        let v = v.trim().trim_matches(['"', '\'']);
        let Some(rest) = v.strip_prefix("postgres://").or_else(|| v.strip_prefix("postgresql://")) else { return false };
        let auth_host = rest.split(['/', '?']).next().unwrap_or("");
        let host = auth_host.rsplit('@').next().unwrap_or("");
        let host = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
        matches!(host, "127.0.0.1" | "localhost" | "[::1]")
    })
}

/// What [`prepare_script`] sets up for a repo, decided here (docs/internal/
/// ptxp-devflow-kortix.md M10, M11): kortix's local Supabase (`supabase/
/// config.toml` and `@kortix/db`'s `migrate:local`), and a Postgres for each
/// `.env.local` whose `DATABASE_URL` is loopback (platinum's dev profile;
/// on the Mac a launchd postgres serves it).
pub fn prepare_steps(repo: &Path, env_files: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    // Dependencies where this computer has them installed (a lockfile with
    // node_modules beside it): platinum's packages/cli has its own bun.lock,
    // and its offline flow failed on the box for want of an install (P13).
    let mut locks = git(repo, &["ls-files", "-z", "--", ":(glob)**/bun.lock", ":(glob)**/bun.lockb", ":(glob)**/pnpm-lock.yaml", ":(glob)**/package-lock.json"]).fields();
    locks.sort();
    for l in locks {
        let dir = l.rsplit_once('/').map(|(d, _)| d).unwrap_or(".");
        if repo.join(dir).join("node_modules").is_dir() && !out.iter().any(|o: &String| o == &format!("install:{dir}")) {
            out.push(format!("install:{dir}"));
        }
    }
    if repo.join("supabase/config.toml").is_file() && std::fs::read_to_string(repo.join("packages/db/package.json")).is_ok_and(|s| s.contains("\"migrate:local\"")) {
        out.push("supabase".to_string());
    }
    for f in env_files {
        let b = f.rsplit('/').next().unwrap_or(f);
        if b == ".env.local" && std::fs::read_to_string(repo.join(f)).is_ok_and(|t| loopback_database_url(&t)) {
            out.push(format!("postgres:{f}"));
        }
    }
    out
}

/// The repo's own setup, run on the box after a move (as dev, in the repo,
/// each best effort): (name, the file that says the repo has it, the command).
/// A fresh clone has none of it: pnpm's `ignore-scripts` skips suna's
/// `prepare`, and platinum's hooks are opt-in per clone.
pub const SETUP_STEPS: &[(&str, &str, &str)] = &[
    // Versioned hooks: relative, so every worktree runs its own checkout's.
    ("githooks", ".githooks", "h=$(git config core.hooksPath || true); if [ -z \"$h\" ] || [ ! -d \"$h\" ] || [ \"$h\" = \"$D/.githooks\" ]; then git config core.hooksPath .githooks; fi"),
    ("merge drivers", "scripts/register-merge-drivers.sh", "sh scripts/register-merge-drivers.sh"),
    ("git hooks", "infra/install-git-hooks.sh", "bash infra/install-git-hooks.sh"),
];

/// kortix's `pnpm worktree` (suna): `scripts/worktree/cli.ts` and the script.
fn has_worktree_cli(repo: &Path) -> bool {
    repo.join("scripts/worktree/cli.ts").is_file() && std::fs::read_to_string(repo.join("package.json")).is_ok_and(|s| s.contains("\"worktree\""))
}

/// Where a repo's secrets live on the home volume: `/.pt/secrets/<its path
/// under /work>` (the repo files are links to them). Never next to
/// `move-secret`'s own `env/` and `keychain/`.
pub fn secrets_dir(dest: &str) -> String {
    let rel = dest.strip_prefix(WORK).unwrap_or(dest).trim_start_matches('/');
    let first = rel.split('/').next().unwrap_or("");
    if matches!(first, "env" | "keychain" | "") {
        format!("/.pt/secrets/repo-{rel}")
    } else {
        format!("/.pt/secrets/{rel}")
    }
}

impl RepoPlan {
    /// `--secrets <level>`: env files over the level stay here; a file over
    /// it only through some keys (`.env.keys`) moves rewritten without them.
    /// What stays is in [`RepoPlan::env_held`].
    pub fn limit_secrets(&mut self, level: crate::envclass::SecretLevel) {
        let mut keep = Vec::new();
        for f in std::mem::take(&mut self.env) {
            let (moves, held) = crate::envclass::limit(&f, level);
            if let (Some(m), Some(h)) = (&moves, &held) {
                self.env_drop.push((m.path.clone(), h.keys.iter().map(|k| k.name.clone()).collect()));
            }
            keep.extend(moves);
            self.env_held.extend(held);
        }
        self.env_files.retain(|p| keep.iter().any(|f| &f.path == p));
        self.env = keep;
    }

    /// `--skip-prod`: [`RepoPlan::limit_secrets`] at dev+staging.
    pub fn skip_prod(&mut self) {
        self.limit_secrets(crate::envclass::SecretLevel::DevStaging)
    }

    /// No env file moves (`ptxp move --no-env-files`).
    pub fn no_env_files(&mut self) {
        self.env_held.append(&mut self.env);
        self.env_files.clear();
        self.env_drop.clear();
    }
}

/// A linked worktree: its commits and stashes are its main repo's.
pub fn plan_worktree(path: &Path, base: &Path, main: &RepoPlan) -> RepoPlan {
    // Services are the main checkout's (one local Supabase, one dev Postgres).
    RepoPlan { worktree_of: Some(main.dest.clone()), remote: main.remote.clone(), local_only_commits: 0, stashes: 0, prepare: Vec::new(), ..plan_repo(path, base) }
}

/// Entries of `status --porcelain -z` (a rename carries its old path as an extra field).
fn status_count(z: &[u8]) -> u64 {
    let mut n = 0;
    let mut it = z.split(|b| *b == 0).filter(|f| !f.is_empty());
    while let Some(f) = it.next() {
        n += 1;
        if matches!(f.first(), Some(b'R' | b'C')) || matches!(f.get(1), Some(b'R' | b'C')) {
            it.next();
        }
    }
    n
}

/// Ignored folders whose env files are the repo's: deploy tools' links
/// (`.vercel/.env.production.local` from `vercel env pull`). Any other
/// ignored folder is data, agent worktrees or a scanner's copies: not looked into.
const ENV_DIRS: &[&str] = &[".vercel", ".netlify", ".firebase"];

/// Files under an ignored [`ENV_DIRS`] folder `rel`: up to 3 levels and 500 entries.
fn ignored_dir_files(repo: &Path, rel: &str) -> Vec<String> {
    let rel = rel.trim_end_matches('/');
    if is_heavy(rel) || !ENV_DIRS.contains(&rel.rsplit('/').next().unwrap_or(rel)) {
        return vec![];
    }
    let mut out = Vec::new();
    let mut budget = 500usize;
    fn walk(repo: &Path, rel: &str, depth: usize, budget: &mut usize, out: &mut Vec<String>) {
        let Ok(rd) = std::fs::read_dir(repo.join(rel)) else { return };
        let mut ents: Vec<(String, std::fs::FileType)> = rd.flatten().filter_map(|e| Some((e.file_name().into_string().ok()?, e.file_type().ok()?))).collect();
        ents.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, ft) in ents {
            if *budget == 0 {
                return;
            }
            *budget -= 1;
            let r = format!("{rel}/{name}");
            if is_heavy(&r) {
                continue;
            }
            if ft.is_dir() {
                if depth > 0 {
                    walk(repo, &r, depth - 1, budget, out);
                }
            } else {
                out.push(r);
            }
        }
    }
    walk(repo, rel, 2, &mut budget, &mut out);
    out
}

const HEAVY: &[&str] = &[
    "node_modules", ".next", ".nuxt", ".svelte-kit", "dist", "build", "out", "target", ".turbo", ".venv", "venv", "__pycache__",
    ".cache", ".parcel-cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".terraform", ".gradle", ".direnv", "coverage", ".git",
];

/// Never moves: build output, dependencies, caches, `.git`.
pub fn is_heavy(rel: &str) -> bool {
    rel.split('/').any(|c| HEAVY.contains(&c))
}

/// An ignored file worth bringing: `.env`, `.env.*`, `.envrc`, `.dev.vars`,
/// `*.local`, `*.local.*`, `.npmrc`, `.tool-versions`, `.mise.toml`, `.secret(s)`.
pub fn keeps_ignored(rel: &str) -> bool {
    let b = rel.rsplit('/').next().unwrap_or(rel);
    let word = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if b.is_empty() || !b.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        return false;
    }
    if matches!(b, ".env" | ".envrc" | ".dev.vars" | ".npmrc" | ".tool-versions" | ".mise.toml" | ".secret" | ".secrets") {
        return true;
    }
    if b.strip_prefix(".env.").is_some_and(|r| !r.is_empty()) {
        return true;
    }
    if [".secret.", ".secrets.", ".dev.vars."].iter().any(|p| b.strip_prefix(p).is_some_and(word)) {
        return true;
    }
    // `[\w.-]*\.local(\.\w+)?`
    if b.ends_with(".local") {
        return true;
    }
    matches!(b.rsplit_once('.'), Some((stem, ext)) if word(ext) && stem.ends_with(".local"))
}

// ── staging (this computer) ──────────────────────────────────────────────────

/// What goes onto the home volume for one move: `(path in the stage, local file, mode)`.
#[derive(Debug, Default)]
pub struct Staged {
    pub files: Vec<(String, PathBuf, u32)>,
    pub bundle: bool,
    pub bytes: u64,
    /// What did not stage and the move went on without (an Armor pull).
    pub notes: Vec<String>,
}

/// Writes the stage's generated files into `tmp` and lists them with the
/// repo's untracked and env files. `clone`: the box clones the remote, so
/// the bundle carries only what the remote lacks; else it carries everything.
pub fn stage_local(plan: &RepoPlan, tmp: &Path, clone: bool) -> anyhow::Result<Staged> {
    let p = &plan.path;
    let mut st = Staged::default();
    let add = |st: &mut Staged, name: &str, f: PathBuf, mode: u32| {
        st.bytes += f.metadata().map(|m| m.len()).unwrap_or(0);
        st.files.push((name.to_string(), f, mode));
    };
    let remote = remote_of(p);
    let main = plan.worktree_of.is_none();

    // Stashes, newest first: `sha<TAB>message`.
    let stash_lines = if main { git(p, &["stash", "list", "--format=%H%x09%gs"]).text() } else { String::new() };
    let stash_shas: Vec<String> = stash_lines.lines().filter_map(|l| l.split('\t').next()).map(str::to_string).collect();

    // Commits the box will not get from the remote. A worktree's are its main's,
    // a detached worktree HEAD too (no branch reaches it: `--branches` misses it).
    let tips: Vec<String> = if main { stash_shas.iter().cloned().chain(detached_heads(p)).collect() } else { Vec::new() };
    if main && !plan.head.is_empty() {
        let mut args: Vec<String> = vec!["bundle".into(), "create".into(), tmp.join("local.bundle").to_string_lossy().into_owned(), "--branches".into()];
        match (&remote, clone) {
            (Some((name, _)), true) => match remote_has(p, name) {
                // What the clone will have is what the remote has now, not what
                // this repo's remote-tracking refs remember: a branch deleted on
                // the remote (never pruned here) is only in the bundle (bench:
                // suna's 2,056 branches, dozens of them gone from GitHub).
                Some(have) => {
                    args.extend(tips.iter().cloned());
                    if !have.is_empty() {
                        args.push("--not".into());
                        args.extend(have);
                    }
                }
                None if plan.local_only_commits > 0 || !tips.is_empty() => {
                    args.extend(tips.iter().cloned());
                    args.extend(["--not".into(), format!("--remotes={name}")]);
                }
                None => args.clear(),
            },
            _ => {
                args.push("--tags".into());
                args.extend(tips.iter().cloned());
            }
        }
        if !args.is_empty() {
            let a: Vec<&str> = args.iter().map(String::as_str).collect();
            let r = git(p, &a);
            if r.ok {
                st.bundle = true;
                add(&mut st, "local.bundle", tmp.join("local.bundle"), 0o644);
            } else if !r.err.contains("empty bundle") {
                anyhow::bail!("{}: git bundle failed: {}", plan.name, r.err);
            }
        }
    }

    // Local branches and where they track, so the box's match.
    if main {
        let full = !(clone && remote.is_some());
        let mut fe = vec!["for-each-ref", "--format=%(refname) %(objectname) %(upstream:remotename) %(upstream:remoteref)", "refs/heads"];
        if full {
            fe.push("refs/tags");
        }
        let rname = remote.as_ref().map(|r| r.0.as_str()).unwrap_or("");
        let refs: String = git(p, &fe)
            .text()
            .lines()
            .filter_map(|l| {
                let f: Vec<&str> = l.split(' ').collect();
                let (r, sha) = (f.first()?, f.get(1)?);
                let up = match (f.get(2), f.get(3)) {
                    (Some(n), Some(rr)) if *n == rname && !rname.is_empty() => rr.strip_prefix("refs/heads/").unwrap_or(""),
                    _ => "",
                };
                Some(format!("{r} {sha} {up}").trim_end().to_string() + "\n")
            })
            .collect();
        write(tmp, "refs", refs.as_bytes())?;
        add(&mut st, "refs", tmp.join("refs"), 0o644);
        if !stash_lines.is_empty() {
            write(tmp, "stashes", format!("{stash_lines}\n").as_bytes())?;
            add(&mut st, "stashes", tmp.join("stashes"), 0o644);
        }
    }

    // Uncommitted work. Staged and unstaged apart, so `git status` matches;
    // one diff against HEAD while a merge is unresolved.
    if !plan.head.is_empty() || plan.dirty > 0 {
        let unmerged = !git(p, &["ls-files", "-u"]).text().is_empty();
        let diffs: &[(&str, &[&str])] = if unmerged {
            &[("head.diff", &["HEAD"])]
        } else if plan.head.is_empty() {
            &[("index.diff", &["--cached"]), ("worktree.diff", &[])]
        } else {
            &[("index.diff", &["--cached", "HEAD"]), ("worktree.diff", &[])]
        };
        for (file, extra) in diffs {
            let args: Vec<&str> = DIFF.iter().chain(extra.iter()).copied().collect();
            let r = git_to(p, &args, &tmp.join(file));
            if !r.ok {
                anyhow::bail!("{}: git diff failed: {}", plan.name, r.err);
            }
            if tmp.join(file).metadata().map(|m| m.len()).unwrap_or(0) > 0 {
                add(&mut st, file, tmp.join(file), 0o644);
            }
        }
    }

    // Untracked and env files as they are; symlinks as links.
    let mut links = Vec::new();
    let n_untracked = plan.untracked.len();
    for (i, f) in plan.untracked.iter().chain(&plan.env_files).enumerate() {
        let is_env = i >= n_untracked;
        let src = p.join(f);
        let Ok(m) = src.symlink_metadata() else { continue };
        if m.file_type().is_symlink() {
            if let Ok(t) = std::fs::read_link(&src) {
                links.extend_from_slice(f.as_bytes());
                links.push(0);
                links.extend_from_slice(t.as_os_str().as_encoded_bytes());
                links.push(0);
            }
        } else if !m.is_file() {
            continue;
        } else if !is_env {
            st.bytes += m.len();
            st.files.push((format!("files/{f}"), src, m.permissions().mode() & 0o777));
        } else if let Some((_, drop)) = plan.env_drop.iter().find(|(p, _)| p == f) {
            // Rewritten key by key: the dropped keys never leave this computer.
            let text = std::fs::read_to_string(&src).unwrap_or_default();
            let kept = crate::envclass::without_keys(&text, drop);
            let name = format!("envf-{}", st.files.len());
            write(tmp, &name, kept.as_bytes())?;
            std::fs::set_permissions(tmp.join(&name), std::fs::Permissions::from_mode(0o600))?;
            st.bytes += kept.len() as u64;
            st.files.push((format!("secrets/{f}"), tmp.join(&name), 0o600));
        } else {
            // A secret: on the home (0600), the repo file a link to it.
            st.bytes += m.len();
            st.files.push((format!("secrets/{f}"), src, 0o600));
        }
    }
    // Keys kept in Dotenv Armor: pulled now, one profile at a time, only the
    // keys the plan moves. A failed pull is said and the move goes on.
    for (i, f) in plan.env.iter().filter(|f| f.armor && !f.keys.is_empty()).enumerate() {
        match crate::armor::pull(p, f) {
            Ok(text) => {
                let name = format!("armor-{i}");
                write(tmp, &name, text.as_bytes())?;
                std::fs::set_permissions(tmp.join(&name), std::fs::Permissions::from_mode(0o600))?;
                st.bytes += text.len() as u64;
                st.files.push((format!("secrets/{}", f.path), tmp.join(&name), 0o600));
            }
            Err(e) => st.notes.push(format!("{e:#}")),
        }
    }
    if !links.is_empty() {
        write(tmp, "symlinks", &links)?;
        add(&mut st, "symlinks", tmp.join("symlinks"), 0o644);
    }

    // The repo's own git config, portable (hooksPath, identity, pull/merge
    // settings, extra remotes), with this computer's paths rewritten.
    if main {
        if let Some(cfg) = git_dir(p).and_then(|d| std::fs::read_to_string(d.join("config")).ok()) {
            let local_home = ptxp_api::paths::home().to_string_lossy().into_owned();
            let out = crate::portable::repo_gitconfig(&cfg, &p.to_string_lossy(), &plan.dest, &local_home);
            if !out.trim().is_empty() {
                write(tmp, "gitconfig", out.as_bytes())?;
                add(&mut st, "gitconfig", tmp.join("gitconfig"), 0o644);
            }
        }
    }

    let mut meta = serde_json::to_value(plan)?;
    meta["stash_list"] = serde_json::Value::from(stash_shas);
    meta["bundle"] = serde_json::Value::from(st.bundle);
    write(tmp, "plan.json", serde_json::to_string_pretty(&meta)?.as_bytes())?;
    add(&mut st, "plan.json", tmp.join("plan.json"), 0o644);
    Ok(st)
}

/// The commits `remote` has now (`git ls-remote`) that are also here: the
/// bundle's exclusions. None when the remote cannot be asked.
fn remote_has(p: &Path, remote: &str) -> Option<Vec<String>> {
    let ls = super::git::git_within(
        p,
        &[
            "-c",
            "http.lowSpeedLimit=1000",
            "-c",
            "http.lowSpeedTime=15",
            "ls-remote",
            "--heads",
            "--tags",
            remote,
        ],
        std::time::Duration::from_secs(60),
    );
    if !ls.ok {
        return None;
    }
    let mut shas: Vec<String> = ls.text().lines().filter_map(|l| l.split('\t').next()).filter(|s| s.len() >= 40).map(str::to_string).collect();
    shas.sort();
    shas.dedup();
    if shas.is_empty() {
        return Some(vec![]);
    }
    // Only objects this repo has can be exclusions (others are a bad revision);
    // a tag object stands for its commit.
    let input = shas.iter().map(|s| format!("{s}^{{commit}}\n")).collect::<String>();
    let ck = git_in(p, &["cat-file", "--batch-check=%(objectname) %(objecttype)"], input.as_bytes());
    if !ck.ok {
        return None;
    }
    let mut have: Vec<String> = ck.text().lines().filter_map(|l| l.split_once(' ')).filter(|(_, t)| *t == "commit").map(|(s, _)| s.to_string()).collect();
    have.sort();
    have.dedup();
    Some(have)
}

/// The repo's git directory (`.git`, or where a `gitdir:` file points).
fn git_dir(repo: &Path) -> Option<PathBuf> {
    let g = repo.join(".git");
    if g.is_dir() {
        return Some(g);
    }
    let t = std::fs::read_to_string(&g).ok()?;
    let d = PathBuf::from(t.strip_prefix("gitdir:")?.trim());
    Some(if d.is_absolute() { d } else { repo.join(d) })
}

fn write(dir: &Path, name: &str, data: &[u8]) -> anyhow::Result<()> {
    std::fs::write(dir.join(name), data).map_err(|e| anyhow::anyhow!("writing {name}: {e}"))
}

// ── the box side ─────────────────────────────────────────────────────────────

/// The box-side rebuild for `plan`, reading the stage at `stage_dir`.
/// Runs as dev under `set -e` for what the move is (the commits, HEAD, the
/// uncommitted work); a failure there names its step (bench run 4's moves
/// exited 1 with no reason). Optional pieces (stashes, links, secrets, the
/// repo's config and setup) say what failed and carry on.
pub fn restore_script(plan: &RepoPlan, stage_dir: &str) -> String {
    let clone = plan.remote.as_deref().filter(|u| cloneable(u));
    script(plan, stage_dir, clone, &format!("{HOME_MOUNT}{}", secrets_dir(&plan.dest)))
}

fn script(plan: &RepoPlan, stage: &str, clone: Option<&str>, secrets_root: &str) -> String {
    let q = sh_quote;
    let mut s = String::new();
    let mut line = |l: &str| {
        s.push_str(l);
        s.push('\n');
    };
    line("set -eo pipefail");
    line("STEP=start");
    line("trap 'echo \"ptxp: $STEP failed (exit $?)\" >&2' ERR");
    line("step() { STEP=\"$1\"; echo \"$1\"; }");
    // An optional piece that failed: said, and the move goes on.
    line("warn() { echo \"ptxp: $1 failed, continuing\" >&2; }");
    line(&format!("D={}; S={}; HEAD_SHA={}; BRANCH={}; SR={}", q(&plan.dest), q(stage), q(&plan.head), q(&plan.branch), q(secrets_root)));
    line("P=\"$(dirname \"$D\")\"");
    line("if [ ! -d \"$P\" ]; then mkdir -p \"$P\"; fi");
    line("if [ -e \"$D\" ] && [ ! -e \"$D/.git\" ] && [ -n \"$(ls -A \"$D\")\" ]; then echo \"ptxp: $D exists and is not a git repository\" >&2; exit 3; fi");
    match (&plan.worktree_of, clone) {
        (Some(main), _) => {
            let (detach, at) = if plan.branch == "HEAD" { ("--detach ", plan.head.as_str()) } else { ("", plan.branch.as_str()) };
            line(&format!("if [ ! -e \"$D/.git\" ]; then step 'adding the worktree'; git -C {} worktree add -q -f --no-checkout {detach}\"$D\" {}; fi", q(main), q(at)));
        }
        (None, Some(url)) => {
            line(&format!("if [ ! -d \"$D/.git\" ]; then step 'cloning'; git clone -q --no-checkout {} \"$D\"", q(url)));
            // A clone from an earlier move: bring it up to the remote, best effort (the bundle may cover it).
            line("else step 'fetching'; if ! git -C \"$D\" fetch -q origin; then echo \"ptxp: fetch from origin failed, continuing\" >&2; fi; fi");
        }
        (None, None) => {
            line("if [ ! -d \"$D/.git\" ]; then step 'creating the repository'; git init -q \"$D\"; fi");
            if let Some(url) = &plan.remote {
                line(&format!("if ! git -C \"$D\" remote get-url origin >/dev/null 2>&1; then git -C \"$D\" remote add origin {}; fi", q(url)));
            }
        }
    }
    line("cd \"$D\"");
    if plan.worktree_of.is_none() {
        line("if [ -f \"$S/local.bundle\" ]; then");
        line("  step 'applying local commits'");
        // Prerequisites the clone lacks (a force-push since the last fetch): ask the remote for each.
        line("  if ! git bundle verify -q \"$S/local.bundle\" >/dev/null 2>&1; then");
        line("    for sha in $(sed -n '/^$/q; s/^-\\([0-9a-f]\\{40,64\\}\\).*/\\1/p' \"$S/local.bundle\"); do");
        line("      if ! git cat-file -e \"$sha^{commit}\" 2>/dev/null; then git fetch -q origin \"$sha\" 2>/dev/null || echo \"ptxp: the remote no longer has $sha\" >&2; fi");
        line("    done");
        line("  fi");
        line("  git fetch -q \"$S/local.bundle\" 'refs/*:refs/pt-local/*'");
        line("fi");
        // One batch, not processes per ref (suna: 2,056 branches took 23 s):
        // which commits are here, which tags / remote branches / upstreams
        // exist, then one update-ref transaction and one config append.
        line("if [ -s \"$S/refs\" ]; then");
        line("  step 'restoring branches'");
        line("  cut -d' ' -f2 \"$S/refs\" | git cat-file --batch-check='%(objectname) %(objecttype)' > \"$S/have\"");
        line("  { git for-each-ref --format='%(refname)' refs/tags refs/remotes/origin; git config --get-regexp '^branch\\..*\\.merge$' | sed 's/^branch\\.\\(.*\\)\\.merge .*/cfg:\\1/' || true; } > \"$S/known\"");
        line("  : > \"$S/update\"; : > \"$S/upstream\"");
        line(&format!("  awk -v have=\"$S/have\" -v known=\"$S/known\" -v upd=\"$S/update\" -v cfg=\"$S/upstream\" {} \"$S/refs\"", q(RESTORE_REFS_AWK)));
        line("  if [ -s \"$S/update\" ]; then git update-ref --stdin < \"$S/update\"; fi");
        line("  if [ -s \"$S/upstream\" ]; then cat \"$S/upstream\" >> \"$(git rev-parse --git-dir)/config\"; fi");
        line("fi");
    }
    line("if [ -n \"$HEAD_SHA\" ]; then");
    line("  step 'checking out'");
    line("  if ! git cat-file -e \"$HEAD_SHA^{commit}\" 2>/dev/null; then echo \"ptxp: commit $HEAD_SHA is not on the box: push it or fetch, then move again\" >&2; exit 4; fi");
    line("  if [ \"$BRANCH\" != HEAD ] && git show-ref -q --verify \"refs/heads/$BRANCH\"; then git symbolic-ref HEAD \"refs/heads/$BRANCH\"; else git update-ref --no-deref HEAD \"$HEAD_SHA\"; fi");
    line("  git reset -q --hard \"$HEAD_SHA\"");
    line("elif [ \"$BRANCH\" != HEAD ] && [ -n \"$BRANCH\" ]; then git symbolic-ref HEAD \"refs/heads/$BRANCH\"; fi");
    if plan.worktree_of.is_none() {
        line("if [ -s \"$S/stashes\" ]; then");
        line("  step 'restoring stashes'");
        line("  while IFS=\"$(printf '\\t')\" read -r sha msg; do");
        line("    if git cat-file -e \"$sha^{commit}\" 2>/dev/null; then git stash store -q -m \"$msg\" \"$sha\" || warn \"stash $sha\"; else echo \"ptxp: stash $sha is not on the box\" >&2; fi");
        // Oldest first, so the stash list ends up in the same order (no `tac` on macOS).
    line("  done < <(awk '{ l[NR] = $0 } END { for (i = NR; i > 0; i--) print l[i] }' \"$S/stashes\")");
        line("fi");
    }
    line("if [ -s \"$S/index.diff\" ]; then step 'applying staged changes'; git apply --index --whitespace=nowarn \"$S/index.diff\"; fi");
    line("if [ -s \"$S/worktree.diff\" ]; then step 'applying unstaged changes'; git apply --whitespace=nowarn \"$S/worktree.diff\"; fi");
    line("if [ -s \"$S/head.diff\" ]; then step 'applying uncommitted changes'; git apply --whitespace=nowarn \"$S/head.diff\"; fi");
    line("if [ -d \"$S/files\" ]; then step 'copying local files'; cp -R -p \"$S/files/.\" \"$D/\"; fi");
    line("if [ -s \"$S/symlinks\" ]; then");
    line("  while IFS= read -r -d '' p && IFS= read -r -d '' t; do { mkdir -p \"$(dirname \"$D/$p\")\" && ln -sfn \"$t\" \"$D/$p\"; } || warn \"the link $p\"; done < \"$S/symlinks\"");
    line("fi");
    // Secrets: on the home (0700 folders, 0600 files), each repo file a link.
    line("if [ -d \"$S/secrets\" ]; then");
    line("  step 'placing secrets'");
    line("  ( umask 077; mkdir -p \"$SR\" ) || warn \"creating $SR\"");
    line("  ( cd \"$S/secrets\" && find . -type f -print0 ) | while IFS= read -r -d '' f; do");
    line("    f=${f#./}");
    line("    { ( umask 077; mkdir -p \"$(dirname \"$SR/$f\")\" ) && rm -f \"$SR/$f\" && cp \"$S/secrets/$f\" \"$SR/$f\" && chmod 600 \"$SR/$f\" && mkdir -p \"$(dirname \"$D/$f\")\" && { [ ! -e \"$D/$f\" ] || [ -L \"$D/$f\" ] || rm -f \"$D/$f\"; } && ln -sfn \"$SR/$f\" \"$D/$f\"; } || warn \"the secret $f\"");
    line("  done || warn 'placing secrets'");
    line("fi");
    if plan.worktree_of.is_none() {
        // `key\nvalue\0` per entry: every key replaced whole (a multi-valued
        // one too), so moving again changes nothing.
        line("if [ -s \"$S/gitconfig\" ]; then");
        line("  step 'carrying the repository config'");
        line("  if git config -z --file \"$S/gitconfig\" --list > \"$S/gitconfig.z\"; then");
        line("    while IFS= read -r -d '' r; do git config --unset-all \"${r%%$'\\n'*}\" 2>/dev/null || true; done < \"$S/gitconfig.z\"");
        line("    while IFS= read -r -d '' r; do k=${r%%$'\\n'*}; if [ \"$k\" = \"$r\" ]; then v=true; else v=${r#*$'\\n'}; fi; git config --add \"$k\" \"$v\" || warn \"git config $k\"; done < \"$S/gitconfig.z\"");
        line("  else warn 'reading the repository config'; fi");
        line("fi");
        for name in &plan.setup {
            if let Some((n, _, cmd)) = SETUP_STEPS.iter().find(|(n, _, _)| n == name) {
                line(&format!("step {}; if ! ( {cmd} ) >/dev/null 2>&1; then warn {}; fi", q(&format!("setup: {n}")), q(n)));
            }
        }
    }
    if let Some(v) = &plan.bun {
        // The bun its CI runs, for this checkout only: a mise.local.toml git
        // never sees (.git/info/exclude; no tracked file changes).
        line(&format!("step {}", q(&format!("pinning bun {v} (its CI's)"))));
        line(&format!(
            "{{ if [ ! -e \"$D/mise.local.toml\" ]; then printf '[tools]\\nbun = \"%s\"\\n' {} > \"$D/mise.local.toml\"; fi && X=\"$(git rev-parse --git-common-dir)/info/exclude\" && mkdir -p \"$(dirname \"$X\")\" && {{ grep -qx '/mise.local.toml' \"$X\" 2>/dev/null || echo '/mise.local.toml' >> \"$X\"; }}; }} || warn 'the bun pin'",
            q(v)
        ));
        line("if command -v mise >/dev/null 2>&1; then mise install -q >/dev/null 2>&1 || warn 'mise install'; fi");
    }
    line("step 'cleaning up'");
    line("git for-each-ref --format='delete %(refname)' refs/pt-local | git update-ref --stdin || warn 'removing refs/pt-local'");
    line("NOW=\"$(git rev-parse -q --verify HEAD || true)\"");
    line("if [ \"$NOW\" != \"$HEAD_SHA\" ]; then echo \"ptxp: HEAD is ${NOW:-unborn}, expected $HEAD_SHA\" >&2; exit 5; fi");
    line("echo \"moved $(git rev-parse -q --short HEAD || echo unborn) $(git status --porcelain | wc -l | tr -d ' ') changed\"");
    s
}

/// `refs` lines (`ref sha upstream`) → update-ref commands (branches always,
/// tags only when new) and `[branch]` sections for upstreams the box has and
/// the branch lacks; a commit not on the box is skipped and said.
// (No backslash escaping: git refuses `\` in a ref name.)
const RESTORE_REFS_AWK: &str = r#"function esc(s) { gsub(/"/, "\\\"", s); return s }
BEGIN {
  while ((getline l < have) > 0) { split(l, f, " "); if (f[2] != "missing") ok[f[1]] = 1 }
  while ((getline l < known) > 0) k[l] = 1
}
{
  ref = $1; sha = $2; up = $3
  if (!(sha in ok)) { print "ptxp: skipped " ref ": " sha " is not on the box" > "/dev/stderr"; next }
  if (ref ~ /^refs\/heads\//) print "update " ref " " sha > upd
  else if (ref ~ /^refs\/tags\// && !(ref in k)) print "create " ref " " sha > upd
  b = substr(ref, 12)
  if (ref ~ /^refs\/heads\// && up != "" && (("refs/remotes/origin/" up) in k) && !(("cfg:" b) in k))
    printf "[branch \"%s\"]\n\tremote = origin\n\tmerge = \"refs/heads/%s\"\n", esc(b), esc(up) > cfg
}"#;

/// Where [`worktree_register_script`] logs on the box.
pub const WORKTREE_LOG: &str = "/tmp/ptxp-worktrees.log";
/// While the worktree job runs: its shell's pid (`ptxp verify` waits for it).
pub const WORKTREE_MARKER: &str = "/tmp/ptxp-worktrees.running";
/// While the prepare job runs: its shell's pid (`ptxp verify` waits for it).
pub const PREPARE_MARKER: &str = "/tmp/ptxp-prepare.running";

/// Moved linked worktrees of a repo with kortix's worktree CLI (suna),
/// registered in their primary on the box: `pnpm worktree create --name
/// <slug> --branch <branch> --no-start --yes` takes its idempotent reuse
/// path (the slot registry under `$KORTIX_HOME`, `.kortix-worktree.json`,
/// dependencies). Only `<primary>-<slug>` siblings on a branch: the CLI's
/// own layout. A dev script, one worktree after another (each installs),
/// logged to [`WORKTREE_LOG`]; None when there is nothing to register.
pub fn worktree_register_script(plans: &[&RepoPlan]) -> Option<String> {
    let q = sh_quote;
    let mut s = String::new();
    for main in plans.iter().filter(|p| p.worktree_of.is_none() && p.worktree_cli) {
        let parent = main.dest.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let mut cmds = Vec::new();
        for wt in plans.iter().filter(|w| w.worktree_of.as_deref() == Some(main.dest.as_str()) && w.branch != "HEAD" && !w.branch.is_empty()) {
            let Some((wp, base)) = wt.dest.rsplit_once('/') else { continue };
            let Some(slug) = base.strip_prefix(&format!("{}-", main.name)).filter(|s| !s.is_empty()) else { continue };
            if wp != parent {
                continue;
            }
            cmds.push(format!(
                "  echo \"== {slug}\" >> \"$L\"; if ! pnpm worktree create --name {} --branch {} --no-start --yes >> \"$L\" 2>&1; then echo \"ptxp: registering {slug} failed\" >> \"$L\"; fi",
                q(slug),
                q(&wt.branch)
            ));
        }
        if !cmds.is_empty() {
            s.push_str(&format!("if cd {}; then\n{}\nfi\n", q(&main.dest), cmds.join("\n")));
        }
    }
    if s.is_empty() {
        return None;
    }
    Some(format!("L={WORKTREE_LOG}; echo $$ > {WORKTREE_MARKER}\n{s}rm -f {WORKTREE_MARKER}\n"))
}

/// Where [`prepare_script`] logs on the box.
pub const PREPARE_LOG: &str = "/tmp/ptxp-prepare.log";

/// The local services of moved repos ([`RepoPlan::prepare`]), as dev, one
/// after another, each best effort, logged to [`PREPARE_LOG`]:
///
/// - `supabase` (suna, M11): a fresh box's first `supabase start` dies on
///   PostgREST's `schema "kortix" does not exist`, and nothing creates the
///   schema before it. So: install, start with `--ignore-health-check`, the
///   test prereqs, `pnpm --filter @kortix/db migrate:local`, stop (the data
///   stays in Docker's volumes; `pnpm dev` then starts it healthy).
/// - `postgres:<file>` (platinum, M10): `pt-postgres up --env-file <file>`
///   (the loopback URL as `postgres:16`, data on `/work/.data`), then the
///   folder's `db:migrate` when it has one.
///
/// None when no moved repo has any.
pub fn prepare_script(plans: &[&RepoPlan]) -> Option<String> {
    let q = sh_quote;
    let mut s = String::new();
    for p in plans.iter().filter(|p| p.worktree_of.is_none()) {
        for step in &p.prepare {
            let d = q(&p.dest);
            if let Some(dir) = step.strip_prefix("install:") {
                s.push_str(&format!(
                    r#"echo "== {name}: install in {dir}" >> "$L"
if cd {d}/{qdir}; then
  if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile >> "$L" 2>&1
  elif [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile >> "$L" 2>&1
  elif [ -f package-lock.json ]; then npm ci --no-fund --no-audit >> "$L" 2>&1
  fi || echo "ptxp: install in {dir} failed" >> "$L"
fi
"#,
                    name = p.name,
                    qdir = q(dir),
                ));
            } else if step == "supabase" {
                s.push_str(&format!(
                    r#"echo "== {name}: local Supabase + schema" >> "$L"
if cd {d}; then
  pnpm install --frozen-lockfile >> "$L" 2>&1 || echo "ptxp: pnpm install failed" >> "$L"
  SB=./node_modules/.bin/supabase
  if [ -x "$SB" ] && dockerok; then
    ( cd supabase && "../$SB" start --ignore-health-check ) >> "$L" 2>&1 || echo "ptxp: supabase start failed" >> "$L"
    SB_DB_URL=$(cd supabase && "../$SB" status -o env 2>/dev/null | sed -n 's/^DB_URL="\{{0,1\}}\([^"]*\)"\{{0,1\}}$/\1/p')
    if [ -n "$SB_DB_URL" ]; then
      if [ -f packages/db/scripts/test-prereqs.sql ]; then psql "$SB_DB_URL" -v ON_ERROR_STOP=1 -q -f packages/db/scripts/test-prereqs.sql >> "$L" 2>&1 || echo "ptxp: test prereqs failed" >> "$L"; fi
      DATABASE_URL="$SB_DB_URL" pnpm --filter @kortix/db migrate:local >> "$L" 2>&1 && echo "ptxp: {name} schema migrated" >> "$L" || echo "ptxp: migrate:local failed" >> "$L"
    else echo "ptxp: supabase status gave no DB_URL" >> "$L"; fi
    ( cd supabase && "../$SB" stop ) >> "$L" 2>&1 || true
  else echo "ptxp: no supabase CLI in node_modules or no Docker" >> "$L"; fi
fi
"#,
                    name = p.name
                ));
            } else if let Some(f) = step.strip_prefix("postgres:").filter(|f| p.env_files.iter().any(|e| e == f)) {
                let dir = f.rsplit_once('/').map(|(d, _)| d).unwrap_or(".");
                s.push_str(&format!(
                    r#"echo "== {name}: dev Postgres for {f}" >> "$L"
if cd {d} && dockerok; then
  pt-postgres up --env-file {file} >> "$L" 2>&1 || echo "ptxp: pt-postgres failed" >> "$L"
  if cd {dir} && [ -f package.json ] && grep -q '"db:migrate"' package.json; then
    if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile >> "$L" 2>&1 && bun run db:migrate >> "$L" 2>&1 || echo "ptxp: db:migrate failed" >> "$L"
    else pnpm install --frozen-lockfile >> "$L" 2>&1 && pnpm run db:migrate >> "$L" 2>&1 || echo "ptxp: db:migrate failed" >> "$L"; fi
  fi
fi
"#,
                    name = p.name,
                    file = q(&format!("{}/{f}", p.dest)),
                    dir = q(&format!("{}/{dir}", p.dest)),
                ));
            }
        }
    }
    if s.is_empty() {
        return None;
    }
    Some(format!(
        "L={PREPARE_LOG}; umask 077; echo $$ > {PREPARE_MARKER}
dockerok() {{ for i in $(seq 1 60); do docker info >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }}
{s}rm -f {PREPARE_MARKER}
"
    ))
}

/// As dev: clone `url` to `dest` unless something is there. Into a side
/// directory first, so a clone cut short is never taken for the repository
/// (the restore then clones itself).
pub fn preclone_script(dest: &str, url: &str) -> String {
    let q = sh_quote;
    format!(
        "D={}; T=\"$D.ptxp-clone\"; if [ -e \"$D\" ]; then exit 0; fi; mkdir -p \"$(dirname \"$D\")\" && rm -rf \"$T\" && if git clone -q --no-checkout {} \"$T\"; then mv \"$T\" \"$D\"; else rm -rf \"$T\"; exit 1; fi\n",
        q(dest),
        q(url)
    )
}

/// Exit code of the transfer when the stage is not in the fresh mount (attach again).
pub const STAGE_MISSING: i32 = 42;

/// The root side: wait for the stage in the transfer mount, copy it to the
/// box's disk (volume files are root-owned and keep their modes: a 0600 env
/// file would be unreadable to dev), hand it to dev, rebuild as dev, clean up.
pub fn transfer_script(plan: &RepoPlan, mount_stage: &str, id: &str) -> String {
    let local = format!("{WORK}/.ptxp/transfer-{id}");
    let q = sh_quote;
    [
        format!("M={}; T={}", q(mount_stage), q(&local)),
        "for i in $(seq 1 20); do if [ -f \"$M/plan.json\" ]; then break; fi; sleep 0.5; done".into(),
        format!("if [ ! -f \"$M/plan.json\" ]; then echo 'ptxp: the staged state is not in the transfer mount' >&2; exit {STAGE_MISSING}; fi"),
        // The host replicates the stage into a fresh mount through temp files
        // (`.pt-repl.*.tmp` beside each path, renamed into place): a copy that
        // starts while they exist hits one that is renamed away under it
        // (e2e 2026-10-26: `cp: cannot stat …/.pt-repl.view….tmp`). Wait for
        // them to settle, copy again if one still vanishes, and keep none.
        "for i in $(seq 1 60); do [ -z \"$(find \"$M\" -name '.pt-repl.*.tmp' -print 2>/dev/null | head -n 1)\" ] && break; sleep 0.5; done".into(),
        "mkdir -p \"$(dirname \"$T\")\" || exit 6".into(),
        "ok=; for i in 1 2 3; do rm -rf \"$T\"; if cp -R -p \"$M\" \"$T\" 2>/tmp/pt-transfer-cp.err; then ok=1; break; fi; sleep 1; done; [ -n \"$ok\" ] || { cat /tmp/pt-transfer-cp.err >&2; exit 6; }".into(),
        "find \"$T\" -name '.pt-repl.*.tmp' -exec rm -f {} + 2>/dev/null; chown -R dev:dev \"$T\" || exit 6".into(),
        format!("P=\"$(dirname {})\"; if [ ! -d \"$P\" ]; then mkdir -p \"$P\" && chown dev:dev \"$P\"; fi", q(&plan.dest)),
        // Secrets go to the home as dev: files the volume API wrote are root's.
        format!("Z={HOME_MOUNT}/.pt/secrets; mkdir -p \"$Z\" && chown dev:dev {HOME_MOUNT}/.pt && chown -R dev:dev \"$Z\" && chmod 700 \"$Z\" || true"),
        format!("{}; rc=$?", as_dev(&restore_script(plan, &local))),
        "rm -rf \"$T\"".into(),
        "exit $rc".into(),
    ]
    .join("\n")
        + "\n"
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct RepoReport {
    pub name: String,
    pub dest: String,
    pub stage_ms: u64,
    pub restore_ms: u64,
    pub staged_bytes: u64,
    pub result: ExecResult,
}

/// A temporary directory, removed on drop.
struct TmpDir(PathBuf);
impl TmpDir {
    fn new() -> std::io::Result<TmpDir> {
        let p = std::env::temp_dir().join(format!("ptxp-move-{}-{}", std::process::id(), id36()));
        std::fs::create_dir_all(&p)?;
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o700))?;
        Ok(TmpDir(p))
    }
}
impl Drop for TmpDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Where a move stages a repo on the home volume.
const TRANSFER_DIR: &str = "/.pt/transfer";

/// A stage older than this is left by a run that died (a move's box side is
/// capped at two hour-long runs): the next move removes it.
const STALE_STAGE: Duration = Duration::from_secs(12 * 3600);

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// `/.pt/transfer/<name>-<unix secs>-<id>`: its age is in its name, so a
/// later run can tell a dead run's stage from a live one.
fn stage_path(name: &str, now: u64, id: &str) -> String {
    format!("{TRANSFER_DIR}/{name}-{now}-{id}")
}

/// The stages in `/.pt/transfer` older than [`STALE_STAGE`] at `now` (unix
/// secs). The age is the one in the name; a stage from before names carried
/// it (`<name>-<id>`) falls back to the listing's mtime (ms), and one with
/// neither is kept.
fn stale_stages(entries: &[Entry], now: u64) -> Vec<String> {
    let plausible = |t: u64| (1_600_000_000..=now).contains(&t);
    entries
        .iter()
        .filter(|e| e.kind == "dir")
        .filter(|e| {
            let base = e.path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
            let named = base.rsplit('-').nth(1).and_then(|t| t.parse::<u64>().ok()).filter(|t| plausible(*t));
            let at = named.or_else(|| Some(e.mtime / 1000).filter(|t| plausible(*t)));
            at.is_some_and(|t| now.saturating_sub(t) > STALE_STAGE.as_secs())
        })
        .map(|e| {
            let p = e.path.trim_end_matches('/');
            if p.starts_with(TRANSFER_DIR) {
                p.to_string()
            } else {
                format!("{TRANSFER_DIR}/{}", p.rsplit('/').next().unwrap_or(p))
            }
        })
        .collect()
}

/// Remove the stages a dead run left (once per process, best effort: a
/// failure only leaves them for the next run).
async fn sweep_stale_stages(vol: &Volume) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static SWEPT: AtomicBool = AtomicBool::new(false);
    if SWEPT.swap(true, Ordering::SeqCst) {
        return;
    }
    let Ok(entries) = vol.list(TRANSFER_DIR, false).await else { return };
    for p in stale_stages(&entries, now_secs()) {
        let _ = vol.remove(&p, true).await;
    }
}

/// The stage on the home volume, removed when the move ends: by
/// [`StageGuard::remove`] on every return, and from `Drop` (a cancelled or
/// panicking move) on the runtime when there is one.
struct StageGuard {
    at: Option<(Volume, String)>,
}
impl StageGuard {
    async fn remove(&mut self) {
        if let Some((vol, stage)) = self.at.take() {
            let _ = vol.remove(&stage, true).await;
        }
    }
}
impl Drop for StageGuard {
    fn drop(&mut self) {
        if let (Some((vol, stage)), Ok(rt)) = (self.at.take(), tokio::runtime::Handle::try_current()) {
            rt.spawn(async move {
                let _ = vol.remove(&stage, true).await;
            });
        }
    }
}

fn id36() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let mut n = t.wrapping_add(SEQ.fetch_add(1, Ordering::Relaxed)) ^ (u64::from(std::process::id()) << 40);
    let mut s = Vec::new();
    while n > 0 {
        s.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
    }
    s.reverse();
    String::from_utf8(s).unwrap_or_default()
}

/// Stage the local state on the home volume (`/.pt/transfer/<name>-<t>`),
/// attach a fresh read-only mount of the home for the copy (a running
/// private mount does not see new commits), rebuild under /work as dev,
/// then detach (no commit) and remove the stage.
pub async fn move_repo(ctx: &Ctx, b: &DevBox, plan: &RepoPlan, sink: &dyn Sink) -> anyhow::Result<RepoReport> {
    move_repo_after(ctx, b, plan, sink, std::future::ready(())).await
}

/// [`move_repo`], with the box side (the clone, the rebuild) held until
/// `home_ready`: onboarding's home upload, pulled and handed to dev. A
/// private repo clones with the uploaded `gh` login, which is root's (0600)
/// until then (kortix round 1: platinum and company failed on
/// `hosts.yml: permission denied` while suna, public, moved). This
/// computer packs and uploads the stage meanwhile.
pub async fn move_repo_after(ctx: &Ctx, b: &DevBox, plan: &RepoPlan, sink: &dyn Sink, home_ready: impl std::future::Future<Output = ()>) -> anyhow::Result<RepoReport> {
    let t0 = Instant::now();
    let id = id36();
    let stage = stage_path(&plan.name, now_secs(), &id);
    sink.status(&format!("{}: packing local state", plan.name));
    let clone = plan.remote.as_deref().is_some_and(cloneable);
    let tmp = TmpDir::new()?;
    let (p, dir) = (plan.clone(), tmp.0.clone());
    let staged_f = tokio::task::spawn_blocking(move || stage_local(&p, &dir, clone));
    let vol_name = home_volume();
    // The box clones while this computer packs and uploads (suna: a 52 s clone
    // next to 34 s of packing and upload, which used to run one after the other).
    let pre = async {
        home_ready.await;
        match plan.remote.as_deref().filter(|u| cloneable(u) && plan.worktree_of.is_none()) {
            Some(url) => ptxp_api::exec::run_long(ctx, b, &as_dev(&preclone_script(&plan.dest, url)), &|_: &str| {}, Duration::from_secs(3600)).await.ok(),
            None => None,
        }
    };
    // The stage carries secrets and env files: once the volume is open it is
    // removed on every way out (an error, a cancel, a panic), and a run
    // after a crash sweeps what one left (sweep_stale_stages).
    let guard = std::sync::Mutex::new(StageGuard { at: None });
    let upload = async {
        let (staged, vol) = tokio::join!(staged_f, Volume::open(&ctx.client, &vol_name));
        let vol = vol?;
        guard.lock().unwrap().at = Some((vol.clone(), stage.clone()));
        sweep_stale_stages(&vol).await;
        let staged = staged??;
        for n in &staged.notes {
            sink.step(ptxp_ui::Step::warn(n.clone()));
        }
        sink.status(&format!("{}: uploading {} files", plan.name, staged.files.len()));
        let mut up = Uploader::new();
        for (name, src, mode) in &staged.files {
            up.file(src.clone(), &format!("{stage}/{name}"), Some(*mode))?;
        }
        // Temp files get new inodes each time: a hash cache could only misfire.
        let opts = UploadOpts { overwrite: true, hash_cache: None, ..UploadOpts::default() };
        let r = vol.upload(up, opts, sink).await?;
        anyhow::Ok((vol, r))
    };
    let (up, _) = tokio::join!(upload, pre);
    let mut guard = guard.into_inner().unwrap_or_else(|p| p.into_inner());
    drop(tmp);
    let (vol, r) = match up {
        Ok(v) => v,
        Err(e) => {
            guard.remove().await;
            return Err(e);
        }
    };
    let out = restore_staged(ctx, b, plan, sink, &vol, &stage, &id, &r, t0).await;
    guard.remove().await;
    out
}

/// The box side of [`move_repo_after`]: wait for the stage to be the head,
/// then copy and rebuild it through a fresh read-only mount of the home.
#[allow(clippy::too_many_arguments)]
async fn restore_staged(
    ctx: &Ctx,
    b: &DevBox,
    plan: &RepoPlan,
    sink: &dyn Sink,
    vol: &Volume,
    stage: &str,
    id: &str,
    r: &UploadResult,
    t0: Instant,
) -> anyhow::Result<RepoReport> {
    // A queued commit is not the head yet, and a fresh mount reads the head.
    if r.commits.iter().any(|c| c.outcome == "queued") {
        let probe = format!("{stage}/plan.json");
        for _ in 0..60 {
            if vol.read_opt(&probe).await?.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    let stage_ms = t0.elapsed().as_millis() as u64;

    sink.status(&format!("{}: rebuilding on {}", plan.name, b.name));
    let t1 = Instant::now();
    let name = plan.name.clone();
    let on_line = move |l: &str| sink.status(&format!("{name}: {}", ptxp_ui::truncate(l, 80)));
    let mut result = ExecResult::default();
    let mut err = None;
    for attempt in 0..2 {
        let mnt = format!("/mnt/pt-transfer-{}", id36());
        let req = MountReq { volume: home_volume(), mount_path: mnt.clone(), read_only: true, share: None, share_fallback: None };
        let mount = match sandbox::attach_mount(ctx, b, &req).await {
            Ok(m) => m,
            Err(e) => {
                err = Some(anyhow::Error::from(e));
                break;
            }
        };
        let run = ptxp_api::exec::run_long(ctx, b, &transfer_script(plan, &format!("{mnt}{stage}"), id), &on_line, Duration::from_secs(3600)).await;
        let _ = sandbox::detach_mount(ctx, b, &mount.id, false).await;
        match run {
            Ok(r) if r.code == STAGE_MISSING && attempt == 0 => tokio::time::sleep(Duration::from_secs(2)).await,
            Ok(r) => {
                result = r;
                break;
            }
            Err(e) => {
                err = Some(e);
                break;
            }
        }
    }
    if let Some(e) = err {
        return Err(e);
    }
    Ok(RepoReport {
        name: plan.name.clone(),
        dest: plan.dest.clone(),
        stage_ms,
        restore_ms: t1.elapsed().as_millis() as u64,
        staged_bytes: r.uploaded_bytes,
        result,
    })
}

// ── agent memory ─────────────────────────────────────────────────────────────

/// Claude Code keys project memory by absolute path, every character
/// that is not a letter or digit as `-`.
pub fn claude_project_key(path: &str) -> String {
    path.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// One move for [`rekey`]: the local path, and where it landed.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Moved {
    pub from: PathBuf,
    pub to: String,
}

const REKEY_PY: &str = r#"
import base64, json, os, re
moves = json.loads(base64.b64decode(MOVES))
key = lambda p: re.sub(r"[^A-Za-z0-9]", "-", p)
proj = os.path.join(HOME, ".claude", "projects")

def merge(src, dst):
    if not os.path.exists(dst):
        os.rename(src, dst)
        return
    for n in os.listdir(src):
        s, d = os.path.join(src, n), os.path.join(dst, n)
        if os.path.isdir(s) and not os.path.islink(s) and os.path.isdir(d):
            merge(s, d)
        elif not os.path.lexists(d):
            os.rename(s, d)
    try:
        os.rmdir(src)
    except OSError:
        pass

def save(path, text):
    tmp = path + ".ptxp"
    with open(tmp, "w") as f:
        f.write(text)
    os.chmod(tmp, os.stat(path).st_mode & 0o7777)
    os.replace(tmp, path)

n = 0
for m in moves:
    dst = os.path.join(proj, key(m["to"]))
    for old in m["local"]:
        src = os.path.join(proj, key(old))
        if src != dst and os.path.isdir(src):
            merge(src, dst)
            n += 1

cj = os.path.join(HOME, ".claude.json")
if os.path.isfile(cj):
    with open(cj) as f:
        d = json.load(f)
    ps = d.get("projects") or {}
    changed = False
    for m in moves:
        for old in [m["from"]] + m["local"]:
            if old in ps and old != m["to"]:
                if m["to"] not in ps:
                    ps[m["to"]] = ps[old]
                del ps[old]
                changed = True
    if changed:
        d["projects"] = ps
        save(cj, json.dumps(d, indent=2))

cx = os.path.join(HOME, ".codex", "config.toml")
if os.path.isfile(cx):
    with open(cx) as f:
        t = f.read()
    t2 = t
    for m in moves:
        new = '[projects."%s"]' % m["to"]
        for old in [m["from"]] + m["local"]:
            if new not in t2:
                t2 = t2.replace('[projects."%s"]' % old, new)
    if t2 != t:
        save(cx, t2)
print("rekeyed %d" % n)
"#;

/// The moves as the box sees them: every local spelling of the path (as
/// given and resolved; Claude keys `/tmp` as `/private/tmp`), and the
/// spelling the home upload rewrote configs to.
fn rekey_moves(moves: &[Moved], local_home: &str) -> serde_json::Value {
    let h = local_home.trim_end_matches('/');
    serde_json::Value::Array(
        moves
            .iter()
            .map(|m| {
                let given = m.from.to_string_lossy().into_owned();
                let mut local = vec![given.clone()];
                let real = canon(&m.from).to_string_lossy().into_owned();
                if real != given {
                    local.push(real);
                }
                let from = match given.strip_prefix(h) {
                    Some(rest) if !h.is_empty() && (rest.is_empty() || rest.starts_with('/')) => format!("{HOME_MOUNT}{rest}"),
                    _ => given.clone(),
                };
                serde_json::json!({ "local": local, "from": from, "to": m.to })
            })
            .collect(),
    )
}

/// The python that re-keys `home` (a heredoc: nothing in argv but paths).
pub fn rekey_script(moves: &[Moved], local_home: &str, home: &str) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(rekey_moves(moves, local_home).to_string());
    let py = format!("MOVES = \"{b64}\"\nHOME = {}\n{REKEY_PY}", serde_json::Value::from(home));
    format!("python3 - <<'PTXP_PY'\n{py}PTXP_PY\n")
}

/// Re-key Claude Code's `~/.claude/projects/<key>` and `.claude.json`
/// `projects` entries (and Codex's trusted `projects`) from the local paths
/// to the box paths.
pub async fn rekey(ctx: &Ctx, b: &DevBox, moves: &[Moved]) -> anyhow::Result<ExecResult> {
    if moves.is_empty() {
        return Ok(ExecResult::default());
    }
    let local_home = ptxp_api::paths::home().to_string_lossy().into_owned();
    let script = as_dev(&rekey_script(moves, &local_home, HOME_MOUNT));
    Ok(ptxp_api::exec::exec(ctx, b, &script, Duration::from_secs(60)).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    /// A stage dies with its run (secrets and env files in it): a later run
    /// tells a dead run's stage from a live one by the time in its name, an
    /// older stage by its mtime, and keeps what it cannot date.
    #[test]
    fn stale_stages_are_the_dead_runs_only() {
        let now = 1_790_000_000u64;
        let dir = |path: &str, mtime_ms: u64| Entry { path: path.into(), kind: "dir".into(), size: 0, mtime: mtime_ms };
        let live = stage_path("app-2", now - 600, "k3x");
        let dead = stage_path("app-2", now - 13 * 3600, "k3y");
        assert_eq!(dead, format!("/.pt/transfer/app-2-{}-k3y", now - 13 * 3600));
        let entries = [
            dir(&live, 0),
            dir(&dead, 0),
            // An old-style name (no time) dated by its mtime: old, then fresh.
            dir("/.pt/transfer/web-abc123", (now - 20 * 3600) * 1000),
            dir("/.pt/transfer/api-def456", (now - 60) * 1000),
            // No date at all: kept.
            dir("/.pt/transfer/db-2", 0),
            // A relative path from the listing.
            dir("cli-77-zz", (now - 30 * 3600) * 1000),
            Entry { path: "/.pt/transfer/stray.txt".into(), kind: "file".into(), size: 1, mtime: 1000 },
        ];
        assert_eq!(stale_stages(&entries, now), [dead, "/.pt/transfer/web-abc123".to_string(), "/.pt/transfer/cli-77-zz".to_string()]);
    }

    const ID: &[(&str, &str)] = &[
        ("GIT_AUTHOR_NAME", "t"),
        ("GIT_AUTHOR_EMAIL", "t@t"),
        ("GIT_COMMITTER_NAME", "t"),
        ("GIT_COMMITTER_EMAIL", "t@t"),
    ];

    fn g(cwd: &Path, args: &[&str]) -> String {
        let o = Command::new("git").current_dir(cwd).args(["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "init.defaultBranch=main"]).args(args).envs(ID.iter().copied()).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    fn put(p: &Path, body: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    }

    /// home/remote.git, and home/code/app with: one pushed commit, one local
    /// commit, a staged and an unstaged change, untracked and ignored files.
    fn fixture(home: &Path) -> (PathBuf, PathBuf) {
        let root = home.join("code");
        let remote = home.join("remote.git");
        let repo = root.join("app");
        fs::create_dir_all(&repo).unwrap();
        g(home, &["init", "-q", "--bare", remote.to_str().unwrap()]);
        g(&repo, &["init", "-q", "-b", "main"]);
        put(&repo.join(".gitignore"), "node_modules\n.env.local\ndist\n");
        put(&repo.join("a.txt"), "one\n");
        put(&repo.join("b.txt"), "b\n");
        g(&repo, &["add", "."]);
        g(&repo, &["commit", "-qm", "one"]);
        g(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
        g(&repo, &["push", "-q", "-u", "origin", "main"]);
        put(&repo.join("a.txt"), "two\n");
        g(&repo, &["commit", "-qam", "two"]); // local only
        put(&repo.join("a.txt"), "three\n"); // unstaged
        put(&repo.join("b.txt"), "b staged\n");
        g(&repo, &["add", "b.txt"]); // staged
        put(&repo.join("new.ts"), "x"); // untracked
        put(&repo.join(".env.local"), "K=v"); // ignored, kept
        put(&repo.join("node_modules/x/i.js"), ""); // ignored, heavy
        put(&repo.join("dist/out.js"), "");
        (root, repo)
    }

    #[test]
    fn planner_finds_local_commits_uncommitted_work_untracked_and_env_files_and_skips_heavy_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (root, repo) = fixture(home);
        assert_eq!(find_repos(&root, 4), std::slice::from_ref(&repo));
        let p = plan_repo(&repo, home);
        assert_eq!(p.dest, "/work/code/app");
        assert_eq!(p.name, "app");
        assert_eq!(p.branch, "main");
        assert_eq!(p.head, g(&repo, &["rev-parse", "HEAD"]));
        assert_eq!(p.local_only_commits, 1);
        assert_eq!(p.dirty, 2);
        assert_eq!(p.untracked, ["new.ts"]);
        assert_eq!(p.env_files, [".env.local"]);
        assert_eq!(p.remote.as_deref(), Some(home.join("remote.git").to_str().unwrap()));
        // Tags and stashes are not local-only commits (bench run 4: 4920 for suna).
        g(&repo, &["tag", "v1", "HEAD~1"]);
        g(&repo, &["stash", "-q"]);
        let p = plan_repo(&repo, home);
        assert_eq!((p.local_only_commits, p.stashes, p.dirty), (1, 1, 0));
        let json = serde_json::to_value(&p).unwrap();
        assert!(json.get("path").is_none());
        assert_eq!(json["local_only_commits"], 1);
    }

    #[test]
    fn ignored_files_worth_keeping() {
        for yes in [".env", ".env.local", "apps/api/.env.dev", ".envrc", ".dev.vars", "x/.dev.vars.staging", "settings.local.json", "a.local", "docker-compose.local.yml", ".npmrc", ".tool-versions", ".mise.toml", ".secrets", ".secret.json"] {
            assert!(keeps_ignored(yes), "{yes}");
        }
        for no in ["dist/", "out.js", ".environment", "local", "x.local.tar.gz", "env", ".env.local/", "a b.local"] {
            assert!(!keeps_ignored(no), "{no}");
        }
        assert!(is_heavy("node_modules/x.js") && is_heavy("a/.next/b") && is_heavy("target") && is_heavy("x/.git/HEAD"));
        assert!(!is_heavy("src/builder.rs") && !is_heavy("distance.ts"));
    }

    #[test]
    fn status_counts_renames_once() {
        assert_eq!(status_count(b"M  a\0R  new\0old\0 M b\0"), 3);
        assert_eq!(status_count(b""), 0);
    }

    #[test]
    fn worktrees_follow_their_main() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (root, repo) = fixture(home);
        g(&repo, &["stash", "-q"]);
        g(&repo, &["worktree", "add", "-q", "-b", "feat", root.join("app-feat").to_str().unwrap()]);
        g(&repo, &["worktree", "add", "-q", "--detach", home.join("outside").to_str().unwrap()]);
        assert_eq!(find_repos(&root, 4), std::slice::from_ref(&repo));
        let wts = find_worktrees(&repo, &root);
        assert_eq!(wts.len(), 1);
        assert!(wts[0].ends_with("app-feat"));
        let plans = plan_folder(&root, true);
        assert_eq!(plans.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["app", "app-feat"]);
        assert_eq!(plans[1].worktree_of.as_deref(), Some("/work/code/app"));
        assert_eq!((plans[1].branch.as_str(), plans[1].local_only_commits), ("feat", 0));
        assert_eq!(plan_folder(&root, false).len(), 1);
        // A worktree given on its own moves as a repo.
        assert_eq!(find_repos(&root.join("app-feat"), 4).len(), 1);
    }

    /// Stage locally, rebuild locally with the box script, compare.
    fn round_trip(repo: &Path, home: &Path, clone: Option<&str>) -> PathBuf {
        let mut plan = plan_repo(repo, home);
        let stage = home.join("stage");
        let tmp = home.join("tmp");
        fs::create_dir_all(&tmp).unwrap();
        fs::create_dir_all(&stage).unwrap();
        let st = stage_local(&plan, &tmp, clone.is_some()).unwrap();
        // The volume: each staged file at its stage path.
        for (name, src, mode) in &st.files {
            let dst = stage.join(name);
            fs::create_dir_all(dst.parent().unwrap()).unwrap();
            fs::copy(src, &dst).unwrap();
            fs::set_permissions(&dst, fs::Permissions::from_mode(*mode)).unwrap();
        }
        let dest = home.join("box/work/app");
        plan.dest = dest.to_string_lossy().into_owned();
        let sr = home.join("box/home/.pt/secrets/app");
        let sh = script(&plan, stage.to_str().unwrap(), clone, sr.to_str().unwrap());
        let o = Command::new("bash").arg("-c").arg(&sh).envs(ID.iter().copied()).output().unwrap();
        let (out, err) = (String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
        assert!(o.status.success(), "restore failed\nstdout:\n{out}\nstderr:\n{err}\nscript:\n{sh}");
        assert!(out.lines().last().unwrap().starts_with("moved "), "{out}");
        // Plain output on both sides: the fixture's own repo config colours it.
        let plain = |cwd: &Path, args: &[&str]| crate::git::git(cwd, &[&["-c", "diff.noprefix=false", "-c", "color.diff=false"], args].concat()).text();
        let same = |args: &[&str]| assert_eq!(plain(repo, args), plain(&dest, args), "git {args:?}");
        same(&["rev-parse", "HEAD"]);
        same(&["symbolic-ref", "-q", "HEAD"]);
        same(&["status", "--porcelain", "--untracked-files=all"]);
        same(&["diff"]);
        same(&["diff", "--cached"]);
        same(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]);
        same(&["stash", "list", "--format=%H %gs"]);
        assert_eq!(fs::read_to_string(dest.join(".env.local")).unwrap(), "K=v");
        // The env file is a link to its 0600 copy on the home.
        assert_eq!(fs::read_link(dest.join(".env.local")).unwrap(), sr.join(".env.local"));
        assert_eq!(fs::metadata(sr.join(".env.local")).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&sr).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(!dest.join("node_modules").exists() && !dest.join("dist").exists());
        assert_eq!(g(&dest, &["for-each-ref", "refs/pt-local"]), "");
        dest
    }

    #[test]
    fn a_moved_repo_has_the_same_head_status_branches_and_stashes() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        // Two stashes on a local-only branch, then back to main's state.
        g(&repo, &["stash", "-q"]);
        put(&repo.join("a.txt"), "stashed again\n");
        g(&repo, &["stash", "-q"]);
        g(&repo, &["branch", "local-only"]);
        put(&repo.join("a.txt"), "three\n");
        put(&repo.join("b.txt"), "b staged\n");
        g(&repo, &["add", "b.txt"]);
        fs::set_permissions(repo.join(".env.local"), fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink("a.txt", repo.join("link-to-a")).unwrap();
        // A user diff config that would break a patch.
        g(&repo, &["config", "diff.noprefix", "true"]);
        g(&repo, &["config", "color.diff", "always"]);
        let remote = home.join("remote.git");
        let dest = round_trip(&repo, home, Some(remote.to_str().unwrap()));
        assert_eq!(fs::read_link(dest.join("link-to-a")).unwrap(), Path::new("a.txt"));
        assert_eq!(fs::metadata(dest.join(".env.local")).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(g(&dest, &["rev-parse", "--abbrev-ref", "main@{upstream}"]), "origin/main");
    }

    #[test]
    fn a_detached_worktree_head_no_branch_reaches_moves_in_the_main_bundle() {
        // kortix suna: an agent worktree detached at a commit on no branch,
        // local or remote; `worktree add --detach` on the box needs it.
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (root, repo) = fixture(home);
        let wt = root.join("app-agent");
        g(&repo, &["worktree", "add", "-q", "--detach", wt.to_str().unwrap(), "origin/main"]);
        put(&wt.join("c.txt"), "agent\n");
        g(&wt, &["add", "c.txt"]);
        g(&wt, &["commit", "-qm", "agent"]);
        let sha = g(&wt, &["rev-parse", "HEAD"]);
        assert_eq!(detached_heads(&repo), std::slice::from_ref(&sha));
        let remote = home.join("remote.git");
        for clone in [Some(remote.to_str().unwrap()), None] {
            let dest = round_trip(&repo, home, clone);
            g(&dest, &["cat-file", "-e", &format!("{sha}^{{commit}}")]);
            fs::remove_dir_all(home.join("box")).unwrap();
            fs::remove_dir_all(home.join("stage")).unwrap();
            fs::remove_dir_all(home.join("tmp")).unwrap();
        }
    }

    #[test]
    fn a_preclone_then_the_restore_is_the_same_move() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        let remote = home.join("remote.git");
        let dest = home.join("box/work/app");
        let pre = |url: &str| Command::new("bash").arg("-c").arg(preclone_script(dest.to_str().unwrap(), url)).envs(ID.iter().copied()).status().unwrap();
        // A failed clone leaves nothing behind: the restore clones itself.
        assert!(!pre(home.join("nope.git").to_str().unwrap()).success());
        assert!(!dest.exists() && !home.join("box/work/app.ptxp-clone").exists());
        assert!(pre(remote.to_str().unwrap()).success());
        assert!(dest.join(".git").is_dir());
        round_trip(&repo, home, Some(remote.to_str().unwrap()));
        // Something already there is left alone.
        assert!(pre(remote.to_str().unwrap()).success());
    }

    #[test]
    fn a_branch_deleted_on_the_remote_still_moves() {
        // Pushed, then deleted on the remote by someone else: this repo's
        // origin/gone still has it (never pruned), the box's clone does not.
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        let remote = home.join("remote.git");
        g(&repo, &["branch", "gone", "main"]);
        g(&repo, &["push", "-q", "-u", "origin", "gone"]);
        g(&remote, &["branch", "-D", "gone"]);
        g(&repo, &["branch", "kept", "origin/main"]);
        g(&repo, &["branch", "-q", "--set-upstream-to=origin/main", "kept"]);
        let dest = round_trip(&repo, home, Some(remote.to_str().unwrap()));
        assert_eq!(g(&dest, &["rev-parse", "gone"]), g(&repo, &["rev-parse", "gone"]));
        assert_eq!(g(&dest, &["rev-parse", "--abbrev-ref", "kept@{upstream}"]), "origin/main");
    }

    #[test]
    fn a_repo_without_a_reachable_remote_moves_whole() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        g(&repo, &["tag", "v1"]);
        let dest = round_trip(&repo, home, None);
        assert_eq!(g(&dest, &["remote", "get-url", "origin"]), home.join("remote.git").to_str().unwrap());
        assert_eq!(g(&dest, &["rev-parse", "v1"]), g(&repo, &["rev-parse", "v1"]));
    }

    #[test]
    fn a_detached_head_and_a_clean_repo_move() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        g(&repo, &["stash", "-q"]);
        g(&repo, &["stash", "drop", "-q"]);
        g(&repo, &["checkout", "-q", "--detach", "HEAD~1"]);
        fs::remove_file(repo.join("new.ts")).unwrap();
        let remote = home.join("remote.git");
        round_trip(&repo, home, Some(remote.to_str().unwrap()));
    }

    #[test]
    fn a_repo_with_no_commits_moves() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let repo = home.join("fresh");
        fs::create_dir_all(&repo).unwrap();
        g(&repo, &["init", "-q", "-b", "trunk"]);
        put(&repo.join("staged.txt"), "s\n");
        g(&repo, &["add", "staged.txt"]);
        put(&repo.join(".env"), "A=1");
        put(&repo.join(".gitignore"), ".env\n");
        let mut plan = plan_repo(&repo, home);
        assert_eq!((plan.head.as_str(), plan.branch.as_str()), ("", "trunk"));
        let (stage, tmpd) = (home.join("stage"), home.join("tmp"));
        fs::create_dir_all(&tmpd).unwrap();
        for (name, src, _) in stage_local(&plan, &tmpd, false).unwrap().files {
            fs::create_dir_all(stage.join(&name).parent().unwrap()).unwrap();
            fs::copy(src, stage.join(name)).unwrap();
        }
        let dest = home.join("box/fresh");
        plan.dest = dest.to_string_lossy().into_owned();
        let o = Command::new("bash").arg("-c").arg(script(&plan, stage.to_str().unwrap(), None, home.join("sr").to_str().unwrap())).envs(ID.iter().copied()).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(g(&dest, &["status", "--porcelain"]), g(&repo, &["status", "--porcelain"]));
        assert_eq!(g(&dest, &["symbolic-ref", "HEAD"]), "refs/heads/trunk");
    }

    #[test]
    fn a_failing_step_names_itself() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        let mut plan = plan_repo(&repo, home);
        plan.dest = home.join("box/app").to_string_lossy().into_owned();
        plan.head = "0".repeat(40);
        let stage = home.join("empty-stage");
        fs::create_dir_all(&stage).unwrap();
        let remote = home.join("remote.git");
        let o = Command::new("bash").arg("-c").arg(script(&plan, stage.to_str().unwrap(), Some(remote.to_str().unwrap()), "/nonexistent/sr")).output().unwrap();
        assert_eq!(o.status.code(), Some(4));
        assert!(String::from_utf8_lossy(&o.stderr).contains("is not on the box"));
    }

    #[test]
    fn scripts_parse() {
        let plan = RepoPlan {
            path: "/x/it's".into(),
            worktree_of: Some("/work/x/main".into()),
            name: "it's".into(),
            dest: "/work/x/it's".into(),
            remote: Some("git@github.com:o/r.git".into()),
            branch: "HEAD".into(),
            head: "a".repeat(40),
            setup: SETUP_STEPS.iter().map(|s| s.0.to_string()).collect(),
            bun: Some("1.4.2".into()),
            ..Default::default()
        };
        for p in [plan.clone(), RepoPlan { worktree_of: None, ..plan.clone() }, RepoPlan { worktree_of: None, remote: None, ..plan.clone() }] {
            for (shell, text) in [("bash", restore_script(&p, "/s")), ("sh", transfer_script(&p, "/mnt/x/.pt/transfer/y", "id"))] {
                let o = Command::new(shell).arg("-n").arg("-c").arg(&text).output().unwrap();
                assert!(o.status.success(), "{shell}: {}\n{text}", String::from_utf8_lossy(&o.stderr));
            }
        }
        let t = transfer_script(&plan, "/mnt/x/s", "id");
        assert!(t.contains("su - dev -s /bin/bash -c"));
        assert!(t.contains(&format!("exit {STAGE_MISSING}")));
    }

    #[test]
    fn rekey_moves_claude_memory_claude_json_and_codex_trust() {
        if Command::new("python3").arg("-c").arg("1").output().is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let boxh = tmp.path().join("boxhome");
        let local = tmp.path().join("mac");
        let src = local.join("code/app");
        fs::create_dir_all(&src).unwrap();
        let from_box = format!("{HOME_MOUNT}/code/app");
        let key_old = claude_project_key(src.to_str().unwrap());
        put(&boxh.join(".claude/projects").join(&key_old).join("memory/m.md"), "remember");
        put(&boxh.join(".claude/projects").join(&key_old).join("s.jsonl"), "x");
        put(&boxh.join(".claude/projects/-work-code-app/t.jsonl"), "y");
        put(&boxh.join(".claude.json"), &serde_json::json!({ "projects": { from_box.clone(): { "trust": true } }, "other": 1 }).to_string());
        put(&boxh.join(".codex/config.toml"), &format!("[projects.\"{from_box}\"]\ntrust_level = \"trusted\"\n"));
        let moves = [Moved { from: src.clone(), to: "/work/code/app".into() }];
        let sh = rekey_script(&moves, local.to_str().unwrap(), boxh.to_str().unwrap());
        let o = Command::new("sh").arg("-c").arg(&sh).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        let p = boxh.join(".claude/projects/-work-code-app");
        assert_eq!(fs::read_to_string(p.join("memory/m.md")).unwrap(), "remember");
        assert!(p.join("s.jsonl").exists() && p.join("t.jsonl").exists());
        assert!(!boxh.join(".claude/projects").join(&key_old).exists());
        let cj: serde_json::Value = serde_json::from_str(&fs::read_to_string(boxh.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(cj["projects"]["/work/code/app"]["trust"], true);
        assert!(cj["projects"].get(&from_box).is_none());
        assert_eq!(cj["other"], 1);
        assert!(fs::read_to_string(boxh.join(".codex/config.toml")).unwrap().contains("[projects.\"/work/code/app\"]"));
        // Idempotent.
        assert!(Command::new("sh").arg("-c").arg(&sh).output().unwrap().status.success());
    }

    #[test]
    fn cloneable_remotes() {
        assert!(cloneable("git@github.com:o/r.git") && cloneable("https://github.com/o/r"));
        assert!(!cloneable("/srv/r.git") && !cloneable("file:///r") && !cloneable("../r") && !cloneable(""));
    }

    #[test]
    fn a_dot_git_that_is_no_repository_is_looked_inside() {
        // GitKraken leaves ~/Projects/.git/{gk,info}: `ptxp plan` in
        // ~/Projects/kortix found "0 repos in ~/Projects".
        let tmp = tempfile::tempdir().unwrap();
        let home = fs::canonicalize(tmp.path()).unwrap();
        let projects = home.join("Projects");
        put(&projects.join(".git/gk/config"), "x");
        put(&projects.join(".git/info/exclude"), "");
        put(&home.join(".git/gk/config"), "x");
        let suna = projects.join("kortix/suna");
        let flat = projects.join("flat");
        for r in [&suna, &flat] {
            fs::create_dir_all(r).unwrap();
            g(r, &["init", "-q", "-b", "main"]);
        }
        assert!(!is_repo(&projects) && !is_repo(&home) && is_repo(&suna));
        assert_eq!(find_repos(&projects, 4), [flat.clone(), suna.clone()]);
        // The repo you are in, never the fake one above it, never the home.
        assert_eq!(repo_root(&suna.join("src/deep"), &home), Some(suna.clone()));
        assert_eq!(repo_root(&projects.join("kortix"), &home), None);
        assert_eq!(repo_root(&home, &home), None);
        // Box paths are from the home, whatever folder found the repo.
        assert_eq!(box_base(&projects.join("kortix"), &home), home);
        assert_eq!(box_base(Path::new("/srv/code"), &home), Path::new("/srv"));
        let from_kortix = plan_folder_in(&projects.join("kortix"), &home, false);
        let from_projects = plan_folder_in(&projects, &home, false);
        assert_eq!(from_kortix[0].dest, "/work/Projects/kortix/suna");
        assert!(from_projects.iter().any(|p| p.dest == from_kortix[0].dest));
        // A worktree's `.git` file counts; a stray file named .git does not.
        put(&home.join("junk/.git"), "not a gitdir line");
        assert!(!is_repo(&home.join("junk")) && find_repos(&home.join("junk"), 2).is_empty());
    }

    #[test]
    fn local_only_commits_are_those_no_remote_has() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        // The local commit pushed to a second remote: on a remote, not local-only.
        let other = home.join("other.git");
        g(home, &["init", "-q", "--bare", other.to_str().unwrap()]);
        g(&repo, &["remote", "add", "fork", other.to_str().unwrap()]);
        assert_eq!(plan_repo(&repo, home).local_only_commits, 1);
        g(&repo, &["push", "-q", "fork", "main"]);
        assert_eq!(plan_repo(&repo, home).local_only_commits, 0);
    }

    #[test]
    fn secrets_are_limited_by_class_and_held_ones_are_listed() {
        use crate::envclass::{SecretClass, SecretLevel};
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        put(&repo.join(".gitignore"), "node_modules\n.env.local\ndist\n.env.keys\n.vercel\n");
        put(&repo.join(".env.keys"), "DOTENV_PRIVATE_KEY=fake-local\nDOTENV_PRIVATE_KEY_DEV=fake-dev\nDOTENV_PRIVATE_KEY_STAGING=fake-stg\nDOTENV_PRIVATE_KEY_PROD=fake-prod\n");
        put(&repo.join(".vercel/.env.production.local"), "VERCEL_URL=fake\n");
        // The keys open a tracked profile here (a key file nothing opens is
        // only listed); production has its own profile, so `.env` is the
        // local lane and its unsuffixed key is dev (suna's layout).
        put(&repo.join(".env"), "DOTENV_PUBLIC_KEY=fake-pub\n");
        put(&repo.join(".env.prod"), "DOTENV_PUBLIC_KEY_PROD=fake-pub\n");
        g(&repo, &["add", ".env", ".env.prod"]);
        let full = plan_repo(&repo, home);
        let class = |p: &RepoPlan, f: &str| p.env.iter().find(|e| e.path == f).map(|e| e.class);
        assert_eq!(class(&full, ".env.keys"), Some(SecretClass::Prod));
        assert_eq!(class(&full, ".vercel/.env.production.local"), Some(SecretClass::Prod));
        let mut dev = full.clone();
        dev.limit_secrets(SecretLevel::Dev);
        assert_eq!(dev.env_files, [".env.keys", ".env.local"]);
        assert_eq!(dev.env_drop, [(".env.keys".to_string(), vec!["DOTENV_PRIVATE_KEY_STAGING".to_string(), "DOTENV_PRIVATE_KEY_PROD".to_string()])]);
        let held: Vec<&str> = dev.env_held.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(held, [".env.keys", ".vercel/.env.production.local"]);
        let mut sp = full.clone();
        sp.skip_prod();
        assert_eq!(sp.env_drop[0].1, ["DOTENV_PRIVATE_KEY_PROD"]);
        assert_eq!(class(&sp, ".env.keys"), Some(SecretClass::Staging));
        // The staged copy of the rewritten file has only the allowed keys.
        let tmpd = home.join("t");
        fs::create_dir_all(&tmpd).unwrap();
        let st = stage_local(&dev, &tmpd, false).unwrap();
        let (_, src, mode) = st.files.iter().find(|(n, _, _)| n == "secrets/.env.keys").unwrap();
        assert_eq!(fs::read_to_string(src).unwrap(), "DOTENV_PRIVATE_KEY=fake-local\nDOTENV_PRIVATE_KEY_DEV=fake-dev\n");
        assert_eq!(*mode, 0o600);
        assert!(!st.files.iter().any(|(n, _, _)| n.contains("vercel")));
        // The plan names held files and keys, never a value.
        let json = serde_json::to_string(&dev).unwrap();
        assert!(json.contains("DOTENV_PRIVATE_KEY_PROD") && !json.contains("fake-"));
        let mut none = full.clone();
        none.no_env_files();
        assert!(none.env_files.is_empty() && none.env.is_empty() && none.env_held.len() == 3);
    }

    /// suna's `apps/{api,web}/.env.keys.stale-*` and root `.env.keys` (no
    /// tracked profile beside it): listed in the plan, never moved, at any level.
    #[test]
    fn stale_key_copies_and_unused_key_files_are_listed_not_moved() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        put(&repo.join(".gitignore"), "node_modules\n.env.local\ndist\n.env.keys*\n");
        put(&repo.join("apps/api/.env.dev"), "DOTENV_PUBLIC_KEY_DEV=fake-pub\n");
        g(&repo, &["add", ".gitignore", "apps/api/.env.dev"]);
        put(&repo.join("apps/api/.env.keys"), "DOTENV_PRIVATE_KEY_DEV=fake-dev\n");
        put(&repo.join("apps/api/.env.keys.stale-20260723"), "DOTENV_PRIVATE_KEY_DEV=fake-old\n");
        put(&repo.join(".env.keys"), "DOTENV_PRIVATE_KEY=fake-root\n");
        let p = plan_repo(&repo, home);
        assert!(p.env_files.contains(&"apps/api/.env.keys".to_string()), "{:?}", p.env_files);
        assert!(!p.env_files.iter().any(|f| f.contains("stale") || f == ".env.keys"), "{:?}", p.env_files);
        let mut listed: Vec<(&str, Option<&str>)> = p.env_held.iter().map(|h| (h.path.as_str(), h.unused)).collect();
        listed.sort();
        assert_eq!(listed, [(".env.keys", Some("no tracked profile here uses it")), ("apps/api/.env.keys.stale-20260723", Some("a stale copy"))]);
        let tmpd = home.join("t");
        fs::create_dir_all(&tmpd).unwrap();
        let st = stage_local(&p, &tmpd, false).unwrap();
        assert!(!st.files.iter().any(|(n, _, _)| n.contains("stale") || n == "secrets/.env.keys"), "{:?}", st.files.iter().map(|f| &f.0).collect::<Vec<_>>());
        let json = serde_json::to_string(&p).unwrap();
        assert!(json.contains("a stale copy") && !json.contains("fake-"));
    }

    #[test]
    fn repo_secrets_live_beside_move_secret_and_never_in_it() {
        assert_eq!(secrets_dir("/work/Projects/kortix/suna"), "/.pt/secrets/Projects/kortix/suna");
        assert_eq!(secrets_dir("/work/env"), "/.pt/secrets/repo-env");
        assert_eq!(secrets_dir("/work/keychain/x"), "/.pt/secrets/repo-keychain/x");
    }

    /// suna's shape: an absolute hooksPath to its own .githooks, a merge
    /// driver script, repo-local identity, APFS core settings.
    #[test]
    fn the_repo_config_and_its_hook_installers_come_along() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        put(&repo.join(".githooks/pre-commit"), "#!/bin/sh\nexit 0\n");
        put(&repo.join("scripts/register-merge-drivers.sh"), "set -e\ngit config merge.i18n-catalog.driver 'echo hi %A'\n");
        g(&repo, &["add", ".githooks", "scripts"]);
        g(&repo, &["commit", "-qm", "hooks", "--no-verify"]);
        g(&repo, &["config", "core.hooksPath", repo.join(".githooks").to_str().unwrap()]);
        g(&repo, &["config", "core.ignorecase", "true"]);
        g(&repo, &["config", "user.email", "me@repo"]);
        g(&repo, &["config", "pull.rebase", "true"]);
        g(&repo, &["config", "diff.renamelimit", "4000"]);
        g(&repo, &["config", "safe.directory", "/var/folders/x"]);
        let p = plan_repo(&repo, home);
        assert_eq!(p.setup, ["githooks", "merge drivers"]);
        let remote = home.join("remote.git");
        let dest = round_trip(&repo, home, Some(remote.to_str().unwrap()));
        let cfg = |k: &str| g(&dest, &["config", "--local", "--get", k]);
        assert_eq!(cfg("core.hooksPath"), ".githooks");
        assert_eq!(cfg("user.email"), "me@repo");
        assert_eq!(cfg("pull.rebase"), "true");
        assert_eq!(cfg("diff.renamelimit"), "4000");
        assert_eq!(cfg("merge.i18n-catalog.driver"), "echo hi %A");
        let all = g(&dest, &["config", "--local", "--list"]);
        assert!(!all.contains("safe.directory"), "{all}");
        // (a clone on APFS sets ignorecase itself; the carried config never does)
        let carried = crate::portable::repo_gitconfig(&fs::read_to_string(repo.join(".git/config")).unwrap(), repo.to_str().unwrap(), "/work/app", "/nowhere");
        assert!(!carried.contains("ignorecase") && carried.contains("hooksPath = /work/app/.githooks"), "{carried}");
        assert_eq!(all.matches("user.email").count(), 1);
    }

    #[test]
    fn optional_pieces_that_fail_do_not_fail_the_move() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (_, repo) = fixture(home);
        // A merge-driver script that fails, and a config the box cannot parse.
        put(&repo.join("scripts/register-merge-drivers.sh"), "exit 7\n");
        g(&repo, &["add", "scripts"]);
        g(&repo, &["commit", "-qm", "broken setup", "--no-verify"]);
        let mut plan = plan_repo(&repo, home);
        let (stage, tmpd) = (home.join("stage"), home.join("tmp"));
        fs::create_dir_all(&tmpd).unwrap();
        for (name, src, _) in stage_local(&plan, &tmpd, false).unwrap().files {
            fs::create_dir_all(stage.join(&name).parent().unwrap()).unwrap();
            fs::copy(src, stage.join(name)).unwrap();
        }
        fs::write(stage.join("gitconfig"), "[broken\n").unwrap();
        let dest = home.join("box/app");
        plan.dest = dest.to_string_lossy().into_owned();
        // The secrets folder cannot be made (a file is in the way).
        put(&home.join("blocked"), "");
        let sr = home.join("blocked/secrets");
        let o = Command::new("bash").arg("-c").arg(script(&plan, stage.to_str().unwrap(), None, sr.to_str().unwrap())).envs(ID.iter().copied()).output().unwrap();
        let err = String::from_utf8_lossy(&o.stderr);
        assert!(o.status.success(), "{err}");
        assert!(err.contains("merge drivers failed, continuing") && err.contains("the secret .env.local failed") && err.contains("repository config failed"), "{err}");
        assert_eq!(g(&dest, &["rev-parse", "HEAD"]), g(&repo, &["rev-parse", "HEAD"]));
    }

    #[test]
    fn suna_worktrees_are_registered_with_its_cli() {
        let main = RepoPlan { name: "suna".into(), dest: "/work/Projects/kortix/suna".into(), worktree_cli: true, ..Default::default() };
        let wt = |slug: &str, branch: &str| RepoPlan { name: format!("suna-{slug}"), dest: format!("/work/Projects/kortix/suna-{slug}"), branch: branch.into(), worktree_of: Some(main.dest.clone()), ..Default::default() };
        let (a, detached) = (wt("fix-x", "fix-x"), wt("old", "HEAD"));
        let elsewhere = RepoPlan { dest: "/work/tmp/suna-y".into(), ..wt("y", "y") };
        let s = worktree_register_script(&[&main, &a, &detached, &elsewhere]).unwrap();
        assert!(s.contains(&format!("cd {}", sh_quote("/work/Projects/kortix/suna"))), "{s}");
        assert!(s.contains(&format!("pnpm worktree create --name {q} --branch {q} --no-start --yes", q = sh_quote("fix-x"))), "{s}");
        assert!(!s.contains("old") && !s.contains("--name y"));
        assert!(Command::new("bash").arg("-n").arg("-c").arg(&s).output().unwrap().status.success());
        let plain = RepoPlan { worktree_cli: false, ..main.clone() };
        assert_eq!(worktree_register_script(&[&plain, &a]), None);
    }

    /// Round 1: suna's first `supabase start` needs its schema first (S10),
    /// platinum's loopback DATABASE_URL a Postgres (P06/P07); only moved
    /// env files count; worktrees prepare nothing.
    #[test]
    fn local_services_are_prepared_after_the_move() {
        let r = tempfile::tempdir().unwrap();
        fs::create_dir_all(r.path().join("supabase")).unwrap();
        fs::write(r.path().join("supabase/config.toml"), "project_id = \"kortix-local\"\n").unwrap();
        fs::create_dir_all(r.path().join("packages/db")).unwrap();
        fs::write(r.path().join("packages/db/package.json"), "{\"scripts\":{\"migrate:local\":\"bun x\"}}").unwrap();
        fs::create_dir_all(r.path().join("apps/api")).unwrap();
        fs::write(r.path().join("apps/api/.env.local"), "# x\nDATABASE_URL=\"postgres://u:fakepw@127.0.0.1:5432/db\"\n").unwrap();
        fs::write(r.path().join("apps/api/.env.dev.local"), "DATABASE_URL=postgres://u@127.0.0.1/db\n").unwrap();
        let files = vec!["apps/api/.env.local".to_string(), "apps/api/.env.dev.local".to_string()];
        assert_eq!(prepare_steps(r.path(), &files), ["supabase", "postgres:apps/api/.env.local"]);
        // Installs where this computer has node_modules beside a tracked lockfile.
        assert!(Command::new("git").args(["init", "-q"]).current_dir(r.path()).status().unwrap().success());
        for (d, nm) in [("packages/cli", true), ("apps/edge", false)] {
            fs::create_dir_all(r.path().join(d)).unwrap();
            fs::write(r.path().join(d).join("bun.lock"), "{}").unwrap();
            if nm {
                fs::create_dir_all(r.path().join(d).join("node_modules")).unwrap();
            }
        }
        assert!(Command::new("git").args(["add", "packages/cli/bun.lock", "apps/edge/bun.lock"]).current_dir(r.path()).status().unwrap().success());
        assert_eq!(prepare_steps(r.path(), &files), ["install:packages/cli", "supabase", "postgres:apps/api/.env.local"]);
        assert!(loopback_database_url("export DATABASE_URL='postgresql://a:b@localhost/x?sslmode=disable'"));
        assert!(!loopback_database_url("DATABASE_URL=postgres://a:b@db.example.com:5432/x"));
        assert!(!loopback_database_url("OTHER_DATABASE_URL=postgres://127.0.0.1/x"));
        let main = RepoPlan { name: "kx".into(), dest: "/work/kx".into(), env_files: vec!["apps/api/.env.local".into()], prepare: prepare_steps(r.path(), &files), ..Default::default() };
        let s = prepare_script(&[&main]).unwrap();
        assert!(s.contains("bun install --frozen-lockfile") && s.contains("cd '/work/kx'/'packages/cli'"), "{s}");
        assert!(s.contains("start --ignore-health-check") && s.contains("migrate:local") && s.contains(" stop "));
        assert!(s.contains("pt-postgres up --env-file") && s.contains("bun run db:migrate") || s.contains("pnpm run db:migrate"));
        assert!(!s.contains("fakepw"));
        let o = Command::new("bash").arg("-n").arg("-c").arg(&s).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        // The env file held back (--secrets): no Postgres from it.
        let held = RepoPlan { env_files: vec![], ..main.clone() };
        assert!(!prepare_script(&[&held]).unwrap().contains("pt-postgres"));
        let wt = RepoPlan { worktree_of: Some("/work/kx".into()), ..main.clone() };
        assert_eq!(prepare_script(&[&wt]), None);
    }

    /// The bun a repo's CI pins (platinum 1.4.2), written where git never sees it.
    #[test]
    fn a_repos_ci_bun_is_pinned_for_its_checkout() {
        let r = tempfile::tempdir().unwrap();
        let w = r.path().join(".github/workflows");
        fs::create_dir_all(&w).unwrap();
        fs::write(w.join("ci.yml"), "x:\n  with: { bun-version: 1.4.2 }\n  with: { bun-version: 1.4.2 }\n  with:\n    bun-version: \"1.3.14\"\n  with: { bun-version: latest }\n").unwrap();
        assert_eq!(ci_bun_pin(r.path()).as_deref(), Some("1.4.2"));
        assert_eq!(ci_bun_pin(&r.path().join("nope")), None);
        // On a real checkout: the pin file is written once and excluded.
        let d = tempfile::tempdir().unwrap();
        let repo = d.path().join("r");
        fs::create_dir_all(&repo).unwrap();
        assert!(Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
        let plan = RepoPlan { dest: repo.to_string_lossy().into_owned(), bun: Some("1.4.2".into()), ..Default::default() };
        let text = script(&plan, d.path().join("stage").to_str().unwrap(), None, "/nonexistent/sr");
        let i = text.find("step 'pinning bun").unwrap();
        let j = text.find("step 'cleaning up'").unwrap();
        let piece = format!("set -e\nwarn() {{ echo \"$1\" >&2; exit 9; }}\nstep() {{ :; }}\nD={}\ncd \"$D\"\nmise() {{ :; }}\n{}", sh_quote(&plan.dest), &text[i..j]);
        for _ in 0..2 {
            let o = Command::new("bash").arg("-c").arg(&piece).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        }
        assert_eq!(fs::read_to_string(repo.join("mise.local.toml")).unwrap(), "[tools]\nbun = \"1.4.2\"\n");
        assert_eq!(fs::read_to_string(repo.join(".git/info/exclude")).unwrap().matches("/mise.local.toml").count(), 1);
        let st = Command::new("git").args(["status", "--porcelain"]).current_dir(&repo).output().unwrap();
        assert!(st.stdout.is_empty(), "git status stays clean");
    }

}
