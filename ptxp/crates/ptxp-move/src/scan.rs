//! Sizing what onboarding could bring, and the one walk both the scan and
//! the upload use. Reads no values: probes ask only whether a value exists.

use super::kinds::{Found, GenSource, Generated, HistoryWindow, Kind, DEFAULT_SKIP};
use std::collections::HashSet;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DAY_MS: u64 = 86_400_000;

/// Every kind with something present under `home`, walked in parallel
/// (one thread per kind) with presence probes alongside. Probes are
/// local and never read a value: `security find-generic-password` without
/// `-w`, `gh auth token` exit status (no network). Budget: 20k files < 1 s.
pub fn scan(home: &Path, window: HistoryWindow) -> Vec<Found> {
    scan_with(home, &super::kinds::registry(super::kinds::this_os()), window, super::sys::now_ms(), &probe)
}

/// [`scan`] over a given registry, clock and probe (tests).
pub fn scan_with(
    home: &Path,
    kinds: &[Kind],
    window: HistoryWindow,
    now_ms: u64,
    probe: &(dyn Fn(&Generated, &Path) -> Option<u64> + Sync),
) -> Vec<Found> {
    std::thread::scope(|s| {
        let jobs: Vec<_> = kinds
            .iter()
            .map(|kind| {
                s.spawn(move || {
                    // The probe (a subprocess for gh and the keychain) runs beside the walk.
                    let gen = s.spawn(move || kind.generated.iter().map(|g| (g.to, probe(g, home))).collect::<Vec<_>>());
                    let (mut files, mut bytes) = (0u64, 0u64);
                    let mut present: Vec<String> = kind.paths.iter().filter(|p| home.join(p.rel).symlink_metadata().is_ok()).map(|p| p.rel.to_string()).collect();
                    walk_kind_at(home, kind, window, now_ms, &mut |_, _, size, _, _| {
                        files += 1;
                        bytes += size;
                    });
                    for (to, hit) in gen.join().unwrap_or_default() {
                        if let Some(n) = hit {
                            present.push(to.to_string());
                            files += 1;
                            bytes += n;
                        }
                    }
                    (!present.is_empty()).then_some(Found {
                        kind: kind.id,
                        label: kind.label,
                        default_on: kind.default_on,
                        secret: kind.secret,
                        files,
                        bytes,
                        present,
                    })
                })
            })
            .collect();
        jobs.into_iter().filter_map(|j| j.join().ok().flatten()).collect()
    })
}

/// Would `g` produce a value? Some(bytes, 0 when unknown). Never reads a secret.
pub fn probe(g: &Generated, home: &Path) -> Option<u64> {
    use super::sys::{have, run};
    match g.source {
        GenSource::Keychain(service) => {
            let mac = cfg!(target_os = "macos");
            (mac && run("security", &["find-generic-password", "-s", service], None, Duration::from_secs(5), false).is_some()).then_some(0)
        }
        // `gh auth status` asks GitHub; the token's exit status is local.
        GenSource::GhHosts => (have("gh") && run("gh", &["auth", "token", "--hostname", "github.com"], None, Duration::from_secs(5), false).is_some()).then_some(0),
        GenSource::Gitconfig | GenSource::Aliases => super::collect::read(g, home).map(|v| v.len() as u64),
    }
}

/// Does `rel` (inside a kind's tree) move under the window?
pub fn keep_file(kind: &Kind, rel: &str, mtime_ms: u64, now_ms: u64, window: HistoryWindow) -> bool {
    if window == HistoryWindow::All || !kind.history.iter().any(|h| under(rel, h)) {
        return true;
    }
    // Memory is what the agent learned, not a session: it always moves.
    if rel.split('/').any(|c| c == "memory") {
        return true;
    }
    match window {
        HistoryWindow::Days(d) if d > 0 => mtime_ms >= now_ms.saturating_sub(u64::from(d) * DAY_MS),
        _ => false,
    }
}

/// `rel` is `prefix` or below it.
fn under(rel: &str, prefix: &str) -> bool {
    rel == prefix || (rel.len() > prefix.len() && rel.starts_with(prefix) && rel.as_bytes()[prefix.len()] == b'/')
}

/// Never moved, whatever a kind or `move-file` names: Docker Desktop's
/// contexts and helpers (every `docker` call on a box would fail), kortix's
/// worktree slot registry (bound to this computer's ports and paths; a box
/// keeps its own in `$KORTIX_HOME`), and toolchains built for this computer.
pub const HOME_NEVER: &[&str] = &[".docker", ".kortix/worktrees", ".bun", ".nvm", ".pyenv", ".opencode/bin", ".local/bin"];

/// `rel` (from the home) is under [`HOME_NEVER`].
pub fn never_moves(rel: &str) -> bool {
    let rel = rel.trim_start_matches('/');
    HOME_NEVER.iter().any(|n| under(rel, n))
}

fn skipped(kind: &Kind, rel: &str, name: &str) -> bool {
    DEFAULT_SKIP.contains(&name)
        || kind.skip.iter().any(|s| match s.strip_prefix("**/") {
            Some(n) => n == name,
            None => under(rel, s),
        })
}

/// Every regular file of `kind` that moves: (absolute source, volume path, size, mode, mtime ms).
/// Symlinks are not followed, except to a regular file and inside the kind's
/// `follow` directories; the source is then the target's canonical path.
pub fn walk_kind(home: &Path, kind: &Kind, window: HistoryWindow, visit: &mut dyn FnMut(&Path, &str, u64, u32, u64)) {
    walk_kind_at(home, kind, window, super::sys::now_ms(), visit)
}

pub fn walk_kind_at(home: &Path, kind: &Kind, window: HistoryWindow, now_ms: u64, visit: &mut dyn FnMut(&Path, &str, u64, u32, u64)) {
    for item in &kind.paths {
        if never_moves(item.rel) {
            continue;
        }
        let w = Walk { kind, window, now_ms, dst: item.dst(), src: item.rel };
        let mut seen = HashSet::new();
        w.entry(&home.join(item.rel), "", true, &mut seen, visit);
    }
}

struct Walk<'a> {
    kind: &'a Kind,
    window: HistoryWindow,
    now_ms: u64,
    dst: &'a str,
    /// The path item, from the home.
    src: &'a str,
}

fn mtime_ms(m: &std::fs::Metadata) -> u64 {
    (m.mtime().max(0) as u64) * 1000 + (m.mtime_nsec().max(0) as u64) / 1_000_000
}

impl Walk<'_> {
    fn file(&self, abs: &Path, rel: &str, m: &std::fs::Metadata, visit: &mut dyn FnMut(&Path, &str, u64, u32, u64)) {
        let t = mtime_ms(m);
        if !keep_file(self.kind, rel, t, self.now_ms, self.window) {
            return;
        }
        // A macOS binary cannot run on the box (`exec format error` for every
        // `claude`, `kortix`, `bunx` on PATH). Only executables are read.
        if m.mode() & 0o111 != 0 && super::portable::is_macho_file(abs) {
            return;
        }
        let dst = if rel.is_empty() { format!("/{}", self.dst) } else { format!("/{}/{rel}", self.dst) };
        visit(abs, &dst, m.len(), m.mode() & 0o777, t);
    }

    /// One path (a path item's root, or a directory entry); `follow`: a symlink
    /// to a directory here is walked as its target.
    fn entry(&self, abs: &Path, rel: &str, follow: bool, seen: &mut HashSet<(u64, u64)>, visit: &mut dyn FnMut(&Path, &str, u64, u32, u64)) {
        let Ok(m) = abs.symlink_metadata() else { return };
        let ft = m.file_type();
        if ft.is_file() {
            self.file(abs, rel, &m, visit);
        } else if ft.is_dir() {
            if seen.insert((m.dev(), m.ino())) {
                self.dir(abs, rel, seen, visit);
            }
        } else if ft.is_symlink() {
            let (Ok(t), Ok(real)) = (std::fs::metadata(abs), std::fs::canonicalize(abs)) else { return };
            if t.is_file() {
                self.file(&real, rel, &t, visit);
            } else if t.is_dir() && follow && seen.insert((t.dev(), t.ino())) {
                self.dir(&real, rel, seen, visit);
            }
        }
    }

    fn dir(&self, abs: &Path, rel: &str, seen: &mut HashSet<(u64, u64)>, visit: &mut dyn FnMut(&Path, &str, u64, u32, u64)) {
        let Ok(rd) = std::fs::read_dir(abs) else { return };
        let follow_here = self.kind.follow.contains(&rel);
        let mut ents: Vec<(String, PathBuf, std::fs::FileType)> = rd
            .flatten()
            .filter_map(|e| Some((e.file_name().into_string().ok()?, e.path(), e.file_type().ok()?)))
            .collect();
        // A stable order: the same tree always walks (and plans) the same way.
        ents.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, path, ft) in ents {
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if skipped(self.kind, &r, &name) {
                continue;
            }
            // Every [`HOME_NEVER`] entry is a folder: files need no check.
            if !ft.is_file() && never_moves(&format!("{}/{r}", self.src)) {
                continue;
            }
            if ft.is_file() {
                // The common case: one lstat for size and mtime.
                if let Ok(m) = path.symlink_metadata() {
                    self.file(&path, &r, &m, visit);
                }
            } else {
                // Directories go through `entry` too, so a followed link back
                // into the tree is walked once.
                self.entry(&path, &r, follow_here, seen, visit);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::kinds::{registry, KindId, PathItem};
    use super::*;
    use std::fs;

    fn kind(id: KindId) -> Kind {
        registry("linux").into_iter().find(|k| k.id == id).unwrap()
    }

    fn touch(p: &Path, body: &str, age_days: u64, now_ms: u64) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
        let t = std::time::UNIX_EPOCH + Duration::from_millis(now_ms - age_days * DAY_MS);
        fs::File::options().write(true).open(p).unwrap().set_modified(t).unwrap();
    }

    fn files(home: &Path, k: &Kind, w: HistoryWindow, now: u64) -> Vec<String> {
        let mut v = vec![];
        walk_kind_at(home, k, w, now, &mut |_, d, _, _, _| v.push(d.to_string()));
        v
    }

    #[test]
    fn history_window_keeps_recent_sessions_and_all_memory() {
        let k = kind(KindId::Claude);
        let now = 1_000 * DAY_MS;
        let d = 30;
        assert!(keep_file(&k, "settings.json", 0, now, HistoryWindow::None));
        assert!(keep_file(&k, "projects/-x/memory/notes.md", 0, now, HistoryWindow::None));
        assert!(!keep_file(&k, "projects/-x/s.jsonl", now, now, HistoryWindow::None));
        assert!(keep_file(&k, "projects/-x/s.jsonl", now - 29 * DAY_MS, now, HistoryWindow::Days(d)));
        assert!(!keep_file(&k, "projects/-x/s.jsonl", now - 31 * DAY_MS, now, HistoryWindow::Days(d)));
        assert!(keep_file(&k, "projects/-x/s.jsonl", 0, now, HistoryWindow::All));
        // A prefix is a path, not a string prefix.
        assert!(keep_file(&k, "projectsX/s.jsonl", 0, now, HistoryWindow::None));
    }

    #[test]
    fn walk_skips_caches_and_follows_skill_links() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let now = super::super::sys::now_ms();
        let c = home.join(".claude");
        touch(&c.join("settings.json"), "{}", 0, now);
        touch(&c.join("projects/-a/old.jsonl"), "x", 90, now);
        touch(&c.join("projects/-a/new.jsonl"), "x", 1, now);
        touch(&c.join("projects/-a/memory/m.md"), "m", 400, now);
        touch(&c.join("statsig/x"), "x", 0, now);
        touch(&c.join("plugins/cache/x"), "x", 0, now);
        touch(&c.join("x/node_modules/y.js"), "x", 0, now);
        // A skill named like a skipped top-level dir still moves: skips are paths.
        touch(&c.join("skills/debug/SKILL.md"), "s", 0, now);
        touch(&home.join("elsewhere/linked/SKILL.md"), "l", 0, now);
        std::os::unix::fs::symlink(home.join("elsewhere/linked"), c.join("skills/linked")).unwrap();
        std::os::unix::fs::symlink(home.join("elsewhere"), c.join("notfollowed")).unwrap();
        std::os::unix::fs::symlink(home.join("missing"), c.join("dangling")).unwrap();
        touch(&home.join("dotfiles/CLAUDE.md"), "c", 0, now);
        std::os::unix::fs::symlink(home.join("dotfiles/CLAUDE.md"), c.join("CLAUDE.md")).unwrap();
        // A link loop is walked once.
        std::os::unix::fs::symlink(c.join("skills"), c.join("skills/loop")).unwrap();
        touch(&home.join(".claude.json"), "{}", 0, now);

        let mut got = files(home, &kind(KindId::Claude), HistoryWindow::Days(30), now);
        got.sort();
        assert_eq!(
            got,
            [
                "/.claude.json",
                "/.claude/CLAUDE.md",
                "/.claude/projects/-a/memory/m.md",
                "/.claude/projects/-a/new.jsonl",
                "/.claude/settings.json",
                "/.claude/skills/debug/SKILL.md",
                "/.claude/skills/linked/SKILL.md",
            ]
        );
        // The link's source is its target.
        let mut src = None;
        walk_kind_at(home, &kind(KindId::Claude), HistoryWindow::All, now, &mut |a, d, _, _, _| {
            if d == "/.claude/skills/linked/SKILL.md" {
                src = Some(a.to_path_buf());
            }
        });
        assert_eq!(src.unwrap(), fs::canonicalize(home.join("elsewhere/linked/SKILL.md")).unwrap());
    }

    #[test]
    fn moved_paths_land_at_their_destination() {
        let tmp = tempfile::tempdir().unwrap();
        let now = super::super::sys::now_ms();
        touch(&tmp.path().join("Library/Preferences/.wrangler/config/default.toml"), "t", 0, now);
        let k = registry("macos").into_iter().find(|k| k.id == KindId::Cloudflare).unwrap();
        assert_eq!(files(tmp.path(), &k, HistoryWindow::All, now), ["/.config/.wrangler/config/default.toml"]);
        // A single-file path item lands at its own name.
        touch(&tmp.path().join(".npmrc"), "r", 0, now);
        assert_eq!(files(tmp.path(), &kind(KindId::Npm), HistoryWindow::All, now), ["/.npmrc"]);
    }

    #[test]
    fn desktop_skips_git_and_node_modules_at_any_depth() {
        let tmp = tempfile::tempdir().unwrap();
        let now = super::super::sys::now_ms();
        let d = tmp.path().join("Desktop");
        touch(&d.join("a/.git/HEAD"), "x", 0, now);
        touch(&d.join("a/b/node_modules/x"), "x", 0, now);
        touch(&d.join("a/b/keep.txt"), "x", 0, now);
        assert_eq!(files(tmp.path(), &kind(KindId::Desktop), HistoryWindow::All, now), ["/Desktop/a/b/keep.txt"]);
    }

    #[test]
    fn scan_reports_present_kinds_only() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let now = super::super::sys::now_ms();
        touch(&home.join(".codex/auth.json"), "{\"k\":1}", 0, now);
        touch(&home.join(".codex/log/x.log"), "x", 0, now);
        fs::write(home.join(".gitconfig"), "[user]\n\tname = Dev\n").unwrap();
        let no_values = |g: &Generated, h: &Path| match g.source {
            GenSource::Gitconfig | GenSource::Aliases => probe(g, h),
            _ => None,
        };
        let found = scan_with(home, &registry("linux"), HistoryWindow::All, now, &no_values);
        let ids: Vec<_> = found.iter().map(|f| f.kind).collect();
        assert_eq!(ids, [KindId::Codex, KindId::Git]);
        assert_eq!((found[0].files, found[0].bytes), (1, 7));
        assert_eq!(found[0].present, [".codex"]);
        assert_eq!(found[1].present, [".gitconfig"]);
        assert!(found[1].bytes > 0);
    }

    // Budget: a heavy home (20k files) scans in under a second.
    #[test]
    fn scan_of_20k_files_is_under_a_second() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        for (base, n) in [(".claude/projects", 8_000), (".codex/sessions", 6_000), ("Desktop/stuff", 6_000)] {
            for i in 0..n {
                let dir = home.join(base).join(format!("d{}", i / 100));
                if i % 100 == 0 {
                    fs::create_dir_all(&dir).unwrap();
                }
                fs::write(dir.join(format!("f{i}.jsonl")), "{}").unwrap();
            }
        }
        let mut kinds = registry("linux");
        for k in &mut kinds {
            if k.id == KindId::Desktop {
                k.paths = vec![PathItem { rel: "Desktop", to: None }];
            }
        }
        let t = std::time::Instant::now();
        let found = scan_with(home, &kinds, HistoryWindow::All, super::super::sys::now_ms(), &|_, _| None);
        let ms = t.elapsed().as_millis();
        eprintln!("scan of 20k files: {ms} ms");
        assert_eq!(found.iter().map(|f| f.files).sum::<u64>(), 20_000);
        assert!(ms < 1000, "scan took {ms} ms");
    }

    #[test]
    fn mac_binaries_and_never_moved_folders_stay_here() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let now = super::super::sys::now_ms();
        let c = home.join(".claude");
        touch(&c.join("settings.json"), "{}", 0, now);
        touch(&c.join("bin/tool.sh"), "#!/bin/sh\n", 0, now);
        fs::write(c.join("bin/native"), [0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]).unwrap();
        fs::write(c.join("bin/data.bin"), [0xcf, 0xfa, 0xed, 0xfe]).unwrap();
        for f in ["bin/tool.sh", "bin/native"] {
            fs::set_permissions(c.join(f), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut got = files(home, &kind(KindId::Claude), HistoryWindow::All, now);
        got.sort();
        // Not executable: data that happens to start like Mach-O still moves.
        assert_eq!(got, ["/.claude/bin/data.bin", "/.claude/bin/tool.sh", "/.claude/settings.json"]);
        assert!(never_moves(".docker/config.json") && never_moves("/.kortix/worktrees/registry.json") && never_moves(".local/bin"));
        assert!(!never_moves(".kortix/config.json") && !never_moves(".dockerx"));
        // A kind that names a never-moved folder walks nothing there.
        let mut k = kind(KindId::Pi);
        k.paths = vec![PathItem { rel: ".kortix", to: None }, PathItem { rel: ".docker", to: None }];
        touch(&home.join(".kortix/config.json"), "{}", 0, now);
        touch(&home.join(".kortix/worktrees/registry.json"), "{}", 0, now);
        touch(&home.join(".docker/config.json"), "{}", 0, now);
        assert_eq!(files(home, &k, HistoryWindow::All, now), ["/.kortix/config.json"]);
    }
}
