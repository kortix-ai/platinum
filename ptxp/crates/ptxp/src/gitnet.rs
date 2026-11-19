//! The git safety net on a box: work that is in no commit is never destroyed
//! without a copy, whatever command or agent destroys it.
//!
//! Why: on 2026-10-28 a user asked their coding agent on a box to "clean up
//! trash worktrees & whatnot". It ran `git worktree remove --force` on 41
//! worktrees and `git branch -D` on 769 branches; five worktrees held
//! uncommitted changes (19 paths), which survived only in an old copy a
//! migration happened to keep. The box's own cleanup (cleanup.sh) never
//! removes work, but nothing stood between work and a destructive command.
//!
//! Box setup writes `/usr/local/bin/git` ([`wrapper`]), which every shell,
//! agent and tool on the box finds before `/usr/bin/git` (`/usr/local/bin`
//! leads every standard PATH, sudo's `secure_path` and the default a shell
//! uses when PATH is unset). For nearly every command it is one `sh` loop over
//! the arguments and an `exec` of the real git. Before a command that can
//! destroy what no commit holds it runs `ptxp git-guard <args>` ([`guard`]),
//! which keeps a copy and returns, and then git runs exactly as asked: the
//! guard never blocks, changes or fails a command, and prints one line only
//! when it kept something.
//!
//! | Command | Kept |
//! |---|---|
//! | `worktree remove [--force]` | the worktree's changed, untracked and own ignored files (`.env`), its HEAD as a ref |
//! | `worktree prune` | the HEAD of a pruned worktree that no branch holds, as a ref |
//! | `branch -D` / `-d -f`, `branch -f/-M/-C`, `checkout -B`, `switch -C` | each branch tip with commits on no remote, as a ref |
//! | `reset --hard` | changed files, untracked files the target overwrites, commits only HEAD held |
//! | `checkout [<tree>] -- <paths>`, `checkout -f`, `restore`, `switch -f`, `rm -f` | the changed files they overwrite |
//! | `clean -f[d][x\|X]` | every file it removes (rebuildable output excepted) |
//! | `stash drop` / `stash clear` | the stashes, as refs |
//!
//! Files go to `/work/.recovered/<day>/<repo>/<time>-<what>/` (`files/`,
//! `changes.patch`, `manifest.json`); commits to
//! `refs/ptxp-recovered/<day>/<entry>/…` in the repository, so `git gc`
//! never takes them. `ptxp recover` ([`crate::recover`]) lists and restores
//! them; the box's cleanup pass removes what is older than [`KEEP_DAYS`].
//! Rebuildable output (`node_modules`, `target`, …, the list cleanup.sh
//! uses) is never copied, nor files over [`MAX_FILE`] or past [`MAX_TOTAL`]
//! per save: those are listed as skipped.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// The git the wrapper runs (Ubuntu's package).
pub const REAL_GIT: &str = "/usr/bin/git";
/// Where box setup puts the wrapper: before `/usr/bin` on every standard PATH.
pub const WRAPPER_PATH: &str = "/usr/local/bin/git";
/// Saved files, on the box's own disk (`PTXP_RECOVER_DIR` overrides).
pub const DEFAULT_ROOT: &str = "/work/.recovered";
/// Saved commits, in each repository.
pub const REF_PREFIX: &str = "refs/ptxp-recovered";
/// A save older than this is removed by the box's cleanup pass.
pub const KEEP_DAYS: u64 = 30;
/// One file larger than this is listed, not copied.
pub const MAX_FILE: u64 = 64 << 20;
/// A save copies at most this much.
pub const MAX_TOTAL: u64 = 1 << 30;
/// … and at most this many files.
pub const MAX_FILES: usize = 20_000;
/// `PTXP_GIT_GUARD=0` turns the net off for one command (the box's own
/// cleanup, which removes only what it checked is clean and pushed).
pub const OFF_ENV: &str = "PTXP_GIT_GUARD";
/// The wrapper names the real git here for the guard.
pub const REAL_ENV: &str = "PTXP_REAL_GIT";

/// Where saves go.
pub fn root() -> PathBuf {
    std::env::var_os("PTXP_RECOVER_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(DEFAULT_ROOT))
}

/// `/usr/local/bin/git`: `real` is the git it runs, `ptxp` the binary whose
/// `git-guard` keeps the copy. The loop finds git's subcommand past its global
/// options; only a command that may destroy something (or an alias, which
/// the guard resolves) reaches ptxp.
pub fn wrapper(real: &str, ptxp: &str) -> String {
    format!(
        r#"#!/bin/sh
# ptxp: git with a safety net. Before a command that can destroy work no commit
# holds (worktree remove, reset --hard, clean -f, branch -D, checkout/restore
# of changed files, stash drop/clear), `ptxp git-guard` keeps a copy (`ptxp
# recover` lists and restores it); then git runs exactly as asked.
# PTXP_GIT_GUARD=0 skips the copy. After a clone or a worktree add, `ptxp
# git-placed` puts the new checkout's rebuildable folders on the scratch disk.
# Box setup writes this file.
g={real}
[ -x "$g" ] || g=/usr/bin/git
case ${{PTXP_GIT_GUARD:-1}} in 0|off|no|false) exec "$g" "$@" ;; esac
s= n= w= p=
for a do
  if [ -z "$s" ]; then
    if [ -n "$n" ]; then n=; continue; fi
    case $a in
      -C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env) n=1 ;;
      -*) ;;
      checkout|restore|clean) w=1; break ;;
      clone) p=1; break ;;
      worktree|branch|reset|stash|switch|rm) s=$a ;;
      add|am|annotate|apply|archive|backfill|bisect|blame|bundle|cat-file|check-attr|check-ignore|check-mailmap|check-ref-format|cherry|cherry-pick|column|commit|commit-graph|commit-tree|config|count-objects|credential|credential-cache|credential-store|describe|diff|diff-files|diff-index|diff-tree|difftool|fast-export|fast-import|fetch|fetch-pack|for-each-ref|for-each-repo|format-patch|fsck|gc|get-tar-commit-id|grep|hash-object|help|index-pack|init|interpret-trailers|lfs|log|ls-files|ls-remote|ls-tree|maintenance|merge|merge-base|merge-file|merge-tree|mergetool|mktag|mktree|multi-pack-index|mv|name-rev|notes|pack-objects|pack-refs|patch-id|prune|prune-packed|pull|push|range-diff|read-tree|rebase|receive-pack|reflog|remote|repack|replace|replay|rerere|rev-list|rev-parse|revert|send-pack|shortlog|show|show-branch|show-index|show-ref|sparse-checkout|status|stripspace|submodule|symbolic-ref|tag|unpack-objects|update-index|update-ref|update-server-info|upload-pack|var|verify-commit|verify-pack|verify-tag|version|whatchanged|write-tree) exec "$g" "$@" ;;
      *) w=1; break ;;
    esac
  else
    case $s in
      worktree) case $a in remove|prune) w=1 ;; add) p=1 ;; esac; break ;;
      stash) case $a in drop|clear) w=1; break ;; -*) ;; *) break ;; esac ;;
      reset) case $a in --hard) w=1; break ;; esac ;;
      branch) case $a in --delete|--force|--move|--copy) w=1; break ;; --*) ;; -*[DdfMC]*) w=1; break ;; esac ;;
      switch) case $a in --force|--discard-changes|--force-create) w=1; break ;; --*) ;; -*[fC]*) w=1; break ;; esac ;;
      rm) case $a in --force) w=1; break ;; --*) ;; -*f*) w=1; break ;; esac ;;
    esac
  fi
done
if [ -n "$w" ] && [ -x {ptxp} ]; then {REAL_ENV}=$g {ptxp} git-guard "$@" </dev/null; fi
if [ -n "$p" ] && [ -x {ptxp} ]; then
  "$g" "$@"; rc=$?
  [ "$rc" = 0 ] && {ptxp} git-placed "$@" </dev/null >/dev/null 2>&1
  exit "$rc"
fi
exec "$g" "$@"
"#
    )
}

// ── one git command, as the guard reads it ──────────────────────────────────

/// A git invocation: where it runs, the global options that change which
/// repository it means, its subcommand (aliases resolved) and arguments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inv {
    pub cwd: PathBuf,
    /// `-c k=v`, `--git-dir=…`, `--work-tree=…`, `--namespace=…`, `--config-env=…`.
    pub pre: Vec<String>,
    pub sub: String,
    pub args: Vec<String>,
}

/// Global options before the subcommand; `-C` moves `cwd`.
pub fn parse(argv: &[String], cwd: &Path) -> Option<Inv> {
    let mut cwd = cwd.to_path_buf();
    let mut pre = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let a = argv[i].as_str();
        let next = || argv.get(i + 1).cloned();
        match a {
            "-C" => {
                let d = next()?;
                if !d.is_empty() {
                    cwd = cwd.join(d);
                }
                i += 2;
            }
            "-c" => {
                pre.push("-c".into());
                pre.push(next()?);
                i += 2;
            }
            "--git-dir" | "--work-tree" | "--namespace" | "--config-env" => {
                pre.push(format!("{a}={}", next()?));
                i += 2;
            }
            "--super-prefix" => i += 2,
            _ if a.starts_with("--git-dir=") || a.starts_with("--work-tree=") || a.starts_with("--namespace=") || a.starts_with("--config-env=") => {
                pre.push(a.to_string());
                i += 1;
            }
            _ if a.starts_with('-') => i += 1,
            _ => return Some(Inv { cwd, pre, sub: a.to_string(), args: argv[i + 1..].to_vec() }),
        }
    }
    None
}

/// The subcommands the guard acts on.
const GUARDED: [&str; 8] = ["worktree", "branch", "reset", "checkout", "restore", "clean", "stash", "switch"];

/// Words of an alias, split as git splits them (quotes, backslashes).
pub fn split_words(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut has = false;
    let mut q: Option<char> = None;
    let mut it = s.chars();
    while let Some(c) = it.next() {
        match (q, c) {
            (Some(qc), c) if c == qc => q = None,
            (Some('"'), '\\') | (None, '\\') => {
                if let Some(n) = it.next() {
                    cur.push(n);
                }
                has = true;
            }
            (Some(_), c) => cur.push(c),
            (None, '"' | '\'') => {
                q = Some(c);
                has = true;
            }
            (None, c) if c.is_whitespace() => {
                if has || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                has = false;
            }
            (None, c) => cur.push(c),
        }
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    out
}

// ── running git ─────────────────────────────────────────────────────────────

/// The real git, at a directory, with the caller's repository options.
#[derive(Clone, Debug)]
pub struct Git {
    pub bin: PathBuf,
    pub cwd: PathBuf,
    pub pre: Vec<String>,
    /// Another worktree than the caller's: the caller's GIT_DIR and friends
    /// would point git elsewhere.
    pub clean_env: bool,
}

impl Git {
    pub fn new(bin: impl Into<PathBuf>, cwd: impl Into<PathBuf>) -> Git {
        Git { bin: bin.into(), cwd: cwd.into(), pre: Vec::new(), clean_env: false }
    }

    /// The same git in another worktree (only the caller's `-c` options).
    pub fn at(&self, dir: &Path) -> Git {
        let mut pre = Vec::new();
        let mut it = self.pre.iter();
        while let Some(p) = it.next() {
            if p == "-c" {
                if let Some(v) = it.next() {
                    pre.extend(["-c".to_string(), v.clone()]);
                }
            }
        }
        Git { bin: self.bin.clone(), cwd: dir.to_path_buf(), pre, clean_env: true }
    }

    pub fn cmd<S: AsRef<std::ffi::OsStr>>(&self, args: &[S]) -> Command {
        let mut c = Command::new(&self.bin);
        c.current_dir(&self.cwd).args(["-c", "core.quotePath=false"]).args(&self.pre).args(args);
        // Never the index lock (a status may refresh it), never this net again.
        c.env("GIT_OPTIONAL_LOCKS", "0").env(OFF_ENV, "0").env_remove("GIT_EXTERNAL_DIFF").env("GIT_PAGER", "cat");
        if self.clean_env {
            for v in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_NAMESPACE"] {
                c.env_remove(v);
            }
        }
        c.stdin(Stdio::null()).stderr(Stdio::null());
        c
    }

    /// stdout of a command that succeeded.
    pub fn out<S: AsRef<std::ffi::OsStr>>(&self, args: &[S]) -> Option<Vec<u8>> {
        let o = self.cmd(args).output().ok()?;
        o.status.success().then_some(o.stdout)
    }

    pub fn text<S: AsRef<std::ffi::OsStr>>(&self, args: &[S]) -> Option<String> {
        self.out(args).map(|b| String::from_utf8_lossy(&b).into_owned())
    }

    /// The first line of a command's answer, when it has one.
    pub fn line<S: AsRef<std::ffi::OsStr>>(&self, args: &[S]) -> Option<String> {
        self.text(args).and_then(|s| s.lines().next().map(str::to_string)).filter(|s| !s.is_empty())
    }

    pub fn ok<S: AsRef<std::ffi::OsStr>>(&self, args: &[S]) -> bool {
        self.cmd(args).stdout(Stdio::null()).status().is_ok_and(|s| s.success())
    }

    /// A commit's full name.
    pub fn commit(&self, rev: &str) -> Option<String> {
        self.line(&["rev-parse", "-q", "--verify", "--end-of-options", &format!("{rev}^{{commit}}")])
    }

    /// The repository (its common git dir, absolute).
    pub fn common_dir(&self) -> Option<PathBuf> {
        let d = self.line(&["rev-parse", "--path-format=absolute", "--git-common-dir"]).or_else(|| self.line(&["rev-parse", "--git-common-dir"]))?;
        let p = self.cwd.join(d);
        Some(p.canonicalize().unwrap_or(p))
    }

    pub fn toplevel(&self) -> Option<PathBuf> {
        self.line(&["rev-parse", "--show-toplevel"]).map(PathBuf::from)
    }
}

/// The repository's short name: `/work/platinum/.git` → `platinum`.
pub fn repo_name(common: &Path) -> String {
    let p = if common.file_name().is_some_and(|n| n == ".git") { common.parent().unwrap_or(common) } else { common };
    let n = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "repo".into());
    safe_name(n.strip_suffix(".git").unwrap_or(&n))
}

/// A path or ref component: letters, digits, `.`, `_`, `-`; never `.`-led,
/// `..`, or `.lock`-ended.
pub fn safe_name(s: &str) -> String {
    let mut o: String = s.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' }).collect();
    while o.contains("..") {
        o = o.replace("..", ".");
    }
    let o = o.trim_matches(['.', '-']).to_string();
    let o = o.strip_suffix(".lock").map(str::to_string).unwrap_or(o);
    let o: String = o.chars().take(80).collect();
    if o.is_empty() {
        "x".into()
    } else {
        o
    }
}

// ── what a save holds ───────────────────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileRec {
    /// Relative to the worktree.
    pub path: String,
    /// `changed` (a tracked file's content), `deleted` (a tracked file that
    /// was gone), `untracked`, `ignored`.
    pub kind: String,
    #[serde(default)]
    pub bytes: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Skipped {
    pub path: String,
    pub why: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefRec {
    pub r#ref: String,
    pub sha: String,
    /// `branch` (a deleted or overwritten branch's tip), `stash`, `orphan`
    /// (a commit only a removed worktree or a moved HEAD held), `head` (the
    /// commit a saved worktree was on).
    pub kind: String,
    /// The branch's name, or the stash's message.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
}

/// `manifest.json` of one save.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub version: u32,
    /// ISO time and unix milliseconds.
    pub at: String,
    pub at_ms: u64,
    pub box_name: String,
    /// `git <subcommand> <args>` (never the global `-c` options).
    pub command: String,
    /// `removing worktree x`, `git reset --hard`.
    pub what: String,
    /// The repository: its common git dir.
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    #[serde(default)]
    pub files: Vec<FileRec>,
    #[serde(default)]
    pub skipped: Vec<Skipped>,
    #[serde(default)]
    pub refs: Vec<RefRec>,
    #[serde(default)]
    pub patch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restored_at: Option<String>,
}

impl Manifest {
    pub fn count(&self, kind: &str) -> usize {
        self.files.iter().filter(|f| f.kind == kind).count()
    }

    /// `3 changed files, 2 untracked files, 1 unpushed branch`.
    pub fn summary(&self) -> String {
        let mut parts = Vec::new();
        let n = |k: &str| self.count(k);
        let changed = n("changed") + n("deleted");
        if changed > 0 {
            parts.push(plural(changed, "changed file", "changed files"));
        }
        if n("untracked") > 0 {
            parts.push(plural(n("untracked"), "untracked file", "untracked files"));
        }
        if n("ignored") > 0 {
            parts.push(plural(n("ignored"), "ignored file", "ignored files"));
        }
        let r = |k: &str| self.refs.iter().filter(|r| r.kind == k).count();
        if r("branch") > 0 {
            parts.push(plural(r("branch"), "unpushed branch", "unpushed branches"));
        }
        if r("stash") > 0 {
            parts.push(plural(r("stash"), "stash", "stashes"));
        }
        if r("orphan") > 0 {
            parts.push(plural(r("orphan"), "commit no branch holds", "commits no branch holds"));
        }
        parts.join(", ")
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// A save in the making: nothing is written until it holds something.
#[derive(Debug, Default)]
pub struct Draft {
    pub m: Manifest,
    /// Worktree root the copies are relative to.
    pub top: PathBuf,
    /// (relative path, kind): files and directories to copy.
    pub copies: Vec<(String, String)>,
    pub patch: Option<Vec<u8>>,
    /// (ref suffix, sha, kind, name).
    pub refs: Vec<(String, String, String, String)>,
}

impl Draft {
    fn worth_saving(&self) -> bool {
        !self.copies.is_empty() || !self.m.files.is_empty() || self.refs.iter().any(|r| r.2 != "head")
    }
}

// ── the commands ────────────────────────────────────────────────────────────

/// The guard's context: the invocation and the real git at its directory.
pub struct Cx {
    pub inv: Inv,
    pub git: Git,
    /// The worktree's root and the directory's place in it (none in a bare repository).
    pub top: Option<PathBuf>,
    pub prefix: String,
}

/// Options that take a value, per subcommand (so a value is not read as a path).
fn takes_value(sub: &str, a: &str) -> bool {
    match sub {
        "checkout" => matches!(a, "-b" | "-B" | "--orphan" | "--pathspec-from-file" | "--conflict"),
        "restore" => matches!(a, "-s" | "--source" | "--pathspec-from-file" | "--conflict"),
        "switch" => matches!(a, "-c" | "-C" | "--create" | "--force-create" | "--orphan" | "--conflict"),
        "clean" => matches!(a, "-e" | "--exclude"),
        "reset" => matches!(a, "--pathspec-from-file"),
        "rm" => matches!(a, "--pathspec-from-file"),
        "branch" => matches!(a, "--contains" | "--no-contains" | "--merged" | "--no-merged" | "--points-at" | "--format" | "--sort" | "-u" | "--set-upstream-to" | "--track"),
        "worktree" => matches!(a, "--reason" | "--expire" | "-b" | "-B" | "--orphan"),
        _ => false,
    }
}

/// Options (with their values, `--x=v` or `-x v`), and positionals (before
/// and after `--`).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Split {
    pub opts: Vec<(String, Option<String>)>,
    pub pos: Vec<String>,
    /// Positionals after `--`.
    pub after: Vec<String>,
    pub dashdash: bool,
}

impl Split {
    pub fn new(sub: &str, args: &[String]) -> Split {
        let mut s = Split::default();
        let mut i = 0;
        while i < args.len() {
            let a = &args[i];
            if s.dashdash {
                s.after.push(a.clone());
            } else if a == "--" {
                s.dashdash = true;
            } else if let Some((k, v)) = a.split_once('=').filter(|_| a.starts_with("--")) {
                s.opts.push((k.to_string(), Some(v.to_string())));
            } else if a.starts_with("--") {
                if takes_value(sub, a) {
                    s.opts.push((a.clone(), args.get(i + 1).cloned()));
                    i += 1;
                } else {
                    s.opts.push((a.clone(), None));
                }
            } else if a.len() > 1 && a.starts_with('-') {
                // Bundled short flags: `-fdx`; a value flag takes the rest or the next word.
                let chars: Vec<char> = a[1..].chars().collect();
                for (j, c) in chars.iter().enumerate() {
                    let f = format!("-{c}");
                    if takes_value(sub, &f) {
                        let rest: String = chars[j + 1..].iter().collect();
                        if rest.is_empty() {
                            s.opts.push((f, args.get(i + 1).cloned()));
                            i += 1;
                        } else {
                            s.opts.push((f, Some(rest)));
                        }
                        break;
                    }
                    s.opts.push((f, None));
                }
            } else {
                s.pos.push(a.clone());
            }
            i += 1;
        }
        s
    }

    pub fn has(&self, names: &[&str]) -> bool {
        self.opts.iter().any(|(k, _)| names.contains(&k.as_str()))
    }

    pub fn count(&self, name: &str) -> usize {
        self.opts.iter().filter(|(k, _)| k == name).count()
    }

    pub fn value(&self, names: &[&str]) -> Option<String> {
        self.opts.iter().rev().find(|(k, _)| names.contains(&k.as_str())).and_then(|(_, v)| v.clone())
    }

    /// Every positional, before and after `--`.
    pub fn all(&self) -> Vec<String> {
        self.pos.iter().chain(&self.after).cloned().collect()
    }
}

/// What to keep of a worktree's files.
#[derive(Clone, Debug, Default)]
pub struct Sel {
    /// Pathspecs (relative to the invocation's directory); empty: all.
    pub paths: Vec<String>,
    pub tracked: bool,
    /// Every untracked file.
    pub untracked: bool,
    /// Only untracked files this tree has (the command writes over them).
    pub untracked_in: Option<String>,
    pub ignored: bool,
}

/// One `git status` line: XY, path.
fn status(g: &Git, sel: &Sel) -> Vec<(String, String)> {
    let mut args: Vec<String> = vec!["status".into(), "--porcelain=v1".into(), "-z".into(), "--no-renames".into()];
    args.push(if sel.untracked || sel.untracked_in.is_some() { "--untracked-files=all".into() } else { "--untracked-files=no".into() });
    if sel.ignored {
        args.push("--ignored=matching".into());
    }
    args.push("--".into());
    args.extend(sel.paths.iter().cloned());
    let Some(out) = g.out(&args) else { return Vec::new() };
    let mut v = Vec::new();
    for rec in out.split(|b| *b == 0) {
        if rec.len() < 4 {
            continue;
        }
        let s = String::from_utf8_lossy(rec);
        v.push((s[..2].to_string(), s[3..].to_string()));
    }
    v
}

/// Rebuildable output and caches (cleanup.sh `junk`): never copied.
pub fn junk(rel: &str) -> bool {
    let b = rel.trim_end_matches('/').rsplit('/').next().unwrap_or(rel);
    const DIRS: [&str; 45] = [
        "node_modules", ".pnpm-store", ".yarn", ".next", ".turbo", ".nx", "dist", "build", "out", "target", "coverage", ".vite", ".cache", ".parcel-cache", ".svelte-kit", ".nuxt", ".output", ".expo",
        ".angular", ".docusaurus", ".vercel", ".wrangler", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".venv", "venv", ".eslintcache", ".stylelintcache",
        "test-results", "playwright-report", "storybook-static", ".gradle", ".dart_tool", "_build", "deps", "zig-cache", ".zig-cache", "vendor", "next-env.d.ts", ".DS_Store", "lost+found",
    ];
    DIRS.contains(&b) || [".tsbuildinfo", ".log", ".pyc", ".pyo", ".egg-info"].iter().any(|s| b.ends_with(s))
}

/// An untracked (not ignored) path git lists file by file: only a package
/// tree is skipped; anything else not ignored may be someone's work.
pub fn heavy(rel: &str) -> bool {
    rel.trim_end_matches('/').split('/').any(|c| c == "node_modules")
}

/// Whether a path of `kind` is left out of a save.
fn left_out(rel: &str, kind: &str) -> bool {
    if kind == "ignored" {
        junk(rel)
    } else {
        heavy(rel)
    }
}

/// The main worktree of the repository `g` is in.
fn main_worktree(g: &Git) -> Option<PathBuf> {
    let t = g.text(&["worktree", "list", "--porcelain"])?;
    t.lines().next()?.strip_prefix("worktree ").map(PathBuf::from)
}

/// An ignored file that is no data of the worktree's own (cleanup.sh
/// `not_own`): a link out of it, or a byte copy of the main worktree's file.
fn not_own(top: &Path, rel: &str, main: Option<&Path>) -> bool {
    let p = top.join(rel);
    if let Ok(t) = std::fs::read_link(&p) {
        return t.is_absolute() && !t.starts_with(top);
    }
    let Some(m) = main.filter(|m| *m != top) else { return false };
    let q = m.join(rel);
    match (std::fs::metadata(&p), std::fs::metadata(&q)) {
        (Ok(a), Ok(b)) if a.is_file() && b.is_file() && a.len() == b.len() => std::fs::read(&p).ok() == std::fs::read(&q).ok(),
        _ => false,
    }
}

/// Untracked paths (of `paths`) that `tree` has: the command writes over them.
fn in_tree(g: &Git, tree: &str, paths: &[String]) -> BTreeSet<String> {
    let mut have = BTreeSet::new();
    for chunk in paths.chunks(500) {
        let mut a: Vec<String> = vec!["ls-tree".into(), "-r".into(), "-z".into(), "--name-only".into(), "--full-tree".into(), tree.into(), "--".into()];
        a.extend(chunk.iter().cloned());
        if let Some(o) = g.out(&a) {
            have.extend(o.split(|b| *b == 0).filter(|r| !r.is_empty()).map(|r| String::from_utf8_lossy(r).into_owned()));
        }
    }
    have
}

/// Fill `d` with what of the worktree at `g` (its root `top`) `sel` keeps.
fn collect(g: &Git, top: &Path, sel: &Sel, d: &mut Draft) {
    let st = status(g, sel);
    let mut changed = Vec::new();
    let mut untracked = Vec::new();
    for (xy, path) in st {
        match xy.as_str() {
            "??" if heavy(&path) => d.m.skipped.push(Skipped { path, why: "rebuildable".into() }),
            "??" => untracked.push(path),
            "!!" => {
                if junk(&path) {
                    d.m.skipped.push(Skipped { path, why: "rebuildable".into() });
                } else {
                    d.copies.push((path, "ignored".into()));
                }
            }
            _ if sel.tracked => changed.push(path),
            _ => {}
        }
    }
    if let Some(tree) = &sel.untracked_in {
        let have = in_tree(g, tree, &untracked);
        untracked.retain(|p| have.contains(p));
    }
    if sel.untracked || sel.untracked_in.is_some() {
        d.copies.extend(untracked.into_iter().map(|p| (p, "untracked".to_string())));
    }
    // Ignored files the main worktree has too (an env file an agent copied in), links out.
    if d.copies.iter().any(|(_, k)| k == "ignored") {
        let main = main_worktree(g);
        d.copies.retain(|(p, k)| k != "ignored" || !not_own(top, p.trim_end_matches('/'), main.as_deref()));
    }
    for p in &changed {
        if std::fs::symlink_metadata(top.join(p)).is_ok() {
            d.copies.push((p.clone(), "changed".into()));
        } else {
            d.m.files.push(FileRec { path: p.clone(), kind: "deleted".into(), bytes: 0 });
        }
    }
    if !changed.is_empty() && g.commit("HEAD").is_some() {
        let mut a: Vec<String> = ["diff", "--binary", "--no-ext-diff", "--no-color", "HEAD", "--"].map(String::from).to_vec();
        a.extend(changed.iter().map(|p| format!(":(top,literal){p}")));
        d.patch = g.out(&a).filter(|p| !p.is_empty());
    }
}

/// The worktree's HEAD and branch into the manifest (one git process).
fn note_head(g: &Git, d: &mut Draft) {
    if let Some(t) = g.text(&["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]) {
        let mut l = t.lines();
        d.m.head = l.next().map(str::to_string);
        d.m.branch = l.next().filter(|b| *b != "HEAD").map(str::to_string);
    } else {
        d.m.branch = g.line(&["symbolic-ref", "-q", "--short", "HEAD"]);
    }
}

/// A commit only HEAD holds (no branch, remote branch or tag contains it).
fn held_by_nothing(g: &Git, sha: &str, except_branch: Option<&str>) -> bool {
    let mut a: Vec<String> = vec!["rev-list".into(), "-n1".into(), sha.into(), "--not".into()];
    if let Some(b) = except_branch {
        a.push(format!("--exclude={b}"));
    }
    a.extend(["--branches", "--remotes", "--tags"].map(String::from));
    g.line(&a).is_some()
}

/// Branch tips (name, sha) that have commits on no remote.
fn unpushed(g: &Git, names: &[String]) -> Vec<(String, String)> {
    // Every branch tip in one process (769 names were one command on 2026-10-28).
    let all = g.text(&["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/"]).unwrap_or_default();
    let by: std::collections::BTreeMap<&str, &str> = all.lines().filter_map(|l| l.split_once(' ')).map(|(s, r)| (r.strip_prefix("refs/heads/").unwrap_or(r), s)).collect();
    let tips: Vec<(String, String)> = names.iter().filter_map(|n| by.get(n.as_str()).map(|s| (n.clone(), s.to_string()))).collect();
    if tips.is_empty() {
        return tips;
    }
    let mut a: Vec<String> = vec!["rev-list".into()];
    a.extend(tips.iter().map(|(_, s)| s.clone()).collect::<BTreeSet<_>>());
    a.extend(["--not", "--remotes"].map(String::from));
    let Some(out) = g.text(&a) else { return tips };
    let off: BTreeSet<&str> = out.lines().collect();
    tips.into_iter().filter(|(_, s)| off.contains(s.as_str())).collect()
}

fn keep_branches(g: &Git, names: &[String], d: &mut Draft) {
    for (n, sha) in unpushed(g, names) {
        d.refs.push((format!("branch/{}", n), sha, "branch".into(), n));
    }
}

/// The worktree a command runs in: its git and root.
fn here(cx: &Cx) -> Option<(Git, PathBuf)> {
    Some((cx.git.clone(), cx.top.clone()?))
}

/// Pathspecs given relative to the invocation's directory, for `git status`
/// run there.
fn files_sel(paths: Vec<String>, untracked_in: Option<String>) -> Sel {
    Sel { paths, tracked: true, untracked: false, untracked_in, ignored: false }
}

fn worktree(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("worktree", &cx.inv.args);
    match s.pos.first().map(String::as_str) {
        Some("remove") => {
            let arg = s.pos.get(1).or(s.after.first())?;
            let mut wt = cx.inv.cwd.join(arg);
            if !wt.is_dir() {
                // git also takes a worktree by its folder's name when that is unique.
                let t = cx.git.text(&["worktree", "list", "--porcelain"])?;
                let hits: Vec<PathBuf> = t.lines().filter_map(|l| l.strip_prefix("worktree ")).map(PathBuf::from).filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy() == *arg)).collect();
                match hits.as_slice() {
                    [one] if one.is_dir() => wt = one.clone(),
                    _ => return None,
                }
            }
            let g = cx.git.at(&wt);
            let top = g.toplevel()?;
            let force = s.has(&["-f", "--force"]);
            if !force {
                // Without --force git removes only a clean worktree: then its ignored files go.
                let dirty = !status(&g, &Sel { tracked: true, untracked: true, ..Sel::default() }).is_empty();
                if dirty {
                    return None;
                }
            }
            d.m.what = format!("removing worktree {arg}");
            d.m.worktree = Some(top.to_string_lossy().into_owned());
            collect(&g, &top, &Sel { tracked: true, untracked: true, ignored: true, ..Sel::default() }, d);
            note_head(&g, d);
            d.top = top;
            if let Some(h) = d.m.head.clone() {
                // Detached on a commit no branch, remote branch or tag holds: removing loses it.
                let orphan = d.m.branch.is_none() && held_by_nothing(&g, &h, None);
                let kind = if orphan { "orphan" } else { "head" };
                d.refs.push((kind.into(), h, kind.into(), String::new()));
            }
            Some(())
        }
        Some("prune") => {
            if s.has(&["-n", "--dry-run"]) {
                return None;
            }
            let t = cx.git.text(&["worktree", "list", "--porcelain"])?;
            d.m.what = "git worktree prune".into();
            for block in t.split("\n\n") {
                let get = |k: &str| block.lines().find_map(|l| l.strip_prefix(k)).map(str::to_string);
                if !block.lines().any(|l| l.starts_with("prunable")) || !block.lines().any(|l| l == "detached") {
                    continue;
                }
                let (Some(wt), Some(h)) = (get("worktree "), get("HEAD ")) else { continue };
                if held_by_nothing(&cx.git, &h, None) {
                    let name = safe_name(Path::new(&wt).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default().as_str());
                    d.refs.push((format!("orphan-{name}"), h, "orphan".into(), format!("HEAD of worktree {wt}")));
                }
            }
            Some(())
        }
        _ => None,
    }
}

fn branch(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("branch", &cx.inv.args);
    if s.has(&["-r", "--remotes"]) {
        return None;
    }
    let force = s.has(&["-f", "--force"]);
    let names: Vec<String> = if s.has(&["-D"]) || (force && s.has(&["-d", "--delete"])) {
        s.all()
    } else if s.has(&["-M", "-C"]) || (force && s.has(&["-m", "--move", "-c", "--copy"])) {
        s.all().last().cloned().into_iter().collect()
    } else if force && !s.has(&["-d", "--delete"]) {
        s.all().first().cloned().into_iter().collect()
    } else {
        return None;
    };
    d.m.what = format!("git branch {}", short(&cx.inv.args));
    keep_branches(&cx.git, &names, d);
    Some(())
}

fn reset(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("reset", &cx.inv.args);
    if !s.has(&["--hard"]) {
        return None;
    }
    let (g, top) = here(cx)?;
    let target = s.pos.first().cloned().unwrap_or_else(|| "HEAD".into());
    // HEAD and the target in one process.
    let (h, t) = match g.text(&["rev-parse", "HEAD^{commit}", &format!("{target}^{{commit}}"), "--"]) {
        Some(x) => {
            let mut l = x.lines().map(str::to_string);
            (l.next(), l.next())
        }
        None => (None, g.commit(&target)),
    };
    d.m.what = format!("git reset --hard{}", s.pos.first().map(|p| format!(" {p}")).unwrap_or_default());
    d.m.worktree = Some(top.to_string_lossy().into_owned());
    collect(&g, &top, &Sel { paths: vec![":/".into()], tracked: true, untracked_in: Some(t.clone().unwrap_or_else(|| "HEAD".into())), ..Sel::default() }, d);
    d.m.head = h;
    d.top = top;
    if let (Some(h), Some(t)) = (d.m.head.clone(), t) {
        // Commits the reset leaves behind that no other branch, remote or tag holds.
        if h != t {
            d.m.branch = g.line(&["symbolic-ref", "-q", "--short", "HEAD"]);
            let mut a: Vec<String> = vec!["rev-list".into(), "-n1".into(), h.clone(), "--not".into(), t];
            if let Some(b) = &d.m.branch {
                a.push(format!("--exclude={b}"));
            }
            a.extend(["--branches", "--remotes", "--tags"].map(String::from));
            if g.line(&a).is_some() {
                d.refs.push(("left-behind".into(), h, "orphan".into(), d.m.branch.clone().map(|b| format!("{b} before the reset")).unwrap_or_else(|| "HEAD before the reset".into())));
            }
        }
    }
    if let Some(h) = d.m.head.clone() {
        d.refs.push(("head".into(), h, "head".into(), String::new()));
    }
    Some(())
}

/// `checkout`: paths, or a branch switch (forced or not), or `-B` over a branch.
fn checkout(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("checkout", &cx.inv.args);
    if s.has(&["-p", "--patch"]) {
        return None;
    }
    if let Some(b) = s.value(&["-B"]) {
        keep_branches(&cx.git, &[b], d);
    }
    let from_file = s.has(&["--pathspec-from-file"]);
    let new_branch = s.has(&["-b", "-B", "--orphan"]);
    let (tree, paths): (Option<String>, Vec<String>) = if s.dashdash {
        (s.pos.first().cloned(), s.after.clone())
    } else if new_branch || s.pos.is_empty() {
        (s.pos.first().cloned(), Vec::new())
    } else if cx.git.ok(&["rev-parse", "-q", "--verify", "--end-of-options", &format!("{}^{{tree}}", s.pos[0])]) {
        (Some(s.pos[0].clone()), s.pos[1..].to_vec())
    } else {
        (None, s.pos.clone())
    };
    let (g, top) = here(cx)?;
    if !paths.is_empty() || from_file {
        d.m.what = format!("git checkout {}", short(&cx.inv.args));
        // `--pathspec-from-file` reads what the guard cannot see: every changed file.
        let paths = if from_file { vec![":/".into()] } else { paths };
        collect(&g, &top, &files_sel(paths, tree), d);
    } else if s.has(&["-f", "--force"]) && !new_branch {
        d.m.what = format!("git checkout {}", short(&cx.inv.args));
        collect(&g, &top, &files_sel(vec![":/".into()], Some(tree.unwrap_or_else(|| "HEAD".into()))), d);
    } else if d.refs.is_empty() {
        return None;
    } else {
        d.m.what = format!("git checkout {}", short(&cx.inv.args));
    }
    d.m.worktree = Some(top.to_string_lossy().into_owned());
    d.top = top;
    Some(())
}

fn restore(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("restore", &cx.inv.args);
    if s.has(&["-p", "--patch"]) || (s.has(&["-S", "--staged"]) && !s.has(&["-W", "--worktree"])) {
        return None;
    }
    let (g, top) = here(cx)?;
    let paths = if s.has(&["--pathspec-from-file"]) { vec![":/".into()] } else { s.all() };
    if paths.is_empty() {
        return None;
    }
    d.m.what = format!("git restore {}", short(&cx.inv.args));
    d.m.worktree = Some(top.to_string_lossy().into_owned());
    collect(&g, &top, &files_sel(paths, s.value(&["-s", "--source"])), d);
    d.top = top;
    Some(())
}

fn switch(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("switch", &cx.inv.args);
    if let Some(b) = s.value(&["-C", "--force-create"]) {
        keep_branches(&cx.git, &[b], d);
    }
    let force = s.has(&["-f", "--force", "--discard-changes"]);
    if !force && d.refs.is_empty() {
        return None;
    }
    let (g, top) = here(cx)?;
    d.m.what = format!("git switch {}", short(&cx.inv.args));
    if force {
        let creating = s.has(&["-c", "-C", "--create", "--force-create", "--orphan"]);
        // `switch -c <new> [<start>]`: the start point; else the branch switched to.
        let target = if creating { s.pos.get(1) } else { s.pos.first() }.cloned().unwrap_or_else(|| "HEAD".into());
        let target = if g.commit(&target).is_some() { target } else { "HEAD".into() };
        collect(&g, &top, &files_sel(vec![":/".into()], Some(target)), d);
    }
    d.m.worktree = Some(top.to_string_lossy().into_owned());
    d.top = top;
    Some(())
}

fn rm(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("rm", &cx.inv.args);
    if !s.has(&["-f", "--force"]) || s.has(&["--cached", "-n", "--dry-run"]) {
        return None;
    }
    let (g, top) = here(cx)?;
    let paths = s.all();
    if paths.is_empty() {
        return None;
    }
    d.m.what = format!("git rm {}", short(&cx.inv.args));
    d.m.worktree = Some(top.to_string_lossy().into_owned());
    collect(&g, &top, &files_sel(paths, None), d);
    d.top = top;
    Some(())
}

/// `"a\tb"` → `a<TAB>b` (git's C-quoting of an odd path).
pub fn unquote(s: &str) -> String {
    let Some(inner) = s.strip_prefix('"').and_then(|x| x.strip_suffix('"')) else { return s.to_string() };
    let b = inner.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            let c = b[i + 1];
            if c.is_ascii_digit() && i + 3 < b.len() {
                if let Ok(v) = u8::from_str_radix(&inner[i + 1..i + 4], 8) {
                    out.push(v);
                    i += 4;
                    continue;
                }
            }
            out.push(match c {
                b'n' => b'\n',
                b't' => b'\t',
                b'r' => b'\r',
                b'a' => 7,
                b'b' => 8,
                b'f' => 12,
                b'v' => 11,
                c => c,
            });
            i += 2;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn clean(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("clean", &cx.inv.args);
    if s.has(&["-n", "--dry-run"]) {
        return None;
    }
    let forced = s.has(&["-f", "--force", "-i", "--interactive"]);
    if !forced && cx.git.line(&["config", "--type=bool", "clean.requireForce"]).as_deref() != Some("false") {
        return None;
    }
    // The same command, as a dry run: exactly what it would remove.
    let mut a: Vec<String> = vec!["clean".into(), "-n".into()];
    for x in &cx.inv.args {
        match x.as_str() {
            "-i" | "--interactive" | "-q" | "--quiet" => {}
            x if x.starts_with('-') && !x.starts_with("--") && x.len() > 1 => {
                let rest: String = x[1..].chars().filter(|c| !matches!(c, 'i' | 'q')).collect();
                if !rest.is_empty() {
                    a.push(format!("-{rest}"));
                }
            }
            x => a.push(x.into()),
        }
    }
    let out = cx.git.text(&a)?;
    let (g, top) = here(cx)?;
    let prefix = cx.prefix.clone();
    let mut found = Vec::new();
    for l in out.lines() {
        let Some(p) = l.strip_prefix("Would remove ") else { continue };
        let p = unquote(p);
        // Relative to the directory it ran in: to the worktree's root.
        let rel = normalize(Path::new(&format!("{prefix}{p}"))).to_string_lossy().into_owned();
        if rel.is_empty() || rel.starts_with("..") {
            continue;
        }
        found.push(if p.ends_with('/') { format!("{rel}/") } else { rel });
    }
    // With -x or -X some are ignored (build output: left out by name); the rest untracked.
    let ignored: BTreeSet<String> = if s.has(&["-x", "-X"]) && !found.is_empty() {
        let mut c = g.cmd(&["-C", &top.to_string_lossy(), "check-ignore", "--no-index", "-z", "--stdin"]);
        c.stdin(Stdio::piped()).stdout(Stdio::piped());
        let res = c.spawn().and_then(|mut ch| {
            use std::io::Write;
            let mut input = Vec::new();
            for f in &found {
                input.extend_from_slice(f.trim_end_matches('/').as_bytes());
                input.push(0);
            }
            let mut sin = ch.stdin.take();
            let t = std::thread::spawn(move || sin.as_mut().map(|s| s.write_all(&input)));
            let o = ch.wait_with_output();
            let _ = t.join();
            o
        });
        res.map(|o| o.stdout.split(|b| *b == 0).filter(|x| !x.is_empty()).map(|x| String::from_utf8_lossy(x).into_owned()).collect()).unwrap_or_default()
    } else {
        BTreeSet::new()
    };
    for rel in found {
        let kind = if ignored.contains(rel.trim_end_matches('/')) { "ignored" } else { "untracked" };
        if left_out(&rel, kind) {
            d.m.skipped.push(Skipped { path: rel, why: "rebuildable".into() });
        } else {
            d.copies.push((rel, kind.into()));
        }
    }
    d.m.what = format!("git clean {}", short(&cx.inv.args));
    d.m.worktree = Some(top.to_string_lossy().into_owned());
    d.top = top;
    Some(())
}

/// `a/./b/../c` → `a/c`, without touching the filesystem.
pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            c => out.push(c),
        }
    }
    out
}

fn stash(cx: &Cx, d: &mut Draft) -> Option<()> {
    let s = Split::new("stash", &cx.inv.args);
    let action = s.pos.first()?.as_str();
    let shas: Vec<(String, String)> = match action {
        "drop" => {
            let which = s.pos.get(1).cloned().unwrap_or_else(|| "stash@{0}".into());
            let sha = cx.git.commit(&which)?;
            let msg = cx.git.line(&["log", "-1", "--format=%gs", "-g", &which]).or_else(|| cx.git.line(&["log", "-1", "--format=%s", &sha])).unwrap_or_default();
            vec![(sha, msg)]
        }
        "clear" => {
            let t = cx.git.text(&["log", "-g", "--format=%H %gs", "refs/stash"])?;
            t.lines().filter_map(|l| l.split_once(' ').map(|(a, b)| (a.to_string(), b.to_string()))).collect()
        }
        _ => return None,
    };
    d.m.what = format!("git stash {action}");
    for (i, (sha, msg)) in shas.into_iter().enumerate() {
        d.refs.push((format!("stash/{i}"), sha, "stash".into(), msg));
    }
    Some(())
}

/// `-D a b c` → `-D a b c`, at most ~60 characters.
fn short(args: &[String]) -> String {
    let j = args.join(" ");
    if j.chars().count() > 60 {
        format!("{}…", j.chars().take(59).collect::<String>())
    } else {
        j
    }
}

// ── writing a save ──────────────────────────────────────────────────────────

/// A save on disk: its folder, its manifest.
#[derive(Debug)]
pub struct Saved {
    pub dir: PathBuf,
    pub m: Manifest,
}

struct Budget {
    bytes: u64,
    files: usize,
}

/// Copy `src` (a file, link or folder) to `dst`, within the budget.
fn copy_tree(src: &Path, dst: &Path, rel: &str, kind: &str, b: &mut Budget, m: &mut Manifest) {
    let Ok(md) = std::fs::symlink_metadata(src) else { return };
    let ft = md.file_type();
    if ft.is_dir() {
        let Ok(rd) = std::fs::read_dir(src) else { return };
        let _ = std::fs::create_dir_all(dst);
        let mut names: Vec<_> = rd.flatten().map(|e| e.file_name()).collect();
        names.sort();
        for n in names {
            let r = format!("{}/{}", rel.trim_end_matches('/'), n.to_string_lossy());
            if left_out(&r, kind) {
                m.skipped.push(Skipped { path: r, why: "rebuildable".into() });
                continue;
            }
            copy_tree(&src.join(&n), &dst.join(&n), &r, kind, b, m);
        }
        return;
    }
    let rel = rel.trim_end_matches('/').to_string();
    if b.files >= MAX_FILES {
        m.skipped.push(Skipped { path: rel, why: format!("past {MAX_FILES} files in one save") });
        return;
    }
    if let Some(parent) = dst.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if ft.is_symlink() {
        if let Ok(t) = std::fs::read_link(src) {
            if std::os::unix::fs::symlink(&t, dst).is_ok() {
                b.files += 1;
                m.files.push(FileRec { path: rel, kind: kind.into(), bytes: 0 });
            }
        }
        return;
    }
    if !ft.is_file() {
        return;
    }
    if md.len() > MAX_FILE {
        m.skipped.push(Skipped { path: rel, why: format!("{} (over {} per file)", ptxp_ui::fmt_bytes(md.len()), ptxp_ui::fmt_bytes(MAX_FILE)) });
        return;
    }
    if b.bytes + md.len() > MAX_TOTAL {
        m.skipped.push(Skipped { path: rel, why: format!("past {} in one save", ptxp_ui::fmt_bytes(MAX_TOTAL)) });
        return;
    }
    if std::fs::copy(src, dst).is_ok() {
        b.bytes += md.len();
        b.files += 1;
        m.files.push(FileRec { path: rel, kind: kind.into(), bytes: md.len() });
    } else {
        m.skipped.push(Skipped { path: rel, why: "could not be read".into() });
    }
}

/// Make a folder only its owner reads (saved files may hold secrets).
fn private_dir(p: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(p)?;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o700));
    Ok(())
}

/// Root running git (sudo) on a box: the save belongs to whoever owns /work.
fn hand_over(dir: &Path, root: &Path) {
    // SAFETY: geteuid has no preconditions.
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    use std::os::unix::fs::MetadataExt;
    let Some(owner) = root.parent().and_then(|p| std::fs::metadata(p).ok()).map(|m| (m.uid(), m.gid())).filter(|(u, _)| *u != 0) else { return };
    fn walk(p: &Path, o: (u32, u32)) {
        let _ = std::os::unix::fs::lchown(p, Some(o.0), Some(o.1));
        if std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir()) {
            for e in std::fs::read_dir(p).into_iter().flatten().flatten() {
                walk(&e.path(), o);
            }
        }
    }
    let mut p = dir.to_path_buf();
    walk(&p, owner);
    while p.pop() && p.starts_with(root) {
        let _ = std::os::unix::fs::lchown(&p, Some(owner.0), Some(owner.1));
    }
}

/// Write a draft under `root`: files, patch, refs, manifest. None when there
/// is nothing worth a save.
pub fn write(mut d: Draft, root: &Path, common: &Git, label: &str) -> Option<Saved> {
    if !d.worth_saving() {
        return None;
    }
    let now = ptxp_metrics::time::now_ms();
    let iso = ptxp_metrics::time::iso(now);
    let day = iso.get(..10).unwrap_or("0000-00-00").to_string();
    let hms: String = iso.get(11..19).unwrap_or("000000").chars().filter(|c| c.is_ascii_digit()).collect();
    let repo = PathBuf::from(&d.m.repo);
    let base = root.join(&day).join(repo_name(&repo));
    private_dir(root).ok()?;
    private_dir(&base).ok()?;
    let stem = format!("{hms}-{}", safe_name(label));
    let mut dir = base.join(&stem);
    let mut n = 1;
    while std::fs::create_dir(&dir).is_err() {
        n += 1;
        if n > 1000 {
            return None;
        }
        dir = base.join(format!("{stem}-{n}"));
    }
    let entry = dir.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    d.m.version = 1;
    d.m.at = iso;
    d.m.at_ms = now;
    d.m.box_name = std::env::var("PT_BOX").unwrap_or_default();
    let mut b = Budget { bytes: 0, files: 0 };
    let files = dir.join("files");
    for (rel, kind) in std::mem::take(&mut d.copies) {
        let clean = rel.trim_end_matches('/');
        if clean.is_empty() || clean.split('/').any(|c| c == "..") {
            continue;
        }
        copy_tree(&d.top.join(clean), &files.join(clean), &rel, &kind, &mut b, &mut d.m);
    }
    if let Some(p) = d.patch.take() {
        if std::fs::write(dir.join("changes.patch"), p).is_ok() {
            d.m.patch = true;
        }
    }
    // The head ref only beside something else.
    let keep_head = !d.m.files.is_empty() || d.refs.iter().any(|r| r.2 != "head");
    let mut stdin = String::new();
    for (suffix, sha, kind, name) in std::mem::take(&mut d.refs) {
        if kind == "head" && !keep_head {
            continue;
        }
        let suffix: Vec<String> = suffix.split('/').map(safe_name).collect();
        let r = format!("{REF_PREFIX}/{day}/{entry}/{}", suffix.join("/"));
        stdin.push_str(&format!("update {r} {sha}\n"));
        d.m.refs.push(RefRec { r#ref: r, sha, kind, name });
    }
    if !stdin.is_empty() {
        use std::io::Write;
        let ok = common.cmd(&["update-ref", "--stdin"]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().and_then(|mut c| {
            c.stdin.take().map(|mut s| s.write_all(stdin.as_bytes())).transpose()?;
            c.wait()
        });
        if !ok.is_ok_and(|s| s.success()) {
            d.m.refs.clear();
        }
    }
    if d.m.files.is_empty() && d.m.refs.iter().all(|r| r.kind == "head") {
        let _ = std::fs::remove_dir_all(&dir);
        return None;
    }
    let _ = std::fs::write(dir.join("manifest.json"), serde_json::to_vec_pretty(&d.m).ok()?);
    hand_over(&dir, root);
    Some(Saved { dir, m: d.m })
}

// ── the guard ───────────────────────────────────────────────────────────────

/// The `git …` commands of a `!` alias's shell line, best effort: git runs
/// it with its own exec path first on PATH, so those never reach the wrapper.
pub fn shell_gits(line: &str) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    for seg in line.split(['\n', ';', '|', '&', '(', ')', '{', '}']) {
        let w = split_words(seg);
        let Some(i) = w.iter().position(|x| x == "git" || x.ends_with("/git")) else { continue };
        // `git` as the command, maybe after `cd x` was split off or `exec`/`command`.
        if w[..i].iter().all(|x| matches!(x.as_str(), "exec" | "command" | "env" | "sudo") || x.contains('=')) {
            out.push(w[i + 1..].to_vec());
        }
    }
    out
}

/// What `git <argv>` in `cwd` would destroy, saved under `root` (a `!`
/// alias can be several commands: several saves).
pub fn save_all(argv: &[String], cwd: &Path, real: &Path, root: &Path) -> Vec<Saved> {
    save_depth(argv, cwd, real, root, 0)
}

fn save_depth(argv: &[String], cwd: &Path, real: &Path, root: &Path, depth: u8) -> Vec<Saved> {
    if depth < 3 {
        if let Some(inv) = parse(argv, cwd) {
            let base = Git { bin: real.to_path_buf(), cwd: inv.cwd.clone(), pre: inv.pre.clone(), clean_env: false };
            if !GUARDED.contains(&inv.sub.as_str()) && inv.sub != "rm" {
                if let Some(sh) = base.line(&["config", "--get", &format!("alias.{}", inv.sub)]).and_then(|a| a.strip_prefix('!').map(str::to_string)) {
                    // git runs a `!` alias at the worktree's root.
                    let at = base.toplevel().unwrap_or_else(|| inv.cwd.clone());
                    return shell_gits(&sh).iter().flat_map(|a| save_depth(a, &at, real, root, depth + 1)).collect();
                }
            }
        }
    }
    save(argv, cwd, real, root).into_iter().collect()
}

/// What `git <argv>` in `cwd` would destroy, saved under `root`.
pub fn save(argv: &[String], cwd: &Path, real: &Path, root: &Path) -> Option<Saved> {
    let mut inv = parse(argv, cwd)?;
    let base = Git { bin: real.to_path_buf(), cwd: inv.cwd.clone(), pre: inv.pre.clone(), clean_env: false };
    // An alias: what it stands for (`!` aliases: [`save_all`]).
    for _ in 0..5 {
        if GUARDED.contains(&inv.sub.as_str()) || inv.sub == "rm" {
            break;
        }
        let a = base.line(&["config", "--get", &format!("alias.{}", inv.sub)])?;
        if a.starts_with('!') {
            return None;
        }
        let mut w = split_words(&a);
        if w.is_empty() {
            return None;
        }
        inv.sub = w.remove(0);
        w.extend(inv.args);
        inv.args = w;
    }
    // The repository, the worktree's root and our place in it: one process.
    let (common, top, prefix) = match base.out(&["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel", "--show-prefix"]) {
        Some(o) => {
            let t = String::from_utf8_lossy(&o).into_owned();
            let l: Vec<&str> = t.split('\n').collect();
            (PathBuf::from(l.first()?), l.get(1).filter(|x| !x.is_empty()).map(PathBuf::from), l.get(2).unwrap_or(&"").to_string())
        }
        None => (base.common_dir()?, None, String::new()),
    };
    let cx = Cx { inv, git: base, top, prefix };
    let mut d = Draft::default();
    d.m.repo = common.to_string_lossy().into_owned();
    d.m.command = format!("git {} {}", cx.inv.sub, cx.inv.args.join(" ")).trim_end().to_string();
    let label = match cx.inv.sub.as_str() {
        "worktree" => {
            worktree(&cx, &mut d)?;
            let s = Split::new("worktree", &cx.inv.args);
            match s.pos.first().map(String::as_str) {
                Some("remove") => format!("worktree-remove-{}", d.m.worktree.as_deref().and_then(|w| Path::new(w).file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()),
                _ => "worktree-prune".into(),
            }
        }
        "branch" => branch(&cx, &mut d).map(|_| "branch-delete".to_string())?,
        "reset" => reset(&cx, &mut d).map(|_| "reset-hard".to_string())?,
        "checkout" => checkout(&cx, &mut d).map(|_| "checkout".to_string())?,
        "restore" => restore(&cx, &mut d).map(|_| "restore".to_string())?,
        "switch" => switch(&cx, &mut d).map(|_| "switch".to_string())?,
        "rm" => rm(&cx, &mut d).map(|_| "rm".to_string())?,
        "clean" => clean(&cx, &mut d).map(|_| "clean".to_string())?,
        "stash" => stash(&cx, &mut d).map(|_| format!("stash-{}", cx.inv.args.first().map(String::as_str).unwrap_or("drop")))?,
        _ => return None,
    };
    // Which commit the files' worktree was on, once there is something to save.
    if d.worth_saving() && d.m.head.is_none() && d.m.worktree.is_some() {
        note_head(&cx.git, &mut d);
    }
    let common_git = Git { bin: real.to_path_buf(), cwd: common.clone(), pre: Vec::new(), clean_env: true }.with_git_dir(&common);
    write(d, root, &common_git, &label)
}

impl Git {
    /// This git, pointed at a repository by its git dir.
    pub fn with_git_dir(mut self, dir: &Path) -> Git {
        self.pre.push(format!("--git-dir={}", dir.display()));
        self
    }
}

/// The line a save prints: `ptxp: saved 3 changed files before removing
/// worktree x: ptxp recover`.
pub fn line(s: &Saved) -> String {
    format!("ptxp: saved {} before {}: ptxp recover", s.m.summary(), s.m.what)
}

/// `ptxp git-guard <git args>` (the wrapper, before the real git): save,
/// print one line when something was saved, always exit 0.
pub fn guard(argv: &[String]) -> i32 {
    if matches!(std::env::var(OFF_ENV).as_deref(), Ok("0" | "off" | "no" | "false")) {
        return 0;
    }
    let Ok(cwd) = std::env::current_dir() else { return 0 };
    let real = std::env::var_os(REAL_ENV).map(PathBuf::from).filter(|p| p.is_file()).unwrap_or_else(|| PathBuf::from(REAL_GIT));
    for s in save_all(argv, &cwd, &real, &root()) {
        eprintln!("{}", line(&s));
    }
    // `worktree remove`: the worktree's placed folders (bind mounts from the
    // scratch disk) let go first, so git can delete their mount points.
    if let Some(inv) = parse(argv, &cwd) {
        if inv.sub == "worktree" && inv.args.first().map(String::as_str) == Some("remove") {
            if let Some(p) = inv.args[1..].iter().find(|a| !a.starts_with('-')) {
                let p = if Path::new(p).is_absolute() { PathBuf::from(p) } else { inv.cwd.join(p) };
                crate::placement::release_under(&std::fs::canonicalize(&p).unwrap_or(p));
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn global_options_and_the_subcommand() {
        let i = parse(&v("-C sub -c a.b=c --git-dir=x --no-pager worktree remove --force wt"), Path::new("/r")).unwrap();
        assert_eq!(i.cwd, Path::new("/r/sub"));
        assert_eq!(i.pre, v("-c a.b=c --git-dir=x"));
        assert_eq!((i.sub.as_str(), i.args.clone()), ("worktree", v("remove --force wt")));
        let j = parse(&v("-C /a -C b --work-tree w status"), Path::new("/r")).unwrap();
        assert_eq!((j.cwd.as_path(), j.pre.clone(), j.sub.as_str()), (Path::new("/a/b"), v("--work-tree=w"), "status"));
        assert_eq!(parse(&v("--version"), Path::new("/")), None);
    }

    #[test]
    fn split_reads_bundled_flags_values_and_dashdash() {
        let s = Split::new("clean", &v("-fdx -e keep -- a b"));
        assert!(s.has(&["-f"]) && s.has(&["-d"]) && s.has(&["-x"]));
        assert_eq!(s.value(&["-e"]).as_deref(), Some("keep"));
        assert_eq!((s.pos.clone(), s.after.clone(), s.dashdash), (vec![], v("a b"), true));
        let c = Split::new("checkout", &v("-B topic origin/main"));
        assert_eq!((c.value(&["-B"]).as_deref(), c.pos.clone()), (Some("topic"), v("origin/main")));
        let r = Split::new("restore", &v("--source=HEAD~2 --staged --worktree f"));
        assert_eq!((r.value(&["--source"]).as_deref(), r.pos.clone()), (Some("HEAD~2"), v("f")));
        assert_eq!(Split::new("branch", &v("-Df x")).opts.len(), 2);
    }

    #[test]
    fn aliases_split_like_git() {
        assert_eq!(split_words("checkout -f"), v("checkout -f"));
        assert_eq!(split_words(r#"commit -m "a b" 'c d' e\ f"#), vec!["commit", "-m", "a b", "c d", "e f"]);
        assert_eq!(split_words("  "), Vec::<String>::new());
    }

    #[test]
    fn the_gits_of_a_shell_alias() {
        assert_eq!(shell_gits("git reset --hard && git clean -fdx"), vec![v("reset --hard"), v("clean -fdx")]);
        assert_eq!(shell_gits("f() { git worktree remove --force \"$1\"; }; f"), vec![vec!["worktree".to_string(), "remove".into(), "--force".into(), "$1".into()]]);
        assert_eq!(shell_gits("cd sub && GIT_TRACE=0 git checkout -- . | cat"), vec![v("checkout -- .")]);
        assert_eq!(shell_gits("echo git is great; gitk"), Vec::<Vec<String>>::new());
    }

    #[test]
    fn names_are_safe_for_paths_and_refs() {
        assert_eq!(safe_name("feat/x y"), "feat-x-y");
        assert_eq!(safe_name("..a..b.lock"), "a.b");
        assert_eq!(safe_name(""), "x");
        assert_eq!(repo_name(Path::new("/work/platinum/.git")), "platinum");
        assert_eq!(repo_name(Path::new("/srv/bare.git")), "bare");
    }

    #[test]
    fn junk_is_what_cleanup_sh_calls_rebuildable() {
        for j in ["node_modules", "a/node_modules/", "target", "x.tsbuildinfo", "deep/.next"] {
            assert!(junk(j), "{j}");
        }
        for k in [".env", "src/main.rs", "notes.md", ".env.local"] {
            assert!(!junk(k), "{k}");
        }
        // The same list as the box's cleanup (one place to add a toolchain's output).
        let sh = include_str!("cleanup.sh");
        for d in ["node_modules", "target", ".venv", "zig-cache", "vendor", "storybook-static"] {
            assert!(sh.contains(d), "{d}");
        }
    }

    #[test]
    fn unquote_reads_c_quoted_paths() {
        assert_eq!(unquote(r#""a\tb\\c\"d""#), "a\tb\\c\"d");
        assert_eq!(unquote(r#""\303\244.txt""#), "ä.txt");
        assert_eq!(unquote("plain name"), "plain name");
    }

    #[test]
    fn the_wrapper_is_valid_sh() {
        let w = wrapper("/usr/bin/git", "/usr/local/bin/ptxp");
        let o = Command::new("sh").arg("-n").arg("-c").arg(&w).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert!(w.starts_with("#!/bin/sh\n") && w.contains("g=/usr/bin/git\n") && w.contains("PTXP_REAL_GIT=$g /usr/local/bin/ptxp git-guard \"$@\" </dev/null"));
    }
}
