//! The command tree (DESIGN.md "Commands"). `ptxp --help` shows it; `agent`,
//! `ui-demo` and the daemon/hook flags are hidden.

use crate::output::Output;
use clap::{Args, Parser, Subcommand};

/// Cloud-first development on Platinum boxes that share one home.
#[derive(Parser, Debug)]
#[command(name = "ptxp", version, about, long_about = None, disable_help_subcommand = true)]
pub struct Cli {
    #[command(flatten)]
    pub global: Global,
    /// Run onboarding here, without handing it to your coding agent.
    #[arg(long)]
    pub no_agent: bool,
    /// The coding agent that guides onboarding: claude, codex, opencode or pi.
    #[arg(long, value_name = "AGENT")]
    pub agent: Option<String>,
    /// No command: onboarding when you have no box yet, else your boxes.
    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Args, Debug, Clone, Default)]
pub struct Global {
    /// Output: table for people, json for agents and scripts.
    #[arg(short = 'o', long, global = true, help_heading = "Global options", value_enum, default_value_t = Output::Table)]
    pub output: Output,
    /// The profile to use (~/.config/platinum, shared with pt).
    #[arg(long, global = true, help_heading = "Global options", env = "PLATINUM_PROFILE")]
    pub profile: Option<String>,
    /// The Platinum API (default https://api.platinum.dev).
    #[arg(long, global = true, help_heading = "Global options", value_name = "URL")]
    pub api_url: Option<String>,
    /// A release lane: dev, staging or prod (sets the API and web URLs).
    #[arg(long, global = true, help_heading = "Global options", value_name = "LANE")]
    pub lane: Option<String>,
    /// Only results and errors.
    #[arg(short, long, global = true, help_heading = "Global options")]
    pub quiet: bool,
    /// Never ask; fail where a question would be needed.
    #[arg(long, global = true, help_heading = "Global options")]
    pub no_input: bool,
    /// No color, no animation, ASCII glyphs.
    #[arg(long, global = true, help_heading = "Global options")]
    pub plain: bool,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Your boxes, the home volume, the shell hook and the link.
    #[command(visible_aliases = ["ls", "list"])]
    Status {
        /// Also each box's sandbox id.
        #[arg(long)]
        wide: bool,
        /// Retired boxes too (never offered anywhere else).
        #[arg(long)]
        all: bool,
    },
    /// What onboarding would do here: kinds, repositories, the box (no side effects).
    Plan(PlanArgs),
    /// Create or start a box (a new one boots from your saved machine).
    #[command(visible_alias = "start")]
    Up(UpArgs),
    /// This terminal, on your box (a tmux session that survives a dropped connection).
    Attach(AttachArgs),
    /// Terminal sessions running on a box.
    Tabs { name: Option<String> },
    /// A new box from an existing one: same home, a copy of its disk (/work).
    /// `fork` = the current box (main on your computer) into the next free
    /// `<box>-N`; `fork <to>` = it into <to>; `fork <from> <to>`.
    Fork {
        /// <to> alone, or <from> when <to> follows.
        #[arg(value_name = "FROM|TO")]
        first: Option<String>,
        #[arg(value_name = "TO")]
        second: Option<String>,
    },
    /// A new box for this terminal: the next free <box>-N on the same home, a
    /// fork of the box (its current /work) while /work is per box, else from
    /// your saved machine; then attach to it.
    New(NewArgs),
    /// N more boxes on the same home, named <box>-1…<box>-N, created in parallel.
    /// `--for-agent N` (on a box): boxes for N agents, decided by your computer's autopilot.
    Scale {
        #[arg(required_unless_present = "for_agent")]
        n: Option<u32>,
        /// Room for N agents: idle boxes first, then sleeping ones, then new
        /// ones, within the autopilot's budget; asks you above its threshold.
        #[arg(long, value_name = "N", conflicts_with = "from")]
        for_agent: Option<u32>,
        /// Why, shown when you are asked (with --for-agent).
        #[arg(long, requires = "for_agent")]
        reason: Option<String>,
        /// Copy this box's live disk (default: your saved machine, else main).
        #[arg(long)]
        from: Option<String>,
        /// No confirmation of the run rate.
        #[arg(short, long)]
        yes: bool,
    },
    /// Demand-driven scaling: stop idle extra boxes, give agents boxes within a budget.
    Autopilot {
        #[command(subcommand)]
        action: Option<AutopilotCmd>,
    },
    /// What your boxes cost: this period, per box and kind, the run rate, the month.
    Usage(UsageArgs),
    /// Change CPU and RAM: live where the platform can, else a quick stop and start.
    Resize(ResizeArgs),
    /// Put a box to sleep (its disk is saved).
    Stop { name: Option<String> },
    /// The box new terminals and commands use when none is named (no name: show it; `main` resets).
    Use { name: Option<String> },
    /// Give a box another name. Its disk, home and running processes stay.
    Rename { from: String, to: String },
    /// Put a box away: stop it and rename it retired-<name>-<date>. Nothing is
    /// deleted, and it is never offered again (`status --all` lists it;
    /// `rename` brings it back).
    Retire {
        name: String,
        #[arg(short, long)]
        yes: bool,
    },
    /// Point a name at another box (after a rescue): retire <name>, rename
    /// --to to <name>, and make it the default. Nothing is deleted.
    Repoint {
        name: String,
        #[arg(long)]
        to: String,
        #[arg(short, long)]
        yes: bool,
    },
    /// Clean a box's disk: finished agent worktrees, a second pnpm store,
    /// dangling Docker. Lists first; never removes anything with work in it.
    Gc(GcArgs),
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
        /// Linked worktrees move too (the default); kept for scripts.
        #[arg(long, hide = true)]
        worktrees: bool,
        /// Leave linked worktrees on this computer (by default they move as worktrees).
        #[arg(long)]
        no_worktrees: bool,
        /// Leave ignored env files (`.env*`, `*.local`) on this computer.
        #[arg(long)]
        no_env_files: bool,
        /// Which repository secrets move: all (default), dev+staging or dev.
        #[arg(long, value_name = "all|dev+staging|dev")]
        secrets: Option<String>,
        /// Leave production-grade repository secrets on this computer (= --secrets dev+staging).
        #[arg(long)]
        skip_prod: bool,
    },
    /// Copy one file from this computer's home to the same path on your home volume (treated as a credential).
    MoveFile { path: String },
    /// Move one Keychain item or login-shell variable to your home volume (never printed).
    MoveSecret(MoveSecretArgs),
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
        #[arg(long, hide = true)]
        worktrees: bool,
        /// Leave linked worktrees out.
        #[arg(long)]
        no_worktrees: bool,
    },
    /// Move this computer onto Platinum: agents, logins and configs to your home, repos onto a box.
    Onboard(OnboardArgs),
    /// Hand onboarding to your coding agent (the migration prompt), or --print it.
    Migrate {
        /// Print the migration prompt instead.
        #[arg(long)]
        print: bool,
        #[arg(long, value_name = "AGENT")]
        agent: Option<String>,
    },
    /// The shell hook: new terminal windows open on your box.
    Hook {
        #[command(subcommand)]
        action: HookCmd,
    },
    /// Link this computer to a box: its ports here, and the box reaching this computer.
    Link(LinkArgs),
    /// The box's ports on this computer: local URL, what listens, 1:1 or shifted and why.
    Ports(PortsArgs),
    /// A link to a box port for someone else (private with a token by default).
    Share(ShareArgs),
    /// On a box: reach the computer you are working from.
    Local {
        #[command(subcommand)]
        action: LocalCmd,
    },
    /// Your boxes, Desktop, files and metrics on the web.
    Open,
    /// The box image: its state, or --rebuild it.
    Image {
        #[arg(long)]
        rebuild: bool,
    },
    /// Check that your box and everything you moved actually work.
    Doctor {
        name: Option<String>,
        /// Repair what it can: /Users/<you> paths in agent configs, the Claude login, stray ptxp files.
        #[arg(long)]
        fix: bool,
    },
    /// Check your box the way you use it (agents, logins, every moved repo's dev flow); --fix repairs until it works.
    Verify {
        name: Option<String>,
        /// Repair and check again, at most 5 rounds.
        #[arg(long)]
        fix: bool,
    },
    /// Bring a running box to the current image (re-runs the image script; keeps what is installed).
    Upgrade { name: Option<String> },
    /// Keep a box's whole disk as your machine: new boxes and scale start from it.
    Save {
        /// Box to save (default main).
        name: Option<String>,
        /// The saved versions.
        #[arg(long)]
        list: bool,
    },
    /// Go back to a saved version (vN): new boxes start from it; the saved box is reset to it.
    Restore {
        version: String,
        /// The box to reset (default: the box your machine runs on).
        name: Option<String>,
        #[arg(short, long)]
        yes: bool,
    },
    /// Sign in to Platinum in the browser (shares the pt CLI's login).
    Login(LoginArgs),
    /// Sign out: revokes this computer's key and removes it.
    Logout {
        /// Also revoke the key your boxes use.
        #[arg(long)]
        everywhere: bool,
    },
    /// Who you are signed in as.
    Whoami,
    /// Settings: get or set api-url, web-url, region, profile, lane.
    Config {
        #[command(subcommand)]
        action: Option<ConfigCmd>,
    },
    /// The ptxp skill for your coding agents.
    Skill {
        #[command(subcommand)]
        action: SkillCmd,
    },
    /// Timings this computer recorded: p50/p90/p99 per operation.
    Metrics(MetricsArgs),
    /// The standard benchmark suite against Platinum (test boxes only).
    Bench(BenchArgs),
    /// This ptxp's version.
    Version,
    /// Install the newest ptxp over this one.
    Update,
    /// The shared /work: status, moving a box's /work in (`share`), worktree leases.
    Work {
        #[command(subcommand)]
        action: Option<crate::work::WorkCmd>,
    },
    /// (on a box) the box side of the link.
    #[command(hide = true)]
    Agent,
    /// (on a box) the held shell behind a window.
    #[command(hide = true)]
    Hold(HoldArgs),
    /// (on a box, as root) mount /mac and hand it to the link agent.
    #[command(hide = true)]
    MacfsMount(MacfsMountArgs),
    /// (on a box) ~/.pt/context.md: this box, the others, the machine, the link.
    #[command(hide = true)]
    Context {
        /// Rewrite it every 20 s (box setup starts this).
        #[arg(long)]
        watch: bool,
    },
    /// (design) every UI component once.
    #[command(hide = true)]
    UiDemo,
}

#[derive(Args, Debug, Clone, Default)]
pub struct Size {
    /// vCPUs.
    #[arg(long)]
    pub cpu: Option<u32>,
    /// RAM: 16g, 512m, or GB as a bare number up to 64 (16 = 16 GB).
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
    /// A new box from the image, not from your saved machine.
    #[arg(long)]
    pub fresh: bool,
}

#[derive(Args, Debug)]
pub struct NewArgs {
    /// The box it is for: its home, and while /work is per box a copy of its disk and /work (default: the current box, else main).
    #[arg(long)]
    pub from: Option<String>,
    /// From your saved machine even while /work is per box: its repositories are the save's, not the box's current work.
    #[arg(long)]
    pub saved: bool,
    /// Its name (default: the next free <from>-N).
    #[arg(long)]
    pub name: Option<String>,
    /// Create it, do not attach.
    #[arg(long)]
    pub no_attach: bool,
}

impl Command {
    /// `fork`'s positionals as (from, to): `fork` → (None, None), `fork x`
    /// → (None, x), `fork a b` → (a, b). None: the current box / the next free name.
    pub fn fork_names(first: Option<String>, second: Option<String>) -> (Option<String>, Option<String>) {
        match (first, second) {
            (Some(a), Some(b)) => (Some(a), Some(b)),
            (Some(a), None) => (None, Some(a)),
            (None, b) => (None, b),
        }
    }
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
    /// The directory here whose box path a new session starts in (default: this one).
    #[arg(long, hide = true)]
    pub cwd: Option<String>,
}

/// `ptxp hold` (on a box): the held shell behind each window.
#[derive(Args, Debug)]
pub struct HoldArgs {
    pub session: Option<String>,
    #[arg(long, default_value_t = 80)]
    pub cols: u16,
    #[arg(long, default_value_t = 24)]
    pub rows: u16,
    #[arg(long)]
    pub dir: Option<String>,
    #[arg(long)]
    pub from: Option<u64>,
    /// Start it detached.
    #[arg(long)]
    pub spawn: bool,
    #[arg(long, value_name = "SESSION")]
    pub has: Option<String>,
    #[arg(long, value_name = "SESSION")]
    pub kill: Option<String>,
    /// Size SESSION's PTY to --cols/--rows.
    #[arg(long, value_name = "SESSION")]
    pub resize: Option<String>,
    #[arg(long)]
    pub list: bool,
}

impl HoldArgs {
    pub fn action(&self) -> ptxp_term::hold::Action {
        use ptxp_term::hold::{Action, HoldOpts};
        if let Some(s) = &self.has {
            return Action::Has(s.clone());
        }
        if let Some(s) = &self.kill {
            return Action::Kill(s.clone());
        }
        if let Some(s) = &self.resize {
            return Action::Resize(s.clone(), self.cols, self.rows);
        }
        let o = HoldOpts { session: self.session.clone().unwrap_or_default(), cols: self.cols, rows: self.rows, dir: self.dir.clone(), from: self.from };
        match (self.list, self.spawn) {
            (true, _) => Action::List,
            (_, true) => Action::Spawn(o),
            _ => Action::Attach(o),
        }
    }
}

#[derive(Args, Debug)]
pub struct ResizeArgs {
    /// Box name (default main).
    pub name: Option<String>,
    /// vCPUs.
    #[arg(long)]
    pub cpu: Option<u32>,
    /// RAM: 16g, 512m, or GB as a bare number up to 64 (16 = 16 GB).
    #[arg(long, value_parser = parse_ram)]
    pub ram: Option<u32>,
    /// Grow the disk to N GB: live on a running box (no restart, nothing
    /// copied), at its next start on a stopped one. Disks only grow.
    #[arg(long)]
    pub disk: Option<u32>,
    /// How far the disk grows by itself when it is 90% full: GB, or off.
    #[arg(long, value_name = "GB|off", value_parser = parse_autogrow)]
    pub autogrow: Option<u32>,
    /// No confirmation.
    #[arg(short, long)]
    pub yes: bool,
}

/// `--autogrow`: GB, or off (0).
fn parse_autogrow(v: &str) -> Result<u32, String> {
    match v.trim().to_ascii_lowercase().as_str() {
        "off" | "no" | "0" => Ok(0),
        n => n.trim_end_matches("gb").trim_end_matches('g').parse::<u32>().map_err(|_| format!("{v}: a size in GB, or off")),
    }
}

#[derive(Args, Debug, Default)]
pub struct PlanArgs {
    /// Agent session history: days (default 30), all, or none.
    #[arg(long, value_name = "DAYS|all|none")]
    pub history: Option<String>,
    /// Folders or repositories to move, comma separated (default: your code folder).
    #[arg(long, value_delimiter = ',')]
    pub repos: Vec<String>,
    /// Every repository in the code folder, not only the active ones.
    #[arg(long)]
    pub all_repos: bool,
    #[arg(long)]
    pub no_repos: bool,
    /// Linked worktrees move too (the default); kept for scripts.
    #[arg(long, hide = true)]
    pub worktrees: bool,
    /// Leave linked worktrees on this computer (by default the ones with
    /// uncommitted work or recent activity move, as worktrees).
    #[arg(long)]
    pub no_worktrees: bool,
    /// Leave production-grade repository secrets on this computer (= --secrets dev+staging).
    #[arg(long)]
    pub skip_prod: bool,
    /// Which repository secrets move: all (default), dev+staging or dev.
    #[arg(long, value_name = "all|dev+staging|dev")]
    pub secrets: Option<String>,
    /// The region for the box (default: the nearest).
    #[arg(long)]
    pub region: Option<String>,
}

#[derive(Args, Debug, Default)]
pub struct OnboardArgs {
    /// No questions: the defaults, or exactly what the flags say.
    #[arg(short, long)]
    pub yes: bool,
    /// Kinds to move, comma separated (see ptxp scan).
    #[arg(long, value_delimiter = ',')]
    pub only: Vec<String>,
    /// Kinds to leave out.
    #[arg(long, value_delimiter = ',')]
    pub skip: Vec<String>,
    #[command(flatten)]
    pub plan: PlanArgs,
    #[arg(long = "box")]
    pub box_name: Option<String>,
    /// Install the shell hook (the default).
    #[arg(long, overrides_with = "no_hook")]
    pub hook: bool,
    /// New terminal windows stay local.
    #[arg(long)]
    pub no_hook: bool,
    /// Folders here boxes may reach (~ = home), comma separated; "none" for none.
    #[arg(long, value_delimiter = ',')]
    pub link_files: Option<Vec<String>>,
    #[arg(long)]
    pub link_write: bool,
    #[arg(long)]
    pub link_exec: bool,
    #[command(flatten)]
    pub size: Size,
    /// Do it here, without your coding agent.
    #[arg(long)]
    pub no_agent: bool,
    #[arg(long, value_name = "AGENT")]
    pub agent: Option<String>,
    /// Hand over without `ptxp verify --fix` (onboarding converges by default).
    #[arg(long)]
    pub no_verify: bool,
}

#[derive(Args, Debug, Default)]
pub struct UsageArgs {
    /// 24h, 7d, an ISO date (default: this billing period).
    #[arg(long)]
    pub since: Option<String>,
    /// Only this box.
    #[arg(long = "box")]
    pub box_name: Option<String>,
    /// Spend per day or per hour (`/v1/billing/usage?series=`).
    #[arg(long, value_name = "day|hour")]
    pub series: Option<String>,
}

#[derive(Args, Debug, Default)]
pub struct MoveSecretArgs {
    /// A Keychain item's service; on a box, `security find-generic-password -s … -w` answers it.
    #[arg(long, value_name = "SERVICE", conflicts_with_all = ["env", "list", "rm"])]
    pub keychain: Option<String>,
    /// The Keychain item's account.
    #[arg(long, requires = "keychain")]
    pub account: Option<String>,
    /// A variable from your login shell; box login shells export it.
    #[arg(long, value_name = "NAME", conflicts_with_all = ["list", "rm"])]
    pub env: Option<String>,
    /// Names and sources of moved secrets (never values).
    #[arg(long, conflicts_with = "rm")]
    pub list: bool,
    /// Remove one (env/NAME, keychain/SERVICE, or the bare name).
    #[arg(long, value_name = "NAME")]
    pub rm: Option<String>,
}

#[derive(Args, Debug)]
pub struct LoginArgs {
    /// Paste a key instead (read from the terminal, never an argument).
    #[arg(long)]
    pub no_browser: bool,
    /// `-`: read the key from stdin.
    #[arg(long, value_name = "-")]
    pub token: Option<String>,
    /// The org the key must belong to (id, slug or name).
    #[arg(long)]
    pub org: Option<String>,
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

#[derive(Args, Debug, Clone)]
pub struct MacfsMountArgs {
    /// Where (/mac).
    pub mountpoint: String,
    /// The agent's socket the mounted device goes back over.
    #[arg(long)]
    pub send: String,
    #[arg(long, default_value_t = 1000)]
    pub uid: u32,
    #[arg(long, default_value_t = 1000)]
    pub gid: u32,
}

#[derive(Args, Debug)]
pub struct LinkArgs {
    pub name: Option<String>,
    /// Folders boxes may read, comma separated (~ = home); "none" to stop.
    #[arg(long, value_delimiter = ',')]
    pub allow_files: Option<Vec<String>>,
    /// Boxes may write anywhere under the folders they read. Writing into a
    /// repository is running code here (its scripts, hooks, package.json);
    /// shell, agent and editor configs and `.git` stay refused.
    #[arg(long)]
    pub allow_write: bool,
    #[arg(long)]
    pub deny_write: bool,
    #[arg(long)]
    pub allow_exec: bool,
    #[arg(long)]
    pub deny_exec: bool,
    /// Boxes may read this computer's clipboard (`ptxp local paste`); each
    /// read shows a notification. Off by default.
    #[arg(long)]
    pub allow_paste: bool,
    #[arg(long)]
    pub deny_paste: bool,
    /// Boxes may read this computer's temp folder ($TMPDIR, where a
    /// screenshot dragged into a terminal lives), read-only. On by default.
    #[arg(long)]
    pub allow_temp: bool,
    #[arg(long)]
    pub deny_temp: bool,
    /// Boxes may read an image on this computer's clipboard (Ctrl+V of a
    /// screenshot in a coding agent); each read shows a notification. On by default.
    #[arg(long)]
    pub allow_paste_images: bool,
    #[arg(long)]
    pub deny_paste_images: bool,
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

/// `ptxp gc`.
#[derive(Args, Debug, Default)]
pub struct GcArgs {
    /// Box name (default: this box, on a box; else your default box).
    pub name: Option<String>,
    /// Only list what would be removed and what it frees.
    #[arg(long)]
    pub dry_run: bool,
    /// No confirmation.
    #[arg(short, long)]
    pub yes: bool,
    /// Worktrees touched more recently stay: 7d (default), 24h, 90m, 0.
    #[arg(long, value_name = "AGE")]
    pub older_than: Option<String>,
    /// Every linked worktree that is clean and pushed, not only agents'
    /// (.claude/worktrees, .codex/worktrees, .worktrees, …).
    #[arg(long)]
    pub all_worktrees: bool,
}

#[derive(Args, Debug, Default)]
pub struct PortsArgs {
    /// The box (default: every box linked here).
    pub name: Option<String>,
    /// Keep the table on screen, updated as ports come and go.
    #[arg(long)]
    pub watch: bool,
    /// Name what holds this port here and move the box's port to it once it is free.
    #[arg(long, value_name = "PORT")]
    pub take: Option<u16>,
}

#[derive(Args, Debug, Default)]
pub struct ShareArgs {
    /// The box port to share.
    pub port: Option<u16>,
    /// The box (default: your box).
    pub name: Option<String>,
    /// No token: anyone with the URL reaches the port.
    #[arg(long)]
    pub public: bool,
    /// How long a private link works: 1h, 1d (default), 7d.
    #[arg(long)]
    pub ttl: Option<String>,
    /// Stop sharing the port (every link to it stops working).
    #[arg(long)]
    pub stop: bool,
    /// Put the link on the clipboard.
    #[arg(long)]
    pub copy: bool,
    /// The links this computer made.
    #[arg(long)]
    pub list: bool,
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
    /// Where this box's ports are on your computer (localhost:N there, shifted or 1:1).
    Ports,
    /// The URL on your computer for this box's port.
    Url { port: u16 },
    /// A private link to this box's port for someone else, made by your computer.
    Share {
        port: u16,
        /// 1h, 1d (default), 7d.
        #[arg(long)]
        ttl: Option<String>,
    },
    /// Your computer's files at /mac (and /Users, /var/folders): status.
    Fs {
        #[command(subcommand)]
        action: Option<LocalFsCmd>,
    },
    /// (box setup's xclip) your computer's clipboard: text, image/png, TARGETS.
    #[command(hide = true)]
    Xclip {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// (box setup's wl-paste)
    #[command(hide = true, name = "wl-paste")]
    WlPaste {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// (box setup's wl-copy)
    #[command(hide = true, name = "wl-copy")]
    WlCopy {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
}

#[derive(Subcommand, Debug, Clone, PartialEq, Eq)]
pub enum LocalFsCmd {
    /// Mounted or not, what your computer shares, operations and bytes.
    Status,
}

#[derive(Subcommand, Debug, Clone, PartialEq, Eq)]
pub enum SkillCmd {
    /// Into ~/.claude/skills/ptxp and ~/.agents/skills/ptxp (Codex, opencode, pi); older copies elsewhere removed.
    Install {
        /// Only for these agents (claude, codex, opencode, pi; default all). On a box, Codex and pi also get their AGENTS.md pointer block.
        #[arg(long, value_enum, value_delimiter = ',')]
        agent: Vec<crate::skill::Agent>,
        /// Into this project instead (.claude/skills/ptxp, .agents/skills/ptxp), listed in the clone's .git/info/exclude.
        #[arg(long, value_name = "PATH")]
        project: Option<std::path::PathBuf>,
    },
    /// Remove the copies install made (and, on a box, the pointer blocks).
    Uninstall {
        /// From this project (and its .git/info/exclude lines) instead.
        #[arg(long, value_name = "PATH")]
        project: Option<std::path::PathBuf>,
    },
    /// The SKILL.md on stdout.
    Print,
    /// The skill copies, the box context wiring (on a box) and plaintext tokens in agent configs (names only).
    Check {
        /// One part: context (the skill and the box's agent wiring) or tokens.
        #[arg(long, value_enum)]
        only: Option<SkillCheckPart>,
    },
}

#[derive(clap::ValueEnum, Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillCheckPart {
    Context,
    Tokens,
}

#[derive(Subcommand, Debug, Clone, PartialEq)]
pub enum AutopilotCmd {
    /// Turn it on (the link daemon on this computer runs it).
    On,
    /// Turn it off.
    Off,
    /// The policy, the boxes as it reads them now, its last decisions.
    Status,
    /// One setting: max-boxes, max-hourly-usd, idle-stop-minutes, ask-above-usd, agents-per-box.
    Set { key: String, value: String },
}

#[derive(Subcommand, Debug)]
pub enum ConfigCmd {
    /// One setting (api-url, web-url, region, profile, lane, new-window).
    Get { key: String },
    /// Store a setting in the profile (new-window ask|auto|main: in ptxp.toml).
    Set { key: String, value: String },
}

#[derive(Args, Debug, Default)]
pub struct MetricsArgs {
    /// Operations: box.create, attach.*, …
    #[arg(long)]
    pub op: Option<String>,
    /// 24h, 7d, an ISO date. (`--lane` filters by lane.)
    #[arg(long)]
    pub since: Option<String>,
    #[arg(long)]
    pub region: Option<String>,
    #[arg(long = "box")]
    pub box_name: Option<String>,
    /// JSON on stdout (same as -o json).
    #[arg(long)]
    pub json: bool,
    /// Send what is new to the org's shared store now.
    #[arg(long, hide = true)]
    pub push: bool,
}

#[derive(Args, Debug)]
pub struct BenchArgs {
    /// quick, full, or home (scan and uploads only, no boxes).
    #[arg(long, default_value = "quick")]
    pub suite: String,
    /// Parallel spawns (default: the suite's).
    #[arg(long, default_value_t = 0)]
    pub boxes: usize,
    /// Leave the boxes running.
    #[arg(long)]
    pub keep: bool,
    /// The test home volume the boxes mount (home-bench, home-e2e-*, home-perf-*).
    #[arg(long, default_value = "home-bench")]
    pub home: String,
    /// Box names start with this (bench, perf or e2e).
    #[arg(long, default_value = "bench")]
    pub prefix: String,
    /// Timed keystrokes.
    #[arg(long, default_value_t = 200)]
    pub keys: usize,
    /// Append to this trend file (default reports/experience/trend.md in a checkout).
    #[arg(long)]
    pub trend: Option<String>,
    /// Write the report here (default reports/experience in a checkout).
    #[arg(long)]
    pub out: Option<String>,
    /// `scale N` in the full suite (default: --boxes).
    #[arg(long, default_value_t = 0)]
    pub scale: usize,
    /// The random-bytes upload, MiB (default: the suite's).
    #[arg(long)]
    pub upload_mib: Option<usize>,
    /// Also upload this HOME as onboarding would (a fixture HOME only: never your own).
    #[arg(long)]
    pub upload_home: bool,
    /// New windows timed per way (cached link · platform only · uncached).
    #[arg(long, default_value_t = 3)]
    pub windows: usize,
}

/// `16g`, `16G`, `512m`, `1.5g`, `16384` → MiB. A bare number up to 64 is
/// GB (`--ram 4` meant 4 GB: no box has 4 MiB); 65–127 is refused.
pub fn parse_ram(s: &str) -> Result<u32, String> {
    let t = s.trim().to_ascii_lowercase();
    let t = t.strip_suffix('b').unwrap_or(&t);
    let t = t.strip_suffix('i').unwrap_or(t);
    let (num, mul, bare) = if let Some(n) = t.strip_suffix('g') {
        (n, 1024.0, false)
    } else if let Some(n) = t.strip_suffix('m') {
        (n, 1.0, false)
    } else {
        (t, 1.0, true)
    };
    let v: f64 = num.trim().parse().map_err(|_| format!("{s:?} is not a size: 16g, 512m"))?;
    let mb = if bare && v > 0.0 && v <= 64.0 { v * 1024.0 } else { v * mul };
    if bare && mb < 128.0 {
        return Err(format!("{s} MiB is too small; did you mean --ram {}g?", v.round()));
    }
    if !(mb.is_finite() && (128.0..=1_048_576.0).contains(&mb)) {
        return Err(format!("{s:?} is out of range (128m to 1024g)"));
    }
    Ok(mb.round() as u32)
}

impl Command {
    /// Runs without a tokio runtime or a token (instant, works offline).
    pub fn is_local(&self) -> bool {
        matches!(
            self,
            Command::Scan { .. }
                | Command::Repos { .. }
                | Command::Hook { .. }
                | Command::Skill { .. }
                | Command::Version
                | Command::UiDemo
                | Command::Migrate { print: true, .. }
                | Command::Config { .. }
                | Command::Plan(_)
                | Command::Ports(_)
        ) || matches!(self, Command::Metrics(m) if !m.push)
    }
    /// Needs no Platinum login (runs on a box, or only touches this computer).
    pub fn needs_auth(&self) -> bool {
        !self.is_local() && !matches!(self, Command::Local { .. } | Command::Agent | Command::MacfsMount(_) | Command::Context { .. } | Command::Login(_) | Command::Logout { .. } | Command::Update | Command::Migrate { .. } | Command::Gc(_))
    }
    /// The op name of this command's event (`cmd.<name>`).
    pub fn op(&self) -> &'static str {
        match self {
            Command::Status { .. } => "cmd.status",
            Command::Plan(_) => "cmd.plan",
            Command::Up(_) => "cmd.up",
            Command::Attach(_) => "cmd.attach",
            Command::Tabs { .. } => "cmd.tabs",
            Command::Fork { .. } => "cmd.fork",
            Command::New(_) => "cmd.new",
            Command::Scale { .. } => "cmd.scale",
            Command::Autopilot { .. } => "cmd.autopilot",
            Command::Usage(_) => "cmd.usage",
            Command::Resize(_) => "cmd.resize",
            Command::Stop { .. } => "cmd.stop",
            Command::Rm { .. } => "cmd.rm",
            Command::Use { .. } => "cmd.use",
            Command::Rename { .. } => "cmd.rename",
            Command::Retire { .. } => "cmd.retire",
            Command::Repoint { .. } => "cmd.repoint",
            Command::Gc(_) => "cmd.gc",
            Command::Move { .. } => "cmd.move",
            Command::MoveFile { .. } => "cmd.move_file",
            Command::MoveSecret(_) => "cmd.move_secret",
            Command::Exec { .. } => "cmd.exec",
            Command::Scan { .. } => "cmd.scan",
            Command::Repos { .. } => "cmd.repos",
            Command::Onboard(_) => "cmd.onboard",
            Command::Migrate { .. } => "cmd.migrate",
            Command::Hook { .. } => "cmd.hook",
            Command::Link(_) => "cmd.link",
            Command::Ports(_) => "cmd.ports",
            Command::Share(_) => "cmd.share",
            Command::Local { .. } => "cmd.local",
            Command::Open => "cmd.open",
            Command::Image { .. } => "cmd.image",
            Command::Doctor { .. } => "cmd.doctor",
            Command::Verify { .. } => "cmd.verify",
            Command::Upgrade { .. } => "cmd.upgrade",
            Command::Save { .. } => "cmd.save",
            Command::Restore { .. } => "cmd.restore",
            Command::Login(_) => "cmd.login",
            Command::Logout { .. } => "cmd.logout",
            Command::Whoami => "cmd.whoami",
            Command::Config { .. } => "cmd.config",
            Command::Skill { .. } => "cmd.skill",
            Command::Metrics(_) => "cmd.metrics",
            Command::Bench(_) => "cmd.bench",
            Command::Version => "cmd.version",
            Command::Update => "cmd.update",
            Command::Agent => "cmd.agent",
            Command::Hold(_) => "cmd.hold",
            Command::MacfsMount(_) => "cmd.macfs_mount",
            Command::Work { .. } => "cmd.work",
            Command::UiDemo => "cmd.ui_demo",
            Command::Context { .. } => "cmd.context",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ram() {
        assert_eq!(parse_ram("16g"), Ok(16384));
        assert_eq!(parse_ram("16G"), Ok(16384));
        assert_eq!(parse_ram("512m"), Ok(512));
        assert_eq!(parse_ram("8192"), Ok(8192));
        assert_eq!(parse_ram("1.5g"), Ok(1536));
        assert_eq!(parse_ram("4GB"), Ok(4096));
        assert_eq!(parse_ram("4GiB"), Ok(4096));
        // A bare small number is GB: `--ram 4` never sends 4 MiB.
        assert_eq!(parse_ram("4"), Ok(4096));
        assert_eq!(parse_ram("64"), Ok(65536));
        assert!(parse_ram("100").unwrap_err().contains("did you mean --ram 100g"));
        assert!(parse_ram("lots").is_err() && parse_ram("0").is_err() && parse_ram("64m").is_err());
    }

    #[test]
    fn parses() {
        let c = Cli::try_parse_from(["ptxp", "exec", "main", "--", "ls", "-la"]).unwrap();
        assert!(matches!(c.command, Some(Command::Exec { ref command, .. }) if command == &["ls", "-la"]));
        let c = Cli::try_parse_from(["ptxp", "resize", "main", "--cpu", "8", "--ram", "16g", "-y"]).unwrap();
        assert!(matches!(c.command, Some(Command::Resize(ResizeArgs { ram: Some(16384), yes: true, .. }))));
        let c = Cli::try_parse_from(["ptxp", "config", "get", "api-url", "--lane", "dev"]).unwrap();
        assert_eq!(c.global.lane.as_deref(), Some("dev"));
        let c = Cli::try_parse_from(["ptxp", "onboard", "--yes", "--repos", "~/a,~/b", "--only", "gh,git", "--ram", "4g", "--skip-prod", "--region", "eu-west"]).unwrap();
        let Some(Command::Onboard(o)) = c.command else { panic!() };
        assert_eq!((o.plan.repos.len(), o.only.len(), o.size.ram), (2, 2, Some(4096)));
        assert!(Cli::try_parse_from(["ptxp", "--no-agent"]).unwrap().no_agent);
        assert!(Cli::try_parse_from(["ptxp", "save", "--list", "-o", "json"]).is_ok());
        assert!(Cli::try_parse_from(["ptxp", "restore", "v2", "main", "--yes"]).is_ok());
        assert!(Cli::try_parse_from(["ptxp", "bench", "--suite", "quick", "--boxes", "2", "-o", "json"]).is_ok());
        assert!(Cli::try_parse_from(["ptxp", "metrics", "--json"]).is_ok());
        assert!(Cli::try_parse_from(["ptxp", "login", "--token", "-"]).is_ok());
    }

    #[test]
    fn fork_defaults() {
        let f = |a: &[&str]| match Cli::try_parse_from(a).unwrap().command.unwrap() {
            Command::Fork { first, second } => Command::fork_names(first, second),
            _ => panic!(),
        };
        assert_eq!(f(&["ptxp", "fork"]), (None, None), "the current box into the next free name");
        assert_eq!(f(&["ptxp", "fork", "api"]), (None, Some("api".into())), "one name is the new box");
        assert_eq!(f(&["ptxp", "fork", "main", "api"]), (Some("main".into()), Some("api".into())));
        assert!(Cli::try_parse_from(["ptxp", "fork", "a", "b", "c"]).is_err());
    }

    #[test]
    fn new_parses() {
        let c = Cli::try_parse_from(["ptxp", "new"]).unwrap();
        assert!(matches!(c.command, Some(Command::New(NewArgs { from: None, name: None, no_attach: false, saved: false }))));
        let c = Cli::try_parse_from(["ptxp", "new", "--from", "main-2", "--name", "spike", "--no-attach"]).unwrap();
        let Some(Command::New(a)) = c.command else { panic!() };
        assert_eq!((a.from.as_deref(), a.name.as_deref(), a.no_attach), (Some("main-2"), Some("spike"), true));
        let Some(Command::New(a)) = Cli::try_parse_from(["ptxp", "new", "--saved"]).unwrap().command else { panic!() };
        assert!(a.saved, "--saved: from the saved machine even while /work is per box");
        assert!(Cli::try_parse_from(["ptxp", "new"]).unwrap().command.unwrap().needs_auth());
    }

    #[test]
    fn the_box_help_hides_sign_in_flags() {
        use clap::CommandFactory;
        let mut cmd = Cli::command().mut_arg("profile", |a| a.hide(true)).mut_arg("api_url", |a| a.hide(true)).mut_arg("lane", |a| a.hide(true));
        let help = cmd.render_help().to_string();
        assert!(!help.contains("--api-url") && help.contains("--output"), "{help}");
    }

    #[test]
    fn local_commands_need_no_runtime() {
        let c = |a: &[&str]| Cli::try_parse_from(a).unwrap().command.unwrap();
        assert!(c(&["ptxp", "scan"]).is_local());
        assert!(c(&["ptxp", "config", "get", "lane"]).is_local());
        assert!(!c(&["ptxp", "metrics", "--push"]).is_local());
        assert!(!c(&["ptxp", "status"]).is_local() && c(&["ptxp", "status"]).needs_auth());
        assert!(matches!(c(&["ptxp", "status", "--wide"]), Command::Status { wide: true, all: false }));
        assert!(matches!(c(&["ptxp", "ls", "--all"]), Command::Status { all: true, .. }));
        assert!(matches!(c(&["ptxp", "rename", "main2", "main"]), Command::Rename { ref from, ref to } if from == "main2" && to == "main"));
        assert!(matches!(c(&["ptxp", "repoint", "main", "--to", "main2", "-y"]), Command::Repoint { ref to, yes: true, .. } if to == "main2"));
        assert!(matches!(c(&["ptxp", "gc", "main2", "--dry-run", "--older-than", "24h"]), Command::Gc(GcArgs { dry_run: true, ref older_than, .. }) if older_than.as_deref() == Some("24h")));
        assert!(!c(&["ptxp", "agent"]).needs_auth() && !c(&["ptxp", "local", "status"]).needs_auth());
    }
}
