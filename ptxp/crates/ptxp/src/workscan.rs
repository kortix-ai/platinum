//! What the box's background work over `/work` shares: one lock, the
//! checkouts found without walking `/work`, and deletions paced on the disk's
//! pressure (docs/internal/storage-classes.md "One scan at a time").
//!
//! Why: on 2026-12-03 main2's `/work` held ~4.7M files. Placement's scan,
//! the cleanup, other sessions' `find`/`du` and a tmp cleaner walked it at
//! once and starved each other in D state (io PSI full 60-67%, load 70-86).
//! - **One lock** ([`LOCK`]): placement's scan and the cleanup never run
//!   together; `ptxp work clean` and `ptxp work placement --plan` wait for it.
//!   Only box start (mounts back, seconds) and the git wrapper's placement of
//!   one new checkout skip it.
//! - **No walk of /work** ([`checkouts`]): repositories are found by reading
//!   the folders *outside* every checkout (a checkout is never descended
//!   into), and each repository's worktrees by reading git's own registry
//!   (`<common>/worktrees/*/gitdir`). No git process, no source tree read.
//! - **Paced deletions** ([`PACE_SH`]): everything the scripts delete goes in
//!   batches, each after the disk's io "full" pressure is under the guard's
//!   ceiling (host-agent pt-guard.sh `PSI_CEIL`) with a margin, or after a
//!   bounded wait, so a pass is never starved either. `ionice` cannot do
//!   this: the guests' virtio disks use the `none` scheduler, which ignores it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Placement and the cleanup hold this while they run (box-local tmpfs).
pub const LOCK: &str = "/run/pt/work.lock";
/// The checkout list the scripts read (written before each run).
pub const LIST: &str = "/run/pt/checkouts.tsv";

/// The shell helpers both scripts start with: `pace` and `del_paced`.
pub const PACE_SH: &str = include_str!("pace.sh");
/// Which folders of a checkout are rebuildable (`rebuildable`, `ignored_untracked`).
pub const REBUILDABLE_SH: &str = include_str!("rebuildable.sh");

/// The lock, held until dropped.
#[derive(Debug)]
pub struct Held(#[allow(dead_code)] std::fs::File);

fn open_lock(path: &Path) -> std::io::Result<std::fs::File> {
    let open = || std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(path);
    match open() {
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && path.parent() == Some(Path::new(ptxp_link::agent_context::DIR)) && ptxp_link::agent_context::ensure_dir() => open(),
        r => r,
    }
}

/// The lock now, or None while another holds it.
pub fn try_lock(path: &Path) -> std::io::Result<Option<Held>> {
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let f = open_lock(path)?;
    match f.try_lock() {
        Ok(()) => Ok(Some(Held(f))),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

/// The lock, waiting up to `wait` for whoever holds it (None: still held).
pub fn lock_within(path: &Path, wait: Duration) -> std::io::Result<Option<Held>> {
    let t0 = Instant::now();
    loop {
        if let Some(h) = try_lock(path)? {
            return Ok(Some(h));
        }
        if t0.elapsed() >= wait {
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// One checkout: a repository's main worktree or one of its linked worktrees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checkout {
    /// The main worktree (never removed by the cleanup) or a linked one.
    pub main: bool,
    /// The repository's common git directory.
    pub common: PathBuf,
    pub path: PathBuf,
    /// `git worktree lock`ed.
    pub locked: bool,
    /// Its index (the scripts key their caches on it).
    pub index: PathBuf,
}

/// Folders a walk for repositories never enters: build output, caches,
/// ptxp's own, and backups ptxp made of /work.
fn skip_dir(name: &str) -> bool {
    matches!(name, "node_modules" | "target" | ".next" | ".turbo" | ".venv" | ".cache" | ".recovered" | ".pt" | "lost+found" | ".git") || name.starts_with(".ptxp-old")
}

/// How deep below `/work` a repository is looked for.
pub const MAX_DEPTH: usize = 6;

/// Every checkout of every repository with a checkout under `work`: the
/// folders outside checkouts are read (to [`MAX_DEPTH`], never across a
/// mount, never a link), and each repository's worktrees come from git's
/// registry wherever they are. Worktrees made inside a checkout
/// (`.claude/worktrees/…`) are found through their repository.
pub fn checkouts(work: &Path) -> Vec<Checkout> {
    use std::os::unix::fs::MetadataExt;
    let Ok(top) = std::fs::symlink_metadata(work) else { return Vec::new() };
    let dev = top.dev();
    let mut commons: BTreeMap<PathBuf, ()> = BTreeMap::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(work.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let git = dir.join(".git");
        if let Some(c) = common_of(&git) {
            commons.insert(c, ());
            continue; // never into a checkout
        }
        if depth >= MAX_DEPTH {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if !ft.is_dir() {
                continue;
            }
            let name = e.file_name();
            let Some(n) = name.to_str() else { continue };
            if skip_dir(n) {
                continue;
            }
            let p = e.path();
            // Another filesystem (a placed folder, a mount): not /work's.
            if std::fs::symlink_metadata(&p).map(|m| m.dev() != dev).unwrap_or(true) {
                continue;
            }
            stack.push((p, depth + 1));
        }
    }
    let mut out = Vec::new();
    for c in commons.keys() {
        out.extend(of_repo(c));
    }
    out
}

/// The checkouts of the repository `path` is a checkout of (none when it is not one).
pub fn checkouts_of(path: &Path) -> Vec<Checkout> {
    common_of(&path.join(".git")).map(|c| of_repo(&c)).unwrap_or_default()
}

/// The common git directory a `.git` (folder or file) belongs to.
fn common_of(git: &Path) -> Option<PathBuf> {
    let m = std::fs::symlink_metadata(git).ok()?;
    if m.is_dir() {
        return git.join("HEAD").exists().then(|| git.to_path_buf());
    }
    if !m.is_file() {
        return None;
    }
    // `gitdir: <path>` (a linked worktree's, or a submodule's).
    let gd = gitdir_file(git)?;
    let c = std::fs::read_to_string(gd.join("commondir")).ok()?;
    let c = c.trim();
    let c = if Path::new(c).is_absolute() { PathBuf::from(c) } else { gd.join(c) };
    std::fs::canonicalize(&c).ok()
}

fn gitdir_file(git: &Path) -> Option<PathBuf> {
    let s = std::fs::read_to_string(git).ok()?;
    let p = s.lines().next()?.strip_prefix("gitdir:")?.trim();
    let p = if Path::new(p).is_absolute() { PathBuf::from(p) } else { git.parent()?.join(p) };
    std::fs::canonicalize(p).ok()
}

/// A repository's checkouts, from its common directory: the main worktree
/// (none for a bare repository) and every registered linked worktree whose
/// folder is there.
pub fn of_repo(common: &Path) -> Vec<Checkout> {
    let mut out = Vec::new();
    let bare = std::fs::read_to_string(common.join("config")).is_ok_and(|c| c.lines().any(|l| l.trim().replace(' ', "") == "bare=true"));
    if !bare && common.file_name().is_some_and(|n| n == ".git") {
        if let Some(main) = common.parent() {
            out.push(Checkout { main: true, common: common.to_path_buf(), path: main.to_path_buf(), locked: false, index: common.join("index") });
        }
    }
    let Ok(rd) = std::fs::read_dir(common.join("worktrees")) else { return out };
    let mut linked: Vec<Checkout> = rd
        .flatten()
        .filter_map(|e| {
            let admin = e.path();
            let gitfile = std::fs::read_to_string(admin.join("gitdir")).ok()?;
            let gitfile = PathBuf::from(gitfile.trim());
            let path = gitfile.parent()?.to_path_buf();
            // Its folder is gone (`git worktree prune` clears it): no checkout.
            if !gitfile.is_file() {
                return None;
            }
            Some(Checkout { main: false, common: common.to_path_buf(), path, locked: admin.join("locked").exists(), index: admin.join("index") })
        })
        .collect();
    linked.sort_by(|a, b| a.path.cmp(&b.path));
    out.extend(linked);
    out
}

/// The list as the scripts read it: `main|wt<TAB>common<TAB>path<TAB>locked<TAB>index`.
/// Paths with a tab or newline are left out (the scripts' format cannot hold them).
pub fn render(list: &[Checkout]) -> String {
    let mut s = String::new();
    for c in list {
        let (common, path, index) = (c.common.to_string_lossy(), c.path.to_string_lossy(), c.index.to_string_lossy());
        if [&common, &path, &index].iter().any(|p| p.contains(['\t', '\n'])) {
            continue;
        }
        s.push_str(&format!("{}\t{common}\t{path}\t{}\t{index}\n", if c.main { "main" } else { "wt" }, u8::from(c.locked)));
    }
    s
}

/// Find the checkouts under `work` and write the list to `out` (atomically).
pub fn write_list(work: &Path, out: &Path) -> std::io::Result<usize> {
    let list = checkouts(work);
    let text = render(&list);
    let write = || ptxp_api::config::write_atomic(out, text.as_bytes(), 0o644);
    match write() {
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && ptxp_link::agent_context::ensure_dir() => write()?,
        r => r?,
    }
    Ok(list.len())
}

/// Percent used of the filesystem at `path` (space or inodes, the fuller).
pub fn used_pct(path: &Path) -> Option<u32> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs fills the zeroed struct; the path is a valid C string.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    let (blocks, bfree, bavail, files, ffree) = (st.f_blocks as u64, st.f_bfree as u64, st.f_bavail as u64, st.f_files as u64, st.f_ffree as u64);
    let pct = |used: u64, avail: u64| (used + avail > 0).then(|| (used * 100).div_ceil(used + avail) as u32);
    let space = pct(blocks.saturating_sub(bfree), bavail)?;
    // A shared or network mount may report no inodes at all.
    Some(pct(files.saturating_sub(ffree), ffree).map_or(space, |i| space.max(i)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let o = Command::new("git")
            .args(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    #[test]
    fn checkouts_are_found_through_git_without_entering_any() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        let work = root.join("work");
        let repo = work.join("Projects/acme/app");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        std::fs::write(repo.join("a"), "a").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "x"]);
        // Linked worktrees: a sibling, one inside the checkout (an agent's), one outside /work, a locked one.
        git(&repo, &["worktree", "add", "-q", "-b", "s", work.join("Projects/acme/app-s").to_str().unwrap()]);
        git(&repo, &["worktree", "add", "-q", "-b", "in", repo.join(".claude/worktrees/in").to_str().unwrap()]);
        git(&repo, &["worktree", "add", "-q", "-b", "out", root.join("elsewhere/out").to_str().unwrap()]);
        git(&repo, &["worktree", "add", "-q", "-b", "l", work.join("l").to_str().unwrap()]);
        git(&repo, &["worktree", "lock", work.join("l").to_str().unwrap()]);
        // One whose folder is gone: not a checkout.
        git(&repo, &["worktree", "add", "-q", "-b", "gone", work.join("gone").to_str().unwrap()]);
        std::fs::remove_dir_all(work.join("gone")).unwrap();
        // A second repository, a bare one with a worktree, and what is never entered.
        let two = work.join("two");
        std::fs::create_dir_all(&two).unwrap();
        git(&two, &["init", "-q"]);
        let bare = root.join("bare.git");
        git(&root, &["init", "-q", "--bare", bare.to_str().unwrap()]);
        git(&repo, &["push", "-q", bare.to_str().unwrap(), "main"]);
        git(&root, &["--git-dir", bare.to_str().unwrap(), "worktree", "add", "-q", work.join("from-bare").to_str().unwrap(), "main"]);
        std::fs::create_dir_all(work.join("x/node_modules/dep/.git")).unwrap();
        std::fs::write(work.join("x/node_modules/dep/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::create_dir_all(repo.join("vendor/inner/.git")).unwrap();
        std::fs::write(repo.join("vendor/inner/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
        let deep = work.join("1/2/3/4/5/6/7");
        std::fs::create_dir_all(&deep).unwrap();
        git(&deep, &["init", "-q"]);

        let got = checkouts(&work);
        let names: Vec<(bool, String, bool)> = got.iter().map(|c| (c.main, c.path.strip_prefix(&root).unwrap().to_string_lossy().into_owned(), c.locked)).collect();
        assert!(names.contains(&(true, "work/Projects/acme/app".into(), false)), "{names:?}");
        for p in ["work/Projects/acme/app-s", "work/Projects/acme/app/.claude/worktrees/in", "elsewhere/out", "work/from-bare"] {
            assert!(names.contains(&(false, p.into(), false)), "{p} in {names:?}");
        }
        assert!(names.contains(&(false, "work/l".into(), true)), "locked: {names:?}");
        assert!(names.contains(&(true, "work/two".into(), false)));
        assert!(!names.iter().any(|n| n.1.contains("gone")), "a removed folder is no checkout");
        assert!(!names.iter().any(|n| n.1.contains("node_modules") || n.1.contains("vendor/inner")), "never inside build output or a checkout");
        assert!(!names.iter().any(|n| n.1.ends_with("/7")), "deeper than {MAX_DEPTH}: not looked for");
        assert!(!names.iter().any(|n| n.0 && n.1.contains("bare")), "a bare repository has no main worktree");
        assert_eq!(got.iter().filter(|c| c.main && c.path == repo).count(), 1, "each once");
        let wt = got.iter().find(|c| c.path.ends_with("app-s")).unwrap();
        assert!(wt.index.starts_with(repo.join(".git/worktrees")) && wt.common == repo.join(".git"));

        let text = render(&got);
        assert!(text.lines().all(|l| l.split('\t').count() == 5), "{text}");
        assert!(text.contains(&format!("main\t{}\t{}\t0\t{}\n", repo.join(".git").display(), repo.display(), repo.join(".git/index").display())));
    }

    #[test]
    fn one_holds_the_lock_and_a_waiter_gets_it_when_it_is_let_go() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("work.lock");
        let held = try_lock(&p).unwrap().expect("free");
        assert!(try_lock(&p).unwrap().is_none());
        assert!(lock_within(&p, Duration::from_millis(600)).unwrap().is_none(), "still held");
        let p2 = p.clone();
        let t = std::thread::spawn(move || lock_within(&p2, Duration::from_secs(10)).unwrap().is_some());
        std::thread::sleep(Duration::from_millis(300));
        drop(held);
        assert!(t.join().unwrap(), "the waiter gets it");
    }

    /// `del_paced` against a fake pressure file: it waits while the disk is
    /// stalled (at most PACE_MAX), deletes everything, never into another
    /// filesystem's folder, and the pace reads the guard's ceiling.
    #[test]
    #[cfg(target_os = "linux")]
    fn deletions_wait_on_io_pressure_and_never_starve() {
        let d = tempfile::tempdir().unwrap();
        let t = d.path().join("tree");
        for i in 0..1200 {
            let sub = t.join(format!("d{}", i % 7));
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(sub.join(format!("f{i}")), "x").unwrap();
        }
        let psi = d.path().join("io");
        let conf = d.path().join("guard.conf");
        let run = |full: &str, conf_line: &str, max: &str| {
            std::fs::write(&psi, format!("some avg10=90.00 avg60=1 avg300=1 total=1\nfull avg10={full} avg60=1 avg300=1 total=1\n")).unwrap();
            std::fs::write(&conf, conf_line).unwrap();
            let t0 = Instant::now();
            let o = Command::new("bash")
                .arg("-c")
                .arg(format!("{PACE_SH}\necho at=$PACE_AT; del_paced \"$1\" && echo gone"))
                .arg("-")
                .arg(&t)
                .env("PT_PSI_IO", &psi)
                .env("PT_GUARD_CONF", &conf)
                .env("PACE_MAX", max)
                .output()
                .unwrap();
            (String::from_utf8_lossy(&o.stdout).into_owned(), t0.elapsed())
        };
        // Calm: at once. The ceiling from the guard's config, with a margin.
        let (o, took) = run("12.00", "PT_GUARD_PSI_CEIL=60\n", "30");
        assert!(o.contains("at=42") && o.contains("gone") && !t.exists(), "{o}");
        assert!(took < Duration::from_secs(5), "{took:?}");
        // Stalled: each batch waits PACE_MAX, then goes on anyway (3 batches of 500).
        for i in 0..1200 {
            let sub = t.join(format!("d{}", i % 7));
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(sub.join(format!("f{i}")), "x").unwrap();
        }
        let (o, took) = run("71.00", "", "1");
        assert!(o.contains("at=35") && o.contains("gone") && !t.exists(), "default ceiling 50: {o}");
        assert!(took >= Duration::from_secs(3), "waited per batch: {took:?}");
    }
}
