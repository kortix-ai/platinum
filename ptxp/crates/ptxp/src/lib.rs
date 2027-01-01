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
pub mod placement;
pub mod ports_cmd;
pub mod recover;
pub mod restart;
pub mod secrets;
pub mod selfheal;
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
pub mod workscan;

use clap::Parser;
use std::time::Duration;

/// Parse, pick the fast path or the runtime, run, print a failure, exit code.
pub fn main() -> i32 {
    // The git wrapper's guard, before every git command that may destroy
    // work: no command tree, no threads, no update check (gitnet.rs).
    let mut args = std::env::args();
    match args.nth(1).as_deref() {
        Some("git-guard") => return gitnet::guard(&args.collect::<Vec<_>>()),
        // After a `git clone` / `git worktree add`: its rebuildable folders
        // on the scratch disk before anything installs into them (placement.rs).
        Some("git-placed") => return placement::after_git(&args.collect::<Vec<_>>()),
        // The box setup script this build writes (what a computer on this
        // release runs on a box): for live tests that bring one box current.
        Some("box-bootstrap") => {
            print!("{}", image::bootstrap_script());
            return 0;
        }
        _ => {}
    }
    // The link daemon runs under its keeper, which starts it again after a
    // crash (ptxp-link daemon::supervise).
    if ptxp_link::daemon::wants_supervisor() {
        return ptxp_link::daemon::supervise();
    }
    ptxp_term::raw::install_panic_restore();
    // A new terminal window from the shell hook: whatever happens below (a
    // wedged task, DNS stuck in the OS, a lock), the local shell has it back
    // by this deadline; the session disarms it once the box's shell is on
    // screen or the user sees a wait Ctrl-C ends (ptxp-ui guard::watchdog).
    if std::env::args().any(|a| a == "--from-hook") {
        ptxp_ui::guard::watchdog::arm(
            HOOK_WATCHDOG,
            "ptxp: your computer did not answer in time · ptxp status",
        );
        // Tests only: a ptxp that wedges after this point (the chaos tests
        // prove the watchdog gives the shell back anyway).
        if std::env::var_os("PTXP_CHAOS_WEDGE").is_some() {
            loop {
                std::thread::sleep(Duration::from_secs(3600));
            }
        }
    }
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
        // This computer's files, before anything reads them: a damaged one
        // is kept aside and the defaults used (said once, below).
        ptxp_api::state::check();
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
    say_notices();
    code
}

/// What this run did to this computer's files (a damaged one kept aside),
/// one line each, after the command's own output.
fn say_notices() {
    for n in ptxp_api::state::take_notices() {
        let _ = ptxp_ui::eprintln_above(
            &ptxp_ui::paint(ptxp_ui::Tone::Dim, format!("! ptxp: {n}")).to_string(),
        );
    }
}

/// The longest the shell hook ever holds a new window before the local
/// shell gets it (the hook's own steps fall back in 3–6 s; this is the
/// backstop for anything that does not).
pub const HOOK_WATCHDOG: Duration = Duration::from_secs(12);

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
        None => match diagnose(e) {
            Some((line, fix)) => (line, fix, 1),
            None => (format!("{e:#}"), None, 1),
        },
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
    a.problem().fix().map(String::from)
}

/// Any failure that is not a command's own [`ptxp_api::CliError`], as one
/// line and its fix: an API call ([`ptxp_api::Problem`]), a download
/// (reqwest outside the API client), this computer's disk (full, read-only,
/// no permission). None: print the error as it is.
pub fn diagnose(e: &anyhow::Error) -> Option<(String, Option<String>)> {
    if let Some(a) = e
        .chain()
        .find_map(|c| c.downcast_ref::<ptxp_api::ApiError>())
    {
        return Some((a.human(), api_hint(a)));
    }
    if let Some(r) = e.chain().find_map(|c| c.downcast_ref::<reqwest::Error>()) {
        let p = if r.is_timeout() {
            ptxp_api::Problem::Slow
        } else if let Some(s) = r.status() {
            match s.as_u16() {
                401 => ptxp_api::Problem::KeyRejected,
                404 => ptxp_api::Problem::NotFound,
                s if s >= 500 => ptxp_api::Problem::ServerError,
                _ => ptxp_api::Problem::Refused,
            }
        } else {
            let mut why = r.to_string();
            let mut src = std::error::Error::source(r);
            while let Some(s) = src {
                why.push_str(": ");
                why.push_str(&s.to_string());
                src = s.source();
            }
            ptxp_api::error::classify_transport(&why)
        };
        let ctx = e
            .chain()
            .next()
            .map(|c| c.to_string())
            .filter(|c| !c.contains("http"))
            .unwrap_or_default();
        let line = if ctx.is_empty() || ctx == r.to_string() {
            p.line().to_string()
        } else {
            format!("{ctx}: {}", p.line())
        };
        return Some((line, p.fix().map(String::from)));
    }
    if let Some(io) = e.chain().find_map(|c| c.downcast_ref::<std::io::Error>()) {
        let what = e.chain().next().map(|c| c.to_string()).unwrap_or_default();
        let (why, fix) = match io.raw_os_error() {
            Some(libc::ENOSPC) | Some(libc::EDQUOT) => (
                "this computer's disk is full",
                "free some space (df -h ~), then run it again",
            ),
            Some(libc::EROFS) => ("that folder is read-only", "ptxp doctor --fix"),
            Some(libc::EACCES) | Some(libc::EPERM) => (
                "permission denied",
                "ptxp doctor --fix   (it says which file and how to fix it)",
            ),
            _ => return None,
        };
        let line = if what.is_empty() || what == io.to_string() {
            why.to_string()
        } else {
            format!("{what}: {why}")
        };
        return Some((line, Some(fix.to_string())));
    }
    None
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

