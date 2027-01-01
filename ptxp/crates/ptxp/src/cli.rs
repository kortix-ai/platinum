//! The command tree (DESIGN.md "Commands"). `ptxp --help` shows it; `agent`,
//! `ui-demo` and the daemon/hook flags are hidden.

use crate::output::Output;
use clap::{Args, Parser, Subcommand};

/// Your computer on Platinum: cloud-first development, one home, compute that comes and goes.
#[derive(Parser, Debug)]
#[command(name = "ptxp", version = ptxp_api::build::version_text(), about, long_about = None, disable_help_subcommand = true)]
pub struct Cli {
    #[command(flatten)]
    pub global: Global,
    /// Run onboarding here, without handing it to your coding agent.
    #[arg(long)]
    pub no_agent: bool,
    /// The coding agent that guides onboarding: claude, codex, opencode or pi.
    #[arg(long, value_name = "AGENT")]
    pub agent: Option<String>,
    /// No command: onboarding when your computer is not set up yet, else your computer.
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
    /// (scripts, agents) one machine by name instead of your computer's
    /// primary. Every older name (main, main2, main-2) keeps working.
    #[arg(long = "box", global = true, hide = true, value_name = "MACHINE")]
    pub box_name: Option<String>,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Your computer: what runs, its size and cost, the home, the hook and the link.
    #[command(visible_aliases = ["ls", "list"])]
    Status {
        /// The machines underneath, one row each, with their role.
        #[arg(short = 'v', long = "machines", visible_alias = "verbose")]
        machines: bool,
        /// Also each machine's sandbox id.
        #[arg(long)]
        wide: bool,
        /// Retired machines too (never offered anywhere else).
        #[arg(long)]
        all: bool,
    },
    /// What onboarding would do here: kinds, repositories, the size (no side effects).
    Plan(PlanArgs),
    /// Start your computer (or set it up: a new one boots from your saved setup).
    #[command(visible_alias = "start")]
    Up(UpArgs),
    /// This terminal, on your computer (a session that survives a dropped connection).
    Attach(AttachArgs),
    /// Terminal sessions running on your computer.
    Tabs {
        #[arg(hide = true)]
        name: Option<String>,
    },
    /// A machine of its own for a task: same home, a copy of /work as it is now.
    Fork {
        /// (advanced) <to> alone, or <from> when <to> follows.
        #[arg(value_name = "FROM|TO", hide = true)]
        first: Option<String>,
        #[arg(value_name = "TO", hide = true)]
        second: Option<String>,
        /// (rescue) the new machine takes over: windows open there from now
        /// on and the old one is never offered again. Nothing is deleted.
        #[arg(long, hide = true)]
        replace: bool,
    },
    /// This terminal on a machine of its own: same home, a copy of /work as
    /// it is now (or your saved setup with --saved).
    New(NewArgs),
    /// N more machines on the same home, created in parallel.
    /// `--for-agent N` (on a machine): room for N agents, decided by the autopilot.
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
        /// Copy this machine's live disk (default: your saved setup, else your computer's).
        #[arg(long)]
        from: Option<String>,
        /// No confirmation of the run rate.
        #[arg(short, long)]
        yes: bool,
    },
    /// Demand-driven scaling: stop idle extra machines, give agents machines within a budget.
    Autopilot {
        #[command(subcommand)]
        action: Option<AutopilotCmd>,
    },
    /// What your computer costs: this period, per machine and kind, the run rate, the month.
    Usage(UsageArgs),
    /// Change CPU and RAM: live on a running machine (nothing restarts) within the
    /// range it started with; outside it, says why and asks before a restart.
    Resize(ResizeArgs),
    /// Put your computer to sleep (its disks are saved; the next window wakes it).
    Stop {
        #[arg(hide = true)]
        name: Option<String>,
    },
    /// Restart your computer, also when it is not answering: its disk is
    /// saved from the host as it stands, then it starts again. Running
    /// programs stop; files are kept. An answering one asks first.
    Restart {
        #[arg(hide = true)]
        name: Option<String>,
        /// No question, even when it answers (and from inside the machine).
        #[arg(long, short = 'f', visible_alias = "yes")]
        force: bool,
        /// Start it on another host (its volumes go with it).
        #[arg(long)]
        elsewhere: bool,
    },
    /// (advanced) Pin the machine new terminals use; no name: show the
    /// primary; `auto` (or `main`'s old meaning) unpins.
    #[command(hide = true)]
    Use { name: Option<String> },
    /// Name your computer whatever you like (or one of its machines).
    ///
    /// `ptxp rename <name>` names your computer; `ptxp rename <machine>
    /// <name>` names that machine. Letters, digits, - and _, up to 48. Its
    /// disks, home, open windows and forwarded ports stay.
    Rename {
        /// The new name, or the machine when <NAME> follows.
        #[arg(value_name = "NAME|MACHINE")]
        first: String,
        /// The new name of <MACHINE>.
        #[arg(value_name = "NAME")]
        second: Option<String>,
    },
    /// (advanced) Put a machine away: stop it and rename it
    /// retired-<name>-<date>. Nothing is deleted.
    #[command(hide = true)]
    Retire {
        name: String,
        #[arg(short, long)]
        yes: bool,
    },
    /// (advanced) Point a name at another machine. The primary moves by
    /// itself after a rescue; this is for scripts that need the name.
    #[command(hide = true)]
    Repoint {
        name: String,
        #[arg(long)]
        to: String,
        #[arg(short, long)]
        yes: bool,
    },
    /// Delete a machine and its disk. The home volume is not touched.
    #[command(visible_alias = "delete")]
    Rm {
        name: String,
        #[arg(short, long)]
        yes: bool,
    },
    /// Move a local repository (or a folder of them) onto your computer, uncommitted work included.
    Move {
        #[arg(required_unless_present = "prompt")]
        path: Option<String>,
        /// Also carry the coding-agent conversation in progress in it (Claude Code, Codex), so it resumes there.
        #[arg(long)]
        sessions: bool,
        /// Print the handoff prompt for a coding agent (= ptxp docs move) instead.
        #[arg(long)]
        prompt: bool,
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
    /// Run a command on your computer as dev: `ptxp exec -- cmd` (long commands stream).
    Exec {
        /// (advanced) the machine: `ptxp exec <machine> -- cmd` = `--box <machine>`.
        #[arg(hide = true)]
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
    /// Move this computer onto Platinum: agents, logins and configs to your home, repos to /work.
    Onboard(OnboardArgs),
    /// Hand onboarding to your coding agent (the migration prompt), or --print it.
    Migrate {
        /// Print the migration prompt instead.
        #[arg(long)]
        print: bool,
        #[arg(long, value_name = "AGENT")]
        agent: Option<String>,
    },
    /// The shell hook: new terminal windows open on your computer on Platinum.
    Hook {
        #[command(subcommand)]
        action: HookCmd,
    },
    /// Link this computer to your computer on Platinum: its ports here, and it reaching this one.
    Link(LinkArgs),
    /// Your computer's ports here: local URL, what listens, 1:1 or shifted and why.
    Ports(PortsArgs),
    /// A link to one of your computer's ports for someone else (private with a token by default).
    Share(ShareArgs),
    /// On a machine: use the local computer you work from: its commands, files, clipboard, browser and notifications (all on by default).
    Local {
        #[command(subcommand)]
        action: LocalCmd,
    },
    /// Your computer, Desktop, files and metrics on the web.
    Open,
    /// The machine image: its state, or --rebuild it.
    Image {
        #[arg(long)]
        rebuild: bool,
    },
    /// Check that your computer and everything you moved actually work.
    Doctor {
        #[arg(hide = true)]
        name: Option<String>,
        /// Repair what it can: /Users/<you> paths in agent configs, the Claude login, stray ptxp files.
        #[arg(long)]
        fix: bool,
    },
    /// Check your computer the way you use it (agents, logins, every moved repo's dev flow); --fix repairs until it works.
    Verify {
        #[arg(hide = true)]
        name: Option<String>,
        /// Repair and check again, at most 5 rounds.
        #[arg(long)]
        fix: bool,
    },
    /// Bring your computer to the current image (re-runs the image script; keeps what is installed).
    Upgrade {
        #[arg(hide = true)]
        name: Option<String>,
    },
    /// Keep your computer's whole disk as your saved setup: new machines start from it.
    Save {
        #[arg(hide = true)]
        name: Option<String>,
        /// The saved versions.
        #[arg(long)]
        list: bool,
    },
    /// Go back to a saved version (vN): new machines start from it; your computer is reset to it.
    Restore {
        version: String,
        #[arg(hide = true)]
        name: Option<String>,
        #[arg(short, long)]
        yes: bool,
    },
    /// Sign in to Platinum in the browser (shares the pt CLI's login).
    Login(LoginArgs),
    /// Sign out: revokes this computer's key and removes it.
    Logout {
        /// Also revoke the key your machines use.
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
    /// The PTXP docs, for you and your coding agents: `ptxp docs move` is the prompt that moves your current work.
    Docs {
        /// A page (start, install, daily, moving-work, agents, troubleshooting) or `move`; none lists them.
        topic: Option<String>,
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
    /// Install the newest ptxp over this one (and the box builds kept beside it).
    Update {
        /// Only say whether a newer ptxp is out.
        #[arg(long)]
        check: bool,
        /// The daily background check: quiet, and only when one is due.
        #[arg(long, hide = true)]
        auto: bool,
        /// Put back the ptxp the last update replaced.
        #[arg(long, conflicts_with_all = ["check", "auto"])]
        rollback: bool,
    },
    /// The shared /work: status, moving a machine's /work in (`share`), worktree leases.
    Work {
        #[command(subcommand)]
        action: Option<crate::work::WorkCmd>,
    },
    /// (on a box) the box side of the link.
    #[command(hide = true)]
    Agent,
    /// (on a box) one cleanup pass now; `ptxp agent` runs them by itself.
    #[command(hide = true)]
    Cleanup(CleanupArgs),
    /// (on a machine) what git's safety net kept before a destructive command: list, put back.
    #[command(hide = true)]
    Recover(RecoverArgs),
    /// (on a box) the held shell behind a window.
    #[command(hide = true)]
    Hold(HoldArgs),
    /// (on a box, as root) mount /mac and hand it to the link agent.
    #[command(hide = true)]
    MacfsMount(MacfsMountArgs),
    /// (on a machine) ~/.pt/context.md: this machine, the others, the saved setup, the link.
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
    /// (advanced) a machine by name (= --box).
    #[arg(hide = true)]
    pub name: Option<String>,
    #[command(flatten)]
    pub size: Size,
    /// A new machine from the image, not from your saved setup.
    #[arg(long)]
    pub fresh: bool,
}

#[derive(Args, Debug)]
pub struct NewArgs {
    /// (advanced) the machine it copies (default: this one, else your computer's primary).
    #[arg(long, hide = true)]
    pub from: Option<String>,
    /// From your saved setup even while /work is per machine: its repositories are the save's, not the current work.
    #[arg(long)]
    pub saved: bool,
    /// (advanced) its name (default: generated).
    #[arg(long, hide = true)]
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
    /// (advanced) a machine by name (= --box); default: your computer's primary.
    #[arg(hide = true)]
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
    /// Start every recorded session that is not running (the machine started).
    #[arg(long)]
    pub restore: bool,
    /// Save and end every session no window came to for a week (`ptxp agent` runs it).
    #[arg(long)]
    pub park: bool,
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
        if self.restore {
            return Action::Restore;
        }
        if self.park {
            return Action::Park;
        }
        let o = HoldOpts { session: self.session.clone().unwrap_or_default(), cols: self.cols, rows: self.rows, dir: self.dir.clone(), from: self.from, records: None };
        match (self.list, self.spawn) {
            (true, _) => Action::List,
            (_, true) => Action::Spawn(o),
            _ => Action::Attach(o),
        }
    }
}

#[derive(Args, Debug)]
pub struct ResizeArgs {
    /// (advanced) a machine by name (= --box).
    #[arg(hide = true)]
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
    /// The region for your computer (default: the nearest).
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
    /// Install the shell hook (the default).
    #[arg(long, overrides_with = "no_hook")]
    pub hook: bool,
    /// New terminal windows stay local.
    #[arg(long)]
    pub no_hook: bool,
    /// Folders here your computer may reach (~ = home), comma separated; "none" for none.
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
    /// Spend per day or per hour (`/v1/billing/usage?series=`).
    #[arg(long, value_name = "day|hour")]
    pub series: Option<String>,
}

#[derive(Args, Debug, Default)]
pub struct MoveSecretArgs {
    /// A Keychain item's service; on a machine, `security find-generic-password -s … -w` answers it.
    #[arg(long, value_name = "SERVICE", conflicts_with_all = ["env", "list", "rm"])]
    pub keychain: Option<String>,
    /// The Keychain item's account.
    #[arg(long, requires = "keychain")]
    pub account: Option<String>,
    /// A variable from your login shell; login shells on your computer export it.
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

#[derive(Subcommand, Debug, Clone, PartialEq, Eq)]
pub enum HookCmd {
    /// Put the hook in your shell's rc files (the switch and folders kept).
    Install,
    /// Take it out of your rc files.
    Uninstall,
    /// New windows in your hook folders open on your computer on Platinum.
    On,
    /// Every new window stays local (the folders kept).
    Off,
    /// The switch, the folders, and whether this folder opens there.
    Status,
    /// Open new windows on Platinum in these folders (and everything under them), or globs: ~/work/app, '~/code/*'.
    Add {
        /// Folders or globs (`*` any characters, `/` too; `?`; `[a-z]`); none = this folder.
        paths: Vec<String>,
    },
    /// Stop opening new windows on Platinum in these folders (as listed, or the same path).
    #[command(visible_alias = "remove")]
    Rm {
        /// none = this folder.
        paths: Vec<String>,
        /// Every folder.
        #[arg(long, conflicts_with = "paths")]
        all: bool,
    },
    /// The folders where new windows open on Platinum.
    #[command(visible_alias = "ls")]
    List,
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
    #[arg(hide = true)]
    pub name: Option<String>,
    /// Folders your computer on Platinum may read, comma separated (~ = home); "none" to stop.
    #[arg(long, value_delimiter = ',')]
    pub allow_files: Option<Vec<String>>,
    /// It may write anywhere under the folders it reads (on by default).
    /// Shell, agent and editor configs, `.git` and other files that run code
    /// by themselves stay refused.
    #[arg(long)]
    pub allow_write: bool,
    #[arg(long)]
    pub deny_write: bool,
    /// It may run commands on this computer (`ptxp local exec`). On by
    /// default; each command is in this computer's link log.
    #[arg(long)]
    pub allow_exec: bool,
    #[arg(long)]
    pub deny_exec: bool,
    /// It may read this computer's clipboard (`ptxp local paste`); each
    /// read shows a notification. On by default.
    #[arg(long)]
    pub allow_paste: bool,
    #[arg(long)]
    pub deny_paste: bool,
    /// It may read this computer's temp folder ($TMPDIR, where a
    /// screenshot dragged into a terminal lives), read-only. On by default.
    #[arg(long)]
    pub allow_temp: bool,
    #[arg(long)]
    pub deny_temp: bool,
    /// It may read an image on this computer's clipboard (Ctrl+V of a
    /// screenshot in a coding agent); each read shows a notification. On by default.
    #[arg(long)]
    pub allow_paste_images: bool,
    #[arg(long)]
    pub deny_paste_images: bool,
    /// It may connect to this computer's localhost ports (`ptxp local port`,
    /// a box reaching a database or dev server running here). On by
    /// default; each port is in this computer's link log.
    #[arg(long)]
    pub allow_localhost: bool,
    #[arg(long)]
    pub deny_localhost: bool,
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

/// `ptxp cleanup` (hidden: the box agent runs it by itself; `ptxp doctor --fix` asks for one).
#[derive(Args, Debug, Default)]
pub struct CleanupArgs {
    /// Only list what a pass would remove and why the rest stays.
    #[arg(long)]
    pub dry_run: bool,
    /// The disk-is-filling rules (the default: what `ptxp doctor --fix` runs; the same today).
    #[arg(long)]
    pub disk: bool,
}

/// `ptxp recover`: the git safety net's saves (gitnet.rs, recover.rs).
#[derive(Args, Debug, Default, Clone)]
pub struct RecoverArgs {
    /// The save to put back: its number in the list (1 = newest), `last`, or its id.
    pub which: Option<String>,
    /// Copy the save's files (and its patch) into this folder instead of putting them back.
    #[arg(long, value_name = "DIR")]
    pub to: Option<std::path::PathBuf>,
    /// (the box's cleanup) remove saves older than --days, with their refs.
    #[arg(long, hide = true)]
    pub prune: bool,
    #[arg(long, hide = true, default_value_t = crate::gitnet::KEEP_DAYS)]
    pub days: u64,
}

#[derive(Args, Debug, Default)]
pub struct PortsArgs {
    /// (advanced) one machine (default: every machine linked here).
    #[arg(hide = true)]
    pub name: Option<String>,
    /// Keep the table on screen, updated as ports come and go.
    #[arg(long)]
    pub watch: bool,
    /// Name what holds this port here and move your computer's port to it once it is free.
    #[arg(long, value_name = "PORT")]
    pub take: Option<u16>,
}

#[derive(Args, Debug, Default)]
pub struct ShareArgs {
    /// The port to share.
    pub port: Option<u16>,
    /// (advanced) a machine by name (default: your computer's primary).
    #[arg(hide = true)]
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
    /// Start every recorded session that is not running (the machine started).
    #[arg(long)]
    pub restore: bool,
}

#[derive(Subcommand, Debug)]
pub enum LocalCmd {
    /// The local computer this machine is linked to, and what it allows.
    Info,
    /// Is the local computer connected, and which ports it forwards.
    Status,
    /// List a folder on the local computer (default: its home).
    Ls { path: Option<String> },
    /// Print a file from the local computer.
    Cat { path: String },
    /// Copy between the local computer (mac:PATH) and this machine.
    Cp { src: String, dst: String },
    /// Open a link in the local computer's browser (localhost links reach this machine).
    Open { url: String },
    /// Put stdin on the local computer's clipboard.
    Copy,
    /// Print the local computer's clipboard (on by default; each read is announced there).
    Paste,
    /// Show a notification on the local computer.
    Notify {
        message: String,
        #[arg(long)]
        title: Option<String>,
    },
    /// Run a command on the local computer, as if it ran here: stdin streams to it, its
    /// stdout and stderr stream back as they come, Ctrl-C and SIGTERM reach it, its exit
    /// code is this one's, no time limit (a brief link drop resumes it). In your login
    /// shell with your terminal's PATH (.zshrc tools included). On by default; logged
    /// there, `ptxp link --deny-exec` there turns it off.
    #[command(after_help = "Examples:\n  ptxp local exec -- git -C ~/code/app status\n  echo hi | ptxp local exec -- pbcopy\n  ptxp local exec -t -- htop\n  ptxp local exec --cwd ~/code/app -- bun test\n\nIt fails in one line with the fix when your computer is not linked, asleep or offline;\nthree Ctrl-C stop waiting at once. Closing this command stops the one on your computer.")]
    Exec {
        /// The folder to run in on the local computer (~ is its home; default its home).
        #[arg(long)]
        cwd: Option<String>,
        /// A terminal on the local computer for interactive programs (htop, vim, a REPL).
        #[arg(short = 't', long)]
        tty: bool,
        /// No stdin: the command reads end-of-file (as `ssh -n`), for loops that read stdin themselves.
        #[arg(short = 'n', long)]
        no_stdin: bool,
        /// Stop it after this long: 30s, 10m, 2h (exit 124). No limit by default.
        #[arg(long, value_name = "DURATION")]
        timeout: Option<String>,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
        command: Vec<String>,
    },
    /// Reach a port on the local computer's localhost from this machine: `ptxp local port 5432`
    /// makes localhost:5432 here the local computer's localhost:5432 (another port here when
    /// that one is taken; it says which). Until this machine restarts or `--stop`. No port: the list.
    #[command(after_help = "Examples:\n  ptxp local port 5432          # the local computer's Postgres at localhost:5432 here\n  ptxp local port 11434 --box-port 8434\n  ptxp local port 5432 --stop\n  ptxp local port               # what is forwarded\n\nEvery port is in the local computer's link log; `ptxp link --deny-localhost` there turns it off.")]
    Port {
        /// The local computer's port.
        port: Option<u16>,
        /// The port on this machine (default: the same number when it is free).
        #[arg(long, value_name = "PORT")]
        box_port: Option<u16>,
        /// Stop forwarding it.
        #[arg(long)]
        stop: bool,
    },
    /// Where this machine's ports are on the local computer (localhost:N there, shifted or 1:1).
    Ports,
    /// The URL on the local computer for this machine's port.
    Url { port: u16 },
    /// A private link to this machine's port for someone else, made by the local computer.
    Share {
        port: u16,
        /// 1h, 1d (default), 7d.
        #[arg(long)]
        ttl: Option<String>,
    },
    /// The local computer's files at /mac (and /Users, /var/folders): status.
    Fs {
        #[command(subcommand)]
        action: Option<LocalFsCmd>,
    },
    /// (machine setup's xclip) the local computer's clipboard: text, image/png, TARGETS.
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
    /// (box setup's notify-send) a notification on the local computer
    #[command(hide = true, name = "notify-send")]
    NotifySend {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
}

#[derive(Subcommand, Debug, Clone, PartialEq, Eq)]
pub enum LocalFsCmd {
    /// Mounted or not, what the local computer shares, operations and bytes.
    Status,
}

#[derive(Subcommand, Debug, Clone, PartialEq, Eq)]
pub enum SkillCmd {
    /// Into ~/.claude/skills/ptxp and ~/.agents/skills/ptxp (Codex, opencode, pi); older copies elsewhere removed.
    Install {
        /// Only for these agents (claude, codex, opencode, pi; default all). On a machine, Codex and pi also get their AGENTS.md pointer block.
        #[arg(long, value_enum, value_delimiter = ',')]
        agent: Vec<crate::skill::Agent>,
        /// Into this project instead (.claude/skills/ptxp, .agents/skills/ptxp), listed in the clone's .git/info/exclude.
        #[arg(long, value_name = "PATH")]
        project: Option<std::path::PathBuf>,
    },
    /// Remove the copies install made (and, on a machine, the pointer blocks).
    Uninstall {
        /// From this project (and its .git/info/exclude lines) instead.
        #[arg(long, value_name = "PATH")]
        project: Option<std::path::PathBuf>,
    },
    /// The SKILL.md on stdout.
    Print,
    /// The skill copies, the machine context wiring (on a machine) and plaintext tokens in agent configs (names only).
    Check {
        /// One part: context (the skill and the machine's agent wiring) or tokens.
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
    /// The policy, the machines as it reads them now, its last decisions.
    Status,
    /// One setting: max-boxes, max-hourly-usd, idle-stop-minutes, ask-above-usd, agents-per-box (machines).
    Set { key: String, value: String },
}

#[derive(Subcommand, Debug)]
pub enum ConfigCmd {
    /// One setting (api-url, web-url, region, profile, lane, new-window).
    Get { key: String },
    /// Store a setting in the profile (new-window auto|ask|here: in ptxp.toml).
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
                | Command::Docs { .. }
                | Command::Move { prompt: true, .. }
                | Command::Version
                | Command::UiDemo
                | Command::Migrate { print: true, .. }
                | Command::Config { .. }
                | Command::Plan(_)
                | Command::Ports(_)
                | Command::Recover(_)
        ) || matches!(self, Command::Metrics(m) if !m.push)
    }
    /// A command a person runs on their computer: it may start the daily
    /// update check (never the box's agent, a held shell, `ptxp local`,
    /// the link daemon or the check itself).
    pub fn checks_for_updates(&self) -> bool {
        !matches!(
            self,
            Command::Agent | Command::Hold(_) | Command::MacfsMount(_) | Command::Local { .. } | Command::Update { .. } | Command::Context { .. } | Command::Version | Command::Recover(_)
        ) && !matches!(self, Command::Link(a) if a.daemon)
    }
    /// Needs no Platinum login (runs on a box, or only touches this computer).
    pub fn needs_auth(&self) -> bool {
        !self.is_local() && !matches!(self, Command::Local { .. } | Command::Agent | Command::MacfsMount(_) | Command::Context { .. } | Command::Login(_) | Command::Logout { .. } | Command::Update { .. } | Command::Migrate { .. } | Command::Cleanup(_))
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
            Command::Restart { .. } => "cmd.restart",
            Command::Rm { .. } => "cmd.rm",
            Command::Use { .. } => "cmd.use",
            Command::Rename { .. } => "cmd.rename",
            Command::Retire { .. } => "cmd.retire",
            Command::Repoint { .. } => "cmd.repoint",
            Command::Cleanup(_) => "cmd.cleanup",
            Command::Recover(_) => "cmd.recover",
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
            Command::Docs { .. } => "cmd.docs",
            Command::Metrics(_) => "cmd.metrics",
            Command::Bench(_) => "cmd.bench",
            Command::Version => "cmd.version",
            Command::Update { .. } => "cmd.update",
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
            Command::Fork { first, second, .. } => Command::fork_names(first, second),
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
    fn compute_is_implicit_in_the_help_and_box_is_a_hidden_handle() {
        use clap::CommandFactory;
        let help = Cli::command().render_help().to_string();
        for gone in ["main", "repoint", "retire", "--box", "\n  use "] {
            assert!(!help.contains(gone), "{gone:?} in the help:\n{help}");
        }
        assert!(help.contains("\n  rename "), "naming your computer is a user feature:\n{help}");
        assert!(help.contains("your computer on Platinum"), "{help}");
        // `--box` is global (any command, before or after it) and hidden.
        let c = Cli::try_parse_from(["ptxp", "--box", "main2", "status"]).unwrap();
        assert_eq!(c.global.box_name.as_deref(), Some("main2"));
        let c = Cli::try_parse_from(["ptxp", "attach", "--box", "main"]).unwrap();
        assert!(matches!(c.command, Some(Command::Attach(AttachArgs { name: None, .. }))) && c.global.box_name.as_deref() == Some("main"));
        let c = Cli::try_parse_from(["ptxp", "usage", "--box", "main-2"]).unwrap();
        assert_eq!(c.global.box_name.as_deref(), Some("main-2"), "usage's filter is the same flag");
        // The older positional names keep working.
        assert!(matches!(Cli::try_parse_from(["ptxp", "attach", "main2"]).unwrap().command, Some(Command::Attach(AttachArgs { name: Some(ref n), .. })) if n == "main2"));
        assert!(matches!(Cli::try_parse_from(["ptxp", "fork", "--replace"]).unwrap().command, Some(Command::Fork { replace: true, first: None, .. })));
        assert!(matches!(Cli::try_parse_from(["ptxp", "use", "auto"]).unwrap().command, Some(Command::Use { name: Some(ref n) }) if n == "auto"));
    }

    #[test]
    fn exec_needs_no_machine_name() {
        let parse = |a: &[&str]| {
            let args = crate::exec_args(a.iter().map(std::ffi::OsString::from).collect());
            match Cli::try_parse_from(args).unwrap() {
                Cli { command: Some(Command::Exec { name, command }), global, .. } => (name, command, global.box_name),
                _ => panic!(),
            }
        };
        assert_eq!(parse(&["ptxp", "exec", "--", "ls", "-la"]), (String::new(), vec!["ls".to_string(), "-la".to_string()], None), "your computer");
        assert_eq!(parse(&["ptxp", "exec", "--box", "main-2", "--", "uptime"]), (String::new(), vec!["uptime".to_string()], Some("main-2".to_string())));
        assert_eq!(parse(&["ptxp", "-o", "json", "exec", "--", "uptime"]).1, vec!["uptime".to_string()]);
        assert_eq!(parse(&["ptxp", "exec", "main", "--", "uptime"]).0, "main", "the older form");
        assert_eq!(parse(&["ptxp", "exec", "main", "uptime"]), ("main".to_string(), vec!["uptime".to_string()], None), "no -- : the first word is the machine, as before");
    }

    #[test]
    fn local_commands_need_no_runtime() {
        let c = |a: &[&str]| Cli::try_parse_from(a).unwrap().command.unwrap();
        assert!(c(&["ptxp", "scan"]).is_local());
        assert!(c(&["ptxp", "config", "get", "lane"]).is_local());
        assert!(!c(&["ptxp", "metrics", "--push"]).is_local());
        assert!(!c(&["ptxp", "status"]).is_local() && c(&["ptxp", "status"]).needs_auth());
        assert!(matches!(c(&["ptxp", "status", "--wide"]), Command::Status { wide: true, all: false, machines: false }));
        assert!(matches!(c(&["ptxp", "status", "-v"]), Command::Status { machines: true, .. }));
        assert!(matches!(c(&["ptxp", "status", "--machines"]), Command::Status { machines: true, .. }));
        assert!(matches!(c(&["ptxp", "ls", "--all"]), Command::Status { all: true, .. }));
        assert!(matches!(c(&["ptxp", "rename", "main2", "main"]), Command::Rename { ref first, second: Some(ref to) } if first == "main2" && to == "main"));
        assert!(matches!(c(&["ptxp", "rename", "marko-mac"]), Command::Rename { ref first, second: None } if first == "marko-mac"), "your computer");
        assert!(Cli::try_parse_from(["ptxp", "rename"]).is_err(), "a name is needed");
        assert!(matches!(c(&["ptxp", "repoint", "main", "--to", "main2", "-y"]), Command::Repoint { ref to, yes: true, .. } if to == "main2"));
        assert!(Cli::try_parse_from(["ptxp", "gc"]).is_err(), "no command to learn: a box cleans itself");
        assert!(matches!(c(&["ptxp", "cleanup", "--dry-run"]), Command::Cleanup(CleanupArgs { dry_run: true, .. })));
        assert!(!c(&["ptxp", "cleanup"]).needs_auth());
        assert!(!c(&["ptxp", "agent"]).needs_auth() && !c(&["ptxp", "local", "status"]).needs_auth());
    }
}
