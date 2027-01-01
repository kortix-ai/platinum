//! The git safety net end to end: real git in temporary repositories, run
//! through the wrapper box setup writes (`/usr/local/bin/git`) and this
//! build's `ptxp git-guard`, then put back with `ptxp recover`.
//!
//! Each test has its own HOME, global git config (none of this computer's
//! aliases or hooks), recover root and a bare "origin" so branches can be
//! pushed or not.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::io::Write as _;
use std::time::{Duration, Instant};

struct Fx {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    bin: PathBuf,
    real: PathBuf,
    rec: PathBuf,
    /// The main worktree of `repo`, cloned from `origin`.
    repo: PathBuf,
}

fn real_git() -> PathBuf {
    let path = std::env::var_os("PATH").unwrap_or_default();
    // Never a safety-net wrapper already on PATH (a run of these tests through one).
    std::env::split_paths(&path).map(|d| d.join("git")).find(|p| p.is_file() && !std::fs::read(p).is_ok_and(|b| { let m: &[u8] = b"ptxp: git with a safety net"; b.windows(m.len()).any(|w| w == m) })).expect("git on PATH")
}

impl Fx {
    fn new() -> Fx {
        let tmp = tempfile::tempdir().unwrap();
        // Canonical: macOS's /var is /private/var, and git prints real paths.
        let root = tmp.path().canonicalize().unwrap();
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let real = real_git();
        let w = ptxp::gitnet::wrapper(&real.to_string_lossy(), env!("CARGO_BIN_EXE_ptxp"));
        std::fs::write(bin.join("git"), w).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("git"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::create_dir_all(root.join("home")).unwrap();
        std::fs::write(root.join("gitconfig"), "[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n[protocol \"file\"]\n\tallow = always\n").unwrap();
        let fx = Fx { rec: root.join("recovered"), repo: root.join("work/repo"), _tmp: tmp, root, bin, real };
        fx.real(&fx.root, &["init", "-q", "--bare", "origin.git"]);
        std::fs::create_dir_all(fx.root.join("work")).unwrap();
        fx.real(&fx.root.join("work"), &["clone", "-q", "../origin.git", "repo"]);
        fx.write("README.md", "hello\n");
        fx.write(".gitignore", ".env\nnode_modules/\n*.log\n");
        fx.write("src/a.txt", "a1\n");
        fx.real(&fx.repo, &["add", "-A"]);
        fx.real(&fx.repo, &["commit", "-qm", "base"]);
        fx.real(&fx.repo, &["push", "-q", "origin", "HEAD:main"]);
        fx.real(&fx.repo, &["branch", "-q", "--set-upstream-to=origin/main"]);
        fx
    }

    fn env(&self, c: &mut Command) {
        let path = format!("{}:{}", self.bin.display(), std::env::var("PATH").unwrap_or_default());
        c.env("PATH", path)
            .env("HOME", self.root.join("home"))
            .env("GIT_CONFIG_GLOBAL", self.root.join("gitconfig"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("PTXP_RECOVER_DIR", &self.rec)
            .env("XDG_CONFIG_HOME", self.root.join("home/.config"))
            .env("PTXP_NO_METRICS", "1")
            .env_remove("PTXP_GIT_GUARD")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE");
    }

    /// git through the wrapper (what a shell or agent on a box runs).
    fn git(&self, dir: &Path, args: &[&str]) -> Output {
        let mut c = Command::new(self.bin.join("git"));
        self.env(&mut c);
        c.current_dir(dir).args(args).stdin(Stdio::null()).output().unwrap()
    }

    /// The real git, for setting a scene.
    fn real(&self, dir: &Path, args: &[&str]) -> String {
        let mut c = Command::new(&self.real);
        self.env(&mut c);
        let o = c.current_dir(dir).args(args).env("PTXP_GIT_GUARD", "0").stdin(Stdio::null()).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).into_owned()
    }

    fn ptxp(&self, dir: &Path, args: &[&str]) -> Output {
        let mut c = Command::new(env!("CARGO_BIN_EXE_ptxp"));
        self.env(&mut c);
        c.current_dir(dir).args(args).stdin(Stdio::null()).output().unwrap()
    }

    fn write(&self, rel: &str, s: &str) {
        write(&self.repo.join(rel), s);
    }

    fn saves(&self) -> Vec<ptxp::recover::Entry> {
        ptxp::recover::list(&self.rec)
    }

    fn refs(&self) -> Vec<String> {
        self.real(&self.repo, &["for-each-ref", "--format=%(refname)", "refs/ptxp-recovered"]).lines().map(String::from).collect()
    }
}

fn write(p: &Path, s: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

fn read(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

fn ok(o: &Output) -> &Output {
    assert!(o.status.success(), "exit {:?}: {}", o.status.code(), stderr(o));
    o
}

#[test]
fn a_dirty_worktree_force_removed_comes_back() {
    let fx = Fx::new();
    let wt = fx.root.join("work/repo-feat");
    fx.real(&fx.repo, &["worktree", "add", "-q", "-b", "feat", wt.to_str().unwrap()]);
    write(&wt.join("src/a.txt"), "a2 changed\n");
    write(&wt.join("notes/new file.md"), "untracked, with a space\n");
    write(&wt.join(".env"), "SECRET=only-here\n");
    write(&wt.join("node_modules/pkg/index.js"), "rebuildable\n");
    write(&wt.join("debug.log"), "rebuildable\n");
    std::fs::remove_file(wt.join("README.md")).unwrap();

    let o = fx.git(&fx.repo, &["worktree", "remove", "--force", wt.to_str().unwrap()]);
    ok(&o);
    assert!(!wt.exists(), "git ran as asked");
    let e = stderr(&o);
    assert_eq!(e.lines().count(), 1, "one line: {e}");
    assert!(e.starts_with("ptxp: saved 2 changed files, 1 untracked file, 1 ignored file before removing worktree "), "{e}");
    assert!(e.trim_end().ends_with(": ptxp recover"), "{e}");

    let saves = fx.saves();
    assert_eq!(saves.len(), 1);
    let m = &saves[0].m;
    assert_eq!((m.branch.as_deref(), m.worktree.as_deref()), (Some("feat"), Some(wt.to_str().unwrap())));
    assert!(m.skipped.iter().any(|s| s.path.starts_with("node_modules")) && m.skipped.iter().any(|s| s.path == "debug.log"), "{:?}", m.skipped);
    assert!(saves[0].dir.join("changes.patch").is_file());
    assert_eq!(fx.refs().len(), 1, "the worktree's HEAD, as a ref");

    // Listed, then put back: the worktree again, on its branch, with its files.
    let l = ok(&fx.ptxp(&fx.repo, &["recover"])).stdout.clone();
    assert!(String::from_utf8_lossy(&l).contains("removing worktree"), "{}", String::from_utf8_lossy(&l));
    let r = fx.ptxp(&fx.repo, &["recover", "1"]);
    ok(&r);
    assert!(String::from_utf8_lossy(&r.stdout).contains("worktree made again"), "{}", String::from_utf8_lossy(&r.stdout));
    assert_eq!(read(&wt.join("src/a.txt")), "a2 changed\n");
    assert_eq!(read(&wt.join("notes/new file.md")), "untracked, with a space\n");
    assert_eq!(read(&wt.join(".env")), "SECRET=only-here\n");
    assert!(!wt.join("README.md").exists(), "deleted again");
    assert!(!wt.join("node_modules").exists());
    assert_eq!(fx.real(&wt, &["symbolic-ref", "--short", "HEAD"]).trim(), "feat");

    // A branch that held only pushed commits is not kept when deleted; its
    // worktree still comes back on a branch of that name.
    let wt2 = fx.root.join("work/repo-pushed");
    fx.real(&fx.repo, &["worktree", "add", "-q", "-b", "pushed-only", wt2.to_str().unwrap()]);
    write(&wt2.join("note.txt"), "untracked\n");
    ok(&fx.git(&fx.repo, &["worktree", "remove", "--force", wt2.to_str().unwrap()]));
    let o = fx.git(&fx.repo, &["branch", "-D", "pushed-only"]);
    ok(&o);
    assert_eq!(stderr(&o).lines().filter(|l| l.starts_with("ptxp")).count(), 0, "{}", stderr(&o));
    ok(&fx.ptxp(&fx.repo, &["recover", "1"]));
    assert_eq!(fx.real(&wt2, &["symbolic-ref", "--short", "HEAD"]).trim(), "pushed-only");
    assert_eq!(read(&wt2.join("note.txt")), "untracked\n");
}

#[test]
fn a_clean_worktree_removed_saves_nothing_and_says_nothing() {
    let fx = Fx::new();
    let wt = fx.root.join("work/repo-clean");
    fx.real(&fx.repo, &["worktree", "add", "-q", "-b", "clean", wt.to_str().unwrap()]);
    // An env file copied from the main worktree and build output: no data of its own.
    write(&fx.repo.join(".env"), "SHARED=1\n");
    write(&wt.join(".env"), "SHARED=1\n");
    write(&wt.join("node_modules/x.js"), "x\n");
    let o = fx.git(&fx.repo, &["worktree", "remove", "--force", wt.to_str().unwrap()]);
    ok(&o);
    assert_eq!(stderr(&o), "");
    assert!(fx.saves().is_empty() && fx.refs().is_empty() && !fx.rec.join("x").exists());

    // Without --force on a dirty worktree git refuses: nothing is lost, nothing saved.
    let wt2 = fx.root.join("work/repo-dirty");
    fx.real(&fx.repo, &["worktree", "add", "-q", "-b", "dirty", wt2.to_str().unwrap()]);
    write(&wt2.join("src/a.txt"), "changed\n");
    let o = fx.git(&fx.repo, &["worktree", "remove", wt2.to_str().unwrap()]);
    assert!(!o.status.success() && !stderr(&o).contains("ptxp"), "{}", stderr(&o));
    assert!(fx.saves().is_empty());
}

#[test]
fn a_worktree_by_its_name_and_a_detached_commit_only_it_held() {
    let fx = Fx::new();
    let wt = fx.root.join("work/.claude/worktrees/agent-1");
    fx.real(&fx.repo, &["worktree", "add", "-q", "--detach", wt.to_str().unwrap()]);
    write(&wt.join("src/a.txt"), "agent work\n");
    fx.real(&wt, &["commit", "-qam", "agent commit on no branch"]);
    let sha = fx.real(&wt, &["rev-parse", "HEAD"]).trim().to_string();
    let o = fx.git(&fx.repo, &["worktree", "remove", "-f", "agent-1"]);
    ok(&o);
    assert!(stderr(&o).contains("1 commit no branch holds"), "{}", stderr(&o));
    let refs = fx.real(&fx.repo, &["for-each-ref", "--format=%(objectname) %(refname)", "refs/ptxp-recovered"]);
    assert!(refs.contains(&sha), "{refs}");
    ok(&fx.ptxp(&fx.repo, &["recover", "last"]));
    let b = fx.real(&fx.repo, &["branch", "--list", "recovered/*", "--format=%(refname:short) %(objectname)"]);
    assert!(b.contains(&sha), "{b}");
}

#[test]
fn branch_delete_keeps_only_unpushed_tips() {
    let fx = Fx::new();
    // 60 branches: 20 pushed as they are, 40 with a commit of their own.
    let mut names = Vec::new();
    for i in 0..60 {
        let n = format!("b{i:02}");
        fx.real(&fx.repo, &["branch", &n]);
        if i >= 20 {
            fx.real(&fx.repo, &["checkout", "-q", &n]);
            fx.write("src/a.txt", &format!("{n}\n"));
            fx.real(&fx.repo, &["commit", "-qam", &n]);
        } else {
            fx.real(&fx.repo, &["push", "-q", "origin", &n]);
        }
        names.push(n);
    }
    fx.real(&fx.repo, &["checkout", "-q", "main"]);
    let mut args = vec!["branch", "-D"];
    args.extend(names.iter().map(String::as_str));
    let t = Instant::now();
    let o = fx.git(&fx.repo, &args);
    let took = t.elapsed();
    ok(&o);
    eprintln!("branch -D of 60 branches (40 unpushed): {took:?}");
    assert!(stderr(&o).contains("ptxp: saved 40 unpushed branches before git branch -D"), "{}", stderr(&o));
    assert_eq!(fx.real(&fx.repo, &["branch", "--list", "b*"]).trim(), "", "all deleted");
    assert_eq!(fx.refs().len(), 40);
    // Pushed only: nothing.
    fx.real(&fx.repo, &["branch", "pushed"]);
    fx.real(&fx.repo, &["push", "-q", "origin", "pushed"]);
    let o = fx.git(&fx.repo, &["branch", "-d", "--force", "pushed"]);
    ok(&o);
    assert_eq!(stderr(&o), "");
    // Back: every deleted unpushed branch at its tip.
    ok(&fx.ptxp(&fx.repo, &["recover", "last"]));
    for n in &names[20..] {
        let msg = fx.real(&fx.repo, &["log", "-1", "--format=%s", n]);
        assert_eq!(msg.trim(), n);
    }
}

#[test]
fn reset_hard_keeps_changes_staged_files_and_commits_left_behind() {
    let fx = Fx::new();
    fx.write("src/b.txt", "b\n");
    fx.real(&fx.repo, &["add", "src/b.txt"]);
    fx.real(&fx.repo, &["commit", "-qm", "local only"]);
    let local = fx.real(&fx.repo, &["rev-parse", "HEAD"]).trim().to_string();
    fx.write("src/a.txt", "edited\n");
    fx.write("src/staged-new.txt", "staged, never committed\n");
    fx.real(&fx.repo, &["add", "src/staged-new.txt"]);
    fx.write("untracked.txt", "reset --hard keeps me\n");
    let o = fx.git(&fx.repo, &["reset", "--hard", "origin/main"]);
    ok(&o);
    let e = stderr(&o);
    assert!(e.contains("2 changed files") && e.contains("1 commit no branch holds") && e.contains("before git reset --hard origin/main"), "{e}");
    assert_eq!(read(&fx.repo.join("src/a.txt")), "a1\n", "git ran as asked");
    assert_eq!(read(&fx.repo.join("untracked.txt")), "reset --hard keeps me\n");
    let s = &fx.saves()[0];
    assert!(s.m.files.iter().all(|f| f.path != "untracked.txt"), "an untracked file the reset keeps is not copied");
    let r = fx.ptxp(&fx.repo, &["recover", "1"]);
    ok(&r);
    assert_eq!(read(&fx.repo.join("src/a.txt")), "edited\n");
    assert_eq!(read(&fx.repo.join("src/staged-new.txt")), "staged, never committed\n");
    let b = fx.real(&fx.repo, &["branch", "--list", "recovered/*", "--format=%(objectname)"]);
    assert_eq!(b.trim(), local);
}

#[test]
fn a_reset_hard_over_untracked_files_the_target_has_keeps_them() {
    let fx = Fx::new();
    fx.real(&fx.repo, &["checkout", "-q", "-b", "other"]);
    fx.write("conf.toml", "committed on other\n");
    fx.real(&fx.repo, &["add", "conf.toml"]);
    fx.real(&fx.repo, &["commit", "-qm", "conf"]);
    fx.real(&fx.repo, &["push", "-q", "origin", "other"]);
    fx.real(&fx.repo, &["checkout", "-q", "main"]);
    fx.write("conf.toml", "my local, untracked\n");
    let o = fx.git(&fx.repo, &["reset", "--hard", "other"]);
    ok(&o);
    assert!(stderr(&o).contains("1 untracked file"), "{}", stderr(&o));
    assert_eq!(read(&fx.repo.join("conf.toml")), "committed on other\n");
    ok(&fx.ptxp(&fx.repo, &["recover", "1"]));
    // Its place holds the reset's version (tracked, unchanged): the saved one goes back.
    assert_eq!(read(&fx.repo.join("conf.toml")), "my local, untracked\n");
}

#[test]
fn clean_fdx_keeps_untracked_and_own_ignored_files() {
    let fx = Fx::new();
    let sub = fx.repo.join("src");
    fx.write("scratch/plan.md", "untracked plan\n");
    fx.write(".env", "TOKEN_NAME_ONLY=1\n");
    fx.write("node_modules/big/x.js", "rebuildable\n");
    fx.write("src/gen.txt", "untracked in src\n");
    // Not ignored, so maybe someone's work: kept whatever its name; ignored build output is not.
    fx.write("build/notes.txt", "an untracked build folder\n");
    std::fs::OpenOptions::new().append(true).open(fx.repo.join(".gitignore")).unwrap().write_all(b"target/\n").unwrap();
    fx.real(&fx.repo, &["commit", "-qam", "ignore target"]);
    fx.write("target/debug/big.bin", "rebuildable\n");
    // From a subdirectory, with git's own paths relative to it.
    let o = fx.git(&sub, &["clean", "-fdx", ".."]);
    ok(&o);
    let e = stderr(&o);
    assert!(e.contains("3 untracked files, 1 ignored file") && e.contains("before git clean -fdx .."), "{e}");
    assert!(!fx.repo.join("scratch").exists() && !fx.repo.join(".env").exists() && !fx.repo.join("node_modules").exists());
    let s = &fx.saves()[0];
    assert!(s.m.skipped.iter().any(|x| x.path.starts_with("node_modules")) && s.m.skipped.iter().any(|x| x.path.starts_with("target")), "{:?}", s.m.skipped);
    // Copied out elsewhere first (no repository touched), then put back.
    let out = fx.root.join("out");
    ok(&fx.ptxp(&fx.repo, &["recover", "1", "--to", out.to_str().unwrap()]));
    assert_eq!(read(&out.join("scratch/plan.md")), "untracked plan\n");
    assert!(!fx.repo.join("scratch").exists());
    ok(&fx.ptxp(&fx.repo, &["recover", "1"]));
    assert_eq!(read(&fx.repo.join("scratch/plan.md")), "untracked plan\n");
    assert_eq!(read(&fx.repo.join(".env")), "TOKEN_NAME_ONLY=1\n");
    assert_eq!(read(&fx.repo.join("src/gen.txt")), "untracked in src\n");
    assert_eq!(read(&fx.repo.join("build/notes.txt")), "an untracked build folder\n");
    assert!(!fx.repo.join("target").exists());
    // A dry run and a refused clean (no -f) keep nothing.
    fx.write("scratch/again.md", "x\n");
    ok(&fx.git(&fx.repo, &["clean", "-nd"]));
    let o = fx.git(&fx.repo, &["clean", "-d"]);
    assert!(!o.status.success());
    assert_eq!(fx.saves().len(), 1);
}

#[test]
fn checkout_and_restore_of_changed_files_keep_them() {
    let fx = Fx::new();
    fx.write("src/a.txt", "edit 1\n");
    fx.write("README.md", "readme edit\n");
    let o = fx.git(&fx.repo, &["checkout", "--", "src"]);
    ok(&o);
    assert!(stderr(&o).contains("saved 1 changed file before git checkout -- src"), "{}", stderr(&o));
    assert_eq!(read(&fx.repo.join("README.md")), "readme edit\n", "outside the pathspec: untouched");
    let o = fx.git(&fx.repo, &["restore", "."]);
    ok(&o);
    assert!(stderr(&o).contains("saved 1 changed file before git restore ."), "{}", stderr(&o));
    // `git checkout .` and `git checkout -f` too.
    fx.write("src/a.txt", "edit 2\n");
    ok(&fx.git(&fx.repo, &["checkout", "."]));
    fx.write("src/a.txt", "edit 3\n");
    ok(&fx.git(&fx.repo, &["checkout", "-f", "main"]));
    assert_eq!(fx.saves().len(), 4);
    // A branch switch that carries changes along loses nothing: no save.
    fx.write("src/a.txt", "edit 4\n");
    fx.real(&fx.repo, &["branch", "side"]);
    let o = fx.git(&fx.repo, &["checkout", "side"]);
    ok(&o);
    assert!(!stderr(&o).contains("ptxp"), "{}", stderr(&o));
    assert_eq!(fx.saves().len(), 4);
    // Each comes back; with a newer edit in place, beside it.
    ok(&fx.ptxp(&fx.repo, &["recover", "4"]));
    assert_eq!(read(&fx.repo.join("src/a.txt")), "edit 4\n", "the newer edit stays");
    assert_eq!(read(&fx.repo.join("src/a.txt.recovered")), "edit 1\n");
}

#[test]
fn stash_drop_and_clear_come_back_on_the_stash_list() {
    let fx = Fx::new();
    for i in 0..3 {
        fx.write("src/a.txt", &format!("stash {i}\n"));
        fx.real(&fx.repo, &["stash", "push", "-q", "-m", &format!("s{i}")]);
    }
    let o = fx.git(&fx.repo, &["stash", "drop"]);
    ok(&o);
    assert!(stderr(&o).contains("saved 1 stash before git stash drop"), "{}", stderr(&o));
    let o = fx.git(&fx.repo, &["stash", "clear"]);
    ok(&o);
    assert!(stderr(&o).contains("saved 2 stashes before git stash clear"), "{}", stderr(&o));
    assert_eq!(fx.real(&fx.repo, &["stash", "list"]), "");
    ok(&fx.ptxp(&fx.repo, &["recover", "1"]));
    ok(&fx.ptxp(&fx.repo, &["recover", "2"]));
    let l = fx.real(&fx.repo, &["stash", "list", "--format=%gs"]);
    for s in ["s0", "s1", "s2"] {
        assert!(l.contains(s), "{l}");
    }
}

#[test]
fn aliases_switches_and_the_off_switch() {
    let fx = Fx::new();
    fx.real(&fx.repo, &["config", "alias.nuke", "reset --hard"]);
    fx.write("src/a.txt", "x\n");
    let o = fx.git(&fx.repo, &["nuke"]);
    ok(&o);
    assert!(stderr(&o).contains("saved 1 changed file before git reset --hard"), "{}", stderr(&o));
    // A `!` alias runs git with git's own exec path first on PATH (not the
    // wrapper): its git commands are guarded from the alias line.
    fx.real(&fx.repo, &["config", "alias.wipe", "!git reset --hard && git clean -fd"]);
    fx.write("src/a.txt", "via shell alias\n");
    fx.write("scratch.txt", "untracked\n");
    let o = fx.git(&fx.repo.join("src"), &["wipe"]);
    ok(&o);
    let e = stderr(&o);
    assert!(e.contains("saved 1 changed file before git reset --hard") && e.contains("saved 1 untracked file before git clean -fd"), "{e}");
    assert_eq!(fx.saves().len(), 3);
    fx.write("src/a.txt", "y\n");
    let mut c = Command::new(fx.bin.join("git"));
    fx.env(&mut c);
    let o = c.current_dir(&fx.repo).args(["reset", "--hard"]).env("PTXP_GIT_GUARD", "0").output().unwrap();
    ok(&o);
    assert_eq!(stderr(&o), "");
    assert_eq!(fx.saves().len(), 3);
    // switch --discard-changes and rm -f.
    fx.write("src/a.txt", "z\n");
    ok(&fx.git(&fx.repo, &["switch", "--discard-changes", "main"]));
    fx.write("src/a.txt", "w\n");
    ok(&fx.git(&fx.repo, &["rm", "-qf", "src/a.txt"]));
    assert_eq!(fx.saves().len(), 5);
}

#[test]
fn worktree_prune_keeps_a_gone_worktrees_commit() {
    let fx = Fx::new();
    let wt = fx.root.join("work/gone");
    fx.real(&fx.repo, &["worktree", "add", "-q", "--detach", wt.to_str().unwrap()]);
    write(&wt.join("src/a.txt"), "only in a detached commit\n");
    fx.real(&wt, &["commit", "-qam", "detached work"]);
    let sha = fx.real(&wt, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::remove_dir_all(&wt).unwrap();
    let o = fx.git(&fx.repo, &["worktree", "prune"]);
    ok(&o);
    assert!(stderr(&o).contains("1 commit no branch holds"), "{}", stderr(&o));
    assert!(fx.real(&fx.repo, &["for-each-ref", "--format=%(objectname)", "refs/ptxp-recovered"]).contains(&sha));
}

#[test]
fn the_wrapper_is_transparent() {
    let fx = Fx::new();
    let cmp = |dir: &Path, args: &[&str]| {
        let w = fx.git(dir, args);
        let mut c = Command::new(&fx.real);
        fx.env(&mut c);
        let r = c.current_dir(dir).args(args).stdin(Stdio::null()).output().unwrap();
        assert_eq!(w.status.code(), r.status.code(), "{args:?}");
        assert_eq!(w.stdout, r.stdout, "{args:?}");
        assert_eq!(w.stderr, r.stderr, "{args:?}");
        w
    };
    cmp(&fx.repo, &["log", "--format=%H %s"]);
    cmp(&fx.repo, &["rev-parse", "--verify", "no-such-ref"]);
    cmp(&fx.repo, &["status", "--porcelain"]);
    cmp(&fx.root, &["-C", "work/repo", "status", "-sb"]);
    cmp(&fx.root, &["-C", "work/repo", "-c", "core.abbrev=7", "log", "--oneline"]);
    cmp(&fx.repo, &["no-such-command"]);
    cmp(&fx.repo, &["worktree", "remove", "no-such-worktree"]);
    cmp(&fx.repo, &["branch", "-D", "no-such-branch"]);
    cmp(&fx.repo, &["checkout", "no-such-branch"]);
    cmp(&fx.repo, &["reset", "--hard", "no-such-rev"]);
    cmp(&fx.repo, &["--version"]);
    // Arguments with spaces and quotes, through a guarded and an unguarded command.
    fx.write("a file.txt", "x\n");
    ok(&fx.git(&fx.repo, &["add", "a file.txt"]));
    ok(&fx.git(&fx.repo, &["commit", "-qm", "a message with  two spaces and \"quotes\""]));
    assert_eq!(fx.real(&fx.repo, &["log", "-1", "--format=%s"]).trim_end(), "a message with  two spaces and \"quotes\"");
    fx.write("a file.txt", "y\n");
    ok(&fx.git(&fx.repo, &["checkout", "--", "a file.txt"]));
    assert_eq!(read(&fx.repo.join("a file.txt")), "x\n");
    assert!(fx.saves()[0].m.files.iter().any(|f| f.path == "a file.txt"));
    // stdin reaches git; GIT_DIR from the environment is honoured.
    let piped = |bin: &Path| {
        let mut c = Command::new(bin);
        fx.env(&mut c);
        let mut ch = c.current_dir(&fx.root).args(["hash-object", "--stdin"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        use std::io::Write;
        ch.stdin.take().unwrap().write_all(b"piped\n").unwrap();
        ch.wait_with_output().unwrap().stdout
    };
    assert_eq!(piped(&fx.bin.join("git")), piped(&fx.real));
    assert_eq!(piped(&fx.real).len(), 41);
    let mut c = Command::new(fx.bin.join("git"));
    fx.env(&mut c);
    let o = c.current_dir(&fx.root).env("GIT_DIR", fx.repo.join(".git")).args(["rev-parse", "--absolute-git-dir"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), fx.repo.join(".git").to_str().unwrap());
    // A reset --hard with GIT_DIR and GIT_WORK_TREE set is guarded in that repository.
    fx.write("src/a.txt", "via env\n");
    let mut c = Command::new(fx.bin.join("git"));
    fx.env(&mut c);
    let o = c.current_dir(&fx.root).env("GIT_DIR", fx.repo.join(".git")).env("GIT_WORK_TREE", &fx.repo).args(["reset", "-q", "--hard"]).output().unwrap();
    ok(&o);
    assert!(stderr(&o).contains("saved 1 changed file"), "{}", stderr(&o));
    assert_eq!(read(&fx.repo.join("src/a.txt")), "a1\n");
}

fn median(mut v: Vec<Duration>) -> Duration {
    v.sort();
    v[v.len() / 2]
}

#[test]
fn overhead() {
    let fx = Fx::new();
    let time = |bin: &Path, args: &[&str], n: usize| {
        let mut v = Vec::new();
        for _ in 0..n {
            let mut c = Command::new(bin);
            fx.env(&mut c);
            c.current_dir(&fx.repo).args(args).stdout(Stdio::null()).stderr(Stdio::null());
            let t = Instant::now();
            assert!(c.status().unwrap().success());
            v.push(t.elapsed());
        }
        median(v)
    };
    let w = fx.bin.join("git");
    let n = 40;
    let real = time(&fx.real, &["rev-parse", "HEAD"], n);
    let plain = time(&w, &["rev-parse", "HEAD"], n);
    let branch = time(&w, &["branch", "--show-current"], n);
    let guarded = time(&w, &["checkout", "--", "."], n);
    let guarded_real = time(&fx.real, &["checkout", "--", "."], n);
    let reset = time(&w, &["reset", "-q", "--hard"], n);
    let reset_real = time(&fx.real, &["reset", "-q", "--hard"], n);
    eprintln!("overhead (median of {n}): rev-parse real {real:?} wrapper {plain:?}; branch --show-current {branch:?}; checkout -- . (nothing to save) real {guarded_real:?} wrapper {guarded:?}; reset --hard (clean) real {reset_real:?} wrapper {reset:?}");
    assert!(fx.saves().is_empty(), "nothing to save: no copy");
    // Generous bounds (shared CI runners): the shape, not the exact numbers.
    assert!(plain < real + Duration::from_millis(15), "unguarded: one sh loop and an exec");
    assert!(guarded < guarded_real + Duration::from_millis(150), "a guarded command with nothing to save");
}
