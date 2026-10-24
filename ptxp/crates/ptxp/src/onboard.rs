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

#[derive(Clone, Debug, Default)]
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
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct KindRow {
    pub kind: KindId,
    pub label: &'static str,
    pub files: u64,
    pub bytes: u64,
    pub secret: bool,
    pub selected: bool,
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
    pub hook: bool,
    pub link: LinkPolicy,
    pub agents: Vec<AgentId>,
    pub scan_ms: u64,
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
            KindRow { kind: f.kind, label: f.label, files: f.files, bytes: f.bytes, secret: f.secret, selected: on && !skip.contains(&f.kind), found: f.clone() }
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
        let repos = if opts.no_repos { Vec::new() } else { repos_for(opts, &h) };
        (scan.join().unwrap_or_default(), repos)
    });
    let scan_ms = t0.elapsed().as_millis() as u64;
    let kinds = choose_kinds(&found, &opts.only, &opts.skip);
    let monorepo = repos.iter().filter(|r| r.selected).any(|r| is_monorepo(&r.plan.path));
    let base = if monorepo { spec::Size { cpu: 8, ram_mb: 16384, disk_gb: 80 } } else { spec::DEFAULT_SIZE };
    let size = spec::Size { cpu: opts.cpu.unwrap_or(base.cpu), ram_mb: opts.ram_mb.unwrap_or(base.ram_mb), disk_gb: opts.disk_gb.unwrap_or(base.disk_gb) };
    let code = if opts.repos.is_empty() { code_folder(&h) } else { Some(opts.repos.join(",")) };
    Plan {
        kinds,
        history_days: window.days(),
        code_folder: if opts.no_repos { None } else { code },
        repos,
        box_name: opts.box_name.clone().unwrap_or_else(spec::default_box),
        size,
        monorepo,
        region: region.map(String::from),
        hook: opts.hook,
        link: opts.link.clone().unwrap_or_else(default_link),
        agents: ptxp_move::agents::local().iter().map(|a| a.id).collect(),
        scan_ms,
    }
}

/// Ports forwarded, links open here, clipboard shared, boxes read/write `~`; exec off.
pub fn default_link() -> LinkPolicy {
    LinkPolicy { files: vec!["~".into()], write: true, open: true, clipboard: true, exec: false }
}

fn repos_for(opts: &OnboardOpts, h: &Path) -> Vec<RepoPick> {
    let now = SystemTime::now();
    let explicit = !opts.repos.is_empty();
    let roots: Vec<String> = if explicit { opts.repos.clone() } else { code_folder(h).into_iter().collect() };
    let mut out: Vec<RepoPick> = Vec::new();
    for r in roots {
        let root = ptxp_move::resolve_folder(&r, h);
        if !root.is_dir() {
            continue;
        }
        for p in ptxp_move::repos::plan_folder(&root, opts.worktrees) {
            if out.iter().any(|o| o.plan.dest == p.dest) {
                continue;
            }
            let days = last_active_days(&p.path, now);
            // Named on the command line: it moves whatever its state.
            out.push(pick(p, days, opts.all_repos || explicit));
        }
    }
    out
}

// ── the plan screen ──────────────────────────────────────────────────────────

/// The plan as the screen shows it (spec "Deterministic flow").
pub fn plan_lines(p: &Plan, caps: &ptxp_ui::Caps, agent: Option<&Agent>, share: Option<bool>) -> Vec<String> {
    let t = |tone, s: &str| if caps.color { format!("{}{s}{}", ptxp_ui::sgr(tone, caps), ptxp_ui::RESET) } else { s.to_string() };
    let dot = if caps.unicode { " · " } else { ", " };
    let row = |label: &str, text: String| format!("  {}{}", t(Tone::Strong, &format!("{label:<14}")), text);
    let sub = |text: String| format!("  {:<14}{text}", "");
    let mut l = vec![String::new(), format!("  {}", t(Tone::Strong, "Moving to your Platinum home"))];
    let chosen: Vec<&KindRow> = p.kinds.iter().filter(|k| k.selected).collect();
    let agents: Vec<&KindRow> = chosen.iter().copied().filter(|k| matches!(k.kind, KindId::Claude | KindId::Codex | KindId::Opencode | KindId::Pi)).collect();
    let logins: Vec<&KindRow> = chosen
        .iter()
        .copied()
        .filter(|k| matches!(k.kind, KindId::Gh | KindId::Aws | KindId::Gcloud | KindId::Npm | KindId::Vercel | KindId::Cloudflare | KindId::Supabase))
        .collect();
    let hist = match p.history_days {
        None => "all sessions".to_string(),
        Some(0) => "no sessions".to_string(),
        Some(d) => format!("{d} days of sessions"),
    };
    for k in &agents {
        let name = k.label.split(':').next().unwrap_or(k.label);
        let what = if k.kind == KindId::Claude { format!("settings, skills, plugins, memory, {hist}") } else { "login, config, sessions".into() };
        l.push(format!("    {}{}{}", t(Tone::Text, &format!("{name:<14}")), t(Tone::Dim, &what), t(Tone::Dim, &format!("   {}", ptxp_ui::fmt_bytes(k.bytes)))));
    }
    if !logins.is_empty() {
        let names: Vec<&str> = logins.iter().map(|k| login_name(k.kind)).collect();
        l.push(format!("    {}{}", t(Tone::Text, &format!("{:<14}", "Logins")), t(Tone::Dim, &names.join(", "))));
    }
    let rest: Vec<&str> = chosen
        .iter()
        .filter(|k| matches!(k.kind, KindId::Git | KindId::Shell | KindId::Desktop))
        .map(|k| match k.kind {
            KindId::Git => "git identity",
            KindId::Shell => "aliases, history",
            _ => "Desktop",
        })
        .collect();
    if !rest.is_empty() {
        l.push(format!("    {}{}", t(Tone::Text, &format!("{:<14}", "git · shell")), t(Tone::Dim, &rest.join(", "))));
    }
    if chosen.is_empty() {
        l.push(format!("    {}", t(Tone::Dim, "nothing (ptxp onboard --only … later)")));
    }
    let moving: Vec<&RepoPick> = p.repos.iter().filter(|r| r.selected).collect();
    let left: Vec<&RepoPick> = p.repos.iter().filter(|r| !r.selected).collect();
    match (&p.code_folder, moving.is_empty()) {
        (None, _) => l.push(row("Repos", t(Tone::Dim, "none (ptxp move <path> later)"))),
        (Some(f), true) if p.repos.is_empty() => l.push(row("Repos", t(Tone::Dim, &format!("none found in {f}")))),
        (Some(f), _) => {
            let names: Vec<&str> = moving.iter().take(4).map(|r| r.plan.name.as_str()).collect();
            let more = if moving.len() > 4 { format!(", … +{}", moving.len() - 4) } else { String::new() };
            l.push(row("Repos", format!("{} in {f}: {}{more} {}", moving.len(), names.join(", "), t(Tone::Dim, "(uncommitted work included)"))));
            if !left.is_empty() {
                l.push(sub(t(Tone::Dim, &format!("{} older, clean: not moved (ptxp move later)", left.len()))));
            }
        }
    }
    let region = p.region.as_deref().unwrap_or("nearest region");
    l.push(row("Box", format!("{}{dot}{} cpu{dot}{} GB{dot}{region}", p.box_name, p.size.cpu, p.size.ram_mb / 1024)));
    if p.hook {
        l.push(row("Then", "new terminal windows open on your box · its ports on your localhost".into()));
    } else {
        l.push(row("Then", "ptxp attach opens a terminal on your box · its ports on your localhost".into()));
    }
    let files = if p.link.files.is_empty() { "nothing".to_string() } else { p.link.files.join(", ") };
    let rw = if p.link.write { "read and write" } else { "read" };
    l.push(sub(t(Tone::Dim, &format!("your box can {rw} files in {files} here (ptxp link to change)"))));
    if let Some(s) = share {
        let what = if s { "timings shared with your org's ptxp-metrics store (m: keep them local)" } else { "timings kept on this computer (m: share with your org)" };
        l.push(row("Metrics", t(Tone::Dim, what)));
    }
    l.push(String::new());
    let keys = match agent {
        Some(a) => format!("Enter: let {} do it{dot}h: do it here{dot}e: edit{dot}Ctrl-C: cancel", a.label),
        None => format!("Enter to start{dot}e to edit{dot}Ctrl-C to cancel"),
    };
    l.push(format!("  {}", t(Tone::Dim, &keys)));
    l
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
    crossterm::terminal::enable_raw_mode()?;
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
    let _ = crossterm::terminal::disable_raw_mode();
    r
}

/// The plan screen until an answer: redrawn in place on a toggle.
pub fn ask_plan(plan: &mut Plan, agent: Option<&Agent>, share: &mut Option<bool>) -> anyhow::Result<Answer> {
    let caps = *ptxp_ui::caps();
    let mut drawn = 0usize;
    loop {
        let lines = plan_lines(plan, &caps, agent, *share);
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
        match read_key(agent.is_some())? {
            Answer::ToggleShare => {
                if let Some(v) = share {
                    *v = !*v;
                }
            }
            Answer::Edit => {
                edit(plan)?;
                drawn = 0;
            }
            a => return Ok(a),
        }
    }
}

/// `e`: the plan as a checklist (the only interactive editing).
fn edit(plan: &mut Plan) -> anyhow::Result<()> {
    use ptxp_ui::prompt::{multi, Choice};
    let kinds: Vec<Choice> = plan.kinds.iter().map(|k| Choice::new(k.label).hint(format!("{} files · {}", k.files, ptxp_ui::fmt_bytes(k.bytes)))).collect();
    let on: Vec<bool> = plan.kinds.iter().map(|k| k.selected).collect();
    let picked = multi("What moves to your home?", &kinds, &on)?;
    for (k, p) in plan.kinds.iter_mut().zip(picked) {
        k.selected = p;
    }
    if !plan.repos.is_empty() {
        let repos: Vec<Choice> = plan.repos.iter().map(|r| Choice::new(r.plan.name.clone()).hint(format!("{} · {}", r.plan.branch, r.reason))).collect();
        let on: Vec<bool> = plan.repos.iter().map(|r| r.selected).collect();
        let picked = multi("Which repositories move onto the box?", &repos, &on)?;
        for (r, p) in plan.repos.iter_mut().zip(picked) {
            r.selected = p;
        }
    }
    plan.hook = ptxp_ui::prompt::confirm("Open every new terminal window on your box?", plan.hook)?;
    Ok(())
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
}

struct Phases(std::sync::Mutex<Vec<Phase>>);
impl Phases {
    fn add(&self, name: &str, ms: u64, detail: Option<serde_json::Value>) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).push(Phase { name: name.into(), ms, detail });
        ptxp_metrics::record(ptxp_metrics::Event::new(format!("onboard.{}", name.replace(' ', "_")), ms, true));
    }
}

/// Home volume → (image build ∥ home upload ∥ box key) → boot (from your
/// saved machine when there is one) → setup → repos (one by one, each a
/// stage and a restore) → re-key → manifest → hook. Each step is a line on
/// `ui` with its time.
pub async fn run(ctx: &Ctx, plan: &Plan, opts: &OnboardOpts, ui: &Ui) -> anyhow::Result<OnboardResult> {
    let t0 = Instant::now();
    let ph = Phases(std::sync::Mutex::new(Vec::new()));
    let chosen = plan.chosen();
    let window = opts.history.unwrap_or_default();

    if let Some(p) = &opts.link {
        ptxp_link::policy::write(p)?;
    }
    if let Some(s) = opts.share_metrics {
        let dir = ptxp_metrics::state_dir();
        let mut c = ptxp_metrics::share::Consent::load(&dir);
        c.share = Some(s);
        let _ = c.save(&dir);
    }

    let tk = ui.task("Home volume");
    let home = boxes::ensure_home(ctx).await.inspect_err(|e| tk.fail(&short(e)))?;
    tk.ok(Some(&format!("{} → {}{}", home.name, spec::HOME_MOUNT, if home.node_share { " · node share" } else { "" })));
    ph.add("home volume", tk.ms(), None);

    // The image builds while the home uploads and the box's key is made: independent.
    let (ti, th, tkey) = (ui.task("Box image"), ui.task("Moving your home"), ui.task("Box key"));
    let image = async {
        let r = boxes::ensure_template(ctx, &crate::image::template_spec(), false, &ti).await;
        match &r {
            Ok(()) => ti.ok(Some(spec::TEMPLATE)),
            Err(e) => ti.fail(&short(e)),
        }
        ph.add("box image", ti.ms(), None);
        r
    };
    let up = async {
        let r = ptxp_move::home::migrate(ctx, &chosen, window, &th).await;
        match &r {
            Ok(h) => {
                let files: u64 = h.kinds.iter().map(|k| k.files).sum();
                let bytes: u64 = h.kinds.iter().map(|k| k.bytes).sum();
                th.ok(Some(&format!("{} kinds · {files} files · {} · {} sent", h.kinds.len(), ptxp_ui::fmt_bytes(bytes), ptxp_ui::fmt_bytes(h.uploaded_bytes))));
                ph.add("move home", th.ms(), Some(serde_json::json!({ "kinds": h.kinds, "uploaded_bytes": h.uploaded_bytes, "history_days": window.days() })));
            }
            Err(e) => th.fail(&short(e)),
        }
        r
    };
    let key = async {
        let r = box_cli(ctx, &home.name, &tkey).await;
        match &r {
            Ok(made) => tkey.ok(Some(if *made { "a key of its own, on the home" } else { "already there" })),
            Err(e) => tkey.fail(&short(e)),
        }
        ph.add("box key", tkey.ms(), None);
        r
    };
    let (a, b, c) = tokio::join!(image, up, key);
    a?;
    let home_result = b?;
    c?;

    let name = plan.box_name.clone();
    let tb = ui.task(format!("Box {name}"));
    let b = boot(ctx, &name, plan.size, &tb).await.inspect_err(|e| tb.fail(&short(e)))?;
    tb.ok(Some(&format!("{} · {}", b.size_label(), b.region.as_deref().unwrap_or(""))));
    ph.add("boot box", tb.ms(), None);

    let ts = ui.task("Box setup");
    // What was just uploaded, visible to a box that was already running
    // (a private mount does not see new commits by itself), before setup
    // gives it to dev.
    setup::pull_home(ctx, &b).await;
    let rep = setup::setup_box(ctx, &b, &ts).await.inspect_err(|e| ts.fail(&short(e)))?;
    ts.ok(Some(&format!("{} · ptxp {}", rep.arch, if rep.binary_current { "current" } else { "installed" })));
    ph.add("box setup", ts.ms(), None);

    // The CLIs of moved logins the image does not carry, while repos move.
    let clis = cli_installs(&chosen);
    let tools = async {
        if clis.is_empty() {
            return;
        }
        let tt = ui.task("Login CLIs");
        let script = ptxp_api::exec::as_dev(&format!("npm install -g --no-fund --no-audit {} >/dev/null 2>&1 && echo ok", clis.join(" ")));
        match ptxp_api::exec::run_long(ctx, &b, &script, &|_| {}, Duration::from_secs(600)).await {
            Ok(r) if r.ok() => tt.ok(Some(&clis.join(", "))),
            Ok(r) => tt.warn(&format!("npm exited {}", r.code)),
            Err(e) => tt.warn(&short(&e)),
        }
        ph.add("login clis", tt.ms(), None);
    };
    let moves = async {
        let mut out = Vec::new();
        let mut moved = Vec::new();
        for p in plan.moving() {
            let tr = ui.task(p.name.clone());
            match ptxp_move::repos::move_repo(ctx, &b, p, &tr).await {
                Ok(r) if r.result.ok() => {
                    tr.ok(Some(&format!("{} · {}", r.dest, p.branch)));
                    moved.push(Moved { from: p.path.clone(), to: r.dest.clone() });
                    out.push(RepoOutcome { name: p.name.clone(), dest: r.dest.clone(), ok: true, error: None });
                    ph.add(&format!("move repo {}", p.name), tr.ms(), Some(serde_json::json!({ "dest": r.dest, "staged_bytes": r.staged_bytes, "stage_ms": r.stage_ms, "restore_ms": r.restore_ms })));
                }
                Ok(r) => {
                    let why = r.result.tail(300).lines().rfind(|l| !l.trim().is_empty()).unwrap_or("").to_string();
                    tr.fail(&format!("exit {}: {why}", r.result.code));
                    out.push(RepoOutcome { name: p.name.clone(), dest: r.dest, ok: false, error: Some(format!("exit {}: {why}", r.result.code)) });
                }
                Err(e) => {
                    tr.fail(&short(&e));
                    out.push(RepoOutcome { name: p.name.clone(), dest: p.dest.clone(), ok: false, error: Some(short(&e)) });
                }
            }
        }
        if !moved.is_empty() {
            let tk = ui.task("Agent memory");
            match ptxp_move::repos::rekey(ctx, &b, &moved).await {
                Ok(r) if r.ok() => tk.ok(Some("re-keyed to the box's paths")),
                Ok(r) => tk.warn(&format!("exit {}", r.code)),
                Err(e) => tk.warn(&short(&e)),
            }
            ph.add("re-key agent memory", tk.ms(), None);
        }
        out
    };
    let ((), repos) = tokio::join!(tools, moves);

    let vol = Volume::open(&ctx.client, &home.name).await?;
    let now = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms());
    let moving: Vec<RepoPlan> = plan.moving().into_iter().filter(|p| repos.iter().any(|r| r.ok && r.name == p.name)).cloned().collect();
    let default_agent = ptxp_move::agents::default_agent().map(|a| a.id.as_str().to_string());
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

    if opts.hook {
        let files = ptxp_term::hook::install()?;
        ui.step(ptxp_ui::Step::ok("Shell hook").detail(files.iter().map(|f| tilde(f)).collect::<Vec<_>>().join(", ")));
    }
    Ok(OnboardResult {
        box_id: b.id.clone(),
        box_name: b.name.clone(),
        home: home.name,
        node_share: home.node_share,
        phases: ph.0.into_inner().unwrap_or_default(),
        total_ms: t0.elapsed().as_millis() as u64,
        repos,
    })
}

fn tilde(p: &Path) -> String {
    let h = home();
    match p.strip_prefix(&h) {
        Ok(r) => format!("~/{}", r.display()),
        Err(_) => p.display().to_string(),
    }
}

/// npm packages for moved logins whose CLI the image does not carry.
pub fn cli_installs(chosen: &[Found]) -> Vec<&'static str> {
    chosen
        .iter()
        .filter_map(|f| match f.kind {
            KindId::Vercel => Some("vercel"),
            KindId::Cloudflare => Some("wrangler"),
            KindId::Supabase => Some("supabase"),
            _ => None,
        })
        .collect()
}

/// The box: running if it exists, else booted from your saved machine, else new.
pub async fn boot(ctx: &Ctx, name: &str, size: spec::Size, tk: &Tk) -> anyhow::Result<DevBox> {
    if let Some(b) = boxes::find(ctx, Some(name)).await?.filter(|b| b.name == name) {
        tk.set(if b.is_running() { "running" } else { "waking" });
        return boxes::wake(ctx, b).await;
    }
    tk.set("booting");
    if let Some(b) = machine::create_from_reference(ctx, name, size).await? {
        return Ok(b);
    }
    match boxes::create(ctx, name, size).await {
        // Over this org's per-box cap: the default size fits every paid tier.
        Err(e) if size != spec::DEFAULT_SIZE && is_size_refusal(&e) => {
            tk.set(&format!("{} is over your plan's limit: {}c/{}g", size_label(size), spec::DEFAULT_SIZE.cpu, spec::DEFAULT_SIZE.ram_mb / 1024));
            boxes::create(ctx, name, spec::DEFAULT_SIZE).await
        }
        r => r,
    }
}

fn size_label(s: spec::Size) -> String {
    format!("{}c/{}g", s.cpu, s.ram_mb / 1024)
}

fn is_size_refusal(e: &anyhow::Error) -> bool {
    e.chain().filter_map(|c| c.downcast_ref::<ptxp_api::ApiError>()).any(|a| {
        matches!(a.status(), Some(400 | 402 | 403 | 422)) && a.code().is_some_and(|c| c.contains("spec") || c.contains("limit") || c.contains("cap") || c.contains("tier"))
    })
}

/// `ptxp` on every box is signed in: a scoped key of the box's own (never
/// this computer's), config and the skill, written to the home volume.
/// False when the home already had them.
async fn box_cli(ctx: &Ctx, home: &str, tk: &Tk) -> anyhow::Result<bool> {
    let vol = Volume::open(&ctx.client, home).await?;
    let has_key = match vol.read_opt("/.config/platinum/credentials").await?.filter(|b| !b.is_empty()) {
        Some(b) => key_alive(ctx, &String::from_utf8_lossy(&b)).await,
        None => false,
    };
    let mut up = Uploader::new();
    for p in skill::volume_paths() {
        up.bytes(Bytes::from_static(skill::SKILL_MD.as_bytes()), &p, 0o644);
    }
    if !has_key {
        tk.set("minting a key for your boxes");
        let host = ptxp_move::manifest::Source::here().hostname;
        let key = ptxp_api::sandbox::mint_api_key(ctx, &format!("ptxp box ({host})"), &["sandboxes:*", "volumes:*", "templates:read"]).await?;
        let mut map = std::collections::BTreeMap::new();
        map.insert("default".to_string(), key.token.expose().to_string());
        let cfg = format!("default_profile = \"default\"\n\n[profile.default]\napi_url = \"{}\"\n", ctx.settings.api_url);
        up.bytes(Bytes::from(cfg), "/.config/platinum/config.toml", 0o644);
        up.bytes(Bytes::from(ptxp_api::config::render_credentials(&map)), "/.config/platinum/credentials", 0o600);
    }
    vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await?;
    Ok(!has_key)
}

/// Whether the box key in a home's `credentials` is still a live key of this
/// org: a key revoked since (logout --everywhere, a cleanup) left every box
/// signed out while onboarding said "already there". Unknown → alive (never
/// churn keys on an API hiccup).
async fn key_alive(ctx: &Ctx, credentials: &str) -> bool {
    let Some(prefix) = key_prefix(credentials) else { return true };
    let Ok(keys) = ctx.client.get("/v1/auth/api-keys").send::<serde_json::Value>().await else { return true };
    let rows = keys.as_array().or_else(|| keys.get("data").and_then(|d| d.as_array())).cloned().unwrap_or_default();
    let now = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms());
    rows.iter().any(|k| {
        let s = |f: &str| k.get(f).and_then(|v| v.as_str());
        s("prefix") == Some(prefix.as_str()) && k.get("revokedAt").or_else(|| k.get("revoked_at")).is_none_or(|v| v.is_null()) && s("expiresAt").or_else(|| s("expires_at")).is_none_or(|e| e > now.as_str())
    })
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
        ui.warn("node share is not on for your organization yet: boxes share the home, and see each other's changes after a sync (seconds) instead of at once");
    }
    let failed: Vec<&RepoOutcome> = res.repos.iter().filter(|r| !r.ok).collect();
    for r in &failed {
        ui.warn(&format!("{} did not move: ptxp move {} --box {}", r.name, r.name, res.box_name));
    }
    ui.line("");
    ui.line(&format!("  Open a new terminal window: it is on {}.", paint(Tone::Strong, &res.box_name)));
    ui.note(&format!("ptxp attach {}  ·  PT_LOCAL=1 for a local shell  ·  ptxp open for the web", res.box_name));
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
    format!(
        "Set me up on PTXP. ptxp is installed and signed in; the ptxp skill is in your skills folder. \
         Follow this migration prompt to the end (skip the install and login steps when `ptxp whoami` works):\n\n{}",
        skill::MIGRATE_MD
    )
}

/// Hand the terminal to `agent` with the onboarding prompt; its exit code.
pub fn launch_agent(agent: &Agent) -> i32 {
    let prompt = agent_prompt();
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

    #[test]
    fn a_box_key_is_known_by_its_listed_prefix() {
        assert_eq!(key_prefix("[default]\ndefault = pt_live_4jxqnxvtbhs8g_s3cr3tvalue\n").as_deref(), Some("pt_live_4jxqnxvtbhs8g"));
        assert_eq!(key_prefix("default = something-else"), None);
        assert_eq!(key_prefix("default = pt_live_nounderscore"), None);
    }

    fn rp(local: u64, dirty: u64) -> RepoPlan {
        RepoPlan {
            path: PathBuf::from("/x/r"),
            worktree_of: None,
            name: "r".into(),
            dest: "/work/x/r".into(),
            remote: None,
            branch: "main".into(),
            head: "abc".into(),
            local_only_commits: local,
            dirty,
            untracked: vec![],
            env_files: vec![],
            stashes: 0,
            bytes: 0,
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
        Found { kind: k, label: "x", default_on: on, secret: false, files, bytes: 10, present: if files > 0 { vec!["p".into()] } else { vec![] } }
    }

    #[test]
    fn kinds_follow_the_flags() {
        let f = [found(KindId::Claude, true, 3), found(KindId::Gcloud, false, 2), found(KindId::Aws, true, 0)];
        let sel = |rows: Vec<KindRow>| rows.iter().filter(|r| r.selected).map(|r| r.kind).collect::<Vec<_>>();
        assert_eq!(sel(choose_kinds(&f, &[], &[])), [KindId::Claude]);
        assert_eq!(sel(choose_kinds(&f, &[KindId::Gcloud, KindId::Aws], &[])), [KindId::Gcloud, KindId::Aws]);
        assert_eq!(sel(choose_kinds(&f, &[], &[KindId::Claude])), Vec::<KindId>::new());
        assert_eq!(cli_installs(&[found(KindId::Vercel, true, 1), found(KindId::Gh, true, 1)]), ["vercel"]);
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
            hook: true,
            link: default_link(),
            agents: vec![],
            scan_ms: 3,
        };
        let text = plan_lines(&p, &ptxp_ui::Caps::plain(), None, Some(true)).join("\n");
        for want in ["Moving to your Platinum home", "30 days of sessions", "GitHub", "1 in ~/Projects: r", "1 older, clean", "main, 4 cpu, 8 GB, eu-west", "Enter to start", "timings shared"] {
            assert!(text.contains(want), "missing {want:?} in\n{text}");
        }
        let agent = AGENTS[0];
        assert!(plan_lines(&p, &ptxp_ui::Caps::plain(), Some(&agent), None).join("\n").contains("Enter: let Claude Code do it"));
        assert!(agent_prompt().contains("ptxp plan -o json"));
    }
}
