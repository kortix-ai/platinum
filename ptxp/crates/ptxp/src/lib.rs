//! ptxp, the binary: the command tree, onboarding, the box image and its
//! setup, the embedded skill. docs/internal/ptxp.md is the contract,
//! DESIGN.md the map.
#![allow(unused_variables, dead_code)] // skeleton: remove once implemented

pub use cli::Cli;

/// Parse, pick the fast path or the runtime, run, print a failure, exit code.
pub fn main() -> i32 {
    todo!()
}

/// `✗ message` and `  → hint` on stderr (plain: `error: …` / `hint: …`);
/// the [`ptxp_api::CliError`] code, else 1. Never prints a secret: API
/// errors carry paths and codes, not headers.
pub fn report_error(e: &anyhow::Error) -> i32 {
    todo!()
}

// ── the command tree ─────────────────────────────────────────────────────────

pub mod cli {
    use crate::output::Output;
    use clap::{Args, Parser, Subcommand};

    /// Cloud-first development on Platinum boxes that share one home.
    #[derive(Parser, Debug)]
    #[command(name = "ptxp", version, about, long_about = None, disable_help_subcommand = true)]
    pub struct Cli {
        #[command(flatten)]
        pub global: Global,
        /// No command: onboarding when you have no box yet, else your boxes.
        #[command(subcommand)]
        pub command: Option<Command>,
    }

    #[derive(Args, Debug, Clone, Default)]
    pub struct Global {
        /// Output: table for people, json for agents and scripts.
        #[arg(short = 'o', long, global = true, value_enum, default_value_t = Output::Table)]
        pub output: Output,
        /// The pt profile to use (~/.config/platinum).
        #[arg(long, global = true, env = "PLATINUM_PROFILE")]
        pub profile: Option<String>,
        #[arg(long, global = true, hide = true)]
        pub api_url: Option<String>,
        /// Only results and errors.
        #[arg(short, long, global = true)]
        pub quiet: bool,
        /// Never ask; fail where a question would be needed.
        #[arg(long, global = true)]
        pub no_input: bool,
        /// No color, no animation, ASCII glyphs.
        #[arg(long, global = true)]
        pub plain: bool,
    }

    #[derive(Subcommand, Debug)]
    pub enum Command {
        /// Your boxes, the home volume and the shell hook.
        #[command(visible_aliases = ["ls", "list"])]
        Status,
        /// Create or start a box.
        #[command(visible_alias = "start")]
        Up(UpArgs),
        /// This terminal, on your box (a tmux session that survives a dropped connection).
        Attach(AttachArgs),
        /// Terminal sessions running on a box.
        Tabs {
            name: Option<String>,
        },
        /// A new box from an existing one: same home, a copy of its disk (/work).
        Fork {
            from: String,
            to: String,
        },
        /// N forks of a box, named <box>-1…<box>-N, created in parallel.
        Scale {
            n: u32,
            /// Box to fork.
            #[arg(long, default_value = "main")]
            from: String,
        },
        /// Change CPU and RAM (a stop and start: files and home survive, processes do not).
        Resize(ResizeArgs),
        /// Put a box to sleep (its disk is saved).
        Stop {
            name: Option<String>,
        },
        /// Delete a box and its disk. The home volume is not touched.
        #[command(visible_alias = "delete")]
        Rm {
            name: String,
            #[arg(short, long)]
            yes: bool,
        },
        /// Move a local repository (or a folder of them) onto a box, uncommitted work included.
        Move {
            path: String,
            #[arg(long = "box")]
            box_name: Option<String>,
            /// Also recreate linked worktrees.
            #[arg(long)]
            worktrees: bool,
        },
        /// Run a command on a box as dev (long commands stream).
        Exec {
            name: String,
            #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
            command: Vec<String>,
        },
        /// What onboarding can move from this computer (reads no values).
        Scan {
            #[arg(long, value_name = "DAYS|all|none")]
            history: Option<String>,
        },
        /// Preview the repositories under a folder and what of each would move.
        Repos {
            folder: String,
            #[arg(long)]
            worktrees: bool,
        },
        /// Move this computer onto Platinum: agents, logins and configs to your home, repos onto a box.
        Onboard(OnboardArgs),
        /// The shell hook: new terminal windows open on your box.
        Hook {
            #[command(subcommand)]
            action: HookCmd,
        },
        /// Link this computer to a box: its ports here, and the box reaching this computer.
        Link(LinkArgs),
        /// On a box: reach the computer you are working from.
        Local {
            #[command(subcommand)]
            action: LocalCmd,
        },
        /// Your boxes, Desktop and files on the web.
        Open,
        /// Build (or --rebuild) the box image.
        Image {
            #[arg(long)]
            rebuild: bool,
        },
        /// Check that your box and everything you moved actually work.
        Doctor {
            name: Option<String>,
        },
        /// Sign in to Platinum in the browser (shares the pt CLI's login).
        Login {
            /// Paste a key instead (read from the terminal, never an argument).
            #[arg(long)]
            no_browser: bool,
        },
        /// Who you are signed in as.
        Whoami,
        /// The ptxp skill for your coding agents.
        Skill {
            #[command(subcommand)]
            action: SkillCmd,
        },
        /// (on a box) the box side of the link.
        #[command(hide = true)]
        Agent,
    }

    #[derive(Args, Debug, Clone, Default)]
    pub struct Size {
        #[arg(long)]
        pub cpu: Option<u32>,
        /// RAM in MiB, or with a unit: 16g.
        #[arg(long, value_parser = parse_ram)]
        pub ram: Option<u32>,
        /// Disk in GiB.
        #[arg(long)]
        pub disk: Option<u32>,
    }

    #[derive(Args, Debug)]
    pub struct UpArgs {
        /// Box name (default main).
        pub name: Option<String>,
        #[command(flatten)]
        pub size: Size,
    }

    #[derive(Args, Debug)]
    pub struct AttachArgs {
        /// Box name (default $PT_BOX, else main).
        pub name: Option<String>,
        /// Reattach this tab (see ptxp tabs).
        #[arg(long)]
        pub tab: Option<String>,
        /// Leave the session running when this window closes.
        #[arg(long)]
        pub keep: bool,
        /// Started by the shell hook: fail fast and quietly so the local shell takes over.
        #[arg(long, hide = true)]
        pub from_hook: bool,
    }

    #[derive(Args, Debug)]
    pub struct ResizeArgs {
        pub name: Option<String>,
        #[arg(long)]
        pub cpu: Option<u32>,
        #[arg(long, value_parser = parse_ram)]
        pub ram: Option<u32>,
        #[arg(short, long)]
        pub yes: bool,
    }

    #[derive(Args, Debug)]
    pub struct OnboardArgs {
        /// No questions: the defaults, or exactly --only.
        #[arg(short, long)]
        pub yes: bool,
        /// Kinds to move, comma separated (see ptxp scan).
        #[arg(long, value_delimiter = ',')]
        pub only: Vec<String>,
        /// A folder whose repositories move onto the box.
        #[arg(long)]
        pub repos: Option<String>,
        #[arg(long)]
        pub worktrees: bool,
        /// Agent session history: days (default 30), all, or none.
        #[arg(long, value_name = "DAYS|all|none")]
        pub history: Option<String>,
        #[arg(long = "box")]
        pub box_name: Option<String>,
        /// Install the shell hook.
        #[arg(long)]
        pub hook: bool,
        /// Folders here boxes may reach (~ = home), comma separated.
        #[arg(long, value_delimiter = ',')]
        pub link_files: Option<Vec<String>>,
        #[arg(long)]
        pub link_write: bool,
        #[arg(long)]
        pub link_exec: bool,
        #[command(flatten)]
        pub size: Size,
    }

    #[derive(Subcommand, Debug, Clone, Copy, PartialEq, Eq)]
    pub enum HookCmd {
        Install,
        Uninstall,
        /// New windows open on your box.
        On,
        /// New windows stay local.
        Off,
        Status,
    }

    #[derive(Args, Debug)]
    pub struct LinkArgs {
        pub name: Option<String>,
        /// Folders boxes may read, comma separated (~ = home); "none" to stop.
        #[arg(long, value_delimiter = ',')]
        pub allow_files: Option<Vec<String>>,
        #[arg(long)]
        pub allow_write: bool,
        #[arg(long)]
        pub deny_write: bool,
        #[arg(long)]
        pub allow_exec: bool,
        #[arg(long)]
        pub deny_exec: bool,
        /// Stop the background link.
        #[arg(long)]
        pub stop: bool,
        /// The policy and whether the link runs.
        #[arg(long)]
        pub status: bool,
        /// Run in the foreground as the daemon (what attach starts).
        #[arg(long, hide = true)]
        pub daemon: bool,
    }

    #[derive(Subcommand, Debug)]
    pub enum LocalCmd {
        /// The computer this box is linked to, and what it allows.
        Info,
        /// Is your computer connected, and which ports it forwards.
        Status,
        /// List a folder on your computer (default: its home).
        Ls { path: Option<String> },
        /// Print a file from your computer.
        Cat { path: String },
        /// Copy between your computer (mac:PATH) and this box.
        Cp { src: String, dst: String },
        /// Open a link in your computer's browser (localhost links reach this box).
        Open { url: String },
        /// Put stdin on your computer's clipboard.
        Copy,
        /// Print your computer's clipboard.
        Paste,
        /// Show a notification on your computer.
        Notify {
            message: String,
            #[arg(long)]
            title: Option<String>,
        },
        /// Run a command on your computer (only if you allowed it there).
        Exec {
            #[arg(long)]
            cwd: Option<String>,
            #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
            command: Vec<String>,
        },
    }

    #[derive(Subcommand, Debug, Clone, Copy, PartialEq, Eq)]
    pub enum SkillCmd {
        /// Into every local coding agent's skills folder.
        Install,
        /// The SKILL.md on stdout.
        Print,
    }

    /// `16384`, `16g`, `16G`, `512m` → MiB.
    pub fn parse_ram(s: &str) -> Result<u32, String> {
        todo!()
    }

    impl Command {
        /// Runs without a tokio runtime or a token (instant, works offline).
        pub fn is_local(&self) -> bool {
            matches!(self, Command::Scan { .. } | Command::Repos { .. } | Command::Hook { .. } | Command::Skill { .. })
        }
        /// Needs no Platinum login (runs on a box, or only touches this computer).
        pub fn needs_auth(&self) -> bool {
            !self.is_local() && !matches!(self, Command::Local { .. } | Command::Agent | Command::Login { .. })
        }
    }
}

pub mod output {
    /// `-o table|json`. Data goes to stdout, people's text to stderr.
    #[derive(clap::ValueEnum, Clone, Copy, Debug, Default, PartialEq, Eq)]
    pub enum Output {
        #[default]
        Table,
        Json,
    }

    /// Pretty JSON and a newline on stdout.
    pub fn json<T: serde::Serialize>(v: &T) -> std::io::Result<()> {
        todo!()
    }
}

// ── the box image ────────────────────────────────────────────────────────────

/// The box image and box setup, as text (port of box/spec.ts). Box setup
/// always runs this binary's script, not the image's copy, so a setup change
/// reaches existing boxes.
pub mod image {
    use serde_json::Value;

    /// Bumped whenever the image steps change (`ptxp image --rebuild`).
    pub const TEMPLATE_REV: &str = "3";

    /// The `POST /v1/templates/from-spec` body: Ubuntu 24.04, the tools, the
    /// agents, user dev (uid 1000), the profile, zshrc and tmux.conf.
    pub fn template_spec() -> Value {
        todo!()
    }

    /// Box setup as root (idempotent; every start): dev exists with uid 1000,
    /// /work owned by dev, the home chowned, ~/code → /work, Desktop, .pt,
    /// /etc/tmux.conf, credential modes, `gh auth setup-git`, BROWSER and
    /// xdg-open → `ptxp local open`. Prints `ok` last.
    pub fn bootstrap_script() -> String {
        todo!()
    }

    /// /etc/tmux.conf: no alternate screen, escape-time 0, extended keys,
    /// truecolor, OSC 52, focus events, titles, no status bar.
    pub fn tmux_conf() -> &'static str {
        todo!()
    }

    /// The default ~/.zshrc (lives on the home volume; user additions in ~/.zshrc.local).
    pub fn zshrc() -> &'static str {
        todo!()
    }

    /// /etc/profile.d/pt-experience.sh: caches on /work/.cache, BROWSER, PT_BOX.
    pub fn profile() -> &'static str {
        todo!()
    }
}

/// Box setup: the box's name, this binary at /usr/local/bin/ptxp, the bootstrap.
pub mod setup {
    use ptxp_api::boxes::DevBox;
    use ptxp_api::Ctx;
    use ptxp_ui::Sink;

    /// Release archives: `<base>/<version>/ptxp-<target>.tar.gz` and `.sha256`.
    pub const RELEASE_BASE: &str = "https://platinum.dev/ptxp/releases";

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct SetupReport {
        /// The box already had this version: nothing uploaded.
        pub binary_current: bool,
        pub arch: String,
        pub ms: u64,
    }

    /// One exec reads `uname -m` and `ptxp --version` and writes the name;
    /// the static binary goes up through the sandbox files API (atomic) only
    /// when the version differs; one exec runs the bootstrap.
    pub async fn setup_box(ctx: &Ctx, b: &DevBox, sink: &dyn Sink) -> anyhow::Result<SetupReport> {
        todo!()
    }

    /// `x86_64` → `x86_64-unknown-linux-musl`, `aarch64` → `aarch64-unknown-linux-musl`.
    pub fn target_for(uname_m: &str) -> Option<&'static str> {
        match uname_m.trim() {
            "x86_64" | "amd64" => Some("x86_64-unknown-linux-musl"),
            "aarch64" | "arm64" => Some("aarch64-unknown-linux-musl"),
            _ => None,
        }
    }

    /// The linux binary for `target`: `PTXP_LINUX_BIN` (one file), else
    /// `PTXP_LINUX_BIN_DIR/ptxp-<target>`, else this version's release
    /// archive (SHA256 checked). Must stay < 16 MiB.
    pub async fn linux_binary(target: &str) -> anyhow::Result<Vec<u8>> {
        todo!()
    }
}

/// The ptxp skill, embedded so the single binary installs it into local
/// agents and onto the home volume. skills/platinum-experience/SKILL.md is the source.
pub mod skill {
    use ptxp_move::agents::Agent;
    use std::path::{Path, PathBuf};

    pub const SKILL_MD: &str = include_str!("../../../../skills/platinum-experience/SKILL.md");
    /// The folder name in each agent's skills dir.
    pub const SKILL_DIR: &str = "ptxp";

    /// `<home>/<agent skills dir>/ptxp/SKILL.md` for each agent.
    pub fn install_locally(agents: &[Agent], home: &Path) -> std::io::Result<Vec<PathBuf>> {
        todo!()
    }
}

// ── onboarding ───────────────────────────────────────────────────────────────

/// `ptxp` with no box yet: scan, plan, confirm, migrate, boot, hook. Both the
/// agent-guided path and "right here" end in [`onboard::run`], which is also
/// `ptxp onboard --yes` and the benchmark, and times every phase.
pub mod onboard {
    use ptxp_api::Ctx;
    use ptxp_move::kinds::HistoryWindow;
    use ptxp_move::KindId;
    use ptxp_ui::Screen;

    #[derive(Clone, Debug, Default)]
    pub struct OnboardOpts {
        /// Exactly these kinds; empty = the defaults.
        pub only: Vec<KindId>,
        pub repos: Option<String>,
        pub worktrees: bool,
        pub history: Option<HistoryWindow>,
        pub box_name: Option<String>,
        pub hook: bool,
        pub size: ptxp_api::spec::Size,
    }

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct Phase {
        pub name: String,
        pub ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub detail: Option<serde_json::Value>,
    }

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct RepoOutcome {
        pub name: String,
        pub dest: String,
        pub ok: bool,
    }

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct OnboardResult {
        pub box_id: String,
        pub box_name: String,
        pub home: String,
        pub node_share: bool,
        pub phases: Vec<Phase>,
        pub total_ms: u64,
        pub repos: Vec<RepoOutcome>,
    }

    /// Home volume → (image build ∥ home upload ∥ box key) → boot → setup →
    /// repos (staged in parallel, restored in order) → re-key → manifest → hook.
    pub async fn run(ctx: &Ctx, opts: OnboardOpts, screen: &Screen) -> anyhow::Result<OnboardResult> {
        todo!()
    }

    /// The splash, the scan, then one question: let your agent guide you (the
    /// skill installed, the agent launched with the onboarding prompt) or do
    /// it here (≤ 5 questions). With a box already: status and "attach now?".
    pub async fn interactive(ctx: &Ctx) -> anyhow::Result<i32> {
        todo!()
    }

    /// The finished screen: phases with timings, repos, node-share note, what next.
    pub fn print_result(res: &OnboardResult) {
        todo!()
    }

    /// Hand the terminal to `agent` with the onboarding prompt; its exit code.
    pub fn launch_agent(agent: &ptxp_move::agents::Agent) -> i32 {
        todo!()
    }
}

/// `ptxp doctor`: every check in ONE exec on the box (one round trip), each
/// with the command that fixes it.
pub mod doctor {
    use ptxp_api::boxes::DevBox;
    use ptxp_api::Ctx;

    #[derive(Clone, Debug)]
    pub struct Check {
        pub name: &'static str,
        /// Runs as root on the box; exit 0 = ok, first output line = detail.
        pub script: &'static str,
        pub fix: &'static str,
    }

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct CheckResult {
        pub check: String,
        pub ok: bool,
        pub detail: String,
        pub fix: String,
    }

    pub fn checks() -> Vec<Check> {
        todo!()
    }

    pub async fn run(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Vec<CheckResult>> {
        todo!()
    }
}

/// `ptxp login`: the pt CLI's loopback flow (dashboard `/cli-auth`, a
/// localhost callback, a `state` nonce), storing the key in the shared
/// credentials file.
pub mod login {
    use ptxp_api::config::Settings;

    pub async fn login(settings: &Settings, no_browser: bool) -> anyhow::Result<()> {
        todo!()
    }
}

/// One fn per command; [`commands::run`] dispatches.
pub mod commands {
    use crate::cli::Cli;

    /// Commands that need no runtime ([`crate::cli::Command::is_local`]).
    pub fn run_local(cli: &Cli) -> anyhow::Result<i32> {
        todo!()
    }

    /// Everything else, on the one runtime.
    pub async fn run(cli: Cli) -> anyhow::Result<i32> {
        todo!()
    }
}

#[cfg(test)]
mod tests {
    use clap::CommandFactory;

    #[test]
    fn command_tree_is_valid() {
        crate::cli::Cli::command().debug_assert();
    }

    #[test]
    fn agent_is_hidden() {
        let cmd = crate::cli::Cli::command();
        let agent = cmd.get_subcommands().find(|c| c.get_name() == "agent").unwrap();
        assert!(agent.is_hide_set());
    }

    #[test]
    fn the_skill_is_embedded() {
        assert!(crate::skill::SKILL_MD.starts_with("---\n"));
    }
}
