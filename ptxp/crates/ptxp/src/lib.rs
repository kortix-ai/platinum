//! ptxp, the binary: the command tree, onboarding, the box image and its
//! setup, the reference machine, the embedded skill. docs/internal/ptxp.md
//! is the contract, DESIGN.md the map.

pub use cli::Cli;

pub mod autopilot;
pub mod cleanup;
pub mod cli;
pub mod commands;
pub mod context;
pub mod docs;
pub mod doctor;
pub mod fresh;
pub mod gitnet;
pub mod handles;
pub mod image;
pub mod machine;
pub mod newwin;
pub mod onboard;
pub mod output;
pub mod ports_cmd;
pub mod recover;
pub mod restart;
pub mod secrets;
pub mod setup;
pub mod skill;
pub mod skill_box;
pub mod ui;
pub mod update;
pub mod usage;
pub mod usage_size;
pub mod verify;
pub mod window;
pub mod work;

use clap::Parser;
use std::time::Duration;

/// Parse, pick the fast path or the runtime, run, print a failure, exit code.
pub fn main() -> i32 {
    // The git wrapper's guard, before every git command that may destroy
    // work: no command tree, no threads, no update check (gitnet.rs).
    let mut args = std::env::args();
    if args.nth(1).as_deref() == Some("git-guard") {
        return gitnet::guard(&args.collect::<Vec<_>>());
    }
    ptxp_term::raw::install_panic_restore();
    let cli = match parse() {
        Ok(c) => c,
        Err(e) => {
            let _ = e.print();
            return e.exit_code();
        }
    };
    // A window's held shell on a box: no threads, no metrics, nothing printed.
    if let Some(cli::Command::Hold(h)) = &cli.command {
        image::ensure_box_services();
        return ptxp_term::hold::main(h.action());
    }
    // Root, through sudo, from the link agent: mount /mac, hand it back, exit.
    if let Some(cli::Command::MacfsMount(m)) = &cli.command {
        return macfs_mount(m);
    }
    let g = &cli.global;
    // `--box`: the one machine this run is about; else the primary.
    if let Some(b) = g.box_name.as_deref() {
        ptxp_api::spec::set_target(b);
    }
    // Once per computer: an older `ptxp use` pin becomes the primary record
    // (docs/internal/ptxp-v2.md §11), so a later rescue moves it by itself.
    if !autopilot::on_box() {
        let _ = ptxp_api::primary::migrate();
    }
    if g.plain || g.output == output::Output::Json {
        let mut c = ptxp_ui::Caps::plain();
        c.width = ptxp_ui::Caps::detect().width;
        ptxp_ui::set_caps(c);
    }
    if g.no_input || g.output == output::Output::Json {
        ptxp_ui::prompt::disable();
    }
    // Once a day, in the background: a newer release replaces this binary.
    if cli.command.as_ref().is_none_or(|c| c.checks_for_updates()) {
        update::spawn_daily();
    }
    let code = match &cli.command {
        Some(c) if c.is_local() => commands::run_local(&cli).unwrap_or_else(|e| report_error(&e)),
        _ => {
            // The first run's splash before anything else: first output in
            // well under 15 ms, while the runtime and TLS come up after it.
            if cli.command.is_none() && first_run() {
                match ptxp_ui::brand::splash("", "", Duration::from_millis(1200)) {
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => return 130,
                    _ => {}
                }
            }
            match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
                Ok(rt) => {
                    let r = rt.block_on(commands::run(cli));
                    // Detached work (the link's spawn, a background ship) is not waited for.
                    rt.shutdown_timeout(Duration::from_millis(100));
                    r.unwrap_or_else(|e| report_error(&e))
                }
                Err(e) => report_error(&e.into()),
            }
        }
    };
    ptxp_metrics::flush(Duration::from_secs(1));
    ptxp_ui::restore_terminal();
    code
}

/// The command line. On a box, the sign-in flags (`--profile`, `--api-url`,
/// `--lane`) are left out of help: the box has its own key, and they mean
/// nothing to `ptxp local`.
fn parse() -> Result<Cli, clap::Error> {
    use clap::{CommandFactory, FromArgMatches};
    let args = exec_args(std::env::args_os().collect());
    if !std::path::Path::new(ptxp_api::spec::BOX_NAME_FILE).exists() {
        return Cli::try_parse_from(args);
    }
    let cmd = Cli::command().mut_arg("profile", |a| a.hide(true)).mut_arg("api_url", |a| a.hide(true)).mut_arg("lane", |a| a.hide(true));
    Cli::from_arg_matches(&cmd.try_get_matches_from(args)?)
}

/// `ptxp exec -- cmd` (no machine named: your computer) reads as `ptxp
/// exec "" -- cmd`, so the older `ptxp exec <machine> -- cmd` still parses.
pub fn exec_args(mut args: Vec<std::ffi::OsString>) -> Vec<std::ffi::OsString> {
    const VALUED: [&str; 7] = ["-o", "--output", "--profile", "--api-url", "--lane", "--box", "--agent"];
    let Some(i) = args.iter().skip(1).position(|a| a == "exec").map(|i| i + 1) else { return args };
    // Only when `exec` is the subcommand: everything before it is a flag (or a flag's value).
    let mut j = 1;
    while j < i {
        let a = args[j].to_string_lossy();
        if !a.starts_with('-') {
            return args;
        }
        j += if VALUED.contains(&a.as_ref()) { 2 } else { 1 };
    }
    let mut k = i + 1;
    while k < args.len() {
        let a = args[k].to_string_lossy().to_string();
        if a == "--" {
            args.insert(k, std::ffi::OsString::new());
            return args;
        }
        if !a.starts_with('-') {
            return args;
        }
        k += if VALUED.contains(&a.as_str()) { 2 } else { 1 };
    }
    args
}

/// Bare interactive `ptxp` with no box remembered: the brand splash first.
fn first_run() -> bool {
    ptxp_ui::caps().live() && ptxp_ui::prompt::possible() && ptxp_api::cache::all().is_empty()
}

/// `✗ message` and `  → hint` on stderr (plain: `x message` / `-> hint`);
/// the [`ptxp_api::CliError`] code, else 1. Never prints a secret: API
/// errors carry paths and codes, not headers.
pub fn report_error(e: &anyhow::Error) -> i32 {
    if let Some(p) = e.downcast_ref::<ptxp_ui::prompt::PromptError>() {
        if matches!(p, ptxp_ui::prompt::PromptError::Interrupted | ptxp_ui::prompt::PromptError::Back) {
            return 130;
        }
    }
    if let Some(r) = e.chain().find_map(|c| c.downcast_ref::<ptxp_api::Reported>()) {
        return r.0;
    }
    let (msg, hint, code) = match e.chain().find_map(|c| c.downcast_ref::<ptxp_api::CliError>()) {
        Some(c) => (c.message.clone(), c.hint.clone(), c.code),
        None => {
            let api = e.chain().find_map(|c| c.downcast_ref::<ptxp_api::ApiError>());
            let hint = api.and_then(api_hint);
            (api.map(|a| a.human()).unwrap_or_else(|| format!("{e:#}")), hint, 1)
        }
    };
    let caps = ptxp_ui::caps();
    // Errors wrap under their label; they are never cut at the terminal's width.
    for l in ptxp_ui::error_line(caps, msg.lines().next().unwrap_or(""), hint.as_deref()).lines() {
        let _ = ptxp_ui::eprintln_above(l);
    }
    code
}

/// The command that fixes an API failure, when there is one.
pub fn api_hint(a: &ptxp_api::ApiError) -> Option<String> {
    match a.status() {
        Some(401) => Some("ptxp login".to_string()),
        Some(403) => Some("ptxp whoami   (the key may lack a scope)".to_string()),
        _ if a.is_transient() => Some("try again in a moment".to_string()),
        _ => None,
    }
}

/// With consent, the log's new lines go to the org's ptxp-metrics volume
/// from a detached `ptxp metrics --push`, at most every 5 minutes: the
/// command that recorded them never waits for it.
pub fn ship_later() {
    let dir = ptxp_metrics::state_dir();
    let consent = ptxp_metrics::share::Consent::load(&dir);
    if consent.share != Some(true) && std::env::var("PTXP_METRICS_SHARE").as_deref() != Ok("1") {
        return;
    }
    let len = std::fs::metadata(ptxp_metrics::metrics_file()).map(|m| m.len()).unwrap_or(0);
    if len <= ptxp_metrics::share::Cursor::load(&dir).offset {
        return;
    }
    let stamp = dir.join("ship.stamp");
    if std::fs::metadata(&stamp).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|e| e < Duration::from_secs(300)) {
        return;
    }
    let _ = std::fs::write(&stamp, b"");
    let Ok(exe) = std::env::current_exe() else { return };
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new(exe);
    cmd.args(["metrics", "--push", "-q"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    // SAFETY: setsid is async-signal-safe; the child outlives this terminal.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    if let Ok(mut c) = cmd.spawn() {
        std::thread::spawn(move || c.wait());
    }
}

#[cfg(target_os = "linux")]
fn macfs_mount(m: &cli::MacfsMountArgs) -> i32 {
    match ptxp_link::macfs::mount::helper(&m.mountpoint, &m.send, m.uid, m.gid) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("ptxp macfs-mount: {e:#}");
            1
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn macfs_mount(_: &cli::MacfsMountArgs) -> i32 {
    eprintln!("ptxp macfs-mount: /mac is mounted on a box (Linux) only");
    2
}

#[cfg(test)]
mod tests {
    use clap::CommandFactory;

    #[test]
    fn command_tree_is_valid() {
        crate::cli::Cli::command().debug_assert();
    }

    #[test]
    fn hidden_commands() {
        let cmd = crate::cli::Cli::command();
        for n in ["agent", "ui-demo"] {
            let c = cmd.get_subcommands().find(|c| c.get_name() == n).unwrap();
            assert!(c.is_hide_set(), "{n} is not hidden");
        }
    }

    #[test]
    fn the_skill_is_embedded() {
        assert!(crate::skill::SKILL_MD.starts_with("---\n"));
    }

    #[test]
    fn errors_print_their_hint_and_code() {
        let e: anyhow::Error = ptxp_api::CliError::new("no box named x").hint("ptxp status").code(2).into();
        assert_eq!(crate::report_error(&e), 2);
        assert_eq!(crate::report_error(&anyhow::anyhow!("boom")), 1);
    }
}

