//! Chaos: the real ptxp binary against a control plane that fails on
//! purpose (blackholed, refused, 401, 5xx, busy, a Wi-Fi login page, not
//! TLS, no DNS), and against this computer's own files damaged. Every case
//! asserts a bounded time to a usable state, the one line with what is
//! wrong and its fix, and the exit code. HOME and the XDG folders are
//! temporary: nothing here reads or writes the developer's config.
mod common;
use common::*;
use std::time::Duration;

/// Each failure: (mode or url, what the line says, what the fix says).
fn cases() -> Vec<(String, &'static str, &'static str, &'static str)> {
    vec![
        (
            api(Mode::Status(401)).url,
            "401",
            "key was rejected",
            "ptxp login",
        ),
        (
            api(Mode::Status(500)).url,
            "500",
            "Platinum had a problem (500)",
            "ptxp restart",
        ),
        (
            api(Mode::Status(503)).url,
            "503",
            "busy",
            "try again in a minute",
        ),
        (
            api(Mode::Html).url,
            "html",
            "something other than Platinum answered",
            "neverssl.com",
        ),
        (
            api(Mode::Redirect).url,
            "302",
            "something other than Platinum answered",
            "neverssl.com",
        ),
        (
            api(Mode::NotTls).url,
            "not tls",
            "intercepted",
            "neverssl.com",
        ),
        (
            refused_url(),
            "refused",
            "cannot reach Platinum",
            "ptxp status",
        ),
        (
            "http://ptxp-chaos.invalid".to_string(),
            "dns",
            "cannot look up Platinum",
            "network",
        ),
    ]
}

#[test]
fn every_failure_says_what_is_wrong_and_the_fix() {
    std::thread::scope(|s| {
        for (url, name, line, fix) in cases() {
            s.spawn(move || {
                let h = Home::new();
                let r = run(&h, &url, &["status", "--plain"], Duration::from_secs(40));
                assert_eq!(r.code, Some(1), "{name}: {r:?}");
                let last = tail(&r.stderr, 2);
                assert!(last.contains(line), "{name}: the line names it: {last}");
                assert!(last.contains(fix), "{name}: and the fix: {last}");
                assert!(!last.contains(KEY), "{name}: never the key");
                // Busy is retried for a few seconds; nothing else waits at all.
                let bound = if name == "503" { 16 } else { 10 };
                assert!(r.took < Duration::from_secs(bound), "{name}: {:?}", r.took);
            });
        }
    });
}

#[test]
fn a_blackholed_api_ends_the_command_with_the_fix() {
    let a = api(Mode::Blackhole);
    let h = Home::new();
    let r = run(&h, &a.url, &["status", "--plain"], Duration::from_secs(60));
    assert_eq!(r.code, Some(1), "{r:?}");
    assert!(
        tail(&r.stderr, 2).contains("did not answer in time"),
        "{}",
        r.stderr
    );
    // 15 s gate, plus the exit (metrics flush) and a loaded CI host.
    assert!(
        r.took < Duration::from_secs(22),
        "the gate is bounded: {:?}",
        r.took
    );
}

/// A new terminal window from the shell hook: whatever the API does, the
/// local shell has it back within seconds, with one line and its fix.
#[test]
fn a_hooked_window_falls_back_fast_whatever_platinum_does() {
    // Busy (503) is not retried here: the 3 s gate ends it as "cannot reach".
    let mut all: Vec<_> = cases()
        .into_iter()
        .map(|c| {
            if c.1 == "503" {
                (c.0, c.1, "cannot reach Platinum", "ptxp status")
            } else {
                c
            }
        })
        .collect();
    all.push((
        api(Mode::Blackhole).url,
        "blackhole",
        "cannot reach Platinum",
        "ptxp status",
    ));
    all.push((
        api(Mode::Slow(30_000)).url,
        "slow 30 s",
        "cannot reach Platinum",
        "ptxp status",
    ));
    all.push((api(Mode::Ok).url, "no computer yet", "not set up yet", ""));
    std::thread::scope(|s| {
        for (url, name, line, fix) in all {
            s.spawn(move || {
                let h = Home::new();
                h.with_hook_folder();
                let cwd = h
                    .hook_folder()
                    .canonicalize()
                    .unwrap()
                    .display()
                    .to_string();
                let r = run(
                    &h,
                    &url,
                    &["attach", "--from-hook", "--cwd", &cwd],
                    Duration::from_secs(30),
                );
                assert_ne!(r.code, Some(0), "{name}: the hook stays local: {r:?}");
                assert!(
                    r.took < Duration::from_secs(8),
                    "{name}: {:?} ({})",
                    r.took,
                    r.stderr
                );
                let last = tail(&r.stderr, 1);
                assert!(last.starts_with("ptxp: "), "{name}: one line: {last}");
                assert!(last.contains(line), "{name}: says what: {last}");
                assert!(last.contains(fix), "{name}: and the fix: {last}");
            });
        }
    });
}

/// A ptxp that wedges inside (a lock, a task that never wakes, DNS stuck in
/// the OS) still gives the window back: the watchdog needs no runtime.
#[test]
fn a_wedged_hook_is_given_back_by_the_watchdog() {
    let a = api(Mode::Ok);
    let h = Home::new();
    h.with_hook_folder();
    let cwd = h
        .hook_folder()
        .canonicalize()
        .unwrap()
        .display()
        .to_string();
    let r = run_bin(
        std::path::Path::new(env!("CARGO_BIN_EXE_ptxp")),
        &h,
        &a.url,
        &["attach", "--from-hook", "--cwd", &cwd],
        &[("PTXP_CHAOS_WEDGE", "1")],
        Duration::from_secs(40),
    );
    assert_eq!(r.code, Some(75), "{r:?}");
    assert!(
        r.stderr.contains("did not answer in time · ptxp status"),
        "{}",
        r.stderr
    );
    // 12 s watchdog (its thread looks at least every second), on a loaded host.
    assert!(
        r.took >= Duration::from_secs(11) && r.took < Duration::from_secs(18),
        "{:?}",
        r.took
    );
}

/// This computer's files damaged: kept aside, the defaults used, said once
/// in one line; the hook's folders survive a damaged ptxp.toml.
#[test]
fn damaged_files_are_kept_aside_and_never_stop_a_command() {
    let h = Home::new();
    let c = h.config();
    std::fs::write(c.join("config.toml"), "[profile.default\napi_url = ").unwrap();
    std::fs::write(c.join("boxes.json"), b"{\"main\":{\"id\":\0\0\0\0").unwrap();
    std::fs::create_dir(c.join("link.json")).unwrap();
    std::fs::write(c.join("ptxp.toml"), "[hook]\npaths = [\"/x/Projects\"\n").unwrap();
    std::fs::write(c.join("hook-paths"), "# Written by ptxp\np /x/Projects\n").unwrap();
    let r = run(
        &h,
        "http://127.0.0.1:9",
        &["hook", "list", "--plain"],
        Duration::from_secs(20),
    );
    assert_eq!(r.code, Some(0), "{r:?}");
    for f in ["config.toml", "boxes.json", "link.json", "ptxp.toml"] {
        assert!(
            r.stderr.contains(&format!("{f} was damaged")),
            "{f}: {}",
            r.stderr
        );
    }
    assert!(r.stderr.contains("hook folder kept"), "{}", r.stderr);
    assert!(
        r.stdout.contains("/x/Projects") || r.stderr.contains("/x/Projects"),
        "the folder is still hooked: {r:?}"
    );
    let kept = std::fs::read_dir(&c)
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".corrupt-")
        })
        .count();
    assert_eq!(kept, 4, "every damaged file kept for the user");
    let again = run(
        &h,
        "http://127.0.0.1:9",
        &["hook", "list", "--plain"],
        Duration::from_secs(20),
    );
    assert_eq!(again.code, Some(0));
    assert!(
        !again.stderr.contains("damaged"),
        "said once: {}",
        again.stderr
    );
}

/// A login this user cannot read (2026-12-29: the volume files API wrote
/// a box's credentials as root): the error names the file, whose it is and
/// the fix, not only "not signed in".
#[test]
fn an_unreadable_login_says_whose_it_is_and_the_fix() {
    use std::os::unix::fs::PermissionsExt;
    let h = Home::new();
    let cred = h.config().join("credentials");
    std::fs::write(&cred, "default = pt_live_chaostest_x\n").unwrap();
    std::fs::set_permissions(&cred, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&cred).is_ok() {
        return; // root reads anything: nothing to see
    }
    let r = run_bin(
        std::path::Path::new(env!("CARGO_BIN_EXE_ptxp")),
        &h,
        &api(Mode::Ok).url,
        &["whoami", "--plain"],
        &[("PLATINUM_API_KEY", "")],
        Duration::from_secs(30),
    );
    std::fs::set_permissions(&cred, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(r.code, Some(1), "{r:?}");
    let last = tail(&r.stderr, 3);
    assert!(last.contains("not signed in"), "{last}");
    assert!(last.contains(&format!("credentials unreadable: {} owned by", cred.display())), "{last}");
    assert!(last.contains("sudo chown"), "and the fix: {last}");
}

/// `ptxp doctor` while Platinum cannot be reached: this computer's rows
/// still print (and repair), the box is one row with its fix.
#[test]
fn doctor_works_offline() {
    let h = Home::new();
    let r = run(
        &h,
        &refused_url(),
        &["doctor", "--plain", "--fix"],
        Duration::from_secs(40),
    );
    assert_eq!(r.code, Some(1), "{r:?}");
    for row in [
        "Files on this computer",
        "Shell hook",
        "ptxp install",
        "Your computer",
    ] {
        assert!(r.stderr.contains(row), "{row}: {}", r.stderr);
    }
    assert!(r.stderr.contains("cannot reach Platinum"), "{}", r.stderr);
    assert!(r.took < Duration::from_secs(20), "{:?}", r.took);
}

// ── update: never half-installed, GitHub when platinum.dev cannot serve ─────

/// A copy of this build in a folder of its own (an installed ptxp, not a
/// build in a checkout's target/).
fn installed(h: &Home) -> std::path::PathBuf {
    let bin = h.path().join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let exe = bin.join("ptxp");
    std::fs::copy(env!("CARGO_BIN_EXE_ptxp"), &exe).unwrap();
    exe
}

/// A release 9.9.9 for this computer, and a `gh` that serves it (SHA256SUMS
/// right, or `bad_sum`).
fn fake_gh(h: &Home, bad_sum: bool) -> std::path::PathBuf {
    use sha2::Digest;
    use std::os::unix::fs::PermissionsExt;
    let rel = h.path().join("release");
    let stage = h.path().join("stage");
    std::fs::create_dir_all(&rel).unwrap();
    std::fs::create_dir_all(&stage).unwrap();
    let script = "#!/bin/sh\necho 'ptxp 9.9.9 (0123456789abcdef0123456789abcdef01234567)'\nexit 0\n# PTXP-BUILD:0123456789abcdef0123456789abcdef01234567:9.9.9;\n";
    std::fs::write(stage.join("ptxp"), script).unwrap();
    std::fs::set_permissions(stage.join("ptxp"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let target = ptxp_target();
    let tgz = format!("ptxp-{target}.tar.gz");
    let st = std::process::Command::new("tar")
        .arg("czf")
        .arg(rel.join(&tgz))
        .arg("-C")
        .arg(&stage)
        .arg("ptxp")
        .status()
        .unwrap();
    assert!(st.success());
    let sum: String = sha2::Sha256::digest(std::fs::read(rel.join(&tgz)).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let sum = if bad_sum { "0".repeat(64) } else { sum };
    std::fs::write(rel.join("SHA256SUMS"), format!("{sum}  {tgz}\n")).unwrap();
    let ghdir = h.path().join("ghbin");
    std::fs::create_dir_all(&ghdir).unwrap();
    let gh = format!(
        "#!/bin/sh\ncase \"$1 $2\" in\n  'auth token') echo gho_fake ;;\n  'release list') echo '[{{\"tagName\":\"ptxp-v9.9.9\",\"isDraft\":false}},{{\"tagName\":\"v1\",\"isDraft\":false}}]' ;;\n  'release download') while [ $# -gt 0 ]; do [ \"$1\" = -D ] && d=$2; shift; done; cp {rel}/* \"$d\"/ ;;\n  *) exit 1 ;;\nesac\n",
        rel = rel.display()
    );
    std::fs::write(ghdir.join("gh"), gh).unwrap();
    std::fs::set_permissions(ghdir.join("gh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    ghdir
}

fn ptxp_target() -> &'static str {
    // The target this binary was built for (what `ptxp update` asks for).
    ptxp_api::build::TARGET
}

fn path_with(dir: Option<&std::path::Path>) -> String {
    let base = "/usr/bin:/bin:/usr/sbin:/sbin";
    match dir {
        Some(d) => format!("{}:{base}", d.display()),
        None => base.to_string(),
    }
}

#[test]
fn update_with_no_release_route_and_no_gh_names_the_manual_commands() {
    let h = Home::new();
    let exe = installed(&h);
    let before = std::fs::read(&exe).unwrap();
    let releases = api(Mode::Status(404)).url;
    let p = path_with(None);
    let r = run_bin(
        &exe,
        &h,
        &api(Mode::Ok).url,
        &["update", "--plain"],
        &[("PTXP_RELEASE_BASE", &releases), ("PATH", &p)],
        Duration::from_secs(60),
    );
    assert_eq!(r.code, Some(1), "{r:?}");
    let last = tail(&r.stderr, 2);
    assert!(
        last.contains("cannot download ptxp from platinum.dev"),
        "{last}"
    );
    assert!(
        last.contains("gh release download") && last.contains("shasum -a 256 -c"),
        "the exact commands: {last}"
    );
    assert_eq!(
        std::fs::read(&exe).unwrap(),
        before,
        "the installed binary is untouched"
    );
    assert_eq!(
        std::fs::read_dir(exe.parent().unwrap()).unwrap().count(),
        1,
        "nothing half-written left beside it"
    );
}

#[test]
fn update_falls_back_to_gh_checks_the_sum_and_keeps_the_old_binary() {
    let h = Home::new();
    let exe = installed(&h);
    let before = std::fs::read(&exe).unwrap();
    let gh = fake_gh(&h, false);
    let releases = api(Mode::Status(404)).url;
    let p = path_with(Some(&gh));
    let r = run_bin(
        &exe,
        &h,
        &api(Mode::Ok).url,
        &["update", "--plain"],
        &[("PTXP_RELEASE_BASE", &releases), ("PATH", &p)],
        Duration::from_secs(60),
    );
    assert_eq!(r.code, Some(0), "{r:?}");
    assert!(
        r.stderr.contains("→ 9.9.9") || r.stderr.contains("-> 9.9.9"),
        "{}",
        r.stderr
    );
    assert!(r.stderr.contains("from GitHub"), "{}", r.stderr);
    assert!(
        String::from_utf8_lossy(&std::fs::read(&exe).unwrap()).contains("ptxp 9.9.9"),
        "the new build is in place"
    );
    assert_eq!(
        std::fs::read(h.path().join("state/ptxp/ptxp.prev")).unwrap(),
        before,
        "the old one is kept"
    );
    assert_eq!(
        std::fs::read_dir(exe.parent().unwrap()).unwrap().count(),
        1,
        "no temp file left"
    );
}

#[test]
fn update_refuses_a_release_whose_sum_does_not_match() {
    let h = Home::new();
    let exe = installed(&h);
    let before = std::fs::read(&exe).unwrap();
    let gh = fake_gh(&h, true);
    let releases = api(Mode::Status(404)).url;
    let p = path_with(Some(&gh));
    let r = run_bin(
        &exe,
        &h,
        &api(Mode::Ok).url,
        &["update", "--plain"],
        &[("PTXP_RELEASE_BASE", &releases), ("PATH", &p)],
        Duration::from_secs(60),
    );
    assert_eq!(r.code, Some(1), "{r:?}");
    assert_eq!(std::fs::read(&exe).unwrap(), before, "never installed");
    assert_eq!(std::fs::read_dir(exe.parent().unwrap()).unwrap().count(), 1);
}
