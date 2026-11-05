//! `ptxp hook add|rm|list|status|on|off|install`: the real binary on a
//! temporary HOME and XDG_CONFIG_HOME (never the developer's config).
use std::fs;
use std::path::Path;
use std::process::Command;

fn ptxp(home: &Path, cwd: &Path, args: &[&str]) -> (i32, String, String) {
    let o = Command::new(env!("CARGO_BIN_EXE_ptxp"))
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_STATE_HOME", home.join(".local/state"))
        .env("XDG_CACHE_HOME", home.join(".cache"))
        .env("SHELL", "/bin/zsh")
        .env("PATH", "/usr/bin:/bin")
        .output()
        .unwrap();
    (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stdout).into_owned(), String::from_utf8_lossy(&o.stderr).into_owned())
}

fn json(s: &str) -> serde_json::Value {
    serde_json::from_str(s).unwrap_or_else(|e| panic!("{e}: {s}"))
}

#[test]
fn hook_folders_from_the_cli() {
    let t = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(t.path()).unwrap();
    let app = home.join("work/app");
    fs::create_dir_all(app.join("src")).unwrap();
    fs::write(home.join(".zshrc"), "x=1\n").unwrap();

    // Installed: the block, the switch on, no folders: fires nowhere.
    let (code, _, err) = ptxp(&home, &home, &["hook", "install"]);
    assert_eq!(code, 0, "{err}");
    let s = json(&ptxp(&home, &app, &["hook", "status", "-o", "json"]).1);
    assert_eq!(s["hook"], "on");
    assert_eq!(s["paths"], serde_json::json!([]));
    assert_eq!(s["here"], false);

    // `add` with no path: this folder.
    let (code, _, err) = ptxp(&home, &app, &["hook", "add"]);
    assert_eq!(code, 0, "{err}");
    assert!(!err.contains("no longer in every new window"), "a fresh install is not a migration: {err}");
    let (code, _, err) = ptxp(&home, &home, &["hook", "add", "~/code/*", "~/work/app/"]);
    assert_eq!(code, 0, "{err}");
    assert!(err.contains("Already"), "the same folder is kept once: {err}");
    assert_eq!(ptxp(&home, &home, &["hook", "list"]).1, "~/work/app\n~/code/*\n");
    let s = json(&ptxp(&home, &app.join("src"), &["hook", "status", "-o", "json"]).1);
    assert_eq!(s["here"], true);
    assert_eq!(s["here_matches"], "~/work/app");
    assert_eq!(json(&ptxp(&home, &home, &["hook", "status", "-o", "json"]).1)["here"], false);
    let toml = fs::read_to_string(home.join(".config/platinum/ptxp.toml")).unwrap();
    assert!(toml.contains("[hook]") && toml.contains("~/work/app"), "{toml}");
    let compiled = fs::read_to_string(home.join(".config/platinum/hook-paths")).unwrap();
    assert!(compiled.contains(&format!("p {}\n", app.display())), "{compiled}");

    // Text status: switch, folders, here.
    let (_, out, _) = ptxp(&home, &app, &["hook", "status"]);
    assert!(out.starts_with("on\n  ~/work/app\n  ~/code/*\n") && out.contains("opens on your computer on Platinum"), "{out}");
    // Off keeps the folders.
    ptxp(&home, &home, &["hook", "off"]);
    let s = json(&ptxp(&home, &app, &["hook", "status", "-o", "json"]).1);
    assert_eq!((s["hook"].as_str(), s["paths"].as_array().map(|a| a.len())), (Some("off"), Some(2)));
    assert!(ptxp(&home, &app, &["hook", "status"]).1.contains("stays local"));
    // Install again keeps it off.
    ptxp(&home, &home, &["hook", "install"]);
    assert_eq!(json(&ptxp(&home, &app, &["hook", "status", "-o", "json"]).1)["hook"], "off");
    ptxp(&home, &home, &["hook", "on"]);

    // rm by another spelling; an unknown one is an error.
    let (code, _, err) = ptxp(&home, &app, &["hook", "rm", "."]);
    assert_eq!(code, 0, "{err}");
    let (code, _, err) = ptxp(&home, &home, &["hook", "rm", "~/nope"]);
    assert_eq!(code, 2, "{err}");
    assert_eq!(ptxp(&home, &home, &["hook", "list"]).1, "~/code/*\n");
    ptxp(&home, &home, &["hook", "rm", "--all"]);
    assert_eq!(ptxp(&home, &home, &["hook", "list"]).1, "");
    assert!(!home.join(".config/platinum/hook-paths").exists());
    assert_eq!(ptxp(&home, &home, &["hook", "add", "~bob/x"]).0, 2);
}

/// An install from before scoping (a block, on, no `[hook]`) becomes a
/// scoped one with no folders at the first ptxp command: never global.
#[test]
fn a_global_install_becomes_scoped() {
    let t = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(t.path()).unwrap();
    fs::write(home.join(".zshrc"), "# >>> platinum experience >>>\nold\n# <<< platinum experience <<<\nx=1\n").unwrap();
    assert!(!home.join(".config/platinum/ptxp.toml").exists());
    let s = json(&ptxp(&home, &home, &["hook", "status", "-o", "json"]).1);
    assert_eq!(s["hook"], "on");
    assert_eq!(s["paths"], serde_json::json!([]));
    let toml = fs::read_to_string(home.join(".config/platinum/ptxp.toml")).unwrap();
    assert!(toml.contains("[hook]") && toml.contains("paths = []"), "{toml}");
}

/// An older build's block fires in every window and runs this build's
/// `attach --from-hook`: outside every hook folder it stays local at once
/// (exit 1, no network), and the block is brought to this build, scoped.
#[test]
fn an_old_global_block_stays_local_outside_the_folders_and_is_replaced() {
    let t = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(t.path()).unwrap();
    fs::create_dir_all(home.join("elsewhere")).unwrap();
    fs::write(home.join(".zshrc"), "x=1\n\n# >>> platinum experience >>>\nif true; then ptxp attach --from-hook; fi\n# <<< platinum experience <<<\n").unwrap();
    let t0 = std::time::Instant::now();
    let dir = home.join("elsewhere");
    let (code, _, err) = ptxp(&home, &dir, &["attach", "--from-hook", "--cwd", dir.to_str().unwrap()]);
    assert_eq!(code, 1, "{err}");
    assert!(t0.elapsed() < std::time::Duration::from_secs(3), "no network: {:?}", t0.elapsed());
    assert!(err.contains("only in folders you choose"), "the one migration line: {err}");
    let rc = fs::read_to_string(home.join(".zshrc")).unwrap();
    assert!(rc.contains("hook-paths") && !rc.contains("if true; then"), "the block is this build's: {rc}");
    assert!(fs::read_to_string(home.join(".config/platinum/ptxp.toml")).unwrap().contains("[hook]"));
}

/// `hook on` (and `add`) over an older build's global block rewrites it to
/// this build's scoped one: the switch never turns the global hook back on.
#[test]
fn hook_on_over_an_old_block_rewrites_it() {
    let t = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(t.path()).unwrap();
    fs::write(home.join(".zshrc"), "# >>> platinum experience >>>\nif true; then ptxp attach --from-hook; fi\n# <<< platinum experience <<<\nx=1\n").unwrap();
    fs::create_dir_all(home.join(".config/platinum")).unwrap();
    fs::write(home.join(".config/platinum/hook-off"), "").unwrap();
    let (code, _, err) = ptxp(&home, &home, &["hook", "on"]);
    assert_eq!(code, 0, "{err}");
    let rc = fs::read_to_string(home.join(".zshrc")).unwrap();
    assert!(rc.contains("hook-paths") && !rc.contains("if true; then") && rc.ends_with("x=1\n"), "{rc}");
    assert_eq!(json(&ptxp(&home, &home, &["hook", "status", "-o", "json"]).1)["hook"], "on");
}
