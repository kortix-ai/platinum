//! This computer's own half of `ptxp doctor --fix` and `ptxp verify --fix`:
//! everything that can break here and be repaired here, with no network
//! (so it works while Platinum, the box or the Wi-Fi does not).
//!
//! - **Files**: config.toml, credentials, ptxp.toml, boxes.json, link.json.
//!   A damaged one was kept aside at the start of this run (ptxp-api
//!   `state`); one ptxp cannot read gets its owner's read/write back.
//! - **Shell hook**: an older build's block, or one that lost its place,
//!   is rewritten as this build's (the on/off switch and folders kept).
//! - **Install**: a half-written update (`.ptxp.update.*`), a box build that
//!   is not a ptxp at all (cut short), each removed; the box builds are
//!   fetched again by the next setup.
//! - **Link**: the link daemon for your computer is running and on this
//!   build; else it is stopped and started again.
//! - **Locks**: a metrics-shipping lock left by a process that died.
use crate::doctor::CheckResult;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const FILES_ROW: &str = "Files on this computer";
pub const INSTALL_ROW: &str = "ptxp install";
pub const LINK_ROW: &str = "Link daemon";
pub const LOCKS_ROW: &str = "Locks";

/// The rows, and (with `fix`) a line per repair made.
pub fn local(fix: bool) -> (Vec<CheckResult>, Vec<String>) {
    let mut repaired = Vec::new();
    let rows = vec![
        files(fix, &mut repaired),
        hook(fix, &mut repaired),
        install(fix, &mut repaired),
        link(fix, &mut repaired),
        locks(fix, &mut repaired),
    ];
    (rows, repaired)
}

fn row(check: &str, ok: bool, detail: impl Into<String>, fix: impl Into<String>) -> CheckResult {
    CheckResult {
        check: check.into(),
        ok,
        detail: detail.into(),
        fix: if ok { String::new() } else { fix.into() },
    }
}

fn files(fix: bool, repaired: &mut Vec<String>) -> CheckResult {
    use ptxp_api::state::{inspect, Health, FILES};
    let dir = ptxp_api::paths::config_dir();
    let mut bad = Vec::new();
    for (name, kind) in FILES {
        let p = dir.join(name);
        match inspect(&p, kind) {
            Health::Unreadable(why) => {
                if fix && own_rw(&p) && matches!(inspect(&p, kind), Health::Good | Health::Missing)
                {
                    repaired.push(format!("{name}: readable again (it was: {why})"));
                } else {
                    bad.push(format!("{name}: {why}"));
                }
            }
            Health::Corrupt(why) => {
                // Moved aside at the start of this run; a second look means it
                // could not be (a read-only folder).
                bad.push(format!("{name}: {why}"));
            }
            Health::Missing | Health::Good => {}
        }
    }
    let kept: Vec<String> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.contains(".corrupt-"))
        .collect();
    let detail = if !bad.is_empty() {
        bad.join("; ")
    } else if kept.is_empty() {
        "every file reads".to_string()
    } else {
        format!(
            "every file reads (damaged copies kept: {})",
            kept.join(", ")
        )
    };
    row(
        FILES_ROW,
        bad.is_empty(),
        detail,
        format!("ptxp doctor --fix   (or: chmod -R u+rw {})", dir.display()),
    )
}

/// The owner's read and write back on `p` (a file this user owns).
fn own_rw(p: &Path) -> bool {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    // SAFETY: getuid has no failure mode.
    if m.uid() != unsafe { libc::getuid() } {
        return false;
    }
    let mode = m.permissions().mode() | 0o600;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).is_ok()
}

fn hook(fix: bool, repaired: &mut Vec<String>) -> CheckResult {
    let mut old = ptxp_term::hook::needs_update();
    if old && fix {
        match ptxp_term::hook::refresh() {
            Ok(files) if !files.is_empty() => {
                repaired.push(format!(
                    "shell hook: this build's block in {}",
                    files
                        .iter()
                        .map(|f| f.display().to_string())
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
                old = ptxp_term::hook::needs_update();
            }
            Ok(_) => old = ptxp_term::hook::needs_update(),
            Err(e) => {
                return row(
                    crate::doctor::HOOK_ROW,
                    false,
                    format!("could not rewrite the block: {e}"),
                    "ptxp hook install",
                )
            }
        }
    }
    let detail = if old {
        "an older build's block".to_string()
    } else {
        match ptxp_term::hook::state() {
            ptxp_term::hook::HookState::Absent => "not installed",
            ptxp_term::hook::HookState::Off => "this build's block, off",
            ptxp_term::hook::HookState::On => "this build's block, at the top",
        }
        .to_string()
    };
    row(
        crate::doctor::HOOK_ROW,
        !old,
        detail,
        "ptxp doctor --fix   (or: ptxp hook install)",
    )
}

/// Leftovers of an update cut short, beside `dir`'s binaries.
fn update_leftovers(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            let n = p
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            n.starts_with(".ptxp") && n.contains(".update.")
        })
        .collect()
}

fn install(fix: bool, repaired: &mut Vec<String>) -> CheckResult {
    let me = ptxp_api::build::Build::this();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.canonicalize().ok())
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let share = ptxp_api::paths::home().join(".local/share/ptxp");
    let mut problems = Vec::new();
    let mut left: Vec<PathBuf> = exe_dir.iter().flat_map(|d| update_leftovers(d)).collect();
    left.extend(update_leftovers(&share));
    if !left.is_empty() {
        if fix {
            let n = left
                .iter()
                .filter(|p| std::fs::remove_file(p).is_ok())
                .count();
            repaired.push(format!(
                "install: removed {n} file{} an update left half-written",
                if n == 1 { "" } else { "s" }
            ));
        } else {
            problems.push(format!(
                "{} half-written update file{}",
                left.len(),
                if left.len() == 1 { "" } else { "s" }
            ));
        }
    }
    for t in ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"] {
        let p = share.join(format!("ptxp-{t}"));
        let Ok(b) = std::fs::read(&p) else { continue };
        if ptxp_api::build::Build::of_binary(&b).is_none() {
            if fix && std::fs::remove_file(&p).is_ok() {
                repaired.push(format!("install: removed a broken box build ({t}); the next box setup fetches it again"));
            } else {
                problems.push(format!("the box build {t} is not a ptxp (cut short?)"));
            }
        }
    }
    let ok = problems.is_empty();
    let detail = if ok {
        format!("ptxp {} on this computer", me.label())
    } else {
        problems.join("; ")
    };
    row(
        INSTALL_ROW,
        ok,
        detail,
        format!(
            "ptxp doctor --fix   (a binary that will not run: {})",
            crate::update::manual(None)
        ),
    )
}

fn link(fix: bool, repaired: &mut Vec<String>) -> CheckResult {
    if std::env::var("PT_LINK").as_deref() == Ok("0") {
        return row(LINK_ROW, true, "off (PT_LINK=0)", "");
    }
    let Some(b) = ptxp_api::cache::cached(None) else {
        return row(
            LINK_ROW,
            true,
            "no computer on Platinum remembered here yet",
            "",
        );
    };
    let name = b.name.clone();
    let mut running = ptxp_link::daemon::running(&name);
    let was_running = running;
    if !running && fix {
        let _ = ptxp_link::daemon::stop(&name);
        if ptxp_link::daemon::ensure_with(&name, None).is_ok() {
            let until = std::time::Instant::now() + Duration::from_secs(3);
            while !ptxp_link::daemon::running(&name) && std::time::Instant::now() < until {
                std::thread::sleep(Duration::from_millis(100));
            }
            running = ptxp_link::daemon::running(&name);
            if running {
                repaired.push(format!(
                    "link: started again for {}",
                    ptxp_api::primary::label(&name)
                ));
            }
        }
    }
    let log = ptxp_api::paths::link_log(&name);
    let gave_up = std::fs::read_to_string(&log).ok().is_some_and(|t| {
        t.lines()
            .rev()
            .take(20)
            .any(|l| l.contains("it stays stopped"))
    });
    // Running is this computer's side only: the box's side too, or the row
    // says why not (it said "running" for a week while main's agent never
    // started, 2026-12-29).
    // (One just started is still preparing: its start is the row.)
    if running && was_running {
        let label = ptxp_api::primary::label(&name);
        let health = ptxp_api::ws::link_health(&name, Duration::from_secs(2));
        // No answer: a daemon of an older build (its own row says so).
        let Some(h) = health else { return row(LINK_ROW, true, format!("running for {label}"), "") };
        let (connected, line) = ptxp_link::daemon::status_line(&label, true, Some(&h));
        // A stopped box, or a first prepare under way: waiting, not broken.
        let waiting = h.get("box_running").and_then(|v| v.as_bool()) == Some(false) || h.get("preparing").and_then(|v| v.as_bool()) == Some(true);
        let fix = format!("ptxp link --stop && ptxp link   (prepares the link again; its log: {})", log.display());
        let detail = if connected { format!("running for {label}: {}", line.trim_start_matches("true · ")) } else { line };
        return row(LINK_ROW, connected || waiting, detail, fix);
    }
    let detail = if running {
        format!("running for {}", ptxp_api::primary::label(&name))
    } else if gave_up {
        format!(
            "stopped after crashing again and again (see {})",
            log.display()
        )
    } else {
        "not running (ports, /mac and ptxp local need it)".to_string()
    };
    row(
        LINK_ROW,
        running,
        detail,
        "ptxp doctor --fix   (or: ptxp link)",
    )
}

fn locks(fix: bool, repaired: &mut Vec<String>) -> CheckResult {
    let ship = ptxp_metrics::state_dir().join("ship.lock");
    let stale = std::fs::metadata(&ship)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age > Duration::from_secs(600));
    if stale && fix && std::fs::remove_file(&ship).is_ok() {
        repaired.push("locks: removed a metrics lock left by a process that died".into());
        return row(LOCKS_ROW, true, "none held", "");
    }
    row(
        LOCKS_ROW,
        !stale,
        if stale {
            "a metrics lock left by a process that died"
        } else {
            "none held"
        },
        "ptxp doctor --fix",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_leftovers_are_only_ptxps_own() {
        let d = tempfile::tempdir().unwrap();
        for n in [
            ".ptxp.update.12",
            ".ptxp-x86_64-unknown-linux-musl.update.ab",
            "ptxp",
            ".zshrc",
            "update.txt",
        ] {
            std::fs::write(d.path().join(n), b"x").unwrap();
        }
        let mut got: Vec<String> = update_leftovers(d.path())
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        got.sort();
        assert_eq!(
            got,
            [
                ".ptxp-x86_64-unknown-linux-musl.update.ab",
                ".ptxp.update.12"
            ]
        );
    }
}
