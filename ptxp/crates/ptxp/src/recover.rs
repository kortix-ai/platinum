//! `ptxp recover`: what the git safety net ([`crate::gitnet`]) kept before a
//! destructive git command, listed and put back.
//!
//! - `ptxp recover` lists the saves on this machine, newest first.
//! - `ptxp recover <n|id>` puts one back where it came from: a removed
//!   worktree is made again (on its branch, else at its commit), saved files
//!   go back where the file is missing or unchanged since (anything newer
//!   stays, and the saved copy goes beside it as `<file>.recovered`),
//!   deleted branches come back (as `<name>-recovered-<time>` when the name
//!   is taken), dropped stashes go back on the stash list, and a commit only
//!   a removed worktree or a moved HEAD held becomes branch
//!   `recovered/<save>`.
//! - `ptxp recover <n|id> --to <dir>` copies the saved files and the patch
//!   out instead, touching no repository.
//! - `ptxp recover --prune` (the box's cleanup pass) removes saves older than
//!   [`gitnet::KEEP_DAYS`] days, with their refs.

use crate::cli::{Global, RecoverArgs};
use crate::gitnet::{self, Git, Manifest};
use crate::output::{json, out, Output};
use anyhow::Context as _;
use ptxp_api::CliError;
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// One save on disk.
#[derive(Clone, Debug)]
pub struct Entry {
    /// `<day>/<repo>/<name>`, relative to the root.
    pub id: String,
    pub dir: PathBuf,
    pub m: Manifest,
}

fn subdirs(p: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(p).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    v.sort();
    v
}

/// Every save under `root`, newest first.
pub fn list(root: &Path) -> Vec<Entry> {
    let mut v = Vec::new();
    for day in subdirs(root) {
        for repo in subdirs(&day) {
            for dir in subdirs(&repo) {
                let Ok(b) = std::fs::read(dir.join("manifest.json")) else { continue };
                let Ok(m) = serde_json::from_slice::<Manifest>(&b) else { continue };
                let id = dir.strip_prefix(root).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
                v.push(Entry { id, dir, m });
            }
        }
    }
    v.sort_by(|a, b| b.m.at_ms.cmp(&a.m.at_ms).then(b.id.cmp(&a.id)));
    v
}

/// A save by its number in the list (1 = newest), `last`, its id, or the
/// end of its id (its folder's name).
pub fn find(root: &Path, key: &str) -> anyhow::Result<Entry> {
    let all = list(root);
    let key = key.trim().trim_end_matches('/');
    if key == "last" {
        return all.into_iter().next().ok_or_else(|| CliError::new("nothing is saved on this machine").into());
    }
    if let Ok(n) = key.parse::<usize>() {
        if n >= 1 && n <= all.len() {
            return Ok(all[n - 1].clone());
        }
    }
    let hits: Vec<&Entry> = all.iter().filter(|e| e.id == key || e.id.ends_with(&format!("/{key}"))).collect();
    match hits.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(CliError::new(format!("no save {key}")).hint("ptxp recover lists them").into()),
        _ => Err(CliError::new(format!("{} saves match {key}", hits.len())).hint("use its number from ptxp recover").into()),
    }
}

/// `5 min ago`.
pub fn ago(ms: u64, now: u64) -> String {
    let s = now.saturating_sub(ms) / 1000;
    match s {
        0..60 => "just now".into(),
        60..3600 => format!("{} min ago", s / 60),
        3600..86400 => format!("{} h ago", s / 3600),
        _ => format!("{} days ago", s / 86400),
    }
}

/// The git `ptxp recover` runs: the real one when the wrapper named it, else PATH's.
fn git_bin() -> PathBuf {
    std::env::var_os(gitnet::REAL_ENV).map(PathBuf::from).filter(|p| p.is_file()).unwrap_or_else(|| PathBuf::from("git"))
}

/// What a restore did.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Restored {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    /// The worktree was gone and was made again.
    pub made_worktree: bool,
    /// Files put back in place.
    pub files: usize,
    /// Files already as saved.
    pub same: usize,
    /// Files whose place holds something newer: the saved copy is beside it.
    pub beside: Vec<String>,
    /// Files deleted again (they were deleted when saved).
    pub removed: usize,
    /// Branches made: (name, sha).
    pub branches: Vec<(String, String)>,
    pub stashes: usize,
    /// What could not be put back, and why.
    pub missing: Vec<String>,
}

impl Restored {
    pub fn line(&self) -> String {
        let mut parts = Vec::new();
        if self.files + self.same > 0 {
            let w = self.worktree.as_deref().unwrap_or("its worktree");
            parts.push(format!("{} file{} back in {w}{}", self.files + self.same, if self.files + self.same == 1 { "" } else { "s" }, if self.made_worktree { " (worktree made again)" } else { "" }));
        }
        if !self.beside.is_empty() {
            parts.push(format!("{} beside a newer file as <file>.recovered ({})", self.beside.len(), self.beside.iter().take(3).cloned().collect::<Vec<_>>().join(", ")));
        }
        if self.removed > 0 {
            parts.push(format!("{} deleted again", self.removed));
        }
        for (b, s) in &self.branches {
            parts.push(format!("branch {b} at {}", &s[..s.len().min(12)]));
        }
        if self.stashes > 0 {
            parts.push(format!("{} stash{} back on the stash list", self.stashes, if self.stashes == 1 { "" } else { "es" }));
        }
        if parts.is_empty() {
            parts.push("nothing to put back".into());
        }
        let mut l = format!("restored: {}", parts.join("; "));
        if !self.missing.is_empty() {
            l.push_str(&format!("; not restored: {}", self.missing.join("; ")));
        }
        l
    }
}

/// A free branch name: `name`, else `name-recovered-<hms>`, `…-2`, ….
fn free_branch(g: &Git, name: &str, stamp: &str) -> String {
    let taken = |n: &str| g.ok(&["show-ref", "--verify", "--quiet", &format!("refs/heads/{n}")]);
    if !taken(name) {
        return name.to_string();
    }
    let base = format!("{name}-recovered-{stamp}");
    let mut n = base.clone();
    let mut i = 1;
    while taken(&n) {
        i += 1;
        n = format!("{base}-{i}");
    }
    n
}

/// The commit a ref of the save names (the ref, else the object itself).
fn saved_commit(g: &Git, r: &gitnet::RefRec) -> Option<String> {
    g.commit(&r.r#ref).or_else(|| g.commit(&r.sha))
}

/// Same bytes (or the same link).
fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::read_link(a), std::fs::read_link(b)) {
        (Ok(x), Ok(y)) => return x == y,
        (Ok(_), Err(_)) | (Err(_), Ok(_)) => return false,
        _ => {}
    }
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(x), Ok(y)) if x.len() == y.len() => std::fs::read(a).ok() == std::fs::read(b).ok(),
        _ => false,
    }
}

fn put(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let Some(p) = dst.parent() {
        std::fs::create_dir_all(p)?;
    }
    if let Ok(t) = std::fs::read_link(src) {
        let _ = std::fs::remove_file(dst);
        return std::os::unix::fs::symlink(t, dst);
    }
    if std::fs::symlink_metadata(dst).is_ok_and(|m| m.file_type().is_symlink()) {
        std::fs::remove_file(dst)?;
    }
    std::fs::copy(src, dst).map(|_| ())
}

/// Put a save back where it came from.
pub fn restore(e: &Entry, git: &Path) -> anyhow::Result<Restored> {
    let m = &e.m;
    let repo = PathBuf::from(&m.repo);
    if !repo.is_dir() {
        return Err(CliError::new(format!("the repository {} is gone", m.repo)).hint(format!("ptxp recover {} --to <dir> copies the saved files out", e.id)).into());
    }
    let g = Git::new(git, &repo).with_git_dir(&repo);
    let stamp: String = e.dir.file_name().map(|n| n.to_string_lossy().chars().take(6).collect()).unwrap_or_default();
    let mut r = Restored::default();
    for (i, rf) in m.refs.iter().enumerate() {
        let Some(sha) = saved_commit(&g, rf) else {
            r.missing.push(format!("{} {} (the commit is gone)", rf.kind, rf.name));
            continue;
        };
        match rf.kind.as_str() {
            "branch" => {
                if g.commit(&format!("refs/heads/{}", rf.name)).as_deref() == Some(sha.as_str()) {
                    continue;
                }
                let name = free_branch(&g, &rf.name, &stamp);
                if g.ok(&["branch", "--", &name, &sha]) {
                    r.branches.push((name, sha));
                } else {
                    r.missing.push(format!("branch {}", rf.name));
                }
            }
            "orphan" => {
                let entry = gitnet::safe_name(&e.dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
                let want = if m.refs.iter().filter(|x| x.kind == "orphan").count() > 1 { format!("recovered/{entry}-{i}") } else { format!("recovered/{entry}") };
                let name = free_branch(&g, &want, &stamp);
                if g.ok(&["branch", "--", &name, &sha]) {
                    r.branches.push((name, sha));
                }
            }
            "stash" => {
                let msg = if rf.name.is_empty() { format!("ptxp recover {}", e.id) } else { format!("{} (ptxp recover)", rf.name) };
                let listed = g.text(&["log", "-g", "--format=%H", "refs/stash"]).is_some_and(|t| t.lines().any(|l| l == sha));
                if listed {
                    continue;
                }
                if g.ok(&["stash", "store", "-m", &msg, &sha]) {
                    r.stashes += 1;
                } else {
                    r.missing.push(format!("stash {}", rf.name));
                }
            }
            _ => {}
        }
    }
    if let Some(wt) = m.worktree.as_deref().filter(|_| !m.files.is_empty()) {
        let wt = PathBuf::from(wt);
        r.worktree = Some(wt.to_string_lossy().into_owned());
        if !wt.exists() {
            let head = m.refs.iter().find(|x| x.kind == "head" || x.kind == "orphan").and_then(|x| saved_commit(&g, x)).or_else(|| m.head.as_deref().and_then(|h| g.commit(h)));
            let list = g.text(&["worktree", "list", "--porcelain"]).unwrap_or_default();
            let wt_s = wt.to_string_lossy().into_owned();
            let branch_free = m.branch.as_deref().filter(|b| g.commit(&format!("refs/heads/{b}")).is_some() && !list.lines().any(|l| l == format!("branch refs/heads/{b}")));
            let mut a: Vec<String> = vec!["worktree".into(), "add".into(), "-f".into(), wt_s.clone()];
            // Its branch when free; gone (it pointed at pushed commits, so it was not
            // kept): made again at the saved commit; checked out elsewhere: detached.
            let branch_gone = m.branch.as_deref().filter(|b| g.commit(&format!("refs/heads/{b}")).is_none());
            match (branch_free, branch_gone, head) {
                (Some(b), _, _) => a.push(b.to_string()),
                (None, Some(b), Some(h)) => {
                    a.insert(3, "-b".into());
                    a.insert(4, b.to_string());
                    a.push(h);
                }
                (None, _, Some(h)) => a.extend(["--detach".to_string(), h]),
                (None, _, None) => anyhow::bail!(CliError::new(format!("{wt_s} is gone and its commit too")).hint(format!("ptxp recover {} --to <dir> copies the saved files out", e.id))),
            }
            let o = g.cmd(&a).stderr(std::process::Stdio::piped()).output()?;
            if !o.status.success() {
                anyhow::bail!(CliError::new(format!("could not make the worktree {wt_s} again: {}", String::from_utf8_lossy(&o.stderr).trim())).hint(format!("ptxp recover {} --to <dir> copies the saved files out", e.id)));
            }
            r.made_worktree = true;
        }
        let wg = Git::new(git, &wt);
        let mut dirty: BTreeMap<String, String> = BTreeMap::new();
        if let Some(o) = wg.out(&["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"]) {
            for rec in o.split(|b| *b == 0).filter(|x| x.len() > 3) {
                let s = String::from_utf8_lossy(rec);
                dirty.insert(s[3..].trim_end_matches('/').to_string(), s[..2].to_string());
            }
        }
        // A path under an untracked or ignored folder git lists whole.
        let changed_since = |p: &str| dirty.contains_key(p) || dirty.keys().any(|d| p.starts_with(&format!("{d}/")));
        let files = e.dir.join("files");
        for f in &m.files {
            let dst = wt.join(&f.path);
            if f.kind == "deleted" {
                if dst.exists() && !changed_since(&f.path) && std::fs::remove_file(&dst).is_ok() {
                    r.removed += 1;
                }
                continue;
            }
            let src = files.join(&f.path);
            if std::fs::symlink_metadata(&src).is_err() {
                r.missing.push(format!("{} (no saved copy)", f.path));
                continue;
            }
            if std::fs::symlink_metadata(&dst).is_err() || !changed_since(&f.path) {
                if same_file(&src, &dst) {
                    r.same += 1;
                } else if put(&src, &dst).is_ok() {
                    r.files += 1;
                } else {
                    r.missing.push(format!("{} (could not write)", f.path));
                }
            } else if same_file(&src, &dst) {
                r.same += 1;
            } else {
                let mut side = PathBuf::from(format!("{}.recovered", dst.display()));
                let mut i = 1;
                while side.exists() && !same_file(&src, &side) {
                    i += 1;
                    side = PathBuf::from(format!("{}.recovered-{i}", dst.display()));
                }
                if put(&src, &side).is_ok() {
                    r.beside.push(side.strip_prefix(&wt).unwrap_or(&side).to_string_lossy().into_owned());
                }
            }
        }
    }
    let mut m2 = m.clone();
    m2.restored_at = Some(ptxp_metrics::time::iso(ptxp_metrics::time::now_ms()));
    let _ = std::fs::write(e.dir.join("manifest.json"), serde_json::to_vec_pretty(&m2)?);
    Ok(r)
}

/// Copy a save's files (and its patch) into `to`; no repository is touched.
pub fn export(e: &Entry, to: &Path) -> anyhow::Result<usize> {
    std::fs::create_dir_all(to).with_context(|| format!("making {}", to.display()))?;
    let mut n = 0;
    let files = e.dir.join("files");
    for f in e.m.files.iter().filter(|f| f.kind != "deleted") {
        let src = files.join(&f.path);
        if std::fs::symlink_metadata(&src).is_ok() && put(&src, &to.join(&f.path)).is_ok() {
            n += 1;
        }
    }
    if e.m.patch {
        let _ = std::fs::copy(e.dir.join("changes.patch"), to.join("changes.patch"));
    }
    Ok(n)
}

/// What a prune removed.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Pruned {
    pub saves: usize,
    pub refs: usize,
}

/// Remove saves from days more than `keep_days` before `now_ms`, and their
/// refs (in repositories that still exist).
pub fn prune(root: &Path, keep_days: u64, now_ms: u64, git: &Path) -> Pruned {
    let mut p = Pruned::default();
    for day in subdirs(root) {
        let Some(name) = day.file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
        let Some(ms) = ptxp_metrics::time::parse_iso(&format!("{name}T00:00:00Z")) else { continue };
        // A day's saves go when the day's end is older than the window.
        if now_ms.saturating_sub(ms + 86_400_000) < keep_days * 86_400_000 {
            continue;
        }
        for repo in subdirs(&day) {
            for dir in subdirs(&repo) {
                if let Some(m) = std::fs::read(dir.join("manifest.json")).ok().and_then(|b| serde_json::from_slice::<Manifest>(&b).ok()) {
                    let r = PathBuf::from(&m.repo);
                    if r.is_dir() {
                        let g = Git::new(git, &r).with_git_dir(&r);
                        for rf in &m.refs {
                            if g.ok(&["update-ref", "-d", &rf.r#ref]) {
                                p.refs += 1;
                            }
                        }
                    }
                }
                if std::fs::remove_dir_all(&dir).is_ok() {
                    p.saves += 1;
                }
            }
            let _ = std::fs::remove_dir(&repo);
        }
        let _ = std::fs::remove_dir(&day);
    }
    p
}

fn short_path(p: &str) -> String {
    p.strip_prefix("/work/").map(str::to_string).unwrap_or_else(|| p.to_string())
}

/// `ptxp recover [<n|id>] [--to <dir>]`, `--prune`.
pub fn run(g: &Global, a: &RecoverArgs) -> anyhow::Result<i32> {
    let root = gitnet::root();
    let git = git_bin();
    if a.prune {
        let p = prune(&root, a.days, ptxp_metrics::time::now_ms(), &git);
        if g.output == Output::Json {
            json(&p)?;
        } else if p.saves > 0 {
            out(&format!("removed {} save{} older than {} days\n", p.saves, if p.saves == 1 { "" } else { "s" }, a.days))?;
        }
        return Ok(0);
    }
    let Some(key) = a.which.as_deref() else {
        let all = list(&root);
        if g.output == Output::Json {
            let v: Vec<_> = all
                .iter()
                .enumerate()
                .map(|(i, e)| json!({ "n": i + 1, "id": e.id, "dir": e.dir, "at": e.m.at, "repo": e.m.repo, "worktree": e.m.worktree, "branch": e.m.branch, "what": e.m.what, "command": e.m.command, "saved": e.m.summary(), "files": e.m.files, "skipped": e.m.skipped, "refs": e.m.refs, "restored_at": e.m.restored_at }))
                .collect();
            json(&json!({ "root": root, "saves": v }))?;
            return Ok(0);
        }
        if all.is_empty() {
            ptxp_ui::note(&format!("nothing saved on this machine ({}): a git command that would destroy uncommitted or unpushed work keeps a copy there first", root.display()));
            return Ok(0);
        }
        let now = ptxp_metrics::time::now_ms();
        let mut t = ptxp_ui::Table::new(["#", "when", "repo", "what", "saved"]);
        for (i, e) in all.iter().enumerate() {
            let repo = gitnet::repo_name(Path::new(&e.m.repo));
            let what = e.m.what.replace("removing worktree /work/", "removing worktree ");
            let saved = format!("{}{}", e.m.summary(), if e.m.restored_at.is_some() { " (restored)" } else { "" });
            t.row([(i + 1).to_string(), ago(e.m.at_ms, now), repo, what, saved]);
        }
        let mut s = t.render(&crate::commands::out_caps());
        if !s.ends_with('\n') {
            s.push('\n');
        }
        out(&s)?;
        ptxp_ui::note(&format!("ptxp recover <#> puts one back · ptxp recover <#> --to <dir> copies its files out · kept {} days in {}", gitnet::KEEP_DAYS, root.display()));
        return Ok(0);
    };
    let e = find(&root, key)?;
    if let Some(to) = &a.to {
        let n = export(&e, to)?;
        if g.output == Output::Json {
            json(&json!({ "id": e.id, "to": to, "files": n, "patch": e.m.patch }))?;
        } else {
            out(&format!("copied {n} file{} of {} to {}{}\n", if n == 1 { "" } else { "s" }, e.id, to.display(), if e.m.patch { " (and changes.patch)" } else { "" }))?;
        }
        return Ok(0);
    }
    let r = restore(&e, &git)?;
    if g.output == Output::Json {
        json(&json!({ "id": e.id, "restored": r }))?;
    } else {
        let mut l = r.line();
        if let Some(w) = &r.worktree {
            l = l.replace(w.as_str(), &short_path(w));
        }
        out(&format!("{l}\n"))?;
    }
    Ok(if r.missing.is_empty() { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ages_read_like_people_say_them() {
        let now = 10_000_000_000;
        assert_eq!(ago(now - 5_000, now), "just now");
        assert_eq!(ago(now - 5 * 60_000, now), "5 min ago");
        assert_eq!(ago(now - 3 * 3_600_000, now), "3 h ago");
        assert_eq!(ago(now - 2 * 86_400_000, now), "2 days ago");
    }

    #[test]
    fn prune_keeps_the_window_and_takes_older_days() {
        let root = tempfile::tempdir().unwrap();
        for day in ["2026-09-01", "2026-10-20"] {
            let d = root.path().join(day).join("repo").join("120000-x");
            std::fs::create_dir_all(&d).unwrap();
            let m = Manifest { repo: "/nonexistent".into(), ..Manifest::default() };
            std::fs::write(d.join("manifest.json"), serde_json::to_vec(&m).unwrap()).unwrap();
        }
        let now = ptxp_metrics::time::parse_iso("2026-10-28T12:00:00Z").unwrap();
        let p = prune(root.path(), 30, now, Path::new("git"));
        assert_eq!(p.saves, 1);
        assert!(!root.path().join("2026-09-01").exists() && root.path().join("2026-10-20/repo/120000-x").exists());
        // The last day of the window stays (2026-09-28 ends 30 days before the 28th's noon).
        assert_eq!(list(root.path()).len(), 1);
    }
}
