//! Onboarding (R1): `ptxp` with no box yet scans, decides everything, shows
//! ONE plan and takes one Enter. With a coding agent installed the Enter
//! hands the plan to that agent (AI-first: the skill installed, the migration
//! prompt passed); `h` (or `--no-agent`) does it right here. Both end in
//! [`run`], which is also `ptxp onboard --yes` and the benchmark, and times
//! every phase.

use crate::ui::{short, Tk, Ui};
use crate::{machine, setup, skill};
use ptxp_api::boxes::{self, DevBox};
use ptxp_api::volumes::{UploadOpts, Uploader, Volume};
use ptxp_api::{spec, Bytes, CliError, Ctx};
use ptxp_link::LinkPolicy;
use ptxp_move::agents::{Agent, AgentId, AGENTS};
use ptxp_move::envclass::SecretLevel;
use ptxp_move::kinds::HistoryWindow;
use ptxp_move::repos::{Moved, RepoPlan};
use ptxp_move::{Found, KindId};
use ptxp_ui::{paint, Tone};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// Where code lives, in the order they are looked for.
pub const CODE_FOLDERS: [&str; 7] = ["Projects", "code", "src", "dev", "Developer", "repos", "work"];
/// A repo touched within this many days moves by default.
pub const ACTIVE_DAYS: u64 = 30;

#[derive(Clone, Debug)]
pub struct OnboardOpts {
    /// Exactly these kinds; empty = the defaults.
    pub only: Vec<KindId>,
    pub skip: Vec<KindId>,
    /// Folders or repositories to move; empty = the code folder found.
    pub repos: Vec<String>,
    /// Every repo of the code folder, not only the active ones.
    pub all_repos: bool,
    pub no_repos: bool,
    pub worktrees: bool,
    pub history: Option<HistoryWindow>,
    pub box_name: Option<String>,
    pub hook: bool,
    pub cpu: Option<u32>,
    pub ram_mb: Option<u32>,
    pub disk_gb: Option<u32>,
    /// What boxes may do on this computer.
    pub link: Option<LinkPolicy>,
    /// Share timings with the org's ptxp-metrics store (None: leave as is).
    pub share_metrics: Option<bool>,
    /// Production-grade repository secrets stay on this computer (`--skip-prod`:
    /// `secrets` at dev+staging).
    pub skip_prod: bool,
    /// Which repository secrets move (`--secrets`, default all).
    pub secrets: SecretLevel,
    /// Where `ptxp` was started: its repo moves first (R26). None: not looked at.
    pub start: Option<PathBuf>,
    /// `--region`; None: the nearest.
    pub region: Option<String>,
}

impl Default for OnboardOpts {
    /// Worktrees on (`--no-worktrees` leaves them): their uncommitted work
    /// is work too, and moves as worktrees.
    fn default() -> OnboardOpts {
        OnboardOpts {
            only: Vec::new(),
            skip: Vec::new(),
            repos: Vec::new(),
            all_repos: false,
            no_repos: false,
            worktrees: true,
            history: None,
            box_name: None,
            hook: false,
            cpu: None,
            ram_mb: None,
            disk_gb: None,
            link: None,
            share_metrics: None,
            skip_prod: false,
            secrets: SecretLevel::All,
            start: None,
            region: None,
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct KindRow {
    pub kind: KindId,
    pub label: &'static str,
    pub files: u64,
    pub bytes: u64,
    pub secret: bool,
    pub selected: bool,
    /// A login read from the macOS Keychain: macOS asks the user once
    /// (`needs your OK in the macOS dialog`); an agent tells them to click
    /// Always Allow.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keychain: Option<String>,
    #[serde(skip)]
    pub found: Found,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct RepoPick {
    #[serde(flatten)]
    pub plan: RepoPlan,
    pub path: String,
    pub selected: bool,
    /// Why it is (not) selected: `active 2d ago`, `3 local commits`, `clean, 80d`.
    pub reason: String,
    pub last_active_days: Option<u64>,
}

/// What onboarding will do here: `ptxp plan -o json`, and the plan screen.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Plan {
    pub kinds: Vec<KindRow>,
    pub history_days: Option<u32>,
    pub code_folder: Option<String>,
    pub repos: Vec<RepoPick>,
    pub box_name: String,
    pub size: spec::Size,
    pub monorepo: bool,
    pub region: Option<String>,
    /// The region was picked for this computer (nearest), not set.
    pub region_auto: bool,
    pub hook: bool,
    pub link: LinkPolicy,
    pub agents: Vec<AgentId>,
    pub scan_ms: u64,
    /// The repo `ptxp` was started in (its box path): moved first.
    pub start_repo: Option<String>,
    /// The box path new windows open in after onboarding (R26).
    pub first_dir: Option<String>,
    pub skip_prod: bool,
    /// Which repository secrets move: `all`, `dev+staging`, `dev`.
    pub secrets: SecretLevel,
    /// Developer CLIs the box gets as Linux builds (kortix, agent-browser).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<ptxp_move::tools::BoxTool>,
    /// The size and region are the ones onboarding creates (the org's cap
    /// and the nearest region asked: [`place`]); false offline, a guess.
    pub placed: bool,
    /// Variables the shell startup files export, by NAME only (never a
    /// value): what an agent decides about without reading those files.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shell_vars: Vec<ShellVar>,
    /// Files under the home named like a login (auth, token, credentials):
    /// paths only, never read. This computer's Platinum login is never listed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub auth_files: Vec<String>,
    /// Ports the moved repos serve that a process here already holds: the
    /// box's will be shifted here (localhost:N+1) unless that one stops.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub port_collisions: Vec<PortCollision>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct PortCollision {
    pub port: u16,
    /// The repos that serve it.
    pub repos: Vec<String>,
    /// `postgres (pid 812)`, or None when another user's process holds it.
    pub holder: Option<String>,
    /// What would stop it (`brew services stop postgresql@16`).
    pub stop: Option<String>,
}

/// The selected repos' dev ports (supabase config, compose files, `PORT=`)
/// that something on this computer already listens on.
pub fn port_collisions(repos: &[RepoPick]) -> Vec<PortCollision> {
    let mut by_port: std::collections::BTreeMap<u16, Vec<String>> = Default::default();
    for r in repos.iter().filter(|r| r.selected && r.plan.worktree_of.is_none()) {
        for p in ptxp_link::holder::repo_ports(&r.plan.path) {
            by_port.entry(p).or_default().push(r.plan.name.clone());
        }
    }
    collisions_by_port(by_port)
}

/// Of the ports repos serve (port → the repos), the ones a process on this
/// computer holds, with that process (onboarding's plan, `ptxp verify`).
pub fn collisions_by_port(mut by_port: std::collections::BTreeMap<u16, Vec<String>>) -> Vec<PortCollision> {
    let ports: Vec<u16> = by_port.keys().copied().collect();
    ptxp_link::holder::collisions(&ports)
        .into_iter()
        .map(|(port, h)| PortCollision { port, repos: by_port.remove(&port).unwrap_or_default(), holder: h.as_ref().map(|h| h.describe()), stop: h.and_then(|h| h.stop) })
        .collect()
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ShellVar {
    pub name: String,
    /// `~/.zshrc`, …
    pub file: String,
    /// Named like a credential (`*_TOKEN`, `*_KEY`, `DATABASE_URL`, …).
    pub secret: bool,
}

/// The shell startup files' exported variables: names only (each line up
/// to its `=` is looked at; the value is never kept).
pub fn shell_vars(home: &Path) -> Vec<ShellVar> {
    let mut out: Vec<ShellVar> = Vec::new();
    for f in [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".bash_profile", ".bash_login", ".bashrc", ".profile", ".config/fish/config.fish"] {
        let Ok(text) = std::fs::read_to_string(home.join(f)) else { continue };
        for line in text.lines() {
            let l = line.trim_start();
            let name = if let Some(r) = l.strip_prefix("set ").filter(|_| f.ends_with(".fish")) {
                // fish: `set -gx NAME value`
                r.split_whitespace().find(|w| !w.starts_with('-')).map(str::to_string)
            } else {
                let l = l.strip_prefix("export ").unwrap_or(l).trim_start();
                let n: String = l.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
                (l[n.len()..].starts_with('=') && line.trim_start().starts_with("export ")).then_some(n)
            };
            let Some(name) = name.filter(|n| crate::secrets::env_name_ok(n)) else { continue };
            if out.iter().any(|v| v.name == name && v.file == format!("~/{f}")) {
                continue;
            }
            let secret = ptxp_move::envclass::key_class(&name) > ptxp_move::envclass::SecretClass::Dev;
            out.push(ShellVar { name, file: format!("~/{f}"), secret });
        }
    }
    out
}

/// Login-like files under the home, by name (never opened): the usual
/// places, and `~/.config`, `~/.local/share` three levels down.
pub fn auth_files(home: &Path) -> Vec<String> {
    const FILES: &[&str] = &[
        ".netrc", ".pgpass", ".npmrc", ".yarnrc.yml", ".pypirc", ".git-credentials", ".cargo/credentials.toml", ".cargo/credentials",
        ".gem/credentials", ".m2/settings.xml", ".gradle/gradle.properties", ".terraformrc", ".kube/config", ".docker/config.json",
        ".aws/credentials", ".aws/config", ".azure/msal_token_cache.json", ".config/gh/hosts.yml",
    ];
    let mut out: Vec<String> = FILES.iter().filter(|f| home.join(f).is_file()).map(|f| format!("~/{f}")).collect();
    let looks = |n: &str| {
        let n = n.to_ascii_lowercase();
        ["auth", "token", "credential", "secret", "session", "apikey", "api_key", "login"].iter().any(|w| n.contains(w)) || n == "hosts.yml" || n == ".netrc"
    };
    fn walk(dir: &Path, depth: usize, f: &mut dyn FnMut(&Path)) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let Ok(t) = e.file_type() else { continue };
            if t.is_dir() && depth > 0 {
                walk(&e.path(), depth - 1, f);
            } else if t.is_file() {
                f(&e.path());
            }
        }
    }
    let never = [home.join(".config/platinum"), ptxp_api::paths::config_dir()];
    for root in [".config", ".local/share"] {
        walk(&home.join(root), 3, &mut |p: &Path| {
            if out.len() < 300 && !never.iter().any(|n| p.starts_with(n)) && p.file_name().and_then(|n| n.to_str()).is_some_and(looks) {
                let t = tilde_of(p, home);
                if !out.contains(&t) {
                    out.push(t);
                }
            }
        });
    }
    out
}

impl Plan {
    pub fn chosen(&self) -> Vec<Found> {
        self.kinds.iter().filter(|k| k.selected).map(|k| k.found.clone()).collect()
    }
    pub fn moving(&self) -> Vec<&RepoPlan> {
        self.repos.iter().filter(|r| r.selected).map(|r| &r.plan).collect()
    }
}

fn home() -> PathBuf {
    ptxp_api::paths::home()
}

/// `~/Projects` (the first [`CODE_FOLDERS`] that exists), as `~/…`.
pub fn code_folder(home: &Path) -> Option<String> {
    CODE_FOLDERS.iter().find(|d| home.join(d).is_dir()).map(|d| format!("~/{d}"))
}

/// Where repositories are looked for (R26, "Starting where you are"): the
/// folder `ptxp` started in when it is a folder of repositories (not the
/// home, not inside a repository: that one is [`repos_for`]'s first), then
/// every usual code folder that exists.
pub fn code_roots(start: Option<&Path>, home: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Some(s) = start.filter(|s| !home.starts_with(s) && ptxp_move::repos::repo_root(s, home).is_none()) {
        if !ptxp_move::repos::find_repos(s, 3).is_empty() {
            out.push(s.to_path_buf());
        }
    }
    for d in CODE_FOLDERS {
        let p = home.join(d);
        if p.is_dir() && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// Why a repo found under `root` is a test fixture, not a project: a
/// folder between them (or the repo itself) is named like one
/// (`config-converge-e2e/boot/repo`, `tests/fixtures/x`).
pub fn fixture_reason(repo: &Path, root: &Path) -> Option<&'static str> {
    let rel = repo.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase()).collect();
    let (last, between) = parts.split_last()?;
    let testy = |c: &str| c.split(['-', '_', '.']).any(|w| matches!(w, "e2e" | "fixture" | "fixtures" | "testdata" | "tests" | "test" | "__tests__" | "tmp" | "scratch"));
    (between.iter().any(|c| testy(c)) || matches!(last.as_str(), "fixture" | "testdata")).then_some("a test fixture (e to move it)")
}

/// `/Users/me/Projects/kortix` → `~/Projects/kortix`.
fn tilde_of(p: &Path, home: &Path) -> String {
    match p.strip_prefix(home) {
        Ok(r) if !r.as_os_str().is_empty() => format!("~/{}", r.display()),
        Ok(_) => "~".into(),
        Err(_) => p.display().to_string(),
    }
}

/// Days since the repo's index, HEAD or reflog last changed (a stat each).
pub fn last_active_days(repo: &Path, now: SystemTime) -> Option<u64> {
    let git = repo.join(".git");
    let gitdir = if git.is_file() {
        std::fs::read_to_string(&git).ok().and_then(|s| s.strip_prefix("gitdir:").map(|p| repo.join(p.trim())))?
    } else {
        git
    };
    ["index", "HEAD", "logs/HEAD", "FETCH_HEAD"]
        .iter()
        .filter_map(|f| std::fs::metadata(gitdir.join(f)).and_then(|m| m.modified()).ok())
        .max()
        .and_then(|t| now.duration_since(t).ok())
        .map(|d| d.as_secs() / 86_400)
}

/// The default selection: active in the last 30 days, or holding work that
/// exists nowhere else (local-only commits, uncommitted or untracked files, stashes).
pub fn pick(plan: RepoPlan, days: Option<u64>, all: bool) -> RepoPick {
    let own = plan.local_only_commits + plan.dirty + plan.untracked.len() as u64 + plan.stashes;
    let (selected, reason) = if plan.local_only_commits > 0 {
        (true, format!("{} local commit{}", plan.local_only_commits, if plan.local_only_commits == 1 { "" } else { "s" }))
    } else if plan.dirty + plan.untracked.len() as u64 > 0 {
        (true, format!("{} uncommitted", plan.dirty + plan.untracked.len() as u64))
    } else if plan.stashes > 0 {
        (true, format!("{} stashed", plan.stashes))
    } else if days.is_some_and(|d| d <= ACTIVE_DAYS) {
        (true, format!("active {}", ago(days.unwrap_or(0))))
    } else {
        (all, format!("clean, {}", days.map(ago).unwrap_or_else(|| "never".into())))
    };
    let _ = own;
    RepoPick { path: plan.path.display().to_string(), plan, selected, reason, last_active_days: days }
}

fn ago(d: u64) -> String {
    match d {
        0 => "today".into(),
        1 => "yesterday".into(),
        d => format!("{d}d ago"),
    }
}

/// A monorepo needs the bigger box: workspace files at its root.
pub fn is_monorepo(repo: &Path) -> bool {
    ["turbo.json", "pnpm-workspace.yaml", "nx.json", "lerna.json", "rush.json"].iter().any(|f| repo.join(f).is_file())
        || std::fs::read_to_string(repo.join("Cargo.toml")).is_ok_and(|s| s.contains("[workspace]"))
        || std::fs::read_to_string(repo.join("package.json")).is_ok_and(|s| s.contains("\"workspaces\""))
}

/// Kinds the flags choose from what the scan found.
pub fn choose_kinds(found: &[Found], only: &[KindId], skip: &[KindId]) -> Vec<KindRow> {
    found
        .iter()
        .map(|f| {
            let on = if only.is_empty() { f.default_on && (f.files > 0 || !f.present.is_empty()) } else { only.contains(&f.kind) };
            KindRow { kind: f.kind, label: f.label, files: f.files, bytes: f.bytes, secret: f.secret, selected: on && !skip.contains(&f.kind), keychain: keychain_note(f), found: f.clone() }
        })
        .collect()
}

/// The plan, with no side effects and no network: the scan, the code folder
/// and its repositories, the box size.
pub fn plan(opts: &OnboardOpts, region: Option<&str>) -> Plan {
    let t0 = Instant::now();
    let h = home();
    let window = opts.history.unwrap_or_default();
    let (found, repos) = std::thread::scope(|s| {
        let scan = s.spawn(|| {
            let found = ptxp_move::scan::scan(&h, window);
            // The `scan` event, as `ptxp scan` records it (the repos are timed apart).
            let ms = t0.elapsed().as_millis() as u64;
            ptxp_metrics::record(ptxp_metrics::Event::new("scan", ms, true).attr("files", found.iter().map(|f| f.files).sum::<u64>()).attr("kinds", found.len() as u64));
            found
        });
        let mut repos = if opts.no_repos { Vec::new() } else { repos_for(opts, &h) };
        let level = secret_level(opts);
        if level != SecretLevel::All {
            for r in &mut repos {
                r.plan.limit_secrets(level);
            }
        }
        (scan.join().unwrap_or_default(), repos)
    });
    let scan_ms = t0.elapsed().as_millis() as u64;
    let kinds = choose_kinds(&found, &opts.only, &opts.skip);
    let monorepo = repos.iter().filter(|r| r.selected).any(|r| is_monorepo(&r.plan.path));
    let base = crate::usage_size::default_size(None, monorepo, &crate::usage_size::personal());
    let size = spec::Size { cpu: opts.cpu.unwrap_or(base.cpu), ram_mb: opts.ram_mb.unwrap_or(base.ram_mb), disk_gb: opts.disk_gb.unwrap_or(base.disk_gb) };
    let code = if opts.repos.is_empty() {
        let roots = code_roots(opts.start.as_deref(), &h);
        (!roots.is_empty()).then(|| roots.iter().map(|r| tilde_of(r, &h)).collect::<Vec<_>>().join(", "))
    } else {
        Some(opts.repos.join(","))
    };
    let tools = ptxp_move::tools::for_box(&h, &repos.iter().filter(|r| r.selected).map(|r| &r.plan).collect::<Vec<_>>());
    let start_repo = repos.first().filter(|r| r.reason == HERE).map(|r| r.plan.dest.clone());
    let first_dir = opts.start.as_deref().and_then(|d| ptxp_term::box_dir(d, &h)).filter(|_| start_repo.is_some());
    let mut link = opts.link.clone().unwrap_or_else(default_link);
    link.deny_paths(held_paths(repos.iter().map(|r| &r.plan)));
    // The box reads the directory you started in from the start (R26).
    if let Some(d) = opts.start.as_deref().filter(|d| start_repo.is_some() && !d.starts_with(&h)) {
        let d = d.display().to_string();
        if !link.files.contains(&d) {
            link.files.push(d);
        }
    }
    let port_collisions = port_collisions(&repos);
    Plan {
        kinds,
        history_days: window.days(),
        code_folder: if opts.no_repos { None } else { code },
        repos,
        box_name: opts.box_name.clone().unwrap_or_else(spec::default_box),
        size,
        monorepo,
        region: region.map(String::from),
        region_auto: false,
        hook: opts.hook,
        link,
        agents: ptxp_move::agents::local().iter().map(|a| a.id).collect(),
        scan_ms,
        start_repo,
        first_dir,
        skip_prod: secret_level(opts) != SecretLevel::All,
        secrets: secret_level(opts),
        tools,
        placed: false,
        shell_vars: shell_vars(&h),
        auth_files: auth_files(&h),
        port_collisions,
    }
}

/// `--secrets`, with `--skip-prod` on top.
pub fn secret_level(opts: &OnboardOpts) -> SecretLevel {
    if opts.skip_prod && opts.secrets == SecretLevel::All {
        SecretLevel::DevStaging
    } else {
        opts.secrets
    }
}

/// What only the API knows, into a plan: the region (`auto` when nobody set
/// it) and the box size from the org's per-box cap (the tier's maximum, up
/// to 16 cpu · 32 GB) unless `--cpu`/`--ram` chose one.
pub fn place(plan: &mut Plan, opts: &OnboardOpts, region: Option<String>, cap: Option<spec::Size>) {
    if plan.region.is_none() {
        plan.region_auto = opts.region.is_none() && region.is_some();
        plan.region = region;
    }
    // R28: the flags, else ptxp.toml, else the plan's largest box (usage_size).
    plan.placed = cap.is_some();
    let base = crate::usage_size::default_size(cap, plan.monorepo, &crate::usage_size::personal());
    plan.size = spec::Size { cpu: opts.cpu.unwrap_or(base.cpu), ram_mb: opts.ram_mb.unwrap_or(base.ram_mb), disk_gb: opts.disk_gb.unwrap_or(base.disk_gb) };
}

/// The reason of the repo `ptxp` was started in.
pub const HERE: &str = "you are here";

/// The repository `dir` is in: the nearest ancestor that is one (a `.git`
/// a GUI client left in a folder is not), below the home.
pub fn repo_root(dir: &Path) -> Option<PathBuf> {
    ptxp_move::repos::repo_root(dir, &home())
}

/// Everything `ptxp local` offers (founder, 2026-11-04): ports forwarded,
/// links open here, the clipboard both ways (images too), boxes read `~`
/// and the temp folder and write anywhere under `~`, and run commands here.
/// Logins, keys, held-back secrets and files that run code stay refused.
pub fn default_link() -> LinkPolicy {
    LinkPolicy::default()
}

/// Every repository secret a plan keeps on this computer (`--skip-prod`,
/// `--secrets`, files nothing uses), as absolute paths for the link's
/// [`LinkPolicy::deny`]: what the move held back, the link never hands over.
pub fn held_paths<'a>(plans: impl IntoIterator<Item = &'a RepoPlan>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in plans {
        for h in p.env_held.iter().filter(|h| !h.armor) {
            let a = p.path.join(&h.path).display().to_string();
            if !out.contains(&a) {
                out.push(a);
            }
        }
    }
    out
}

/// [`held_paths`] into the stored link policy (link.json made from the
/// defaults when there is none yet). The box cannot change it.
pub fn deny_held(paths: Vec<String>) -> std::io::Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let mut p = if ptxp_api::paths::link_policy().exists() { ptxp_link::policy::read() } else { default_link() };
    if p.deny_paths(paths) {
        ptxp_link::policy::write(&p)?;
    }
    Ok(())
}

fn repos_for(opts: &OnboardOpts, h: &Path) -> Vec<RepoPick> {
    let now = SystemTime::now();
    let explicit = !opts.repos.is_empty();
    let roots: Vec<PathBuf> = if explicit {
        opts.repos.iter().map(|r| ptxp_move::resolve_folder(r, h)).filter(|r| r.is_dir()).collect()
    } else {
        code_roots(opts.start.as_deref(), h)
    };
    // `ptxp` started in a folder of repos (code_roots puts it first): the default is that folder.
    let scoped: Option<&Path> = opts.start.as_deref().filter(|s| !explicit && roots.first().is_some_and(|r| r == s)).filter(|_| roots.len() > 1);
    let mut out: Vec<RepoPick> = Vec::new();
    for p in ptxp_move::repos::plan_folders(&roots, h, opts.worktrees) {
        if out.iter().any(|o| o.plan.dest == p.dest) {
            continue;
        }
        let days = last_active_days(&p.path, now);
        // Named on the command line: it moves whatever its state.
        let mut r = pick(p, days, opts.all_repos || explicit);
        if !explicit {
            let root = roots.iter().find(|root| r.plan.path.starts_with(root));
            if let Some(why) = root.and_then(|root| fixture_reason(&r.plan.path, root)) {
                // A test fixture's "local commits" are not work to move.
                r.selected = false;
                r.reason = why.into();
            } else if scoped.is_some_and(|s| !r.plan.path.starts_with(s)) && !opts.all_repos {
                // Started in a folder of repos: that folder is what moves.
                r.selected = false;
                r.reason = format!("outside {}", tilde_of(scoped.unwrap_or(h), h));
            }
        }
        out.push(r);
    }
    // Started inside a repo: it moves, first (R26), even outside the code folder.
    if let Some(root) = opts.start.as_deref().and_then(|d| ptxp_move::repos::repo_root(d, h)) {
        let real = std::fs::canonicalize(&root).unwrap_or(root.clone());
        let at = out.iter().position(|o| std::fs::canonicalize(&o.plan.path).unwrap_or(o.plan.path.clone()) == real);
        let mut here = match at {
            Some(i) => out.remove(i),
            None => {
                let base = if real.starts_with(h) { h.to_path_buf() } else { real.parent().unwrap_or(&real).to_path_buf() };
                let p = ptxp_move::repos::plan_repo(&real, &base);
                let days = last_active_days(&p.path, now);
                pick(p, days, true)
            }
        };
        here.selected = true;
        here.reason = HERE.into();
        out.insert(0, here);
    }
    out
}

// ── the plan screen ──────────────────────────────────────────────────────────

/// The plan as the screen shows it (spec "Deterministic flow"): one label
/// column, one value column ([`VALUE_COL`]), sizes right-aligned in their own.
pub fn plan_lines(p: &Plan, caps: &ptxp_ui::Caps, agent: Option<&Agent>, share: Option<bool>) -> Vec<String> {
    let t = |tone, s: &str| if caps.color { format!("{}{s}{}", ptxp_ui::sgr(tone, caps), ptxp_ui::RESET) } else { s.to_string() };
    let dot = if caps.unicode { " · " } else { ", " };
    let label = |indent: usize, l: &str, tone| t(tone, &format!("{:<w$}", l, w = VALUE_COL - indent));
    let row = |l: &str, text: String| format!("  {}{text}", label(2, l, Tone::Strong));
    let sub = |text: String| format!("{:<w$}{text}", "", w = VALUE_COL);
    // Sizes in their own column, right-aligned, after the longest description.
    let what_w = p.kinds.iter().filter(|k| k.selected).map(|k| ptxp_ui::width(kind_text(k.label).1) + 12).max().unwrap_or(0);
    let size_w = p.kinds.iter().filter(|k| k.selected).map(|k| ptxp_ui::width(&ptxp_ui::fmt_bytes(k.bytes))).max().unwrap_or(0);
    let item = |name: &str, what: &str, size: Option<String>| {
        let mut l = format!("    {}{}", label(4, name, Tone::Text), t(Tone::Dim, what));
        if let Some(sz) = size {
            let gap = (what_w + 3).saturating_sub(ptxp_ui::width(what)) + size_w.saturating_sub(ptxp_ui::width(&sz));
            l.push_str(&" ".repeat(gap.max(2)));
            l.push_str(&t(Tone::Dim, &sz));
        }
        l
    };
    let mut l = vec![String::new(), format!("  {}", t(Tone::Strong, "Moving to your Platinum home"))];
    let chosen: Vec<&KindRow> = p.kinds.iter().filter(|k| k.selected).collect();
    let is_agent = |k: KindId| matches!(k, KindId::Claude | KindId::Codex | KindId::Opencode | KindId::Pi);
    let hist = match p.history_days {
        None => "all sessions".to_string(),
        Some(0) => "no sessions".to_string(),
        Some(d) => format!("{d} days of sessions"),
    };
    for k in chosen.iter().filter(|k| is_agent(k.kind)) {
        let (name, what) = kind_text(k.label);
        let what = what.replace("sessions", &hist);
        l.push(item(name, &what, Some(ptxp_ui::fmt_bytes(k.bytes))));
    }
    let logins: Vec<&str> = chosen.iter().map(|k| login_name(k.kind)).filter(|n| !n.is_empty()).collect();
    if !logins.is_empty() {
        l.push(item("Logins", &logins.join(", "), None));
    }
    for n in chosen.iter().filter_map(|k| k.keychain.as_deref()) {
        l.push(sub(t(Tone::Warn, n)));
    }
    let rest: Vec<&str> = chosen
        .iter()
        .filter_map(|k| match k.kind {
            KindId::Git => Some("git identity"),
            KindId::Shell => Some("aliases, history"),
            KindId::Desktop => Some("Desktop"),
            _ => None,
        })
        .collect();
    if !rest.is_empty() {
        l.push(item("git · shell", &rest.join(", "), None));
    }
    if chosen.is_empty() {
        l.push(format!("    {}", t(Tone::Dim, "nothing (ptxp onboard --only … later)")));
    }
    let moving: Vec<&RepoPick> = p.repos.iter().filter(|r| r.selected).collect();
    let left: Vec<&RepoPick> = p.repos.iter().filter(|r| !r.selected).collect();
    match (&p.code_folder, moving.is_empty()) {
        (None, true) => l.push(row("Repos", t(Tone::Dim, "none (ptxp move <path> later)"))),
        (Some(f), true) if p.repos.is_empty() => l.push(row("Repos", t(Tone::Dim, &format!("none found in {f}")))),
        (f, _) => {
            let mains: Vec<&RepoPick> = moving.iter().copied().filter(|r| r.plan.worktree_of.is_none()).collect();
            let names: Vec<String> = ranked(&mains).iter().take(4).map(|r| if r.reason == HERE { format!("{} (you are here, first)", shown_name(r, &p.repos)) } else { shown_name(r, &p.repos) }).collect();
            let more = if mains.len() > 4 { format!(", … +{}", mains.len() - 4) } else { String::new() };
            let wher = f.as_deref().map(|f| format!(" in {f}")).unwrap_or_default();
            l.push(row("Repos", format!("{}{wher}: {}{more} {}", mains.len(), names.join(", "), t(Tone::Dim, "(their uncommitted work included)"))));
            let wts: Vec<&RepoPick> = moving.iter().copied().filter(|r| r.plan.worktree_of.is_some()).collect();
            let wts_left = left.iter().filter(|r| r.plan.worktree_of.is_some()).count();
            if !wts.is_empty() || wts_left > 0 {
                let dirty = wts.iter().filter(|r| r.plan.dirty + r.plan.untracked.len() as u64 > 0).count();
                let stay = if wts_left > 0 { format!("; {wts_left} clean and older stay here") } else { String::new() };
                l.push(sub(t(Tone::Dim, &format!("{} as worktrees ({dirty} with uncommitted work){stay}", plural(wts.len() as u64, "worktree")))));
            }
            let left_mains: Vec<&&RepoPick> = left.iter().filter(|r| r.plan.worktree_of.is_none()).collect();
            if !left_mains.is_empty() {
                let fixtures = left_mains.iter().filter(|r| r.reason.starts_with("a test fixture")).count();
                let outside = left_mains.iter().filter(|r| r.reason.starts_with("outside ")).count();
                let older = left_mains.len() - fixtures - outside;
                let mut why = Vec::new();
                if older > 0 {
                    why.push(format!("{older} older, clean"));
                }
                if outside > 0 {
                    why.push(format!("{outside} outside this folder"));
                }
                if fixtures > 0 {
                    why.push(plural(fixtures as u64, "test fixture"));
                }
                l.push(sub(t(Tone::Dim, &format!("{}: not moved (e to pick, ptxp move later)", why.join(", ")))));
            }
            if let Some(line) = secrets_line(&moving, p.secrets) {
                let prod = line.contains("production");
                l.push(sub(if prod { t(Tone::Warn, &line) } else { t(Tone::Dim, &line) }));
            }
            // R23: each production-grade file by path, moving or held back.
            let prod = prod_files(&moving);
            for (name, files, held) in prod.iter().take(PROD_ROWS) {
                let what = if *held { "stays here" } else { "moves" };
                l.push(sub(t(if *held { Tone::Dim } else { Tone::Warn }, &format!("{name}: {} ({what})", files.join(", ")))));
            }
            if prod.len() > PROD_ROWS {
                l.push(sub(t(Tone::Dim, &format!("… {} more with production secrets (ptxp plan -o json lists each)", plural((prod.len() - PROD_ROWS) as u64, "repo")))));
            }
        }
    }
    // Ports the repos serve that this computer already uses: the box's shift here.
    for c in p.port_collisions.iter().take(6) {
        let who = c.holder.clone().unwrap_or_else(|| "another user's process".into());
        let stop = c.stop.as_ref().map(|s| format!(" (`{s}`)")).unwrap_or_default();
        l.push(row("Ports", t(Tone::Warn, &format!("{} ({}): {who} has it here; the box's will shift unless it is stopped{stop}", c.port, c.repos.join(", ")))));
    }
    if !p.tools.is_empty() {
        let names: Vec<String> = p.tools.iter().map(|t| format!("{}{}", t.name, t.version.as_deref().map(|v| format!(" {v}")).unwrap_or_default())).collect();
        l.push(row("Tools", format!("{} {}", names.join(", "), t(Tone::Dim, "(Linux builds, in the background)"))));
    }
    let region = match (&p.region, p.region_auto) {
        (Some(r), true) => format!("{r} (nearest)"),
        (Some(r), false) => r.clone(),
        (None, _) => "the nearest region".into(),
    };
    l.push(row("Computer", format!("{}{dot}{region}", spec::size_text(p.size.cpu, p.size.ram_mb))));
    // The blast radius, before the yes: Platinum keys cannot be scoped to one owner yet.
    l.push(sub(t(Tone::Dim, "its key (30 days, on your home) can manage every machine and volume in your org, as yours can")));
    if p.hook {
        let wher = p.first_dir.as_deref().map(|d| format!(", in {d}")).unwrap_or_default();
        l.push(row("Then", format!("new terminal windows open on your computer on Platinum{wher}{dot}its ports on your localhost")));
    } else {
        l.push(row("Then", format!("ptxp attach opens a terminal on your box{dot}its ports on your localhost")));
    }
    l.push(sub(t(Tone::Dim, &format!("{} (ptxp link to change)", link_text(&p.link)))));
    if let Some(s) = share {
        let what = if s { "timings shared with your org's ptxp-metrics store (m: keep them local)" } else { "timings kept on this computer (m: share with your org)" };
        l.push(row("Metrics", t(Tone::Dim, what)));
    }
    l.push(String::new());
    l.push(footer(caps, agent));
    l
}

/// Where values start on the plan screen.
pub const VALUE_COL: usize = 18;

/// Repos named one production-file row each on the plan screen.
const PROD_ROWS: usize = 6;

/// The repos to name first: where you are, then work only here (local
/// commits, uncommitted files), then the most recently active.
fn ranked<'a>(rs: &[&'a RepoPick]) -> Vec<&'a RepoPick> {
    let mut v = rs.to_vec();
    v.sort_by_key(|r| {
        let own = r.plan.local_only_commits + r.plan.dirty + r.plan.untracked.len() as u64 + r.plan.stashes;
        (r.reason != HERE, r.last_active_days.unwrap_or(u64::MAX), std::cmp::Reverse(own))
    });
    v
}

/// The repo's name, with its folder when another repo has the same name.
fn shown_name(r: &RepoPick, all: &[RepoPick]) -> String {
    if all.iter().filter(|o| o.plan.name == r.plan.name).count() > 1 {
        format!("{} ({})", r.plan.name, tilde_of(&r.plan.path, &home()))
    } else {
        r.plan.name.clone()
    }
}

/// Per repo, its production-grade env files by path: (repo, files, held back).
fn prod_files(repos: &[&RepoPick]) -> Vec<(String, Vec<String>, bool)> {
    use ptxp_move::envclass::SecretClass;
    let mut out = Vec::new();
    for r in repos {
        let moves: Vec<String> = r.plan.env.iter().filter(|f| f.class == SecretClass::Prod).map(|f| f.path.clone()).collect();
        let held: Vec<String> = r.plan.env_held.iter().filter(|f| f.class == SecretClass::Prod && f.unused.is_none()).map(|f| f.path.clone()).collect();
        if !moves.is_empty() {
            out.push((r.plan.name.clone(), moves, false));
        }
        if !held.is_empty() {
            out.push((r.plan.name.clone(), held, true));
        }
    }
    out
}

fn footer(caps: &ptxp_ui::Caps, agent: Option<&Agent>) -> String {
    let dot = if caps.unicode { " · " } else { ", " };
    let keys = match agent {
        Some(a) => format!("Enter: let {} do it{dot}h: do it here{dot}e: edit{dot}Ctrl-C: cancel", a.label),
        None => format!("Enter to start{dot}e to edit{dot}Ctrl-C to cancel"),
    };
    format!("  {}", if caps.color { format!("{}{keys}{}", ptxp_ui::sgr(Tone::Dim, caps), ptxp_ui::RESET) } else { keys })
}

/// `Claude Code: login, settings, …` → ("Claude Code", "login, settings, …"):
/// one description per kind, from the registry, for the plan and the editor.
pub fn kind_text(label: &str) -> (&str, &str) {
    label.split_once(": ").unwrap_or((label, ""))
}

/// What boxes may do with this computer's files and commands, as a sentence.
pub fn link_text(p: &LinkPolicy) -> String {
    let files = if p.files.is_empty() { "nothing".to_string() } else { p.files.join(", ") };
    let reach = match (p.files.is_empty(), p.write, p.write_files.is_empty()) {
        (true, _, _) => "your box cannot reach files".to_string(),
        (false, false, _) => format!("your box can read files in {files}"),
        (false, true, true) => format!("your box can read and write files in {files}"),
        (false, true, false) => format!("your box can read files in {files} and write to {}", p.write_files.join(", ")),
    };
    let run = if p.exec { " and run commands" } else { "" };
    format!("{reach}{run} on this computer")
}

/// `3 env files: 1 dev, 1 with credentials, 1 production-grade (…)`, by
/// class (never a value), what `--secrets` holds back said; None without any.
pub fn secrets_line(repos: &[&RepoPick], level: SecretLevel) -> Option<String> {
    use ptxp_move::envclass::SecretClass;
    let files: Vec<&ptxp_move::envclass::EnvFile> = repos.iter().flat_map(|r| r.plan.env.iter()).collect();
    let held: Vec<&ptxp_move::envclass::EnvFile> = repos.iter().flat_map(|r| r.plan.env_held.iter()).collect();
    if files.is_empty() && held.is_empty() {
        return None;
    }
    let n = |c: SecretClass| files.iter().filter(|f| f.class == c).count();
    let mut parts = Vec::new();
    for (c, what) in [(SecretClass::Dev, "dev"), (SecretClass::Staging, "with credentials"), (SecretClass::Prod, "production-grade")] {
        if n(c) > 0 {
            parts.push(format!("{} {what}", n(c)));
        }
    }
    let mut tail = String::new();
    if n(SecretClass::Prod) > 0 {
        tail.push_str(" (production access on every box; --skip-prod keeps them here, judged by file and key names)");
    }
    let unused = held.iter().filter(|h| h.unused.is_some()).count();
    let held: Vec<&&ptxp_move::envclass::EnvFile> = held.iter().filter(|h| h.unused.is_none()).collect();
    if !held.is_empty() {
        let (mut keys, mut whole) = (0usize, 0usize);
        for r in repos {
            for h in r.plan.env_held.iter().filter(|h| h.unused.is_none()) {
                if r.plan.env.iter().any(|f| f.path == h.path) {
                    keys += h.keys.len();
                } else {
                    whole += 1;
                }
            }
        }
        let mut what = Vec::new();
        if whole > 0 {
            what.push(plural(whole as u64, "file"));
        }
        if keys > 0 {
            what.push(plural(keys as u64, "key"));
        }
        tail.push_str(&format!("; {} stay here (--secrets {})", what.join(" and "), level.as_str()));
    }
    if unused > 0 {
        tail.push_str(&format!("; {} nothing uses (stale copies, keys without a profile) stay{} here", plural(unused as u64, "file"), if unused == 1 { "s" } else { "" }));
    }
    let lead = if files.is_empty() { "no env files move".to_string() } else { format!("{}: {}", plural(files.len() as u64, "env file"), parts.join(", ")) };
    Some(format!("{lead}{tail}"))
}

/// `Claude login: needs your OK in the macOS dialog (click Always Allow)`
/// for a kind whose login the scan found in the Keychain.
pub fn keychain_note(f: &Found) -> Option<String> {
    let kinds: Vec<ptxp_move::Kind> = ptxp_move::kinds::registry(ptxp_move::kinds::this_os()).into_iter().filter(|k| k.id == f.kind).collect();
    ptxp_move::home::keychain_items(&kinds).iter().find(|(_, _, to)| f.present.iter().any(|p| p == to)).map(|_| {
        let what = if f.kind == KindId::Claude { "Claude login".to_string() } else { format!("{} login", f.kind.as_str()) };
        format!("{what}: needs your OK in the macOS dialog (click Always Allow)")
    })
}

fn login_name(k: KindId) -> &'static str {
    match k {
        KindId::Gh => "GitHub",
        KindId::Aws => "AWS",
        KindId::Gcloud => "Google Cloud",
        KindId::Npm => "npm",
        KindId::Vercel => "Vercel",
        KindId::Cloudflare => "Cloudflare",
        KindId::Supabase => "Supabase",
        _ => "",
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    Go,
    Agent,
    Edit,
    ToggleShare,
    Cancel,
}

/// One key: Enter / h / a / e / m / Ctrl-C (raw mode, nothing echoed).
fn read_key(agent: bool) -> std::io::Result<Answer> {
    use crossterm::event::{read, Event, KeyCode, KeyEventKind, KeyModifiers};
    // Through the guard: a SIGTERM, a closed window or a panic here gives
    // the terminal its cooked mode back.
    ptxp_ui::guard::enter_raw()?;
    let r = loop {
        match read() {
            Ok(Event::Key(k)) if k.kind != KeyEventKind::Release => {
                let ctrl = k.modifiers.contains(KeyModifiers::CONTROL);
                match k.code {
                    KeyCode::Char('c') | KeyCode::Char('d') if ctrl => break Ok(Answer::Cancel),
                    KeyCode::Esc | KeyCode::Char('q') => break Ok(Answer::Cancel),
                    KeyCode::Enter => break Ok(if agent { Answer::Agent } else { Answer::Go }),
                    KeyCode::Char('h') | KeyCode::Char('y') if agent => break Ok(Answer::Go),
                    KeyCode::Char('a') if agent => break Ok(Answer::Agent),
                    KeyCode::Char('e') => break Ok(Answer::Edit),
                    KeyCode::Char('m') => break Ok(Answer::ToggleShare),
                    _ => {}
                }
            }
            Ok(_) => {}
            Err(e) => break Err(e),
        }
    };
    ptxp_ui::guard::leave_raw();
    r
}

/// The plan screen until an answer: redrawn in place on a toggle and after
/// the editor (Esc there comes back here, unchanged). Enter collapses the
/// footer to "✓ Plan approved".
pub fn ask_plan(plan: &mut Plan, agent: Option<&Agent>, share: &mut Option<bool>) -> anyhow::Result<Answer> {
    let caps = *ptxp_ui::caps();
    let mut drawn = 0usize;
    loop {
        // One terminal row each (cut to the width), so the redraw counts rows right.
        let w = (caps.width as usize).saturating_sub(1).max(20);
        let lines: Vec<String> = plan_lines(plan, &caps, agent, *share).into_iter().map(|l| ptxp_ui::truncate(&l, w)).collect();
        let mut s = String::new();
        if drawn > 0 {
            s.push_str(&format!("\x1b[{drawn}F\x1b[J"));
        }
        for l in &lines {
            s.push_str(l);
            s.push('\n');
        }
        let _ = ptxp_ui::eprintln_above(s.trim_end_matches('\n'));
        drawn = lines.len();
        let answer = read_key(agent.is_some())?;
        // The footer is the last line: replaced by what happens next.
        if caps.tty {
            let _ = ptxp_ui::eprintln_above("\x1b[1F\x1b[J\x1b[1A");
            drawn -= 1;
        }
        match answer {
            Answer::ToggleShare => {
                if let Some(v) = share {
                    *v = !*v;
                }
            }
            Answer::Edit => {
                let before = plan.clone();
                match edit(plan) {
                    Ok(answered) => drawn += answered,
                    Err(e) if is_back(&e) => *plan = before,
                    Err(e) if is_interrupt(&e) => {
                        *plan = before;
                        return Ok(Answer::Cancel);
                    }
                    Err(e) => return Err(e),
                }
            }
            Answer::Cancel => return Ok(Answer::Cancel),
            a => {
                let g = ptxp_ui::glyphs();
                let _ = ptxp_ui::eprintln_above(&format!("  {} {}", paint(Tone::Accent, g.ok), "Plan approved"));
                return Ok(a);
            }
        }
    }
}

fn is_back(e: &anyhow::Error) -> bool {
    matches!(e.downcast_ref::<ptxp_ui::prompt::PromptError>(), Some(ptxp_ui::prompt::PromptError::Back))
}
fn is_interrupt(e: &anyhow::Error) -> bool {
    matches!(e.downcast_ref::<ptxp_ui::prompt::PromptError>(), Some(ptxp_ui::prompt::PromptError::Interrupted))
}

/// `e`: the plan as a checklist (the only interactive editing). The lines
/// its answered prompts left. Esc anywhere is [`ptxp_ui::prompt::PromptError::Back`].
fn edit(plan: &mut Plan) -> anyhow::Result<usize> {
    use ptxp_ui::prompt::{multi, Choice};
    let mut lines = 0;
    let kinds: Vec<Choice> = plan.kinds.iter().map(|k| Choice::new(kind_text(k.label).0).hint(kind_hint(k))).collect();
    let on: Vec<bool> = plan.kinds.iter().map(|k| k.selected).collect();
    let picked = multi("What moves to your home?", &kinds, &on)?;
    lines += 1;
    for (k, p) in plan.kinds.iter_mut().zip(picked) {
        k.selected = p;
    }
    if !plan.repos.is_empty() {
        let repos: Vec<Choice> = plan.repos.iter().map(|r| Choice::new(shown_name(r, &plan.repos)).hint(format!("{} · {} · {}", r.plan.dest, r.plan.branch, r.reason))).collect();
        let on: Vec<bool> = plan.repos.iter().map(|r| r.selected).collect();
        let picked = multi("Which repositories move onto the box?", &repos, &on)?;
        lines += 1;
        for (r, p) in plan.repos.iter_mut().zip(picked) {
            r.selected = p;
        }
    }
    plan.hook = ptxp_ui::prompt::confirm("Open every new terminal window on your box?", plan.hook)?;
    Ok(lines + 1)
}

/// `login, settings, … · 12 files · 3.1 MB`; a login that is a token (gh), `token`.
fn kind_hint(k: &KindRow) -> String {
    let what = kind_text(k.label).1;
    let size = if k.files == 0 && k.bytes == 0 && k.secret { "token".to_string() } else { format!("{} · {}", plural(k.files, "file"), ptxp_ui::fmt_bytes(k.bytes)) };
    if what.is_empty() { size } else { format!("{what} · {size}") }
}

// ── the run ──────────────────────────────────────────────────────────────────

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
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
    /// Where new windows open (the repo onboarding started in), when it moved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_dir: Option<String>,
    /// Each Keychain login: `moved`, or `needs_ok` with the one action.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub logins: Vec<ptxp_move::home::LoginNote>,
}

struct Phases(std::sync::Mutex<Vec<Phase>>);
impl Phases {
    fn add(&self, name: &str, ms: u64, detail: Option<serde_json::Value>) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).push(Phase { name: name.into(), ms, detail });
        ptxp_metrics::record(ptxp_metrics::Event::new(format!("onboard.{}", name.replace(' ', "_")), ms, true));
    }
}

/// Home volume → (image → boot → setup → repos) ∥ home upload ∥ box key →
/// the home handed to dev → agent memory re-keyed → manifest → hook. The
/// box boots while the home uploads (neither needs the other); repos move
/// two at a time, the one you started in first, then the largest. The login
/// CLIs install in the background. Each step is a line on `ui` with its time.
pub async fn run(ctx: &Ctx, plan: &Plan, opts: &OnboardOpts, ui: &Ui) -> anyhow::Result<OnboardResult> {
    let t0 = Instant::now();
    let ph = Phases(std::sync::Mutex::new(Vec::new()));
    let chosen = plan.chosen();
    let window = opts.history.unwrap_or_default();
    // A region someone chose goes to the create; the nearest one is where the
    // API puts the box anyway (with its home), so it is only shown.
    let ctx = &{
        let mut c = ctx.clone();
        if plan.region.is_some() && !plan.region_auto {
            c.settings.region.clone_from(&plan.region);
        }
        c
    };

    if let Some(p) = &opts.link {
        ptxp_link::policy::write(p)?;
    }
    // Whatever link.json said before: what this move holds back is never read over the link.
    deny_held(held_paths(plan.repos.iter().map(|r| &r.plan)))?;
    if let Some(s) = opts.share_metrics {
        let dir = ptxp_metrics::state_dir();
        let mut c = ptxp_metrics::share::Consent::load(&dir);
        c.share = Some(s);
        let _ = c.save(&dir);
    }

    let tk = ui.task("Home volume");
    let home = boxes::ensure_home(ctx).await.inspect_err(|e| tk.fail(&short(e)))?;
    tk.ok(Some(&format!("{} at {}{}", home.name, spec::HOME_MOUNT, if home.node_share { " · node share" } else { "" })));
    // Node share: a first box gets the shared /work (R27); the workspace
    // volume's existence is what makes boxes mount it (boxes::decide_work).
    if home.node_share && boxes::list(ctx).await.is_ok_and(|l| l.is_empty()) {
        let _ = ptxp_api::volumes::Volume::open(&ctx.client, &spec::work_volume()).await;
    }
    ph.add("home volume", tk.ms(), None);

    let (ti, th, tkey) = (ui.task("Machine image"), ui.task("Moving your home"), ui.task("Machine key"));
    let name = plan.box_name.clone();
    // The box once set up, the home once uploaded, and the home once pulled
    // and dev's: repos clone only after that (a private clone reads the
    // uploaded gh login), while their stages pack and upload at once.
    let (box_tx, box_rx) = tokio::sync::watch::channel::<Option<DevBox>>(None);
    let (up_tx, up_rx) = tokio::sync::watch::channel(false);
    let (ready_tx, ready_rx) = tokio::sync::watch::channel(false);
    // The box: image, boot, setup. Then its repos, while the home may still be uploading.
    let the_box = async {
        let box_tx = box_tx;
        let r = boxes::ensure_template(ctx, &crate::image::template_spec(), false, &ti).await;
        match &r {
            Ok(()) => ti.ok(Some(spec::TEMPLATE)),
            Err(e) => ti.fail(&short(e)),
        }
        ph.add("box image", ti.ms(), None);
        r?;
        let tb = ui.task("Your computer on Platinum");
        let (b, fresh) = boot(ctx, &name, plan.size, &tb).await.inspect_err(|e| tb.fail(&short(e)))?;
        tb.ok(Some(&format!("{} · {}", b.size_label(), b.region.as_deref().unwrap_or(""))));
        ph.add("boot box", tb.ms(), None);
        let ts = ui.task("Machine setup");
        let rep = if fresh { setup::setup_new_box(ctx, &b, &ts, true).await } else { setup::setup_box_with(ctx, &b, &ts, true).await }.inspect_err(|e| ts.fail(&short(e)))?;
        ts.ok(Some(&format!("{} · ptxp {}", rep.arch, if rep.binary_current { "current" } else { "installed" })));
        ph.add("box setup", ts.ms(), None);
        box_tx.send_replace(Some(b.clone()));
        // The CLIs of moved logins the image does not carry: in the background.
        let mut clis = cli_installs(&chosen);
        clis.extend(plan.tools.iter().map(|t| t.name));
        if !clis.is_empty() {
            match ptxp_api::exec::spawn(ctx, &b, &cli_install_script(&clis, &plan.tools), Duration::from_secs(1800)).await {
                Ok(_) => ui.note(&format!("{} installing in the background (ptxp doctor shows when it is done)", clis.join(", "))),
                Err(e) => ui.warn(&format!("{} did not start installing: {}", clis.join(", "), short(&e.into()))),
            }
        }
        let repos = move_repos(ctx, &b, plan, ui, &ph, ready_rx).await;
        anyhow::Ok((b, repos))
    };
    let up = async {
        let up_tx = up_tx;
        let r = ptxp_move::home::migrate(ctx, &chosen, window, &th).await;
        // Failed or not: whatever arrived is handed to dev (the run fails on it after).
        up_tx.send_replace(true);
        match &r {
            Ok(h) => {
                let files: u64 = h.kinds.iter().map(|k| k.files).sum();
                let bytes: u64 = h.kinds.iter().map(|k| k.bytes).sum();
                th.ok(Some(&format!("{} · {} · {} · {} sent", plural(h.kinds.len() as u64, "kind"), plural(files, "file"), ptxp_ui::fmt_bytes(bytes), ptxp_ui::fmt_bytes(h.uploaded_bytes))));
                ph.add("move home", th.ms(), Some(serde_json::json!({ "kinds": h.kinds, "uploaded_bytes": h.uploaded_bytes, "history_days": window.days() })));
            }
            Err(e) => th.fail(&short(e)),
        }
        r
    };
    let key = async {
        let r = box_cli(ctx, &home.name, &tkey).await;
        match &r {
            Ok(made) => tkey.ok(Some(if *made { "a key of its own, on the home (renewed every 30 days)" } else { "already there" })),
            Err(e) => tkey.fail(&short(e)),
        }
        ph.add("box key", tkey.ms(), None);
        r
    };
    // What was uploaded after the box mounted the home: visible, and dev's;
    // then the Codex/pi pointer blocks, written into the user's files now
    // that they are there (box setup held them back: skill_box::HOME_PENDING).
    // Then the repos' box side may start.
    let released = std::sync::atomic::AtomicBool::new(false);
    let own = async {
        let ready_tx = ready_tx;
        // Not after the box key: a pull this late finds the mount already
        // written by the box (its agent, setup) and the upload stayed
        // invisible and root's (e2e run 21-43-59). A key that lands after
        // the pull reaches the box with its next sync; verify's "Box signed
        // in" repair pulls again.
        let (mut box_rx, mut up_rx) = (box_rx, up_rx);
        let Ok(b) = box_rx.wait_for(Option::is_some).await.map(|b| b.clone()) else { return };
        let Some(b) = b else { return };
        let _ = up_rx.wait_for(|d| *d).await;
        let to = ui.task("Your home on the box");
        // Only once the box sees the upload: the chown and the pointer blocks
        // are box writes, and a box write to a file its mount has not seen
        // yet wins the merge (the user's ~/.codex/AGENTS.md became the
        // pointer block alone, e2e 2026-10-26). Not current yet: the hold
        // stays and the "Home mounts" step below releases it.
        if setup::pull_home_until_current(ctx, &b, 4).await {
            let script = format!("{}\n{}", crate::image::own_uploaded_script(), crate::skill_box::release_script());
            let _ = ptxp_api::exec::exec(ctx, &b, &script, Duration::from_secs(80)).await;
            released.store(true, std::sync::atomic::Ordering::SeqCst);
            to.ok(Some(&format!("{} on {}", spec::HOME_MOUNT, b.name)));
        } else {
            to.warn(&format!("{} on {}: not current yet, finished after the manifest", spec::HOME_MOUNT, b.name));
        }
        ph.add("own home", to.ms(), None);
        ready_tx.send_replace(true);
    };
    let (bx, homed, keyed, ()) = tokio::join!(the_box, up, key, own);
    let home_result = homed?;
    let logins = home_result.logins.clone();
    for n in logins.iter().filter(|n| n.state != "moved") {
        ui.warn(&n.line());
    }
    keyed?;
    let (b, repos) = bx?;

    // By box path: two repos may share a name (two `platinum` clones).
    let moved: Vec<Moved> = plan.moving().iter().filter(|p| repos.iter().any(|r| r.ok && r.dest == p.dest)).map(|p| Moved { from: p.path.clone(), to: p.dest.clone() }).collect();
    if !moved.is_empty() {
        let tk = ui.task("Agent memory");
        match ptxp_move::repos::rekey(ctx, &b, &moved).await {
            Ok(r) if r.ok() => tk.ok(Some("re-keyed to the box's paths")),
            Ok(r) => tk.warn(&format!("exit {}", r.code)),
            Err(e) => tk.warn(&short(&e)),
        }
        ph.add("re-key agent memory", tk.ms(), None);
    }

    let vol = Volume::open(&ctx.client, &home.name).await?;
    let now = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms());
    let moving: Vec<RepoPlan> = plan.moving().into_iter().filter(|p| repos.iter().any(|r| r.ok && r.dest == p.dest)).cloned().collect();
    let default_agent = ptxp_move::agents::default_agent().map(|a| a.id.as_str().to_string());
    // Their folders here: the shell hook's folders (a window opened in one lands on the box).
    let moved_here: Vec<std::path::PathBuf> = moving.iter().map(|p| p.path.clone()).collect();
    let box_name = b.name.clone();
    ptxp_move::manifest::update(&vol, move |m| {
        m.record_home(&chosen, &home_result, &now);
        for p in &moving {
            m.record_repo(p, &box_name, &now);
        }
        if m.default_agent.is_none() {
            m.default_agent = default_agent.or_else(|| Some("claude".into()));
        }
    })
    .await?;
    // The home upload, the box key and the manifest went through the API
    // while the box mounted the home: every mount of it to the head before
    // the box commits again (docs/internal/ptxp.md Known issues, fresh.rs).
    let tf = ui.task("Home mounts");
    match crate::fresh::ensure_fresh(ctx, &home.name, std::slice::from_ref(&b), &Default::default()).await {
        Ok(r) if r.ok() => tf.ok(Some(&r.line())),
        Ok(r) => tf.warn(&r.line()),
        Err(e) => tf.warn(&short(&e)),
    }
    ph.add("home mounts", tf.ms(), None);
    // The upload's chown and the pointer blocks, if the box did not see the
    // home in time above; still behind, the hold stays (`ptxp verify --fix`
    // brings the mount current and box setup releases it).
    if !released.load(std::sync::atomic::Ordering::SeqCst) {
        let th = ui.task("Your home on the box");
        if setup::pull_home_until_current(ctx, &b, 6).await {
            let script = format!("{}\n{}", crate::image::own_uploaded_script(), crate::skill_box::release_script());
            let _ = ptxp_api::exec::exec(ctx, &b, &script, Duration::from_secs(80)).await;
            th.ok(Some(&format!("{} on {}", spec::HOME_MOUNT, b.name)));
        } else {
            th.warn("the box's home mount is still behind: agent pointer blocks wait (ptxp verify --fix)");
        }
        ph.add("own home (late)", th.ms(), None);
    }


    // This computer's skill copies, when an older build left some.
    if let Ok(Some(r)) = skill::refresh(&ptxp_api::paths::home()) {
        ui.note(&format!("ptxp skill brought current for your agents here ({} old copies removed)", r.removed.len()));
    }
    if opts.hook {
        // Scoped to the moved projects: a window opened in one lands on the
        // box, every other shell stays local (none moved: nowhere yet).
        let files = ptxp_term::hook::install()?;
        ptxp_term::hook::set_enabled(true)?;
        crate::commands::register_hook_folders(ui, &moved_here);
        let n = ptxp_term::hook::scope().paths.len();
        let where_ = if n == 0 { "no folders yet: ptxp hook add <folder>".to_string() } else { format!("{n} folder{}", if n == 1 { "" } else { "s" }) };
        ui.step(ptxp_ui::Step::ok("Shell hook").detail(format!("{} · {where_}", files.iter().map(|f| tilde(f)).collect::<Vec<_>>().join(", "))));
    } else {
        // Without the hook in the rc files the folders still go on the list,
        // for a later `ptxp hook install`.
        crate::commands::register_hook_folders(ui, &moved_here);
    }
        Ok(OnboardResult {
        box_id: b.id.clone(),
        box_name: b.name.clone(),
        home: home.name,
        node_share: home.node_share,
        phases: ph.0.into_inner().unwrap_or_default(),
        total_ms: t0.elapsed().as_millis() as u64,
        repos,
        first_dir: plan.first_dir.clone(),
        logins,
    })
}

/// Repos onto `b`, two at a time: the one `ptxp` started in first, then the
/// largest (most of a move is box-side: a clone, a restore), each its own line.
async fn move_repos(ctx: &Ctx, b: &DevBox, plan: &Plan, ui: &Ui, ph: &Phases, home_ready: tokio::sync::watch::Receiver<bool>) -> Vec<RepoOutcome> {
    use futures_util::StreamExt;
    let mut order: Vec<&RepoPlan> = plan.moving();
    let first = plan.start_repo.clone();
    // Worktrees after their main repo (a worktree needs it on the box).
    order.sort_by_key(|p| (Some(&p.dest) != first.as_ref(), p.worktree_of.is_some(), std::cmp::Reverse(p.bytes)));
    let one = |p: &'_ RepoPlan| {
        let p = p.clone();
        let mut ready = home_ready.clone();
        async move {
            let tr = ui.task(p.name.clone());
            let gate = async move {
                let _ = ready.wait_for(|r| *r).await;
            };
            match ptxp_move::repos::move_repo_after(ctx, b, &p, &tr, gate).await {
                Ok(r) if r.result.ok() => {
                    tr.ok(Some(&format!("{} · {}", r.dest, p.branch)));
                    ph.add(&format!("move repo {}", p.name), tr.ms(), Some(serde_json::json!({ "dest": r.dest, "staged_bytes": r.staged_bytes, "stage_ms": r.stage_ms, "restore_ms": r.restore_ms })));
                    RepoOutcome { name: p.name.clone(), dest: r.dest.clone(), ok: true, error: None }
                }
                Ok(r) => {
                    let why = r.result.tail(300).lines().rfind(|l| !l.trim().is_empty()).unwrap_or("").to_string();
                    tr.fail(&format!("exit {}: {why}", r.result.code));
                    RepoOutcome { name: p.name.clone(), dest: r.dest, ok: false, error: Some(format!("exit {}: {why}", r.result.code)) }
                }
                Err(e) => {
                    tr.fail(&short(&e));
                    RepoOutcome { name: p.name.clone(), dest: p.dest.clone(), ok: false, error: Some(short(&e)) }
                }
            }
        }
    };
    // The started-in repo alone first (the box is usable with it), then the rest in pairs.
    let mut out = Vec::new();
    let mut rest = order.into_iter().peekable();
    if first.is_some() {
        if let Some(p) = rest.next_if(|p| Some(&p.dest) == first.as_ref()) {
            out.push(one(p).await);
        }
    }
    // A worktree waits for its main repo: mains first (in pairs), then worktrees.
    let (mains, wts): (Vec<&RepoPlan>, Vec<&RepoPlan>) = rest.partition(|p| p.worktree_of.is_none());
    out.extend(futures_util::stream::iter(mains).map(one).buffer_unordered(MOVES_AT_ONCE).collect::<Vec<_>>().await);
    out.extend(futures_util::stream::iter(wts).map(one).buffer_unordered(MOVES_AT_ONCE).collect::<Vec<_>>().await);
    let ok: Vec<&RepoPlan> = plan.moving().into_iter().filter(|p| out.iter().any(|o| o.ok && o.dest == p.dest)).collect();
    register_worktrees(ctx, b, &ok, ui).await;
    out
}

/// After repos moved, on the box in the background as dev, one job: their
/// local services (suna's Supabase schema, platinum's dev Postgres:
/// [`ptxp_move::repos::prepare_script`]), then moved worktrees registered
/// with kortix's worktree CLI (each `pnpm worktree create` installs).
pub async fn register_worktrees(ctx: &Ctx, b: &DevBox, moved: &[&RepoPlan], ui: &Ui) {
    let prep = ptxp_move::repos::prepare_script(moved);
    let wt = ptxp_move::repos::worktree_register_script(moved);
    if prep.is_none() && wt.is_none() {
        return;
    }
    let s = format!("{}{}", prep.as_deref().unwrap_or(""), wt.as_deref().unwrap_or(""));
    let script = format!("setsid {} >/dev/null 2>&1 </dev/null &\nsleep 0.1\n", ptxp_api::exec::as_dev(&s));
    let what = match (&prep, &wt) {
        (Some(_), Some(_)) => format!("local services and worktrees setting up in the background ({}, {})", ptxp_move::repos::PREPARE_LOG, ptxp_move::repos::WORKTREE_LOG),
        (Some(_), None) => format!("local services setting up in the background ({})", ptxp_move::repos::PREPARE_LOG),
        _ => format!("worktrees registering with pnpm worktree in the background ({})", ptxp_move::repos::WORKTREE_LOG),
    };
    match ptxp_api::exec::spawn(ctx, b, &script, Duration::from_secs(3 * 3600)).await {
        Ok(_) => ui.note(&what),
        Err(e) => ui.warn(&format!("{what}: did not start: {}", short(&e.into()))),
    }
}

/// Repo moves in flight at once (the org has two upload slots; the home may hold one).
const MOVES_AT_ONCE: usize = 2;

/// `1 kind`, `3 kinds`.
pub fn plural(n: u64, word: &str) -> String {
    let w = if n == 1 {
        word.to_string()
    } else if word.ends_with('y') && !word.ends_with("ey") {
        format!("{}ies", &word[..word.len() - 1])
    } else if word.ends_with('s') {
        format!("{word}es")
    } else {
        format!("{word}s")
    };
    format!("{n} {w}")
}

fn tilde(p: &Path) -> String {
    let h = home();
    match p.strip_prefix(&h) {
        Ok(r) => format!("~/{}", r.display()),
        Err(_) => p.display().to_string(),
    }
}

/// As dev, a managed process: npm CLIs, Supabase's release binary (its npm
/// package refuses a global install), gcloud; `/tmp/ptxp-clis.running`
/// while it runs (doctor says "still installing").
pub fn cli_install_script(clis: &[&str], tools: &[ptxp_move::tools::BoxTool]) -> String {
    let npm: Vec<&str> = clis.iter().copied().filter(|c| matches!(*c, "vercel" | "wrangler")).collect();
    let mut s = String::from("touch /tmp/ptxp-clis.running\n");
    if !npm.is_empty() {
        s.push_str(&format!("npm install -g --no-fund --no-audit {} >>/tmp/ptxp-clis.log 2>&1\n", npm.join(" ")));
    }
    if clis.contains(&"supabase") {
        s.push_str("a=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/'); curl -fsSL \"https://github.com/supabase/cli/releases/latest/download/supabase_linux_${a}.tar.gz\" | tar -xz -C /opt/pt/npm/bin supabase >>/tmp/ptxp-clis.log 2>&1\n");
    }
    if clis.contains(&"gcloud") {
        s.push_str("[ -x /opt/pt/google-cloud-sdk/bin/gcloud ] || (curl -fsSL https://sdk.cloud.google.com | bash -s -- --disable-prompts --install-dir=/opt/pt >>/tmp/ptxp-clis.log 2>&1); ln -sf /opt/pt/google-cloud-sdk/bin/gcloud /opt/pt/npm/bin/gcloud\n");
    }
    s.push_str(&ptxp_move::tools::install_lines(tools));
    s.push_str("rm -f /tmp/ptxp-clis.running\n");
    format!("setsid {} >/dev/null 2>&1 </dev/null &\nsleep 0.1\n", ptxp_api::exec::as_dev(&s))
}

/// npm packages for moved logins whose CLI the image does not carry.
pub fn cli_installs(chosen: &[Found]) -> Vec<&'static str> {
    chosen
        .iter()
        .filter_map(|f| match f.kind {
            KindId::Vercel => Some("vercel"),
            KindId::Cloudflare => Some("wrangler"),
            KindId::Supabase => Some("supabase"),
            KindId::Gcloud => Some("gcloud"),
            _ => None,
        })
        .collect()
}

/// The box: running if it exists, else booted from your saved machine, else
/// new; and whether it is new from the image (no ptxp on it yet).
pub async fn boot(ctx: &Ctx, name: &str, size: spec::Size, tk: &Tk) -> anyhow::Result<(DevBox, bool)> {
    if let Some(b) = boxes::find(ctx, Some(name)).await?.filter(|b| b.name == name) {
        tk.set(if b.is_running() { "running" } else { "waking" });
        return Ok((boxes::wake(ctx, b).await?, false));
    }
    tk.set("booting");
    if let Some(b) = machine::create_from_reference(ctx, name, size).await? {
        return Ok((b, false));
    }
    create_sized(ctx, name, size, tk).await.map(|b| (b, true))
}

async fn create_sized(ctx: &Ctx, name: &str, size: spec::Size, tk: &Tk) -> anyhow::Result<DevBox> {
    // No host with room for this size right now: a smaller box at once, not
    // a failure after two minutes of 503s (boxes::create_fitting).
    let smaller = |s: spec::Size| tk.set(&format!("no room for {} right now: {} (`ptxp resize` grows it later)", size_label(size), size_label(s)));
    match boxes::create_fitting(ctx, name, size, &boxes::Kind::Line, smaller).await {
        // Over this org's per-box cap: the default size fits every paid tier.
        Err(e) if size != spec::FALLBACK_SIZE && is_size_refusal(&e) => {
            tk.set(&format!("{} is over your plan's limit: {}", size_label(size), spec::size_text(spec::FALLBACK_SIZE.cpu, spec::FALLBACK_SIZE.ram_mb)));
            boxes::create(ctx, name, spec::FALLBACK_SIZE).await
        }
        r => r,
    }
}

fn size_label(s: spec::Size) -> String {
    spec::size_text(s.cpu, s.ram_mb)
}

fn is_size_refusal(e: &anyhow::Error) -> bool {
    e.chain().filter_map(|c| c.downcast_ref::<ptxp_api::ApiError>()).any(|a| {
        matches!(a.status(), Some(400 | 402 | 403 | 422)) && a.code().is_some_and(|c| c.contains("spec") || c.contains("limit") || c.contains("cap") || c.contains("tier"))
    })
}

/// How long a box key lives. The scopes cover the whole org (the API has no
/// per-resource scoping yet: Known issues), so the key is short-lived and
/// re-minted from this computer before it lapses ([`refresh_box_key`]).
pub const BOX_KEY_DAYS: u64 = 30;
/// Re-minted once this close to its expiry.
const BOX_KEY_RENEW_DAYS: u64 = 7;
pub const BOX_KEY_SCOPES: [&str; 3] = ["sandboxes:*", "volumes:*", "templates:read"];

/// `ptxp` on every box is signed in: a scoped key of the box's own (never
/// this computer's), config and the skill, written to the home volume.
/// False when the home already had a live key.
async fn box_cli(ctx: &Ctx, home: &str, tk: &Tk) -> anyhow::Result<bool> {
    let vol = Volume::open(&ctx.client, home).await?;
    let mut up = Uploader::new();
    for p in skill::volume_paths() {
        up.bytes(Bytes::from_static(skill::SKILL_MD.as_bytes()), &p, 0o644);
    }
    vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await?;
    // Older copies, each only when its SKILL.md is ours (a user's own folder
    // stays); the reads go at once.
    let old = skill::volume_old_dirs();
    let v = &vol;
    let reads = futures_util::future::join_all(old.iter().map(|d| {
        let p = format!("{d}/SKILL.md");
        async move { v.read_opt(&p).await }
    }))
    .await;
    for (d, r) in old.iter().zip(reads) {
        if r.ok().flatten().is_some_and(|b| skill::is_ours_text(&String::from_utf8_lossy(&b))) {
            let _ = vol.remove(d, true).await;
        }
    }
    tk.set("checking your boxes' key");
    refresh_box_key_on(ctx, &vol, tk).await
}

/// The box key on `home`, re-minted when it is missing, revoked, expired or
/// within [`BOX_KEY_RENEW_DAYS`] of expiring; the old one revoked after the
/// new one is stored. The link daemon runs it twice a day. True when minted.
pub async fn refresh_box_key(ctx: &Ctx, home: &str) -> anyhow::Result<bool> {
    let vol = Volume::open(&ctx.client, home).await?;
    let made = refresh_box_key_on(ctx, &vol, &Tk::none()).await?;
    if made {
        // Written through the API while boxes mount the home (fresh.rs).
        if let Ok(rep) = crate::fresh::after_home_write(ctx, home, &Default::default()).await {
            own_key_files(ctx, &rep).await;
        }
    }
    Ok(made)
}

/// The box key's files given back to dev on a box ([`refresh_box_key`]):
/// the volume files API writes as root, and root's 0600 credentials left
/// the box's ptxp signed out until its next boot (main, 2026-12-29 11:02Z;
/// only box setup chowned them). Only files not dev's are changed.
pub const OWN_KEY_FILES: &str = "d=/home/dev/.config/platinum; for f in $d $d/credentials $d/config.toml; do [ -e \"$f\" ] && [ \"$(stat -c %U \"$f\" 2>/dev/null)\" != dev ] && chown dev:dev \"$f\" 2>/dev/null; done; chmod 600 $d/credentials 2>/dev/null; true";

/// The boxes whose mount of the home saw the write ([`crate::fresh::Report`]):
/// at the head or the host's live copy. A box not running (or a mount that
/// stayed stale) has them owned by its next setup.
pub fn boxes_to_own(rep: &crate::fresh::Report) -> Vec<String> {
    use crate::fresh::Freshness;
    let mut ids: Vec<String> = rep.mounts.iter().filter(|m| m.ok && matches!(m.after, Freshness::Current | Freshness::Live)).map(|m| m.sandbox_id.clone()).collect();
    ids.sort();
    ids.dedup();
    ids
}

async fn own_key_files(ctx: &Ctx, rep: &crate::fresh::Report) {
    for id in boxes_to_own(rep) {
        let Ok(b) = boxes::get(ctx, &id).await else { continue };
        if b.is_running() {
            let _ = ptxp_api::exec::exec(ctx, &b, OWN_KEY_FILES, Duration::from_secs(20)).await;
        }
    }
}

/// Box keys whose revoke failed (`pending-revokes.json` in the state
/// folder, ids only): retried on the next refresh, so a renewal never
/// leaves an old key alive for good.
fn pending_revokes_file() -> PathBuf {
    ptxp_api::paths::state_dir().join("pending-revokes.json")
}

fn pending_revokes() -> Vec<String> {
    std::fs::read(pending_revokes_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn set_pending_revokes(ids: &[String]) {
    let f = pending_revokes_file();
    if ids.is_empty() {
        let _ = std::fs::remove_file(&f);
    } else if let Ok(t) = serde_json::to_vec(ids) {
        if let Some(d) = f.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = ptxp_api::config::write_atomic(&f, &t, 0o600);
    }
}

/// Revoke `id`, or remember it for the next try.
async fn revoke_or_remember(ctx: &Ctx, id: &str) {
    if id.is_empty() {
        return;
    }
    if ptxp_api::sandbox::revoke_api_key(ctx, id).await.is_err() {
        let mut p = pending_revokes();
        if !p.iter().any(|x| x == id) {
            p.push(id.to_string());
        }
        set_pending_revokes(&p);
    }
}

/// The remembered failed revokes, tried again; those that fail stay.
async fn retry_pending_revokes(ctx: &Ctx) {
    let p = pending_revokes();
    if p.is_empty() {
        return;
    }
    let mut left = Vec::new();
    for id in p {
        if ptxp_api::sandbox::revoke_api_key(ctx, &id).await.is_err() {
            left.push(id);
        }
    }
    set_pending_revokes(&left);
}

/// The name every box key is minted under: `ptxp box (<computer>)`.
pub const BOX_KEY_NAME: &str = "ptxp box (";

/// `ptxp logout --everywhere`: this user's live box keys, revoked through
/// the api-keys list: the key on each of `homes` (any computer may have
/// minted it) and every `ptxp box (<this computer>)` key left over. The
/// listing is the org's: another member's box keys are never touched.
/// (revoked, failed) counts; never a token.
pub async fn revoke_box_keys(ctx: &Ctx, homes: &[String]) -> anyhow::Result<(usize, usize)> {
    let mut prefixes = Vec::new();
    for h in homes {
        if let Ok(vol) = Volume::get(&ctx.client, h).await {
            if let Ok(Some(b)) = vol.read_opt("/.config/platinum/credentials").await {
                prefixes.extend(key_prefix(&String::from_utf8_lossy(&b)));
            }
        }
    }
    let keys: serde_json::Value = ctx.client.get("/v1/auth/api-keys").send().await?;
    let rows = keys.as_array().or_else(|| keys.get("data").and_then(|d| d.as_array())).cloned().unwrap_or_default();
    let host = ptxp_move::manifest::Source::here().hostname;
    let (mut ok, mut failed) = (0, 0);
    for id in box_key_ids(&rows, &prefixes, &format!("{BOX_KEY_NAME}{host})")) {
        match ptxp_api::sandbox::revoke_api_key(ctx, &id).await {
            Ok(()) => ok += 1,
            Err(_) => failed += 1,
        }
    }
    retry_pending_revokes(ctx).await;
    Ok((ok, failed))
}

/// This user's live box keys in an (org-wide) api-keys listing: named as a
/// box key and either the one a home of theirs holds (by prefix) or minted
/// from this computer (`mine`, the exact name).
fn box_key_ids(rows: &[serde_json::Value], prefixes: &[String], mine: &str) -> Vec<String> {
    let s = |k: &serde_json::Value, f: &str| k.get(f).and_then(|v| v.as_str()).map(String::from);
    rows.iter()
        .filter(|k| s(k, "name").is_some_and(|n| n.starts_with(BOX_KEY_NAME)))
        .filter(|k| s(k, "prefix").is_some_and(|p| prefixes.contains(&p)) || s(k, "name").as_deref() == Some(mine))
        .filter(|k| k.get("revokedAt").or_else(|| k.get("revoked_at")).is_none_or(|v| v.is_null()))
        .filter_map(|k| s(k, "id"))
        .filter(|id| !id.is_empty())
        .collect()
}

/// The box key's copy on `home` removed, only once that key no longer
/// works (revoked or expired): a live key is never left without a copy
/// a later logout could find. True when removed.
pub async fn remove_dead_box_key(ctx: &Ctx, home: &str) -> anyhow::Result<bool> {
    let vol = Volume::get(&ctx.client, home).await?;
    let Some(b) = vol.read_opt("/.config/platinum/credentials").await?.filter(|b| !b.is_empty()) else { return Ok(false) };
    if key_state(ctx, &String::from_utf8_lossy(&b)).await != KeyState::Missing {
        return Ok(false);
    }
    vol.remove("/.config/platinum/credentials", false).await?;
    Ok(true)
}

async fn refresh_box_key_on(ctx: &Ctx, vol: &Volume, tk: &Tk) -> anyhow::Result<bool> {
    retry_pending_revokes(ctx).await;
    let old = match vol.read_opt("/.config/platinum/credentials").await?.filter(|b| !b.is_empty()) {
        Some(b) => key_state(ctx, &String::from_utf8_lossy(&b)).await,
        None => KeyState::Missing,
    };
    if matches!(old, KeyState::Fine) {
        return Ok(false);
    }
    tk.set("minting a key for your boxes");
    let host = ptxp_move::manifest::Source::here().hostname;
    let expires = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms() + BOX_KEY_DAYS * 86_400_000);
    let key = ptxp_api::sandbox::mint_api_key_until(ctx, &format!("{BOX_KEY_NAME}{host})"), &BOX_KEY_SCOPES, Some(&expires)).await?;
    let mut map = std::collections::BTreeMap::new();
    map.insert("default".to_string(), key.token.expose().to_string());
    let cfg = format!("default_profile = \"default\"\n\n[profile.default]\napi_url = \"{}\"\n", ctx.settings.api_url);
    let mut up = Uploader::new();
    up.bytes(Bytes::from(cfg), "/.config/platinum/config.toml", 0o644);
    up.bytes(Bytes::from(ptxp_api::config::render_credentials(&map)), "/.config/platinum/credentials", 0o600);
    if let Err(e) = vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await {
        // Stored nowhere: a key with the org's sandbox and volume rights must not stay alive.
        revoke_or_remember(ctx, &key.id).await;
        return Err(e);
    }
    if let KeyState::Renew(id) = old {
        revoke_or_remember(ctx, &id).await;
    }
    Ok(true)
}

#[derive(Debug, PartialEq)]
enum KeyState {
    Fine,
    Missing,
    /// Live, but expiring soon (its id, revoked once the new one is stored).
    Renew(String),
}

/// The box key in a home's `credentials` against `/v1/auth/api-keys`: a key
/// revoked since (logout --everywhere, a cleanup) left every box signed out
/// while onboarding said "already there". Unknown → fine (never churn keys
/// on an API hiccup).
async fn key_state(ctx: &Ctx, credentials: &str) -> KeyState {
    let Some(prefix) = key_prefix(credentials) else { return KeyState::Fine };
    let Ok(keys) = ctx.client.get("/v1/auth/api-keys").send::<serde_json::Value>().await else { return KeyState::Fine };
    let rows = keys.as_array().or_else(|| keys.get("data").and_then(|d| d.as_array())).cloned().unwrap_or_default();
    key_state_in(&rows, &prefix, ptxp_metrics::time::now_ms())
}

fn key_state_in(rows: &[serde_json::Value], prefix: &str, now_ms: u64) -> KeyState {
    let now = ptxp_metrics::time::iso(now_ms);
    let soon = ptxp_metrics::time::iso(now_ms + BOX_KEY_RENEW_DAYS * 86_400_000);
    let Some(k) = rows.iter().find(|k| k.get("prefix").and_then(|v| v.as_str()) == Some(prefix)) else { return KeyState::Missing };
    let s = |f: &str| k.get(f).and_then(|v| v.as_str());
    if !k.get("revokedAt").or_else(|| k.get("revoked_at")).is_none_or(|v| v.is_null()) {
        return KeyState::Missing;
    }
    match s("expiresAt").or_else(|| s("expires_at")) {
        Some(e) if e <= now.as_str() => KeyState::Missing,
        // Keys from before expiry existed never lapse: replaced by a short-lived one.
        None => KeyState::Renew(s("id").unwrap_or("").to_string()),
        Some(e) if e <= soon.as_str() => KeyState::Renew(s("id").unwrap_or("").to_string()),
        Some(_) => KeyState::Fine,
    }
}

/// `pt_live_<prefix>_<secret>` → `pt_live_<prefix>`, the part the API lists.
fn key_prefix(credentials: &str) -> Option<String> {
    let at = credentials.find("pt_live_")?;
    let rest = &credentials[at + 8..];
    let id: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
    (!id.is_empty() && rest[id.len()..].starts_with('_')).then(|| format!("pt_live_{id}"))
}

/// The finished screen: repos, the node-share note, what next.
pub fn print_result(res: &OnboardResult, ui: &Ui) {
    let secs = ptxp_ui::fmt_duration(Duration::from_millis(res.total_ms));
    ui.line("");
    ui.line(&format!("  {} {} in {secs}", paint(Tone::Accent, ptxp_ui::glyphs().ok), paint(Tone::Strong, "Done")));
    if !res.node_share {
        ui.warn("home changes reach other machines in about 1-3 s (node share is off for your org)");
    }
    let failed: Vec<&RepoOutcome> = res.repos.iter().filter(|r| !r.ok).collect();
    for r in &failed {
        ui.warn(&format!("{} did not move: ptxp move {}", r.name, r.name));
    }
    for n in &res.logins {
        if n.state == "moved" {
            ui.note(&n.line());
        } else {
            ui.warn(&n.line());
        }
    }
    ui.line("");
    match &res.first_dir {
        Some(d) => ui.line(&format!("  Open a new terminal window: it is on {}, in {d}.", paint(Tone::Strong, "your computer on Platinum"))),
        None => ui.line(&format!("  Open a new terminal window: it is on {}.", paint(Tone::Strong, "your computer on Platinum"))),
    }
    ui.note("ptxp attach  ·  PT_LOCAL=1 for a local shell  ·  ptxp open for the web");
    ui.line("");
}

// ── the agent-guided path ────────────────────────────────────────────────────

/// The agent the user named, else the first installed one.
pub fn pick_agent(named: Option<&str>) -> anyhow::Result<Option<Agent>> {
    match named {
        Some(n) => {
            let a = AGENTS.iter().find(|a| a.id.as_str() == n || a.bin == n).copied().ok_or_else(|| CliError::new(format!("{n:?} is not an agent ptxp knows")).hint("claude, codex, opencode or pi").code(2))?;
            Ok(Some(a))
        }
        None => Ok(ptxp_move::agents::default_agent()),
    }
}

/// What the agent is handed: the migration prompt, ptxp ready and signed in.
pub fn agent_prompt() -> String {
    agent_prompt_for(None)
}

/// [`agent_prompt`], with what the user already chose on the plan screen
/// (`e` there): the agent starts from that selection, not from scratch.
pub fn agent_prompt_for(plan: Option<&Plan>) -> String {
    let chose = plan.map(chosen_text).unwrap_or_default();
    format!(
        "Set me up on PTXP. ptxp is installed and signed in; the ptxp skill is in your skills folder.{chose} \
         Follow this migration prompt to the end (skip the install and login steps when `ptxp whoami` works):\n\n{}",
        skill::MIGRATE_MD
    )
}

/// The plan screen's selection as flags for `ptxp onboard`.
fn chosen_text(p: &Plan) -> String {
    let repos: Vec<String> = p.repos.iter().filter(|r| r.selected).map(|r| r.path.clone()).collect();
    let kinds: Vec<&str> = p.kinds.iter().filter(|k| k.selected).map(|k| k.kind.as_str()).collect();
    let repos = if repos.is_empty() { "--no-repos".to_string() } else { format!("--repos {}", repos.join(",")) };
    let only = if kinds.is_empty() { String::new() } else { format!(" --only {}", kinds.join(",")) };
    let hook = if p.hook { "" } else { " --no-hook" };
    let left = p.repos.iter().filter(|r| !r.selected).count();
    format!(
        " On the plan screen I already chose what moves: `ptxp onboard --yes -o json {repos}{only}{hook}`. \
         Start from exactly that selection ({left} other repositories stay unless I ask for them); do not offer the ones I left out again."
    )
}

/// Hand the terminal to `agent` with the onboarding prompt; its exit code.
pub fn launch_agent(agent: &Agent) -> i32 {
    launch_agent_with(agent, None)
}

/// [`launch_agent`] from the plan screen: the user's selection rides along.
pub fn launch_agent_with(agent: &Agent, plan: Option<&Plan>) -> i32 {
    let prompt = agent_prompt_for(plan);
    let args: Vec<String> = match agent.id {
        AgentId::Opencode => vec!["--prompt".into(), prompt],
        _ => vec![prompt],
    };
    let _ = ptxp_ui::eprintln_above(&ptxp_ui::note_line(ptxp_ui::caps(), &format!("handing over to {}: it has the ptxp skill and the plan", agent.label)));
    match std::process::Command::new(agent.bin).args(&args).status() {
        Ok(s) => s.code().unwrap_or(0),
        Err(e) => {
            ptxp_ui::error(&format!("could not start {}: {e}", agent.bin), Some("ptxp --no-agent   (does it here)"));
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A renewed box key went up through the volume API, which writes as
    /// root: each box that sees it gets the files back as dev's (main was
    /// signed out from 11:02Z on 2026-12-29 until someone chowned them).
    #[test]
    fn a_renewed_box_key_is_given_back_to_dev_on_each_box_that_sees_it() {
        use crate::fresh::{Fixed, Freshness, Report};
        let m = |id: &str, after: Freshness, ok: bool| Fixed { sandbox_id: id.into(), box_name: id.into(), mount_id: format!("vm_{id}"), before: after, repairs: vec![], unseen: 0, after, head: "vc_9".into(), ok, ms: 0, error: None };
        let rep = Report {
            mounts: vec![m("sbx_a", Freshness::Current, true), m("sbx_b", Freshness::Live, true), m("sbx_c", Freshness::Stale, false), m("sbx_d", Freshness::Inert, true), m("sbx_a", Freshness::Current, true)],
            ..Default::default()
        };
        assert_eq!(boxes_to_own(&rep), ["sbx_a", "sbx_b"]);
        let n = std::process::Command::new("/bin/sh").arg("-n").arg("-c").arg(OWN_KEY_FILES).output().unwrap();
        assert!(n.status.success(), "{}", String::from_utf8_lossy(&n.stderr));
        for f in ["$d/credentials", "$d/config.toml", "chown dev:dev", "chmod 600 $d/credentials", "!= dev"] {
            assert!(OWN_KEY_FILES.contains(f), "{f}");
        }
        // Only the login's files, never a walk of the home (the manifest stays root's).
        assert!(!OWN_KEY_FILES.contains("find ") && !OWN_KEY_FILES.contains("-R"));
    }

    #[test]
    fn a_box_key_is_known_by_its_listed_prefix() {
        assert_eq!(key_prefix("[default]\ndefault = pt_live_4jxqnxvtbhs8g_s3cr3tvalue\n").as_deref(), Some("pt_live_4jxqnxvtbhs8g"));
        assert_eq!(key_prefix("default = something-else"), None);
        assert_eq!(key_prefix("default = pt_live_nounderscore"), None);
    }

    fn rp(local: u64, dirty: u64) -> RepoPlan {
        RepoPlan {
            path: PathBuf::from("/x/r"),
            name: "r".into(),
            dest: "/work/x/r".into(),
            branch: "main".into(),
            head: "abc".into(),
            local_only_commits: local,
            dirty,
            ..Default::default()
        }
    }

    #[test]
    fn the_default_selection() {
        assert!(pick(rp(2, 0), Some(400), false).selected);
        assert!(pick(rp(0, 1), None, false).selected);
        assert!(pick(rp(0, 0), Some(3), false).selected);
        let old = pick(rp(0, 0), Some(80), false);
        assert!(!old.selected && old.reason == "clean, 80d ago");
        assert!(pick(rp(0, 0), Some(80), true).selected);
        assert_eq!(pick(rp(1, 0), None, false).reason, "1 local commit");
    }

    #[test]
    fn plurals() {
        assert_eq!((plural(1, "repository"), plural(2, "repository"), plural(0, "file"), plural(1, "kind")), ("1 repository".into(), "2 repositories".into(), "0 files".into(), "1 kind".into()));
    }

    /// Started inside a repo outside the code folder: it is planned, first,
    /// and new windows open in it (R26).
    #[test]
    fn the_repo_you_start_in_moves_first() {
        let tmp = tempfile::tempdir().unwrap();
        let h = std::fs::canonicalize(tmp.path()).unwrap();
        let repo = h.join("Projects/kortix/suna");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(&repo).output().unwrap().status.success());
        git(&["init", "-q", "-b", "main"]);
        std::fs::create_dir_all(h.join("Projects/flat/.git")).unwrap();
        let opts = OnboardOpts { start: Some(repo.join("src")), ..Default::default() };
        let picks = repos_for(&opts, &h);
        assert_eq!(picks[0].plan.name, "suna", "{:?}", picks.iter().map(|p| &p.plan.name).collect::<Vec<_>>());
        assert!(picks[0].selected && picks[0].reason == HERE);
        assert_eq!(picks[0].plan.dest, "/work/Projects/kortix/suna");
        assert_eq!(ptxp_term::box_dir(&repo.join("src"), &h).as_deref(), Some("/work/Projects/kortix/suna/src"));
    }

    #[test]
    fn box_keys_are_renewed_before_they_lapse() {
        let now = 1_800_000_000_000u64;
        let iso = |d: i64| ptxp_metrics::time::iso((now as i64 + d * 86_400_000) as u64);
        let row = |exp: Option<String>, revoked: bool| serde_json::json!({ "id": "key_1", "prefix": "pt_live_ab", "expiresAt": exp, "revokedAt": if revoked { serde_json::json!("x") } else { serde_json::Value::Null } });
        assert_eq!(key_state_in(&[row(Some(iso(20)), false)], "pt_live_ab", now), KeyState::Fine);
        assert_eq!(key_state_in(&[row(Some(iso(3)), false)], "pt_live_ab", now), KeyState::Renew("key_1".into()));
        assert_eq!(key_state_in(&[row(None, false)], "pt_live_ab", now), KeyState::Renew("key_1".into()), "a key that never expires is replaced");
        assert_eq!(key_state_in(&[row(Some(iso(-1)), false)], "pt_live_ab", now), KeyState::Missing);
        assert_eq!(key_state_in(&[row(Some(iso(20)), true)], "pt_live_ab", now), KeyState::Missing);
        assert_eq!(key_state_in(&[], "pt_live_ab", now), KeyState::Missing);
    }

    /// The plan's names-only views of rc files and login files: never a value.
    #[test]
    fn shell_vars_and_auth_files_are_names_only() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        std::fs::write(h.join(".zshrc"), "export OPENAI_API_KEY=sk-fake-VALUE\nexport PATH=\"$HOME/bin:$PATH\"\nFOO=bar\n  export EDITOR=nvim\nalias x=y\n").unwrap();
        std::fs::create_dir_all(h.join(".config/fish")).unwrap();
        std::fs::write(h.join(".config/fish/config.fish"), "set -gx GITHUB_TOKEN fake-VALUE\n").unwrap();
        let v = shell_vars(h);
        let names: Vec<(&str, bool)> = v.iter().map(|x| (x.name.as_str(), x.secret)).collect();
        assert_eq!(names, [("OPENAI_API_KEY", true), ("PATH", false), ("EDITOR", false), ("GITHUB_TOKEN", true)]);
        assert!(!serde_json::to_string(&v).unwrap().contains("VALUE"));
        for f in [".config/gh/hosts.yml", ".config/foo/auth.json", ".local/share/opencode/auth.json", ".config/platinum/credentials", ".config/x/settings.json"] {
            std::fs::create_dir_all(h.join(f).parent().unwrap()).unwrap();
            std::fs::write(h.join(f), "fake-VALUE").unwrap();
        }
        let mut a = auth_files(h);
        a.sort();
        assert_eq!(a, ["~/.config/foo/auth.json", "~/.config/gh/hosts.yml", "~/.local/share/opencode/auth.json"]);
    }

    /// logout --everywhere: this user's live box keys (the one on their home,
    /// whichever computer minted it, and this computer's leftovers), never
    /// another member's from the org-wide listing.
    #[test]
    fn only_this_users_live_box_keys_are_revoked() {
        let rows = vec![
            serde_json::json!({ "id": "k1", "prefix": "pt_live_home", "name": "ptxp box (mac-b)", "revokedAt": null }),
            serde_json::json!({ "id": "k2", "prefix": "pt_live_old", "name": "ptxp box (mac-a)" }),
            serde_json::json!({ "id": "k3", "prefix": "pt_live_gone", "name": "ptxp box (mac-a)", "revokedAt": "2026-10-01T00:00:00Z" }),
            serde_json::json!({ "id": "k4", "prefix": "pt_live_home2", "name": "ptxp (mac-a)" }),
            serde_json::json!({ "id": "k5", "prefix": "pt_live_other", "name": "ptxp box (colleague-mac)" }),
            serde_json::json!({ "id": "", "prefix": "pt_live_home", "name": "ptxp box (x)" }),
        ];
        assert_eq!(box_key_ids(&rows, &["pt_live_home".into()], "ptxp box (mac-a)"), ["k1", "k2"]);
    }

    /// What a move holds back, as absolute paths for the link's deny list (Armor's are not files).
    #[test]
    fn held_secrets_become_link_denials() {
        use ptxp_move::envclass::{EnvFile, SecretClass};
        let f = |path: &str, armor| EnvFile { path: path.into(), class: SecretClass::Prod, keys: vec![], armor, unused: None };
        let p = RepoPlan { path: PathBuf::from("/Users/me/Projects/r"), env_held: vec![f("apps/api/.env.keys", false), f(".vercel/.env.production.local", false), f("apps/api/.env.keys", true)], ..Default::default() };
        assert_eq!(held_paths([&p, &p]), ["/Users/me/Projects/r/apps/api/.env.keys", "/Users/me/Projects/r/.vercel/.env.production.local"]);
        let mut l = default_link();
        assert!(l.paste && l.clipboard && l.exec && l.write && l.write_files.is_empty(), "everything on by default");
        assert!(l.deny_paths(held_paths([&p])) && l.deny.len() == 2);
    }

    #[test]
    fn code_folder_and_activity() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(code_folder(tmp.path()), None);
        std::fs::create_dir_all(tmp.path().join("src")).unwrap();
        std::fs::create_dir_all(tmp.path().join("Projects/a/.git")).unwrap();
        assert_eq!(code_folder(tmp.path()).as_deref(), Some("~/Projects"));
        let repo = tmp.path().join("Projects/a");
        std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        assert_eq!(last_active_days(&repo, SystemTime::now()), Some(0));
        assert_eq!(last_active_days(&tmp.path().join("src"), SystemTime::now()), None);
        std::fs::write(repo.join("pnpm-workspace.yaml"), "packages: []\n").unwrap();
        assert!(is_monorepo(&repo) && !is_monorepo(&tmp.path().join("src")));
    }

    fn found(k: KindId, on: bool, files: u64) -> Found {
        let label = ptxp_move::kinds::registry("macos").into_iter().find(|r| r.id == k).map(|r| r.label).unwrap_or("x");
        Found { kind: k, label, default_on: on, secret: false, files, bytes: 10, present: if files > 0 { vec!["p".into()] } else { vec![] } }
    }

    #[test]
    fn kinds_follow_the_flags() {
        let f = [found(KindId::Claude, true, 3), found(KindId::Gcloud, false, 2), found(KindId::Aws, true, 0)];
        let sel = |rows: Vec<KindRow>| rows.iter().filter(|r| r.selected).map(|r| r.kind).collect::<Vec<_>>();
        assert_eq!(sel(choose_kinds(&f, &[], &[])), [KindId::Claude]);
        assert_eq!(sel(choose_kinds(&f, &[KindId::Gcloud, KindId::Aws], &[])), [KindId::Gcloud, KindId::Aws]);
        assert_eq!(sel(choose_kinds(&f, &[], &[KindId::Claude])), Vec::<KindId>::new());
        assert_eq!(cli_installs(&[found(KindId::Vercel, true, 1), found(KindId::Gh, true, 1)]), ["vercel"]);
        let sc = cli_install_script(&["vercel", "supabase"], &[]);
        assert!(sc.contains("setsid") && sc.contains("npm install -g --no-fund --no-audit vercel") && sc.contains("supabase_linux_"));
        assert!(std::process::Command::new("sh").arg("-n").arg("-c").arg(&sc).output().unwrap().status.success());
    }

    #[test]
    fn the_plan_screen_reads_like_the_spec() {
        let f = [found(KindId::Claude, true, 3), found(KindId::Gh, true, 1), found(KindId::Git, true, 1)];
        let mut repos = vec![pick(rp(1, 0), Some(1), false)];
        repos.push(RepoPick { selected: false, ..pick(rp(0, 0), Some(90), false) });
        let p = Plan {
            kinds: choose_kinds(&f, &[], &[]),
            history_days: Some(30),
            code_folder: Some("~/Projects".into()),
            repos,
            box_name: "main".into(),
            size: spec::DEFAULT_SIZE,
            monorepo: false,
            region: Some("eu-west".into()),
            region_auto: true,
            hook: true,
            link: default_link(),
            agents: vec![],
            scan_ms: 3,
            start_repo: None,
            first_dir: None,
            skip_prod: false,
            secrets: SecretLevel::All,
            tools: Vec::new(),
            placed: true,
            shell_vars: Vec::new(),
            auth_files: Vec::new(),
            port_collisions: Vec::new(),
        };
        let lines = plan_lines(&p, &ptxp_ui::Caps::plain(), None, Some(true));
        let text = lines.join("\n");
        for want in ["Moving to your Platinum home", "30 days of sessions", "GitHub", "1 in ~/Projects: r", "1 older, clean", "16 cpu · 64 GB, eu-west (nearest)", "Enter to start", "timings shared", "read and write files in ~ and run commands on this computer"] {
            assert!(text.contains(want), "missing {want:?} in\n{text}");
        }
        // One value column for every row and item.
        for l in lines.iter().filter(|l| l.starts_with("    ") || l.starts_with("  Repos") || l.starts_with("  Box")) {
            let v = l.char_indices().skip(4).find(|(i, c)| *i >= VALUE_COL - 1 && !c.is_whitespace()).map(|(i, _)| i);
            assert!(l.trim_start().len() < 3 || v == Some(VALUE_COL) || l[..VALUE_COL].trim().contains(' ') || l.len() <= VALUE_COL, "{l:?}");
        }
        let agent = AGENTS[0];
        assert!(plan_lines(&p, &ptxp_ui::Caps::plain(), Some(&agent), None).join("\n").contains("Enter: let Claude Code do it"));
        assert!(agent_prompt().contains("ptxp plan -o json"));
    }

    fn git_init(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(dir).output().unwrap().status.success());
    }

    /// The author's Mac: GitKraken's `~/Projects/.git/{gk,info}` and `~/.git`,
    /// repos in `~/Projects/kortix`. `ptxp plan` there said "0 repos in ~/Projects".
    #[test]
    fn the_folder_you_start_in_is_where_repos_are_found_first() {
        let tmp = tempfile::tempdir().unwrap();
        let h = std::fs::canonicalize(tmp.path()).unwrap();
        for fake in ["Projects/.git/gk", "Projects/.git/info", ".git/gk"] {
            std::fs::create_dir_all(h.join(fake)).unwrap();
        }
        let kortix = h.join("Projects/kortix");
        for r in ["suna", "platinum", "company"] {
            git_init(&kortix.join(r));
        }
        git_init(&h.join("Projects/elsewhere"));
        std::fs::create_dir_all(h.join("code")).unwrap();
        assert_eq!(code_roots(Some(&kortix), &h), [kortix.clone(), h.join("Projects"), h.join("code")]);
        // The home, or a folder with no repos, adds nothing of its own.
        assert_eq!(code_roots(Some(&h), &h), [h.join("Projects"), h.join("code")]);
        assert_eq!(code_roots(Some(&h.join("code")), &h), [h.join("Projects"), h.join("code")]);
        let picks = repos_for(&OnboardOpts { start: Some(kortix.clone()), ..Default::default() }, &h);
        let names: Vec<&str> = picks.iter().map(|p| p.plan.name.as_str()).collect();
        assert_eq!(names, ["company", "platinum", "suna", "elsewhere"], "the start folder's repos first, each once");
        assert!(picks.iter().all(|p| p.plan.dest.starts_with("/work/Projects/")), "box paths from the home");
        assert!(picks.iter().all(|p| p.reason != HERE), "a folder is not a repo you are in");
        // Started in ~/Projects/kortix: that folder is the default; the rest is listed.
        let elsewhere = picks.iter().find(|p| p.plan.name == "elsewhere").unwrap();
        assert!(!elsewhere.selected && elsewhere.reason.starts_with("outside ~/Projects/kortix"), "{}", elsewhere.reason);
        // A test fixture's repo is listed, never selected (its commits are local-only).
        git_init(&kortix.join("config-converge-e2e/boot/repo"));
        let picks = repos_for(&OnboardOpts { start: Some(kortix.clone()), ..Default::default() }, &h);
        let fx = picks.iter().find(|p| p.plan.path.ends_with("config-converge-e2e/boot/repo")).unwrap();
        assert!(!fx.selected && fx.reason.starts_with("a test fixture"), "{}", fx.reason);
        assert_eq!(fixture_reason(&kortix.join("suna"), &kortix), None);
        // Inside one of them: that repo first, the fake `.git` above ignored.
        let here = repos_for(&OnboardOpts { start: Some(kortix.join("suna/apps")), ..Default::default() }, &h);
        assert_eq!((here[0].plan.name.as_str(), here[0].reason.as_str()), ("suna", HERE));
        assert_eq!(here.iter().filter(|p| p.plan.name == "suna").count(), 1);
        assert_eq!(here[0].plan.dest, "/work/Projects/kortix/suna");
        // Named folders win over the start.
        let named = repos_for(&OnboardOpts { start: Some(kortix.clone()), repos: vec![h.join("Projects/elsewhere").display().to_string()], ..Default::default() }, &h);
        assert_eq!(named.iter().map(|p| p.plan.name.as_str()).collect::<Vec<_>>(), ["elsewhere"]);
    }

    #[test]
    fn the_plan_names_secret_classes_and_what_stays() {
        use ptxp_move::envclass::classify;
        let mut r = rp(0, 0);
        r.env_files = vec![".env.keys".into(), ".env.local".into(), ".vercel/.env.production.local".into()];
        r.env = vec![
            classify(".env.keys", "DOTENV_PRIVATE_KEY_DEV=x\nDOTENV_PRIVATE_KEY_PROD=y\n"),
            classify(".env.local", "PORT=1\n"),
            classify(".vercel/.env.production.local", "A=1\n"),
        ];
        let all = pick(r.clone(), Some(1), false);
        let line = secrets_line(&[&all], SecretLevel::All).unwrap();
        assert_eq!(line, "3 env files: 1 dev, 2 production-grade (production access on every box; --skip-prod keeps them here, judged by file and key names)");
        // R23: each production-grade file by path, moving or held back.
        assert_eq!(prod_files(&[&all]), [(all.plan.name.clone(), vec![".env.keys".to_string(), ".vercel/.env.production.local".to_string()], false)]);
        r.skip_prod();
        let sp = pick(r, Some(1), false);
        assert_eq!(prod_files(&[&sp]), [(sp.plan.name.clone(), vec![".env.keys".to_string(), ".vercel/.env.production.local".to_string()], true)]);
        let line = secrets_line(&[&sp], SecretLevel::DevStaging).unwrap();
        assert_eq!(line, "2 env files: 2 dev; 1 file and 1 key stay here (--secrets dev+staging)");
        let opts = OnboardOpts { skip_prod: true, ..Default::default() };
        assert_eq!(secret_level(&opts), SecretLevel::DevStaging);
        assert_eq!(secret_level(&OnboardOpts { skip_prod: true, secrets: SecretLevel::Dev, ..Default::default() }), SecretLevel::Dev);
    }

    /// The prompt the agent gets is the file the web serves (like the skill).
    #[test]
    fn the_embedded_migration_prompt_is_ptxp_prompts_migrate_md() {
        let file = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../prompts/migrate.md")).unwrap();
        assert_eq!(skill::MIGRATE_MD, file);
        assert!(agent_prompt().ends_with(file.as_str()));
        use clap::Parser;
        let c = crate::cli::Cli::try_parse_from(["ptxp", "migrate", "--print"]).unwrap();
        assert!(c.command.as_ref().is_some_and(|c| c.is_local()), "migrate --print needs no sign-in");
    }
}
