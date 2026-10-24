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
use ptxp_api::volumes::{UploadOpts, Uploader, Volume};
use ptxp_api::Ctx;
use ptxp_ui::Sink;
use std::collections::HashSet;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// One repository (or linked worktree) to move.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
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
    /// Stash entries (they move too).
    pub stashes: u64,
    /// Bytes of the untracked and env files.
    pub bytes: u64,
}

/// Largest ignored file [`keeps_ignored`] brings.
const ENV_MAX: u64 = 1 << 20;

// ── finding ──────────────────────────────────────────────────────────────────

/// Git repositories at or below `root` (`.git` a directory), not inside a
/// repo, node_modules or dot dirs, `depth` levels down. `root` itself may
/// also be a linked worktree or a submodule (`.git` a file).
pub fn find_repos(root: &Path, depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if root.join(".git").is_file() {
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
    match std::fs::metadata(dir.join(".git")) {
        Ok(g) if g.is_dir() => return out.push(dir.to_path_buf()),
        // A linked worktree belongs to its main repo: see find_worktrees.
        Ok(_) => return,
        Err(_) => {}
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

// ── planning ─────────────────────────────────────────────────────────────────

/// Plans for every repo under `root`, mains first, then (with
/// `worktrees`) their worktrees. Repos are planned in parallel.
pub fn plan_folder(root: &Path, worktrees: bool) -> Vec<RepoPlan> {
    let base = root.parent().unwrap_or(root).to_path_buf();
    let mains = parallel(find_repos(root, 4), |p| plan_repo(p, &base));
    if !worktrees {
        return mains;
    }
    let wts: Vec<(PathBuf, usize)> =
        mains.iter().enumerate().flat_map(|(i, m)| find_worktrees(&m.path, root).into_iter().map(move |w| (w, i))).collect();
    let planned = parallel(wts, |(w, i)| plan_worktree(w, &base, &mains[*i]));
    mains.iter().cloned().chain(planned).collect()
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
    let (remote, head, branch, dirty, untracked, ignored, stashes) = std::thread::scope(|s| {
        let remote = s.spawn(|| {
            let r = remote_of(path);
            let only = match &r {
                Some((n, _)) => git(path, &["rev-list", "--count", "--branches", "--not", &format!("--remotes={n}")]).text(),
                None => git(path, &["rev-list", "--count", "--branches"]).text(),
            };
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
        fn j<T: Default>(h: std::thread::ScopedJoinHandle<'_, T>) -> T {
            h.join().unwrap_or_default()
        }
        (j(remote), j(head), j(branch), j(dirty), j(untracked), j(ignored), j(stashes))
    });
    let ((remote, local_only_commits), mut bytes) = (remote, 0u64);
    let untracked: Vec<String> = untracked.into_iter().filter(|f| !is_heavy(f)).collect();
    for f in &untracked {
        bytes += path.join(f).symlink_metadata().map(|m| m.len()).unwrap_or(0);
    }
    let env_files: Vec<String> = ignored
        .into_iter()
        // --directory collapses an ignored directory to one entry (`dist/`): only files are candidates.
        .filter(|f| !f.ends_with('/') && keeps_ignored(f) && !is_heavy(f))
        .filter(|f| match path.join(f).symlink_metadata() {
            Ok(m) if m.is_file() && m.len() < ENV_MAX => {
                bytes += m.len();
                true
            }
            _ => false,
        })
        .collect();
    let env = crate::envclass::classify_repo(path, &env_files);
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
        stashes,
        bytes,
    }
}

impl RepoPlan {
    /// `--skip-prod`: production-grade env files stay here; a file that is
    /// production only through some keys (`.env.keys`) moves without them.
    pub fn skip_prod(&mut self) {
        use crate::envclass::{name_class, SecretClass};
        let mut keep = Vec::new();
        for f in std::mem::take(&mut self.env) {
            if f.class < SecretClass::Prod {
                keep.push(f);
            } else if name_class(&f.path) < SecretClass::Prod {
                let drop: Vec<String> = f.keys.iter().filter(|k| k.class == SecretClass::Prod).map(|k| k.name.clone()).collect();
                self.env_drop.push((f.path.clone(), drop));
                let keys = f.keys.into_iter().filter(|k| k.class < SecretClass::Prod).collect::<Vec<_>>();
                let class = keys.iter().map(|k| k.class).max().unwrap_or(SecretClass::Dev).max(name_class(&f.path));
                keep.push(crate::envclass::EnvFile { path: f.path, class, keys });
            }
        }
        self.env_files.retain(|p| keep.iter().any(|f| &f.path == p));
        self.env = keep;
    }
}

/// A linked worktree: its commits and stashes are its main repo's.
pub fn plan_worktree(path: &Path, base: &Path, main: &RepoPlan) -> RepoPlan {
    RepoPlan { worktree_of: Some(main.dest.clone()), remote: main.remote.clone(), local_only_commits: 0, stashes: 0, ..plan_repo(path, base) }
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

    // Commits the box will not get from the remote. A worktree's are its main's.
    if main && !plan.head.is_empty() {
        let mut args: Vec<String> = vec!["bundle".into(), "create".into(), tmp.join("local.bundle").to_string_lossy().into_owned(), "--branches".into()];
        match (&remote, clone) {
            (Some((name, _)), true) => match remote_has(p, name) {
                // What the clone will have is what the remote has now, not what
                // this repo's remote-tracking refs remember: a branch deleted on
                // the remote (never pruned here) is only in the bundle (bench:
                // suna's 2,056 branches, dozens of them gone from GitHub).
                Some(have) => {
                    args.extend(stash_shas.iter().cloned());
                    if !have.is_empty() {
                        args.push("--not".into());
                        args.extend(have);
                    }
                }
                None if plan.local_only_commits > 0 || !stash_shas.is_empty() => {
                    args.extend(stash_shas.iter().cloned());
                    args.extend(["--not".into(), format!("--remotes={name}")]);
                }
                None => args.clear(),
            },
            _ => {
                args.push("--tags".into());
                args.extend(stash_shas.iter().cloned());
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
    for f in plan.untracked.iter().chain(&plan.env_files) {
        let src = p.join(f);
        let Ok(m) = src.symlink_metadata() else { continue };
        if m.file_type().is_symlink() {
            if let Ok(t) = std::fs::read_link(&src) {
                links.extend_from_slice(f.as_bytes());
                links.push(0);
                links.extend_from_slice(t.as_os_str().as_encoded_bytes());
                links.push(0);
            }
        } else if let Some((_, drop)) = plan.env_drop.iter().find(|(p, _)| p == f) {
            // Rewritten key by key: the dropped keys never leave this computer.
            let text = std::fs::read_to_string(&src).unwrap_or_default();
            let kept = crate::envclass::without_keys(&text, drop);
            let name = format!("envf-{}", st.files.len());
            write(tmp, &name, kept.as_bytes())?;
            st.bytes += kept.len() as u64;
            st.files.push((format!("files/{f}"), tmp.join(&name), m.permissions().mode() & 0o777));
        } else if m.is_file() {
            st.bytes += m.len();
            st.files.push((format!("files/{f}"), src, m.permissions().mode() & 0o777));
        }
    }
    if !links.is_empty() {
        write(tmp, "symlinks", &links)?;
        add(&mut st, "symlinks", tmp.join("symlinks"), 0o644);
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
    let ls = git(p, &["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=15", "ls-remote", "--heads", "--tags", remote]);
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

fn write(dir: &Path, name: &str, data: &[u8]) -> anyhow::Result<()> {
    std::fs::write(dir.join(name), data).map_err(|e| anyhow::anyhow!("writing {name}: {e}"))
}

// ── the box side ─────────────────────────────────────────────────────────────

/// The box-side rebuild for `plan`, reading the stage at `stage_dir`.
/// Runs as dev under `set -e`: every optional step is an explicit `if`, and
/// a failure names its step (bench run 4's moves exited 1 with no reason).
pub fn restore_script(plan: &RepoPlan, stage_dir: &str) -> String {
    let clone = plan.remote.as_deref().filter(|u| cloneable(u));
    script(plan, stage_dir, clone)
}

fn script(plan: &RepoPlan, stage: &str, clone: Option<&str>) -> String {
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
    line(&format!("D={}; S={}; HEAD_SHA={}; BRANCH={}", q(&plan.dest), q(stage), q(&plan.head), q(&plan.branch)));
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
        line("    if git cat-file -e \"$sha^{commit}\" 2>/dev/null; then git stash store -q -m \"$msg\" \"$sha\"; else echo \"ptxp: stash $sha is not on the box\" >&2; fi");
        // Oldest first, so the stash list ends up in the same order (no `tac` on macOS).
    line("  done < <(awk '{ l[NR] = $0 } END { for (i = NR; i > 0; i--) print l[i] }' \"$S/stashes\")");
        line("fi");
    }
    line("if [ -s \"$S/index.diff\" ]; then step 'applying staged changes'; git apply --index --whitespace=nowarn \"$S/index.diff\"; fi");
    line("if [ -s \"$S/worktree.diff\" ]; then step 'applying unstaged changes'; git apply --whitespace=nowarn \"$S/worktree.diff\"; fi");
    line("if [ -s \"$S/head.diff\" ]; then step 'applying uncommitted changes'; git apply --whitespace=nowarn \"$S/head.diff\"; fi");
    line("if [ -d \"$S/files\" ]; then step 'copying local files'; cp -R -p \"$S/files/.\" \"$D/\"; fi");
    line("if [ -s \"$S/symlinks\" ]; then");
    line("  while IFS= read -r -d '' p && IFS= read -r -d '' t; do mkdir -p \"$(dirname \"$D/$p\")\"; ln -sfn \"$t\" \"$D/$p\"; done < \"$S/symlinks\"");
    line("fi");
    line("step 'cleaning up'");
    line("git for-each-ref --format='delete %(refname)' refs/pt-local | git update-ref --stdin");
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
        "mkdir -p \"$(dirname \"$T\")\" && rm -rf \"$T\" && cp -R -p \"$M\" \"$T\" && chown -R dev:dev \"$T\" || exit 6".into(),
        format!("P=\"$(dirname {})\"; if [ ! -d \"$P\" ]; then mkdir -p \"$P\" && chown dev:dev \"$P\"; fi", q(&plan.dest)),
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
    let t0 = Instant::now();
    let id = id36();
    let stage = format!("/.pt/transfer/{}-{id}", plan.name);
    sink.status(&format!("{}: packing local state", plan.name));
    let clone = plan.remote.as_deref().is_some_and(cloneable);
    let tmp = TmpDir::new()?;
    let (p, dir) = (plan.clone(), tmp.0.clone());
    let staged_f = tokio::task::spawn_blocking(move || stage_local(&p, &dir, clone));
    let vol_name = home_volume();
    // The box clones while this computer packs and uploads (suna: a 52 s clone
    // next to 34 s of packing and upload, which used to run one after the other).
    let pre = async {
        match plan.remote.as_deref().filter(|u| cloneable(u) && plan.worktree_of.is_none()) {
            Some(url) => ptxp_api::exec::run_long(ctx, b, &as_dev(&preclone_script(&plan.dest, url)), &|_: &str| {}, Duration::from_secs(3600)).await.ok(),
            None => None,
        }
    };
    let upload = async {
        let (staged, vol) = tokio::join!(staged_f, Volume::open(&ctx.client, &vol_name));
        let (staged, vol) = (staged??, vol?);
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
    let (vol, r) = up?;
    drop(tmp);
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
        let req = MountReq { volume: home_volume(), mount_path: mnt.clone(), read_only: true, share: None };
        let mount = match sandbox::attach_mount(ctx, b, &req).await {
            Ok(m) => m,
            Err(e) => {
                err = Some(anyhow::Error::from(e));
                break;
            }
        };
        let run = ptxp_api::exec::run_long(ctx, b, &transfer_script(plan, &format!("{mnt}{stage}"), &id), &on_line, Duration::from_secs(3600)).await;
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
    let _ = vol.remove(&stage, true).await;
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
        let sh = script(&plan, stage.to_str().unwrap(), clone);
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
        let o = Command::new("bash").arg("-c").arg(script(&plan, stage.to_str().unwrap(), None)).envs(ID.iter().copied()).output().unwrap();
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
        let o = Command::new("bash").arg("-c").arg(script(&plan, stage.to_str().unwrap(), Some(remote.to_str().unwrap()))).output().unwrap();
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
            local_only_commits: 0,
            dirty: 0,
            untracked: vec![],
            env_files: vec![],
            env: vec![],
            env_drop: vec![],
            stashes: 0,
            bytes: 0,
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
}
