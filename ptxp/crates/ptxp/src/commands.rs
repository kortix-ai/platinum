//! One fn per command; [`run`] dispatches the networked ones on the one
//! runtime, [`run_local`] the rest with no runtime and no token.

use crate::cli::*;
use crate::onboard::{self, OnboardOpts};
use crate::output::{json, out, Output};
use crate::ui::{short, Ui};
use crate::{doctor, image, machine, newwin, setup, skill};
use ptxp_api::boxes::{self, DevBox};
use ptxp_api::config::{self, Lane, Overrides};
use ptxp_api::{auth, cache, exec, spec, CliError, Ctx, Value};
use ptxp_move::kinds::HistoryWindow;
use ptxp_move::KindId;
use ptxp_ui::{paint, Step, Table, Tone};
use serde_json::json;
use std::path::PathBuf;
use std::time::{Duration, Instant};

// ── context ──────────────────────────────────────────────────────────────────

pub fn overrides(g: &Global) -> anyhow::Result<Overrides> {
    let lane = match g.lane.as_deref() {
        Some(l) => Some(Lane::parse(l).ok_or_else(|| CliError::new(format!("{l:?} is not a lane")).hint("--lane dev|staging|prod").code(2))?),
        None => None,
    };
    Ok(Overrides { profile: g.profile.clone(), api_url: g.api_url.clone(), lane })
}

/// The signed-in context, timing every call into the metrics log.
pub fn ctx(g: &Global) -> anyhow::Result<Ctx> {
    let ctx = Ctx::from_env(&overrides(g)?)?;
    Ok(instrument(ctx))
}

pub fn instrument(ctx: Ctx) -> Ctx {
    let mut c = ptxp_metrics::Context::for_api(ctx.client.api_url(), ctx.region());
    if let Some(l) = ctx.settings.lane() {
        c.lane = Some(l.as_str().into());
    }
    ptxp_metrics::set_context(c);
    match ptxp_metrics::api::api_recorder() {
        Some(r) => ctx.with_recorder(r),
        None => ctx,
    }
}

pub(crate) fn silent(g: &Global) -> bool {
    g.output == Output::Json || g.quiet
}

/// Tables on stdout: colored only when stdout is a terminal.
pub(crate) fn out_caps() -> ptxp_ui::Caps {
    let c = *ptxp_ui::caps();
    if ptxp_term::raw::is_tty(1) {
        c
    } else {
        ptxp_ui::Caps::plain().at_width(c.width)
    }
}

/// The JSON a box is in every command's output (the TS CLI's keys).
pub fn pub_box(b: &DevBox) -> Value {
    json!({ "id": b.id, "name": b.name, "state": b.state, "cpu": b.cpu, "ram_mb": b.ram_mb, "disk_gb": b.disk_gb, "region": b.region, "root_disk": b.root_disk, "disk_warning": disk_warning(b), "live_resize": b.live })
}

/// `main: disk not saving since 00:43 UTC (14.6 GB unsaved): …`, one per box
/// whose disk the API says is not being saved (`root_disk.warning`), or
/// whose last save is over a minute old with changes unsaved.
pub fn disk_warnings(boxes: &[DevBox]) -> Vec<String> {
    boxes.iter().filter_map(|b| disk_warning(b).map(|w| format!("{}: {w}", b.name))).collect()
}

/// The server's warning, else the client's RPO watch ([`DevBox::save_behind`]).
fn disk_warning(b: &DevBox) -> Option<String> {
    b.disk_warning().or_else(|| b.save_behind())
}

/// Prints [`disk_warnings`]: never quieted, a disk that is not saving loses work.
pub fn print_disk_warnings(boxes: &[DevBox]) {
    for w in disk_warnings(boxes) {
        ptxp_ui::warn(&w);
    }
}

pub fn box_table(boxes: &[DevBox]) -> String {
    box_table_with(boxes, &Default::default(), false)
}

/// What `ptxp status` adds per box: the ports forwarded here.
#[derive(Clone, Debug, Default)]
pub struct BoxExtra {
    pub ports: Vec<u16>,
}

pub fn box_table_with(boxes: &[DevBox], extra: &std::collections::HashMap<String, BoxExtra>, wide: bool) -> String {
    let mut head = vec!["machine", "state", "size", "role", "region", "ports"];
    if wide {
        head.push("id");
    }
    let mut t = Table::new(head);
    let primary = ptxp_api::primary::choose(boxes, ptxp_api::primary::pinned().as_deref(), ptxp_api::primary::recorded().as_deref());
    for b in boxes {
        let x = extra.get(&b.name).cloned().unwrap_or_default();
        let ports = x.ports.iter().map(u16::to_string).collect::<Vec<_>>().join(" ");
        let role = ptxp_api::primary::role_of(b, boxes, primary).as_str().to_string();
        let mut r = vec![b.name.clone(), b.state.to_string(), b.size_label(), role, b.region.clone().unwrap_or_default(), ports];
        if wide {
            r.push(b.id.clone());
        }
        t.row(r);
    }
    nl(t.render(&out_caps()))
}

/// The ports the link forwards here for `name` (its daemon's file), when it runs.
fn forwarded(name: &str) -> Vec<u16> {
    if !ptxp_link::daemon::running(name) {
        return Vec::new();
    }
    let m: std::collections::BTreeMap<String, u16> = std::fs::read(ptxp_api::paths::link_ports(name)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    m.values().copied().collect()
}

/// `home  home-x at /home/dev, shared by every box · hook on · link on`.
/// `disk  main2  80 GB, 12.8 GB free · grows by itself, live, up to 500 GB when 90% full · cleaned 12 finished worktrees, 9.6 GB, 2 h ago`.
fn disk_lines(list: &[DevBox]) -> Vec<String> {
    let now = ptxp_api::root_disk::now_secs();
    list.iter().filter_map(|b| disk_line(b, crate::cleanup::record_for(&b.name).and_then(|r| r.line(now)))).collect()
}

/// A machine in `ptxp status -o json`: [`pub_box`] and what it last cleaned by itself.
fn status_box(b: &DevBox) -> Value {
    let mut v = pub_box(b);
    if let Some(p) = crate::cleanup::record_for(&b.name).and_then(|r| r.last) {
        v["cleaned"] = json!(p);
    }
    v
}

/// One box's disk line: its size, what it last cleaned by itself, and the
/// one thing to do when it is still nearly full.
fn disk_line(b: &DevBox, cleaned: Option<String>) -> Option<String> {
    let d = b.root_disk.as_ref();
    let mut parts: Vec<String> = d.and_then(|d| d.size_line()).into_iter().collect();
    parts.extend(cleaned);
    if let Some(p) = d.and_then(|d| d.used_pct).filter(|p| *p >= crate::cleanup::AUTOGROW_AT_PCT) {
        parts.push(format!("{p}% used: `ptxp doctor {} --fix` cleans it now", b.name));
    }
    // The v2 layout (ptxp-v2): its work volume and scratch disk.
    if let Some(w) = b.work_disk.as_ref() {
        parts.push(format!("work volume {}", w.volume_id));
    }
    if let Some(sc) = b.scratch_disk.as_ref() {
        parts.push(sc.line());
    }
    (!parts.is_empty()).then(|| format!("disk  {}  {}", b.name, parts.join(" · ")))
}

/// `home  home-x at /home/dev · hook on · link on`.
fn status_footer(list: &[DevBox]) -> String {
    if crate::autopilot::on_box() {
        let here = std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| std::fs::read_to_string(spec::BOX_NAME_FILE).unwrap_or_default().trim().to_string());
        return format!("this machine is {here} · home {} at {}, shared by every machine", spec::home_volume(), spec::HOME_MOUNT);
    }
    let link = if list.iter().any(|b| ptxp_link::daemon::running(&b.name)) { "on" } else { "off" };
    format!("home  {} at {} · hook {} · link {link}", spec::home_volume(), spec::HOME_MOUNT, hook_word())
}

/// Your computer, summed over the machines that run (docs/internal/ptxp-v2.md §11).
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Computer {
    /// `running`, `asleep` or `none`.
    pub state: &'static str,
    pub cpu: u32,
    pub ram_mb: u32,
    /// Running machines.
    pub machines: usize,
    pub usd_per_hour: f64,
    /// The primary machine's name (a handle; not shown by default).
    pub primary: Option<String>,
    /// What the machines cost since midnight, as Platinum metered it (None: not read).
    pub today_usd: Option<f64>,
}

pub fn computer(list: &[DevBox], primary: Option<&DevBox>, rates: &ptxp_api::billing::Rates) -> Computer {
    let running: Vec<&DevBox> = list.iter().filter(|b| b.is_running() && !b.is_retired()).collect();
    let state = if !running.is_empty() {
        "running"
    } else if list.iter().any(|b| !b.is_retired()) {
        "asleep"
    } else {
        "none"
    };
    Computer {
        state,
        cpu: running.iter().map(|b| b.cpu).sum(),
        ram_mb: running.iter().map(|b| b.ram_mb).sum(),
        machines: running.len(),
        usd_per_hour: running.iter().map(|b| rates.hourly(b.cpu, b.ram_mb)).sum(),
        primary: primary.map(|b| b.name.clone()),
        today_usd: None,
    }
}

/// `running · 16 CPU · 64 GB · 2 machines · $0.90/h`, or `asleep · your next window wakes it`.
pub fn computer_line(c: &Computer) -> String {
    let today = c.today_usd.map(|u| format!(" · {} today", crate::usage::usd(u))).unwrap_or_default();
    let line = match c.state {
        "running" => format!(
            "running · {} CPU · {} · {} machine{} · {}/h",
            c.cpu,
            if c.ram_mb.is_multiple_of(1024) { format!("{} GB", c.ram_mb / 1024) } else { format!("{:.1} GB", c.ram_mb as f64 / 1024.0) },
            c.machines,
            if c.machines == 1 { "" } else { "s" },
            crate::usage::usd(c.usd_per_hour)
        ),
        "asleep" => "asleep · your next window wakes it · $0.00/h".into(),
        _ => return "not set up yet".into(),
    };
    format!("{line}{today}")
}

/// What `list`'s machines cost since local midnight (each box's own metered
/// usage, read at once; None when Platinum did not answer in time).
pub async fn cost_today(c: &ptxp_api::Ctx, list: &[DevBox]) -> Option<f64> {
    let since = ptxp_api::billing::midnight_ms(ptxp_metrics::time::now_ms());
    let reads = list.iter().filter(|b| !b.is_retired()).map(|b| ptxp_api::billing::box_cost_since(c, b, since));
    let got = tokio::time::timeout(Duration::from_secs(3), futures_util::future::join_all(reads)).await.ok()?;
    got.iter().any(|u| u.is_some()).then(|| got.iter().flatten().sum())
}

/// The disk and save warnings, the primary's as "your computer".
fn computer_warnings(list: &[DevBox], primary: Option<&DevBox>) -> Vec<String> {
    list.iter().filter(|b| !b.is_retired()).filter_map(|b| disk_warning(b).map(|w| if primary.is_some_and(|p| p.id == b.id) { format!("your computer: {w}") } else { format!("{}: {w}", b.name) })).collect()
}

/// A rendered table ends its last row.
pub(crate) fn nl(mut s: String) -> String {
    if !s.is_empty() && !s.ends_with('\n') {
        s.push('\n');
    }
    s
}

fn history(s: &Option<String>) -> anyhow::Result<Option<HistoryWindow>> {
    match s {
        None => Ok(None),
        Some(v) => HistoryWindow::parse(v).map(Some).ok_or_else(|| CliError::new("--history is a number of days, all, or none").code(2).into()),
    }
}

fn kinds(v: &[String]) -> anyhow::Result<Vec<KindId>> {
    v.iter()
        .filter(|s| !s.trim().is_empty())
        .map(|s| KindId::parse(s.trim()).ok_or_else(|| CliError::new(format!("{s:?} is not a kind")).hint("ptxp scan   (lists them)").code(2).into()))
        .collect()
}

pub(crate) fn step_ok(g: &Global, label: &str, detail: impl Into<String>, took: Option<Duration>) {
    if silent(g) {
        return;
    }
    let mut s = Step::ok(label).detail(detail);
    if let Some(t) = took {
        s = s.took(t);
    }
    let _ = ptxp_ui::eprintln_above(&s.render(ptxp_ui::caps(), 20));
}

pub(crate) fn confirm(g: &Global, q: &str, default: bool) -> anyhow::Result<bool> {
    if g.no_input || !ptxp_ui::prompt::possible() {
        return Err(CliError::new(format!("{q} (needs an answer)")).hint("pass --yes").code(2).into());
    }
    Ok(ptxp_ui::prompt::confirm(q, default)?)
}

// ── no runtime ───────────────────────────────────────────────────────────────

/// Commands that need no runtime ([`Command::is_local`]).
pub fn run_local(cli: &Cli) -> anyhow::Result<i32> {
    let g = &cli.global;
    let Some(cmd) = &cli.command else { return Ok(0) };
    match cmd {
        Command::Version => {
            if g.output == Output::Json {
                let b = ptxp_api::build::Build::this();
                json(&json!({ "version": b.version, "sha": b.sha, "target": ptxp_api::build::TARGET, "line": ptxp_api::build::version_line() }))?;
            } else {
                out(&format!("{}\n", ptxp_api::build::version_line()))?;
            }
        }
        Command::UiDemo => ptxp_ui::demo()?,
        Command::Scan { history: h } => scan(g, history(h)?)?,
        Command::Repos { folder, no_worktrees, .. } => repos(g, folder, !*no_worktrees)?,
        Command::Plan(a) => {
            let opts = OnboardOpts {
                history: history(&a.history)?,
                repos: a.repos.clone(),
                all_repos: a.all_repos,
                no_repos: a.no_repos,
                worktrees: !a.no_worktrees,
                hook: true,
                skip_prod: a.skip_prod,
                secrets: secret_level(a.secrets.as_deref(), a.skip_prod)?,
                start: std::env::current_dir().ok(),
                region: a.region.clone(),
                ..Default::default()
            };
            // Signed in: the size and region onboarding would create (the
            // org's cap, the nearest region), asked while the scan runs;
            // offline (or not signed in) the plan alone, marked a guess.
            let p = match ctx(g) {
                Ok(c) => {
                    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
                    rt.block_on(async {
                        let online = tokio::time::timeout(Duration::from_secs(20), plan_online(&c, &opts)).await;
                        match online {
                            Ok((p, region, cap)) => p.map(|mut p| {
                                onboard::place(&mut p, &opts, region, cap);
                                p
                            }),
                            Err(_) => Ok(onboard::plan(&opts, a.region.as_deref().or(c.settings.region.as_deref()))),
                        }
                    })?
                }
                Err(_) => {
                    let settings = config::resolve(&overrides(g)?);
                    onboard::plan(&opts, a.region.as_deref().or(settings.region.as_deref()))
                }
            };
            if g.output == Output::Json {
                json(&p)?;
            } else {
                let caps = *ptxp_ui::caps();
                for l in onboard::plan_lines(&p, &caps, None, None) {
                    if !l.contains("Enter to start") {
                        let _ = ptxp_ui::eprintln_above(&l);
                    }
                }
                if !p.placed {
                    ptxp_ui::note("box size and region are a guess here: signed in, ptxp plan shows the ones onboarding creates");
                }
            }
        }
        Command::Hook { action } => return hook(g, action.clone()),
        Command::Skill { action } => match action {
            SkillCmd::Print => out(skill::SKILL_MD)?,
            SkillCmd::Install { agent, project } => {
                let home = ptxp_api::paths::home();
                let (r, pointers) = match project {
                    // A project: the skill folders, excluded from git; no instruction file touched.
                    Some(p) => (skill::install_project(&skill::Project::find(p)?, agent)?, Vec::new()),
                    None => {
                        let r = skill::install_for(&home, agent)?;
                        // On a box: the Codex/pi pointer blocks too (onboarding runs
                        // this once the home has arrived; skill_box::release_script);
                        // an agent named here gets its block before its first run.
                        let on_box = std::path::Path::new(ptxp_api::spec::BOX_NAME_FILE).exists();
                        (r, if on_box { crate::skill_box::write_pointers_for(&home, agent, !agent.is_empty())? } else { Vec::new() })
                    }
                };
                if g.output == Output::Json {
                    json(&r)?;
                } else {
                    for p in &pointers {
                        step_ok(g, "Pointer", p.display().to_string(), None);
                    }
                    for p in &r.installed {
                        step_ok(g, "Skill", p.display().to_string(), None);
                    }
                    for p in &r.removed {
                        step_ok(g, "Removed", format!("{} (an older copy agents would list twice)", p.display()), None);
                    }
                    for p in &r.kept {
                        step_ok(g, "Kept", format!("{} is not ptxp's: left alone", p.display()), None);
                    }
                }
            }
            SkillCmd::Check { only } => return skill_check(g, *only),
            SkillCmd::Uninstall { project } => {
                let gone = match project {
                    Some(p) => skill::uninstall_project(&skill::Project::find(p)?),
                    None => skill::uninstall_locally(&ptxp_api::paths::home()),
                };
                if g.output == Output::Json {
                    json(&serde_json::json!({ "removed": gone }))?;
                    return Ok(0);
                }
                if gone.is_empty() {
                    step_ok(g, "Skill", "not installed here", None);
                }
                for p in gone {
                    step_ok(g, "Removed", p.display().to_string(), None);
                }
            }
        },
        Command::Migrate { print: true, .. } => out(skill::MIGRATE_MD)?,
        Command::Move { prompt: true, .. } => out(crate::docs::MOVE_WORK_MD)?,
        Command::Docs { topic } => return crate::docs::print(topic.as_deref()),
        Command::Config { action } => return config_cmd(g, action.as_ref()),
        Command::Metrics(m) => return metrics(g, m),
        Command::Ports(a) => return crate::ports_cmd::ports(g, a),
        Command::Recover(a) => return crate::recover::run(g, a),
        _ => unreachable!("not a local command"),
    }
    Ok(0)
}

fn scan(g: &Global, h: Option<HistoryWindow>) -> anyhow::Result<()> {
    let t0 = Instant::now();
    let found = ptxp_move::scan::scan(&ptxp_api::paths::home(), h.unwrap_or_default());
    let ms = t0.elapsed().as_millis() as u64;
    ptxp_metrics::record(ptxp_metrics::Event::new("scan", ms, true).attr("files", found.iter().map(|f| f.files).sum::<u64>()).attr("kinds", found.len() as u64));
    let agents: Vec<&str> = ptxp_move::agents::local().iter().map(|a| a.id.as_str()).collect();
    if g.output == Output::Json {
        let rows: Vec<Value> = found
            .iter()
            .map(|f| json!({ "kind": f.kind, "label": f.label, "default": f.default_on, "secret": f.secret, "files": f.files, "bytes": f.bytes, "size": ptxp_ui::fmt_bytes(f.bytes), "paths": f.present }))
            .collect();
        return Ok(json(&json!({ "kinds": rows, "agents": agents, "ms": ms }))?);
    }
    let gl = if out_caps().unicode { &ptxp_ui::UNICODE } else { &ptxp_ui::ASCII };
    let mut t = Table::new(["", "kind", "files", "size", "what"]).align(2, ptxp_ui::Align::Right).align(3, ptxp_ui::Align::Right);
    for f in &found {
        let mark = if f.default_on { gl.on } else { gl.off };
        t.row([mark.to_string(), f.kind.as_str().to_string(), f.files.to_string(), ptxp_ui::fmt_bytes(f.bytes), f.label.to_string()]);
    }
    out(&nl(t.render(&out_caps())))?;
    if !g.quiet {
        ptxp_ui::note(&format!("scanned in {} · local agents: {}", ptxp_ui::fmt_duration(t0.elapsed()), if agents.is_empty() { "none".into() } else { agents.join(", ") }));
    }
    Ok(())
}

fn repos(g: &Global, folder: &str, worktrees: bool) -> anyhow::Result<()> {
    let root = ptxp_move::resolve_folder(folder, &ptxp_api::paths::home());
    if !root.is_dir() {
        return Err(CliError::new(format!("{folder} is not a folder")).code(2).into());
    }
    let plans = ptxp_move::repos::plan_folder(&root, worktrees);
    if g.output == Output::Json {
        let rows: Vec<Value> = plans
            .iter()
            .map(|p| json!({ "name": p.name, "worktree_of": p.worktree_of, "dest": p.dest, "branch": p.branch, "remote": p.remote, "local_only_commits": p.local_only_commits, "uncommitted": p.dirty, "untracked": p.untracked.len(), "env_files": p.env_files, "stashes": p.stashes }))
            .collect();
        return Ok(json(&rows)?);
    }
    let mut t = Table::new(["name", "branch", "local commits", "uncommitted", "untracked", "env", "dest"]);
    for c in 2..=5 {
        t = t.align(c, ptxp_ui::Align::Right);
    }
    for p in &plans {
        t.row([p.name.clone(), p.branch.clone(), p.local_only_commits.to_string(), p.dirty.to_string(), p.untracked.len().to_string(), p.env_files.len().to_string(), p.dest.clone()]);
    }
    out(&nl(t.render(&out_caps())))?;
    Ok(())
}

/// `ptxp skill check`: the skill copies and, on a box, the agents' context
/// wiring (the managed hook parses: a broken one stops Claude Code); and
/// plaintext tokens in the agents' configs, by file and key, never a value.
/// The first plain line is what `ptxp doctor` shows. Exit 1 when one fails.
fn skill_check(g: &Global, only: Option<SkillCheckPart>) -> anyhow::Result<i32> {
    use crate::skill_box as sb;
    let home = ptxp_api::paths::home();
    let on_box = std::path::Path::new(ptxp_api::spec::BOX_NAME_FILE).exists();
    let mut f = Vec::new();
    if only != Some(SkillCheckPart::Tokens) {
        if on_box {
            f.extend(sb::check_context(std::path::Path::new("/"), &home, std::time::SystemTime::now()));
        } else {
            // On the computer: only the skill copies (no context, no /etc files).
            f.extend(sb::check_context(std::path::Path::new("/"), &home, std::time::SystemTime::now()).into_iter().filter(|x| x.what == "ptxp skill"));
        }
    }
    if only != Some(SkillCheckPart::Context) {
        f.extend(sb::check_tokens(&home));
    }
    let (ok, text) = sb::summary(&f);
    if g.output == Output::Json {
        json(&json!({ "ok": ok, "checks": f }))?;
    } else {
        out(&text)?;
    }
    Ok(if ok { 0 } else { 1 })
}

fn hook(g: &Global, a: HookCmd) -> anyhow::Result<i32> {
    use ptxp_term::hook;
    let home = ptxp_api::paths::home();
    let tilde = |p: &std::path::Path| ptxp_term::hook::scope::tilde(p, &home);
    let cwd = std::env::current_dir().unwrap_or_else(|_| home.clone());
    let here = |v: Vec<String>| if v.is_empty() { vec![cwd.to_string_lossy().into_owned()] } else { v };
    if let Ok(Some(m)) = hook::migrate() {
        if g.output != Output::Json {
            ptxp_ui::note(hook::migrated_line(m));
        }
    }
    // An older build's block (it fired in every window, it never read the
    // folders) is brought to this build first: `hook add` and `hook on` mean
    // the scoped hook. Marko's Mac, 2026-11-04: `hook on` turned the old
    // global block back on until `hook install` ran.
    if !matches!(a, HookCmd::Uninstall) {
        if let Ok(files) = hook::refresh() {
            if !files.is_empty() && g.output != Output::Json {
                ptxp_ui::note("shell hook updated to this build (it opens Platinum only in its folders)");
            }
        }
    }
    match a {
        HookCmd::Install => {
            for f in hook::install()? {
                step_ok(g, "Shell hook", tilde(&f), None);
            }
            hook_scope_note(g);
        }
        HookCmd::Uninstall => {
            for f in hook::uninstall()? {
                step_ok(g, "Removed", tilde(&f), None);
            }
        }
        HookCmd::On => {
            hook::set_enabled(true)?;
            let n = hook::scope().paths.len();
            if n == 0 {
                step_ok(g, "Shell hook", "on · no folders yet, so every window stays local: ptxp hook add <folder>", None);
            } else {
                step_ok(g, "Shell hook", format!("on · new windows in {} open on your computer on Platinum", hook_folders(&hook::scope().paths)), None);
            }
            hook_scope_note(g);
        }
        HookCmd::Off => {
            hook::set_enabled(false)?;
            step_ok(g, "Shell hook", "off · every new window stays local (ptxp hook on to undo)", None);
        }
        HookCmd::Add { paths } => {
            for p in here(paths) {
                let r = hook::scope::add_at(&hook::scope_toml(), &hook::scope_file(), &home, &cwd, &p).map_err(|e| CliError::new(e).hint("ptxp hook add ~/work/app   or   ptxp hook add '~/code/*'").code(2))?;
                let (word, n) = match r {
                    hook::scope::Added::New(n) => ("Hook folder", n),
                    hook::scope::Added::Already(n) => ("Already", n),
                };
                let missing = !hook::scope::is_glob(&n) && !std::path::Path::new(&hook::scope::expand(&n, &home)).exists();
                step_ok(g, word, if missing { format!("{n} (not there yet)") } else { n }, None);
            }
            hook_scope_note(g);
        }
        HookCmd::Rm { paths, all } => {
            if all {
                let had = hook::scope().paths;
                hook::scope::write_at(&hook::scope_toml(), &hook::scope_file(), &home, &[])?;
                step_ok(g, "Removed", format!("{} · every new window stays local", if had.is_empty() { "no folders".to_string() } else { hook_folders(&had) }), None);
            } else {
                for p in here(paths) {
                    match hook::scope::rm_at(&hook::scope_toml(), &hook::scope_file(), &home, &cwd, &p).map_err(|e| CliError::new(e).code(2))? {
                        Some(n) => step_ok(g, "Removed", n, None),
                        None => return Err(CliError::new(format!("{p} is not a hook folder")).hint("ptxp hook list").code(2).into()),
                    }
                }
            }
        }
        HookCmd::List | HookCmd::Status => {
            let s = hook::scope();
            let word = match hook::state() {
                hook::HookState::On => "on",
                hook::HookState::Off => "off",
                hook::HookState::Absent => "absent",
            };
            let m = hook::scope::matching(&s.paths, &home, &cwd);
            if g.output == Output::Json {
                json(&json!({ "hook": word, "paths": s.paths, "here": m.is_some(), "here_matches": m }))?;
            } else if matches!(a, HookCmd::List) {
                out(&s.paths.iter().map(|p| format!("{p}\n")).collect::<String>())?;
                if s.paths.is_empty() {
                    ptxp_ui::note("no hook folders: every new window stays local (ptxp hook add <folder>)");
                }
            } else {
                let mut t = format!("{word}\n");
                for p in &s.paths {
                    t.push_str(&format!("  {p}\n"));
                }
                if s.paths.is_empty() {
                    t.push_str("  no folders: every new window stays local (ptxp hook add <folder>)\n");
                }
                let opens = word == "on" && m.is_some();
                t.push_str(&format!("here: {}\n", if opens { "a new window opens on your computer on Platinum" } else { "a new window stays local" }));
                out(&t)?;
            }
        }
    }
    Ok(0)
}

/// A window the hook started, outside every hook folder: an older build's
/// block (it fired in every window) still in the rc files. It is brought to
/// this build (scoped; the migration line once) and the window stays local.
fn hook_fires_here(cwd: Option<&str>) -> bool {
    use ptxp_term::hook;
    let home = ptxp_api::paths::home();
    let dir = cwd.map(std::path::PathBuf::from).or_else(|| std::env::current_dir().ok()).unwrap_or_else(|| home.clone());
    let migrated = hook::migrate().ok().flatten();
    if hook::scope::matching(&hook::scope().paths, &home, &dir).is_some() {
        return true;
    }
    let _ = hook::refresh();
    if let Some(m) = migrated {
        ptxp_ui::note(hook::migrated_line(m));
    }
    false
}

/// `~/a`, `~/a and ~/b`, `~/a and 2 more`.
fn hook_folders(p: &[String]) -> String {
    match p {
        [] => "no folders".into(),
        [a] => a.clone(),
        [a, b] => format!("{a} and {b}"),
        [a, rest @ ..] => format!("{a} and {} more", rest.len()),
    }
}

/// After a change: one line when the switch or the block keeps the folders from firing.
fn hook_scope_note(g: &Global) {
    if g.output == Output::Json || ptxp_term::hook::scope().paths.is_empty() {
        return;
    }
    match ptxp_term::hook::state() {
        ptxp_term::hook::HookState::Off => ptxp_ui::note("the hook is off: ptxp hook on to open these folders on Platinum"),
        ptxp_term::hook::HookState::Absent => ptxp_ui::note("the hook is not in your shell: ptxp hook install"),
        ptxp_term::hook::HookState::On => {}
    }
}

/// Moved projects' local folders as hook folders, so a window opened in one
/// lands on the box and everything else stays local. One line; never fails
/// the move.
pub fn register_hook_folders(ui: &Ui, folders: &[std::path::PathBuf]) {
    use ptxp_term::hook;
    let home = ptxp_api::paths::home();
    let _ = hook::migrate();
    let mut added = Vec::new();
    for f in folders {
        if let Ok(hook::scope::Added::New(n)) = hook::scope::add_at(&hook::scope_toml(), &hook::scope_file(), &home, &home, &f.to_string_lossy()) {
            added.push(n);
        }
    }
    if added.is_empty() {
        return;
    }
    let tail = match hook::state() {
        hook::HookState::On => "new windows there open on your computer on Platinum",
        hook::HookState::Off => "the hook is off: ptxp hook on to open them on Platinum",
        hook::HookState::Absent => "the hook is not in your shell: ptxp hook install",
    };
    ui.note(&format!("hook folder {} · {tail} (ptxp hook rm to undo)", hook_folders(&added)));
}

fn config_cmd(g: &Global, a: Option<&ConfigCmd>) -> anyhow::Result<i32> {
    let s = config::resolve(&overrides(g)?);
    let names = || format!("{} | {}", config::Key::NAMES, newwin::KEY);
    match a {
        None => {
            let keys = [config::Key::Profile, config::Key::ApiUrl, config::Key::WebUrl, config::Key::Region, config::Key::Lane];
            if g.output == Output::Json {
                let mut m: serde_json::Map<String, Value> = keys.iter().map(|k| (k.as_str().to_string(), Value::from(config::get(&s, *k)))).collect();
                m.insert(newwin::KEY.into(), Value::from(newwin::policy().as_str()));
                json(&m)?;
            } else {
                for k in keys {
                    out(&format!("{:<10} {}\n", k.as_str(), config::get(&s, k)))?;
                }
                out(&format!("{:<10} {}\n", newwin::KEY, newwin::policy().as_str()))?;
            }
        }
        // Not a profile setting: this computer's, in ptxp.toml.
        Some(ConfigCmd::Get { key }) if key == newwin::KEY => out(&format!("{}\n", newwin::policy().as_str()))?,
        Some(ConfigCmd::Set { key, value }) if key == newwin::KEY => {
            let p = ptxp_term::newwin::Policy::parse(value).ok_or_else(|| CliError::new(format!("{value:?} is not a new-window policy")).hint(format!("ptxp config set new-window {}", ptxp_term::newwin::Policy::NAMES)).code(2))?;
            newwin::set_policy(p)?;
            let what = match p {
                ptxp_term::newwin::Policy::Ask => "every new window asks: your computer or a machine of its own",
                ptxp_term::newwin::Policy::Auto => "new windows open on your computer; a busy one says so in one line",
                ptxp_term::newwin::Policy::Here => "new windows open on your computer, without a line",
            };
            step_ok(g, newwin::KEY, format!("{} · {what}", p.as_str()), None);
        }
        Some(ConfigCmd::Get { key }) => {
            let k = config::Key::parse(key).ok_or_else(|| CliError::new(format!("{key:?} is not a setting")).hint(names()).code(2))?;
            out(&format!("{}\n", config::get(&s, k)))?;
        }
        Some(ConfigCmd::Set { key, value }) => {
            let k = config::Key::parse(key).ok_or_else(|| CliError::new(format!("{key:?} is not a setting")).hint(names()).code(2))?;
            config::set(&s.profile, k, value)?;
            let s2 = config::resolve(&overrides(g)?);
            step_ok(g, k.as_str(), config::get(&s2, k), None);
        }
    }
    Ok(0)
}

fn metrics(g: &Global, m: &MetricsArgs) -> anyhow::Result<i32> {
    use ptxp_metrics::query;
    let now = ptxp_metrics::time::now_ms();
    let since_ms = match &m.since {
        Some(s) => Some(query::parse_since(s, now).ok_or_else(|| CliError::new(format!("--since {s:?}: use 24h, 7d or a date")).code(2))?),
        None => None,
    };
    let f = query::Filter { op: m.op.clone(), since_ms, lane: g.lane.clone(), region: m.region.clone(), box_name: g.box_name.clone() };
    let events = query::load(&ptxp_metrics::metrics_file(), &f);
    let stats = query::summarize(&events);
    if m.json || g.output == Output::Json {
        json(&query::json(&stats))?;
        return Ok(0);
    }
    if stats.is_empty() {
        ptxp_ui::note("no timings recorded yet (they appear as you use ptxp)");
        return Ok(0);
    }
    out(&nl(query::table(&stats).render(&out_caps())))?;
    Ok(0)
}

// ── the runtime ──────────────────────────────────────────────────────────────

/// Everything else, on the one runtime.
pub async fn run(cli: Cli) -> anyhow::Result<i32> {
    let g = cli.global.clone();
    let Some(cmd) = cli.command else { return bare(&cli.global, cli.no_agent, cli.agent.as_deref()).await };
    let op = cmd.op();
    let networked = cmd.needs_auth();
    // PTXP is only for an org that has it (auth::require_ptxp): checked before
    // the command reads or creates anything. Not signed in at all is the
    // command's own error, as before.
    if networked {
        if let Ok(c) = ctx(&g) {
            let hooked = matches!(&cmd, Command::Attach(a) if a.from_hook);
            if hooked {
                // A new window never waits on this (offline, an API that hangs:
                // it took 10 s) and says why in the hook's one line.
                let r = match tokio::time::timeout(HOOK_GATE, auth::require_ptxp(&c)).await {
                    Ok(r) => r,
                    Err(_) => Err(CliError::new("cannot reach Platinum").hint("ptxp status").into()),
                };
                if let Err(e) = r {
                    eprintln!("{}", paint(Tone::Dim, hook_line(&e)));
                    return Ok(1);
                }
            } else {
                // Bounded as a whole (a blackholed API: 30 s an attempt, and
                // retries): the first thing every command does never hangs it.
                let r = match tokio::time::timeout(GATE_LIMIT, auth::require_ptxp(&c)).await {
                    Ok(r) => r,
                    Err(_) => {
                        let p = ptxp_api::Problem::Slow;
                        Err(CliError::new(p.line())
                            .hint(p.fix().unwrap_or("ptxp status"))
                            .into())
                    }
                };
                // `doctor` is what a user runs when Platinum cannot be
                // reached: it goes on (this computer's checks and repairs
                // need no network). An org without PTXP still stops here.
                let unreachable = r.as_ref().err().is_some_and(|e| {
                    e.chain()
                        .any(|c| c.downcast_ref::<ptxp_api::ApiError>().is_some())
                        || e.downcast_ref::<CliError>()
                            .is_some_and(|c| c.message == ptxp_api::Problem::Slow.line())
                });
                if !(unreachable && matches!(cmd, Command::Doctor { .. })) {
                    r?;
                }
            }
        }
    }
    let span = ptxp_metrics::span(op);
    let r = dispatch(&g, cmd).await;
    let r = span.result(r);
    if networked {
        crate::ship_later();
    }
    r
}

async fn dispatch(g: &Global, cmd: Command) -> anyhow::Result<i32> {
    match cmd {
        Command::Status { wide, all, machines } => status(g, wide, all, machines).await,
        Command::Rename { first, second } => crate::handles::rename(g, &first, second.as_deref()).await,
        Command::Retire { name, yes } => crate::handles::retire(g, &name, yes).await,
        Command::Repoint { name, to, yes } => crate::handles::repoint(g, &name, &to, yes).await,
        Command::Cleanup(a) => crate::cleanup::run(g, a).await,
        Command::Up(a) => up(g, a).await,
        Command::Attach(a) => attach(g, a).await,
        Command::Tabs { name } => tabs(g, name).await,
        Command::Fork { first, second, replace } => {
            let (from, to) = Command::fork_names(first, second);
            fork(g, from, to, replace).await
        }
        Command::New(a) => new_cmd(g, a).await,
        Command::Scale { for_agent: Some(a), reason, .. } => crate::autopilot::scale_cmd(g, a, reason).await,
        Command::Scale { n, from, yes, .. } => scale(g, n.unwrap_or(1), from, yes).await,
        Command::Autopilot { action } => crate::autopilot::command(g, action).await,
        Command::Usage(a) => crate::usage::run(g, a).await,
        Command::Resize(a) => resize(g, a).await,
        Command::Stop { name } => {
            let c = ctx(g)?;
            let b = boxes::must(&c, name.as_deref()).await?;
            let t0 = Instant::now();
            // A box that does not answer stops all the same (the host saves its
            // disk as it stands); what was saved is said as it is.
            let was_silent = crate::restart::known_silent(&b);
            let ui = Ui::new(silent(g) || g.output == Output::Json, false, None);
            let tk = ui.task(format!("Stopping {}", ptxp_api::primary::label(&b.name)));
            tk.set("saving its disk and stopping");
            let r = crate::restart::stop_and_report(&c, &tk, &b).await;
            tk.clear();
            ui.finish();
            let after = r?;
            if g.output == Output::Json {
                json(&json!({ "name": b.name, "state": after.state.as_str(), "was_answering": !was_silent, "ms": t0.elapsed().as_millis() as u64 }))?;
            }
            step_ok(g, &ptxp_api::primary::label(&b.name), crate::restart::stop_text(was_silent, &after), Some(t0.elapsed()));
            Ok(0)
        }
        Command::Restart { name, force, elsewhere } => crate::restart::run(g, name, force, elsewhere).await,
        Command::Use { name } => use_box(g, name).await,
        Command::Rm { name, yes } => {
            let c = ctx(g)?;
            let b = boxes::must(&c, Some(&name)).await?;
            if !yes && !confirm(g, &format!("delete {} and everything under /work on it?", b.name), false)? {
                return Ok(1);
            }
            let _ = ptxp_link::daemon::stop(&b.name);
            let t0 = Instant::now();
            let (root, fate) = machine::remove_box(&c, &b).await?;
            if g.output == Output::Json {
                json(&json!({ "name": b.name, "deleted": true, "root_volume": root, "root_volume_fate": fate }))?;
            }
            let disk = match fate {
                machine::RootFate::Deleted => " with its disk",
                machine::RootFate::Pending => "; its disk goes once its mount ends",
                machine::RootFate::Kept => "",
            };
            step_ok(g, &b.name, format!("deleted{disk} (your home volume is untouched)"), Some(t0.elapsed()));
            Ok(0)
        }
        Command::Move { path, no_worktrees, no_env_files, secrets, skip_prod, sessions, .. } => {
            let level = if no_env_files { None } else { Some(secret_level(secrets.as_deref(), skip_prod)?) };
            // clap requires the path unless --prompt (a local command, run before this).
            let path = path.unwrap_or_default();
            move_cmd(g, &path, g.box_name.as_deref(), !no_worktrees, level, sessions).await
        }
        Command::MoveFile { path } => move_file(g, &path).await,
        Command::MoveSecret(a) => move_secret(g, a).await,
        Command::Exec { name, command } => exec_cmd(g, &name, &command).await,
        Command::Onboard(a) => onboard_cmd(g, a).await,
        Command::Migrate { agent, .. } => {
            let a = onboard::pick_agent(agent.as_deref())?.ok_or_else(|| CliError::new("no coding agent here (claude, codex, opencode, pi)").hint("ptxp --no-agent   (onboards here)"))?;
            skill::install_locally(&ptxp_api::paths::home())?;
            Ok(onboard::launch_agent(&a))
        }
        Command::Link(a) => link(g, a).await,
        Command::Share(a) => crate::ports_cmd::share(g, a).await,
        Command::Local { action } => local(g, action).await.map_err(ptxp_link::local::explain),
        Command::Open => {
            let s = config::resolve(&overrides(g)?);
            let url = format!("{}/ptxp/app", s.web_url.trim_end_matches('/'));
            auth::open_browser(&url);
            out(&format!("{url}\n"))?;
            Ok(0)
        }
        Command::Image { rebuild } => image_cmd(g, rebuild).await,
        Command::Doctor { name, fix } => doctor_cmd(g, name, fix).await,
        Command::Verify { name, fix } => verify_cmd(g, name, fix).await,
        Command::Upgrade { name } => upgrade_cmd(g, name).await,
        Command::Save { name, list } => save(g, name, list).await,
        Command::Restore { version, name, yes } => restore(g, &version, name, yes).await,
        Command::Login(a) => login(g, a).await,
        Command::Logout { everywhere } => logout(g, everywhere).await,
        Command::Whoami => {
            let c = ctx(g)?;
            let w = auth::whoami(&c).await?;
            if g.output == Output::Json {
                json(&w)?;
            } else {
                out(&format!(
                    "{} · {} ({})\n{} · {} · {}\n",
                    w.user,
                    w.org,
                    w.role,
                    w.api_url,
                    w.lane,
                    if w.scopes.is_empty() { w.auth.clone() } else { format!("{} · {}", w.auth, w.scopes.join(" ")) }
                ))?;
            }
            Ok(0)
        }
        Command::Metrics(m) => {
            // --push: ship what is new to the org's store (spawned in the background).
            let c = ctx(g)?;
            let r = tokio::time::timeout(Duration::from_secs(60), ptxp_metrics::share::ship(&c.client, None)).await.unwrap_or_else(|_| Ok(Default::default()))?;
            if m.json || g.output == Output::Json {
                json(&r)?;
            }
            Ok(0)
        }
        Command::Bench(a) => bench(g, a).await,
        Command::Work { action } => crate::work::run(g, action).await,
        Command::Update { rollback: true, .. } => crate::update::rollback(g),
        Command::Update { check, auto, .. } => crate::update::run(g, check, auto).await,
        Command::Context { watch } => {
            let c = ctx(g).ok();
            if watch {
                crate::context::watch(c).await?;
            } else {
                out(&crate::context::render(c.as_ref()).await)?;
            }
            Ok(0)
        }
        Command::Agent => {
            crate::image::ensure_box_services();
            // The machine started (or the agent restarted): every terminal
            // session it had comes back, each in its directory with its
            // scrollback tail and its agent's resume command typed (hold.rs,
            // record.rs). Its own process: the holders fork.
            if std::path::Path::new(ptxp_api::spec::BOX_NAME_FILE).exists() {
                if let Ok(exe) = std::env::current_exe() {
                    let restore = std::process::Command::new(&exe).args(["hold", "--restore"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
                    if let Ok(mut c) = restore {
                        std::thread::spawn(move || c.wait());
                    }
                    // Every hour: a session no window came to for a week is
                    // saved and its holder ended; its window brings it back.
                    std::thread::spawn(move || loop {
                        std::thread::sleep(Duration::from_secs(3600));
                        let _ = std::process::Command::new(&exe).args(["hold", "--park"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
                    });
                }
            }
            // On a box only: the home's skill copies, the Codex/pi pointer
            // blocks and the context link (never the computer's files).
            if std::path::Path::new(ptxp_api::spec::BOX_NAME_FILE).exists() {
                let home = ptxp_api::paths::home();
                let pending = crate::skill_box::home_pending();
                let r = crate::skill_box::refresh_home(&home, pending);
                eprintln!(
                    "agents: skill {} current, {} old removed, {}{}",
                    r.skill.installed.len(),
                    r.skill.removed.len(),
                    if pending { "pointer blocks wait for the home upload".to_string() } else { format!("{} pointer block(s) written", r.pointers.len()) },
                    if r.linked { ", ~/.pt/context.md linked" } else { "" }
                );
                if pending {
                    tokio::spawn(crate::skill_box::pointers_when_home_arrives(home.clone()));
                }
                tokio::spawn(crate::skill_box::keep_home_current(home));
            }
            tokio::spawn(crate::context::keep_awake());
            // The box keeps its own disk clean: no command, no question.
            if crate::autopilot::on_box() {
                tokio::spawn(crate::cleanup::keep_clean());
                // Rebuildable data off the saved disks, by itself (placement.rs).
                tokio::spawn(crate::placement::keep_placed());
                // An older computer's setup never leaves its build here.
                tokio::spawn(setup::guard_box_binary());
            }
            ptxp_link::agent::run_full(Some(crate::context::opts()), ptxp_metrics::api::api_recorder()).await?;
            Ok(0)
        }
        _ => unreachable!("local commands run without the runtime"),
    }
}

// ── bare ptxp ────────────────────────────────────────────────────────────────

/// `ptxp`: signed in if needed, then your boxes (and "attach now?"), or
/// onboarding when you have none.
async fn bare(g: &Global, no_agent: bool, agent: Option<&str>) -> anyhow::Result<i32> {
    let interactive = ptxp_ui::prompt::possible() && g.output == Output::Table && !g.no_input;
    if interactive {
        upgrade_here();
    }
    if !interactive {
        if let Ok(c) = ctx(g) {
            auth::require_ptxp(&c).await?;
        }
        return status(g, false, false, false).await;
    }
    let c = match ctx(g) {
        Ok(c) => c,
        Err(e) if e.downcast_ref::<CliError>().is_some_and(|c| c.message.starts_with("not signed in")) => {
            sign_in(g).await?;
            ctx(g)?
        }
        Err(e) => return Err(e),
    };
    // The first run, and every bare `ptxp`: PTXP before anything is read or made.
    auth::require_ptxp(&c).await?;
    let tk = Ui::new(false, false, None).task("Your computer");
    let list = boxes::list(&c).await;
    tk.clear();
    let list = list?;
    if !list.is_empty() {
        let primary = ptxp_api::primary::resolve(&list).cloned();
        let pc = computer(&list, primary.as_ref(), &ptxp_api::billing::FALLBACK);
        out(&format!("{}  {}\n", paint(Tone::Strong, "your computer"), computer_line(&pc)))?;
        ptxp_ui::note(&status_footer(&list));
        if crate::autopilot::on_box() {
            // Already on a machine: nothing to open, the commands are the next step.
            ptxp_ui::note("ptxp new · fork · scale · exec -- cmd");
            return Ok(0);
        }
        let b = primary.unwrap_or_else(|| list[0].clone());
        // In a hook folder (the switch on) a window here opens on the box
        // anyway: no question. It opens in this folder's box path.
        let hooked = ptxp_term::hook::state() == ptxp_term::hook::HookState::On && std::env::current_dir().is_ok_and(|d| ptxp_term::hook::scope::matching(&ptxp_term::hook::scope().paths, &ptxp_api::paths::home(), &d).is_some());
        if hooked || ptxp_ui::prompt::confirm("Open a terminal on your computer now?", true)? {
            if std::env::var("PT_LINK").as_deref() != Ok("0") {
                let _ = ptxp_link::daemon::ensure_with(&b.name, g.profile.as_deref());
            }
            return attach_box(&c, b, ptxp_term::AttachOpts { dir: start_dir(None), ..Default::default() }).await;
        }
        return Ok(0);
    }
    onboard_interactive(g, &c, OnboardOpts { hook: true, start: std::env::current_dir().ok(), ..Default::default() }, no_agent, agent).await
}

/// This computer brought to this build, each in one line when it changed:
/// the shell hook's block (an older build's at the end of ~/.zshrc, without
/// --cwd) and the skill's local copies (stale or in places agents list twice).
fn upgrade_here() {
    if let Ok(Some(m)) = ptxp_term::hook::migrate() {
        ptxp_ui::note(ptxp_term::hook::migrated_line(m));
    }
    if let Ok(files) = ptxp_term::hook::refresh() {
        if !files.is_empty() {
            ptxp_ui::note(&format!("shell hook updated to this build, at the top of {}", files.iter().map(|f| f.display().to_string()).collect::<Vec<_>>().join(", ")));
        }
    }
    if let Ok(Some(r)) = crate::skill::refresh(&ptxp_api::paths::home()) {
        ptxp_ui::note(&format!("ptxp skill brought current for your agents here{}", if r.removed.is_empty() { String::new() } else { format!(" ({} old copies removed)", r.removed.len()) }));
    }
}

/// `on in ~/work/app`, `on in ~/a and 2 more`, `on, no folders`, `off`, `not installed`.
fn hook_word() -> String {
    let p = ptxp_term::hook::scope().paths;
    match ptxp_term::hook::state() {
        ptxp_term::hook::HookState::On if p.is_empty() => "on, no folders".into(),
        ptxp_term::hook::HookState::On => format!("on in {}", hook_folders(&p)),
        ptxp_term::hook::HookState::Off => "off".into(),
        ptxp_term::hook::HookState::Absent => "not installed".into(),
    }
}

/// The browser login, inline in the first run.
async fn sign_in(g: &Global) -> anyhow::Result<auth::LoginResult> {
    let s = config::resolve(&overrides(g)?);
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task("Signing in");
    let o = auth::LoginOpts { no_input: g.no_input, remember_urls: g.api_url.is_some() || g.lane.is_some(), recorder: ptxp_metrics::api::api_recorder(), ..Default::default() };
    let paste = |q: &str| ptxp_ui::prompt::secret(q).map_err(|e| std::io::Error::other(e.to_string()));
    let r = auth::login(&s, &o, &tk, &paste).await;
    match &r {
        Ok(l) => tk.ok(Some(&format!("{} · {}", l.user, l.org))),
        Err(e) => tk.fail(&short(e)),
    }
    ui.finish();
    r
}

async fn onboard_interactive(g: &Global, c: &Ctx, mut opts: OnboardOpts, no_agent: bool, agent: Option<&str>) -> anyhow::Result<i32> {
    let ui = Ui::new(false, true, None);
    let tw = ui.task("Signing in");
    let ts = ui.task("Scanning this Mac");
    let (who, (plan, region, cap)) = tokio::join!(auth::whoami(c), plan_online(c, &opts));
    let mut plan = plan?;
    onboard::place(&mut plan, &opts, region, cap);
    let org = match &who {
        Ok(w) => {
            tw.set_label("Signed in");
            tw.ok(Some(&format!("{} · {}", w.user, w.org)));
            Some(w.org.clone())
        }
        Err(e) => {
            tw.warn(&short(e));
            None
        }
    };
    ts.set_label(if cfg!(target_os = "macos") { "Scanned this Mac" } else { "Scanned this computer" });
    ts.ok(Some(&format!(
        "{}, {}",
        onboard::plural(plan.kinds.iter().filter(|k| k.files > 0 || !k.found.present.is_empty()).count() as u64, "kind"),
        onboard::plural(plan.repos.len() as u64, "repository")
    )));
    ui.finish();
    let consent = ptxp_metrics::share::Consent::load(&ptxp_metrics::state_dir());
    let mut share = Some(consent.share.unwrap_or_else(|| org.as_deref().is_some_and(ptxp_metrics::share::default_on)));
    let a = if no_agent { None } else { onboard::pick_agent(agent)? };
    match onboard::ask_plan(&mut plan, a.as_ref(), &mut share)? {
        onboard::Answer::Cancel => {
            ptxp_ui::error("cancelled: nothing was moved", None);
            return Ok(130);
        }
        onboard::Answer::Agent => {
            let a = a.expect("agent answer needs an agent");
            skill::install_locally(&ptxp_api::paths::home())?;
            let mut cs = consent;
            cs.share = share;
            let _ = cs.save(&ptxp_metrics::state_dir());
            return Ok(onboard::launch_agent_with(&a, Some(&plan)));
        }
        _ => {}
    }
    opts.hook = plan.hook;
    opts.share_metrics = share;
    if !ptxp_api::paths::link_policy().exists() {
        opts.link = Some(plan.link.clone());
    }
    let ui = Ui::new(false, false, None);
    let res = onboard::run(c, &plan, &opts, &ui).await;
    let res = match res {
        Ok(r) => r,
        Err(e) => {
            ui.finish();
            return Err(e);
        }
    };
    link_after_onboard(g, &res.box_name);
    let verified = converge(c, &res.box_name, &ui).await;
    onboard::print_result(&res, &ui);
    ui.finish();
    Ok(onboard_exit(&res, verified.as_ref()))
}

/// Exit code after onboarding moved what it could and verified: 1 when a
/// repo did not move, [`NOT_VERIFIED`] when the box is not converged
/// (what is left is in `user_actions`), else 0.
fn onboard_exit(res: &onboard::OnboardResult, verified: Option<&crate::verify::Report>) -> i32 {
    if !res.repos.iter().all(|r| r.ok) {
        1
    } else if verified.is_some_and(|r| !r.ok) {
        NOT_VERIFIED
    } else {
        0
    }
}

/// Moved, but `verify --fix` left items for the user.
pub const NOT_VERIFIED: i32 = 4;

/// Onboarding converges (R29): `verify --fix` until it is green or what is
/// left needs the user, each named once. `PTXP_NO_VERIFY=1` or
/// `--no-verify` hands over without it.
async fn converge(c: &Ctx, box_name: &str, ui: &Ui) -> Option<crate::verify::Report> {
    if std::env::var_os("PTXP_NO_VERIFY").is_some() {
        return None;
    }
    let b = boxes::must(c, Some(box_name)).await.ok()?;
    // The link was just started: the box sees it within seconds, so the
    // link and ports checks wait for it rather than report it missing.
    if std::env::var("PT_LINK").as_deref() != Ok("0") {
        let tk = ui.task("Linking your computer");
        if crate::verify::ensure_linked(c, &b, Duration::from_secs(20)).await {
            tk.ok(Some(&format!("{box_name} reaches this computer; its ports on your localhost")));
        } else {
            tk.warn("not connected yet (verify checks it again)");
        }
    }
    match crate::verify::run(c, &b, true, crate::verify::MAX_ROUNDS, ui).await {
        Ok(r) => {
            if r.ok {
                ui.note(&format!("everything verified on {box_name}: agents, logins, every moved repo's dev flow"));
            } else {
                for a in r.user_actions() {
                    ui.warn(&a);
                }
            }
            Some(r)
        }
        Err(e) => {
            ui.warn(&format!("verify did not finish: {}   (ptxp verify --fix {box_name})", short(&e)));
            None
        }
    }
}

/// The plan (no network), with what only the API knows asked at the same
/// time: the nearest region (unless one is set) and the org's box cap.
async fn plan_online(c: &Ctx, opts: &OnboardOpts) -> (anyhow::Result<onboard::Plan>, Option<String>, Option<spec::Size>) {
    let o2 = opts.clone();
    let set = opts.region.clone().or_else(|| c.region().map(String::from));
    let scan = async { tokio::task::spawn_blocking(move || onboard::plan(&o2, None)).await.map_err(anyhow::Error::from) };
    let (p, home, cap) = tokio::join!(scan, boxes::nearest_region(c), boxes::box_cap(c));
    // Boxes run where their home lives (volumes are regional).
    if let (Some(want), Some(h)) = (&set, &home) {
        if want != h {
            let e = CliError::new(format!("your home volume lives in {h}: boxes that mount it run there, not in {want}")).hint(format!("leave out --region, or use another home (PT_HOME_VOLUME) in {want}")).code(2);
            return (Err(e.into()), None, cap);
        }
    }
    (p, set.or(home), cap)
}

async fn onboard_cmd(g: &Global, a: OnboardArgs) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let mut policy = None;
    if a.link_files.is_some() || a.link_write || a.link_exec {
        let mut p = if ptxp_api::paths::link_policy().exists() { ptxp_link::policy::read() } else { onboard::default_link() };
        if let Some(f) = &a.link_files {
            p.files = if f.iter().any(|x| x == "none") { vec![] } else { f.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect() };
            p.choose("files");
        }
        // Allow-only flags over the defaults (write and exec are on already).
        if a.link_write {
            p.write = true;
            p.write_files.clear(); // asked for: anywhere under `files`
            p.choose("write");
        }
        if a.link_exec {
            p.exec = true;
            p.choose("exec");
        }
        policy = Some(p);
    } else if !ptxp_api::paths::link_policy().exists() {
        policy = Some(onboard::default_link());
    }
    let opts = OnboardOpts {
        only: kinds(&a.only)?,
        skip: kinds(&a.skip)?,
        repos: a.plan.repos.clone(),
        all_repos: a.plan.all_repos,
        no_repos: a.plan.no_repos,
        worktrees: !a.plan.no_worktrees,
        history: history(&a.plan.history)?,
        box_name: g.box_name.clone(),
        hook: !a.no_hook,
        cpu: a.size.cpu,
        ram_mb: a.size.ram,
        disk_gb: a.size.disk,
        link: policy,
        share_metrics: None,
        skip_prod: a.plan.skip_prod,
        secrets: secret_level(a.plan.secrets.as_deref(), a.plan.skip_prod)?,
        start: std::env::current_dir().ok(),
        region: a.plan.region.clone(),
    };
    if !a.yes {
        if !ptxp_ui::prompt::possible() || g.no_input {
            return Err(CliError::new("onboarding asks one question here").hint("ptxp onboard --yes   (the defaults, or exactly what the flags say)").code(2).into());
        }
        return onboard_interactive(g, &c, opts, a.no_agent, a.agent.as_deref()).await;
    }
    let (plan, region, cap) = plan_online(&c, &opts).await;
    let mut plan = plan?;
    onboard::place(&mut plan, &opts, region, cap);
    let ui = Ui::new(silent(g), true, None);
    if !opts.repos.is_empty() && plan.repos.is_empty() {
        ui.warn(&format!("no git repositories under {}", opts.repos.join(", ")));
    }
    let res = onboard::run(&c, &plan, &opts, &ui).await;
    let res = match res {
        Ok(r) => r,
        Err(e) => {
            ui.finish();
            return Err(e);
        }
    };
    link_after_onboard(g, &res.box_name);
    let verified = if a.no_verify { None } else { converge(&c, &res.box_name, &ui).await };
    if g.output == Output::Json {
        ui.finish();
        let mut v = serde_json::to_value(&res)?;
        if let Some(r) = &verified {
            v["verify"] = serde_json::to_value(r)?;
            v["user_actions"] = serde_json::to_value(r.user_actions())?;
        }
        json(&v)?;
    } else {
        onboard::print_result(&res, &ui);
        ui.finish();
    }
    Ok(onboard_exit(&res, verified.as_ref()))
}

// ── boxes ────────────────────────────────────────────────────────────────────

async fn status(g: &Global, wide: bool, all: bool, machines: bool) -> anyhow::Result<i32> {
    if machines || wide || all {
        return status_machines(g, wide, all).await;
    }
    let c = ctx(g)?;
    let tk = Ui::new(silent(g) || g.output == Output::Json, false, None).task("your computer");
    let day = ptxp_metrics::time::now_ms().saturating_sub(86_400_000);
    let (list, usage) = tokio::join!(boxes::list(&c), tokio::time::timeout(Duration::from_millis(1500), ptxp_api::billing::usage(&c, Some(day))));
    tk.clear();
    let list = list?;
    let rates = usage.ok().and_then(|u| u.ok()).map(|u| ptxp_api::billing::rates_in(&u)).unwrap_or(ptxp_api::billing::FALLBACK);
    let primary = ptxp_api::primary::resolve(&list);
    let mut pc = computer(&list, primary, &rates);
    pc.today_usd = cost_today(&c, &list).await;
    for b in &list {
        cache::refresh(b);
    }
    if let Some(p) = primary {
        cache::remember(p);
    }
    if g.output == Output::Json {
        let hook = match ptxp_term::hook::state() {
            ptxp_term::hook::HookState::On => "on",
            ptxp_term::hook::HookState::Off => "off",
            ptxp_term::hook::HookState::Absent => "absent",
        };
        let work = tokio::time::timeout(Duration::from_secs(3), boxes::work_for_create(&c)).await.ok();
        let rows: Vec<Value> = list.iter().map(|b| with_role(b, &list, primary)).collect();
        json(&json!({ "computer": pc, "home": spec::home_volume(), "hook": hook, "hook_paths": ptxp_term::hook::scope().paths, "boxes": rows, "work": work }))?;
        return Ok(0);
    }
    if pc.state == "none" {
        ptxp_ui::note("your computer on Platinum is not set up yet: run ptxp to move your development onto it");
        return Ok(0);
    }
    out(&format!("{}  {}\n", paint(Tone::Strong, "your computer"), computer_line(&pc)))?;
    for w in computer_warnings(&list, primary) {
        ptxp_ui::warn(&w);
    }
    // Not answering, restarting, healed: what it is and the next step.
    for b in list.iter().filter(|b| !b.is_retired()) {
        if let Some(l) = crate::restart::health_line(b, ptxp_metrics::time::now_ms()) {
            let l = if primary.is_some_and(|p| p.id == b.id) || l.starts_with(&ptxp_api::primary::label(&b.name)) { l } else { format!("{}: {l}", b.name) };
            ptxp_ui::warn(&l);
        }
    }
    if let Some(w) = primary.and_then(|p| box_build_lag(&p.name, crate::setup::recorded_box_build(&p.name).as_ref(), &ptxp_api::build::Build::this())) {
        ptxp_ui::warn(&w);
    }
    if !g.quiet {
        let mut lines = Vec::new();
        if let Some(d) = primary.and_then(|p| p.root_disk.as_ref()?.size_line()) {
            lines.push(format!("disk   {}", machine_disk_text(&d)));
        }
        if let Some(p) = primary.and_then(|p| crate::ports_cmd::ports_line(&p.name)) {
            lines.push(format!("ports  {p}"));
        }
        lines.push(status_footer(&list).replacen("home  ", "home   ", 1));
        // A machine with a work volume: /work is that volume, with only what
        // the API says about it (never the machine disk's size or growth).
        match primary.and_then(|p| p.work_disk.as_ref()) {
            Some(w) => lines.push(format!("work   {}", work_volume_text(w))),
            None => {
                if let Some(w) = crate::work::status_line(&c).await {
                    lines.push(w.replacen("work  ", "work   ", 1));
                }
            }
        }
        let others = list.iter().filter(|b| !b.is_retired() && primary.is_none_or(|p| p.id != b.id)).count();
        if others > 0 {
            lines.push(format!("{others} more machine{} underneath: ptxp status -v", if others == 1 { "" } else { "s" }));
        }
        for l in lines {
            ptxp_ui::note(&l);
        }
    }
    Ok(0)
}

/// The machine disk's row (OS, tools, caches): said to be the machine's,
/// so its size and growth are never read as /work's.
pub(crate) fn machine_disk_text(size_line: &str) -> String {
    format!("machine (OS and tools) {size_line}")
}

/// The `work` row of a machine with a work volume: the volume at /work and
/// what is known about its size; nothing about growth until the API
/// reports it for /work itself.
pub(crate) fn work_volume_text(w: &ptxp_api::root_disk::RootDisk) -> String {
    let usage = w.usage_line().map(|u| format!(" · {u}")).unwrap_or_default();
    format!("{} at {}, this machine's own volume{usage}", w.volume_id, spec::WORK)
}

/// The box runs an older ptxp than this computer: a warning (the link
/// brings it current; without the link nothing does).
pub(crate) fn box_build_lag(name: &str, theirs: Option<&ptxp_api::build::Build>, ours: &ptxp_api::build::Build) -> Option<String> {
    let t = theirs?;
    ours.newer_than(t).then(|| {
        let how = if ptxp_link::daemon::running(name) { "the link is bringing it current" } else { "ptxp link brings it current" };
        format!("{} runs ptxp {}, older than this computer's {}: {how}", ptxp_api::primary::label(name), t.label(), ours.label())
    })
}

/// A machine as JSON, with its role ([`ptxp_api::primary::Role`]).
fn with_role(b: &DevBox, all: &[DevBox], primary: Option<&DevBox>) -> Value {
    let mut v = status_box(b);
    v["role"] = json!(ptxp_api::primary::role_of(b, all, primary).as_str());
    v
}

/// `ptxp status -v`: one row per machine, with its role.
async fn status_machines(g: &Global, wide: bool, all: bool) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    // The cached list at once; the live one replaces it (DESIGN.md "Performance").
    let cached = if all { cache::all() } else { boxes::offered(cache::all()) };
    let live_tty = g.output == Output::Table && ptxp_term::raw::is_tty(1) && !cached.is_empty();
    let mut drawn = 0;
    if live_tty {
        let mut cb = cached.clone();
        boxes::sort(&mut cb);
        let t = box_table(&cb);
        drawn = t.lines().count();
        out(&t)?;
    }
    let tk = Ui::new(silent(g) || g.output == Output::Json, false, None).task("refreshing");
    let list = if all { boxes::list_all(&c).await } else { boxes::list(&c).await };
    tk.clear();
    let list = list?;
    if g.output == Output::Json {
        let hook = match ptxp_term::hook::state() {
            ptxp_term::hook::HookState::On => "on",
            ptxp_term::hook::HookState::Off => "off",
            ptxp_term::hook::HookState::Absent => "absent",
        };
        let work = tokio::time::timeout(Duration::from_secs(3), boxes::work_for_create(&c)).await.ok();
        let primary = ptxp_api::primary::resolve(&list);
        json(&json!({ "home": spec::home_volume(), "hook": hook, "hook_paths": ptxp_term::hook::scope().paths, "primary": primary.map(|p| p.name.clone()), "boxes": list.iter().map(|b| with_role(b, &list, primary)).collect::<Vec<_>>(), "work": work }))?;
        return Ok(0);
    }
    if drawn > 0 {
        out(&format!("\x1b[{drawn}F\x1b[J"))?;
    }
    if list.is_empty() {
        ptxp_ui::note("no machines yet: run ptxp to move your development onto Platinum");
        return Ok(0);
    }
    let _ = ptxp_api::primary::resolve(&list);
    let extra: std::collections::HashMap<String, BoxExtra> = list.iter().map(|b| (b.name.clone(), BoxExtra { ports: forwarded(&b.name) })).collect();
    out(&box_table_with(&list, &extra, wide))?;
    print_disk_warnings(&list);
    // What attach shows comes from the cache: keep its disk state current.
    for b in &list {
        cache::refresh(b);
    }
    if !g.quiet {
        for l in crate::ports_cmd::status_lines(&list.iter().map(|b| b.name.clone()).collect::<Vec<_>>()) {
            ptxp_ui::note(&l);
        }
        for l in disk_lines(&list) {
            ptxp_ui::note(&l);
        }
        ptxp_ui::note(&status_footer(&list));
        if let Some(w) = crate::work::status_line(&c).await {
            ptxp_ui::note(&w);
        }
    }
    Ok(0)
}

fn size_of(s: &Size, base: spec::Size) -> spec::Size {
    spec::Size { cpu: s.cpu.unwrap_or(base.cpu), ram_mb: s.ram.unwrap_or(base.ram_mb), disk_gb: s.disk.unwrap_or(base.disk_gb) }
}

async fn up(g: &Global, a: UpArgs) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let named = a.name.clone().or_else(spec::target);
    // No name: your computer's primary (the first machine is named for you).
    let existing = match &named {
        Some(n) => boxes::find(&c, Some(n)).await?.filter(|b| &b.name == n),
        None => boxes::find(&c, None).await?,
    };
    let any_live = existing.is_some() || !boxes::list(&c).await.unwrap_or_default().is_empty();
    let name = named.clone().or_else(|| existing.as_ref().map(|b| b.name.clone())).unwrap_or_else(|| "main".into());
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task(if named.is_some() { format!("Machine {name}") } else { "Your computer".to_string() });
    let t0 = Instant::now();
    let mut woke = false;
    let r = async {
        let b = match existing {
            Some(b) if b.is_running() && (crate::restart::known_silent(&b) || !crate::restart::answers(&c, &b).await) => {
                // Up means usable: a box that runs but does not answer is restarted
                // (its disk saved from the host first), never waited on.
                tk.set("running but not answering: restarting it (its disk is saved first)");
                woke = true;
                match boxes::restart(&c, &b, false).await? {
                    Some(_) => {
                        let t = Instant::now();
                        let mut misses = 0;
                        loop {
                            tokio::time::sleep(Duration::from_secs(1)).await;
                            let Some(nb) = boxes::poll_get(&c, &b.id, &mut misses).await? else {
                                continue;
                            };
                            let rec = nb.health.as_ref().and_then(|h| h.restart.clone());
                            match rec.as_ref().map(|r| r.phase.as_str()) {
                                Some("done") => break nb,
                                Some("failed") => return Err(CliError::new(format!("the restart did not finish: {}", rec.and_then(|r| r.error).unwrap_or_default())).hint(ptxp_api::primary::cmd("restart", &b.name)).into()),
                                _ if t.elapsed() > Duration::from_secs(900) => return Err(CliError::new("still restarting").hint("ptxp status").into()),
                                _ => {}
                            }
                        }
                    }
                    None => {
                        boxes::stop(&c, &b).await?;
                        boxes::wake(&c, boxes::get(&c, &b.id).await?).await?
                    }
                }
            }
            Some(b) => {
                tk.set(if b.is_running() { "running" } else { "waking" });
                woke = !b.is_running();
                boxes::wake(&c, b).await?
            }
            None => {
                tk.set("checking the box image and the home");
                let spec_ = image::template_spec();
                let (t, h) = tokio::join!(boxes::ensure_template(&c, &spec_, false, &tk), boxes::ensure_home(&c));
                t?;
                h?;
                tk.set("booting");
                let size = size_of(&a.size, crate::usage_size::resolve(&c, false).await);
                // A machine asked for by name beside a live one is an extra
                // (never the primary); else it is the primary line.
                let kind = if named.is_some() && any_live { boxes::Kind::Extra } else { boxes::Kind::Line };
                let from_ref = if a.fresh || kind == boxes::Kind::Extra { None } else { machine::create_from_reference(&c, &name, size).await? };
                match from_ref {
                    Some(b) => b,
                    None => {
                        let smaller = |s: spec::Size| tk.set(&format!("no room for {} right now: {}", spec::size_text(size.cpu, size.ram_mb), spec::size_text(s.cpu, s.ram_mb)));
                        boxes::create_fitting(&c, &name, size, &kind, smaller).await?
                    }
                }
            }
        };
        setup::setup_box(&c, &b, &tk).await?;
        // A started box has a new boot: its link agent and secret are gone.
        if woke {
            relink(g, &b.name);
        }
        anyhow::Ok(b)
    }
    .await;
    let b = match r {
        Ok(b) => b,
        Err(e) => {
            tk.fail(&short(&e));
            ui.finish();
            return Err(e);
        }
    };
    let attach = if named.is_some() { format!("ptxp attach --box {}", b.name) } else { "ptxp attach".to_string() };
    tk.ok(Some(&format!("running · {} · {attach}", b.size_label())));
    ui.finish();
    if g.output == Output::Json {
        let mut v = pub_box(&b);
        v["ms"] = json!(t0.elapsed().as_millis() as u64);
        json(&v)?;
    }
    Ok(0)
}

async fn attach(g: &Global, a: AttachArgs) -> anyhow::Result<i32> {
    // On a machine this shell is the user's computer on Platinum already:
    // never a window (or a link) from one machine into another.
    if spec::on_machine() {
        if a.from_hook {
            return Ok(1);
        }
        return Err(CliError::new(spec::on_machine_text()).hint("ptxp status   (what runs where); on your own computer: ptxp attach").code(2).into());
    }
    if a.from_hook && !hook_fires_here(a.cwd.as_deref()) {
        return Ok(1);
    }
    if a.from_hook {
        // The hook path never prints a stack or waits on a broken setup:
        // exit 1 and the local shell takes over.
        let r = async {
            let c = ctx(g)?;
            // The fast path: the remembered primary, no listing (a stale entry
            // costs one failed connect). The record is refreshed behind the
            // window, so a primary that moved (a rescue) is the next one's.
            let b = match cache::cached(a.name.as_deref()) {
                Some(b) => {
                    if a.name.is_none() {
                        refresh_primary_later(&c);
                    }
                    b
                }
                // Bounded: an API that hangs never holds a new window.
                None => tokio::time::timeout(HOOK_LOOKUP, boxes::find(&c, a.name.as_deref()))
                    .await
                    .map_err(|_| CliError::new("cannot reach Platinum").hint("ptxp status"))??
                    .ok_or_else(|| anyhow::anyhow!("your computer is not set up yet"))?,
            };
            let b = warn_disk_on_attach(&c, b).await;
            if std::env::var("PT_LINK").as_deref() != Ok("0") {
                // Beside the window, never in front of it: replacing a daemon
                // on another build waits for it to stop (seconds).
                let (name, profile) = (b.name.clone(), g.profile.clone());
                std::thread::spawn(move || {
                    ptxp_link::daemon::ensure_with(&name, profile.as_deref())
                });
            }
            let opts = ptxp_term::AttachOpts { tab: a.tab.clone(), keep: a.keep, quiet: true, from_hook: true, dir: start_dir(a.cwd.as_deref()) };
            // A new window (not a reattach) may open elsewhere when the box is busy.
            if a.tab.is_none() {
                return new_window(g, &c, b, opts).await;
            }
            attach_box(&c, b, opts).await
        }
        .await;
        return Ok(match r {
            Ok(code) => code,
            Err(e) => {
                eprintln!("{}", paint(Tone::Dim, hook_line(&e)));
                1
            }
        });
    }
    if !ptxp_term::raw::is_tty(0) {
        return Err(CliError::new("attach needs a terminal").hint("ptxp exec -- <command>   (for scripts)").code(2).into());
    }
    upgrade_here();
    let c = ctx(g)?;
    // The remembered box, like the hook: no listing before the WebSocket
    // (a stale entry is looked up and woken after one failed connect).
    let b = match cache::cached(a.name.as_deref()) {
        Some(b) => {
            if a.name.is_none() {
                refresh_primary_later(&c);
            }
            b
        }
        None => boxes::must(&c, a.name.as_deref()).await?,
    };
    let b = warn_disk_on_attach(&c, b).await;
    if std::env::var("PT_LINK").as_deref() != Ok("0") {
        let _ = ptxp_link::daemon::ensure_with(&b.name, g.profile.as_deref());
    }
    attach_box(&c, b, ptxp_term::AttachOpts { tab: a.tab, keep: a.keep, quiet: g.quiet, from_hook: false, dir: start_dir(a.cwd.as_deref()) }).await
}

/// The PTXP gate a hooked window checks (once a day: a yes is remembered).
const HOOK_GATE: Duration = Duration::from_secs(3);
/// The same gate for every other command.
const GATE_LIMIT: Duration = Duration::from_secs(15);

/// The box lookup a hooked window makes when nothing is cached.
const HOOK_LOOKUP: Duration = Duration::from_secs(5);

/// The one line a hooked window leaves before the local shell: what is
/// wrong and the command that fixes it (the hook then says "staying local").
pub(crate) fn hook_line(e: &anyhow::Error) -> String {
    let hint = match e.downcast_ref::<CliError>() {
        Some(c) => c.hint.clone(),
        None => crate::diagnose(e).and_then(|d| d.1),
    };
    match hint {
        Some(h) => format!("ptxp: {} · {h}", short(e)),
        None => format!("ptxp: {}", short(e)),
    }
}

/// How old the primary record may be before a window lists the machines
/// again (in the background) to refresh it.
const PRIMARY_FRESH: Duration = Duration::from_secs(60);

/// Lists the machines behind an attaching window and records the primary,
/// when the record is older than [`PRIMARY_FRESH`] (or missing).
fn refresh_primary_later(c: &Ctx) {
    let rec = ptxp_api::paths::config_dir().join(ptxp_api::paths::PRIMARY_FILE);
    let fresh = std::fs::metadata(&rec).and_then(|m| m.modified()).ok().and_then(|m| m.elapsed().ok()).is_some_and(|age| age < PRIMARY_FRESH);
    if fresh || ptxp_api::spec::target().is_some() || crate::autopilot::on_box() {
        return;
    }
    let c = c.clone();
    tokio::spawn(async move {
        if let Ok(list) = boxes::list(&c).await {
            if let Some(p) = ptxp_api::primary::resolve(&list) {
                cache::remember(p);
            }
        }
        // Touch it, so the next window does not list again within the minute.
        if let Some(name) = ptxp_api::primary::recorded() {
            let _ = ptxp_api::config::write_atomic(&rec, format!("{name}\n").as_bytes(), 0o644);
        }
    });
}

/// Before attaching: the box's disk warning, when the last listing saw one
/// (the cache). Only then is the box read again (at most 1.5 s), so a healthy
/// box attaches without a round trip and a cleared warning is not repeated.
async fn warn_disk_on_attach(c: &Ctx, b: DevBox) -> DevBox {
    if b.disk_warning().is_none() {
        return b;
    }
    let b = match tokio::time::timeout(Duration::from_millis(1500), boxes::get(c, &b.id)).await {
        Ok(Ok(fresh)) if fresh.id == b.id => {
            cache::remember(&DevBox { name: b.name.clone(), ..fresh.clone() });
            DevBox { name: b.name, state: b.state, ..fresh }
        }
        _ => b,
    };
    print_disk_warnings(std::slice::from_ref(&b));
    b
}

/// A hook's new window: the load probe and the policy's question run while
/// it connects ([`newwin::gate`]); "new" creates the next free box and
/// attaches there, a number attaches to that box. Each decision is a
/// `window.choice` event.
async fn new_window(g: &Global, c: &Ctx, b: DevBox, opts: ptxp_term::AttachOpts) -> anyhow::Result<i32> {
    let policy = newwin::policy();
    let Some(newwin::Gated { gate, found, outcome }) = newwin::gate(c, &b, policy) else {
        newwin::record(&b, policy, &newwin::Found { source: "none", ..Default::default() }, None, "here");
        return attach_box(c, b, opts).await;
    };
    let here = b.clone();
    let code = attach_box_gated(c, b, opts.clone(), Some(gate)).await?;
    let found = found.lock().map(|f| f.clone()).unwrap_or_default();
    let out = outcome.lock().ok().and_then(|o| o.clone());
    let target = out.as_ref().and_then(|o| o.choice).and_then(|i| found.targets.get(i).cloned());
    let choice = match (&target, code) {
        (_, 130) if out.as_ref().is_some_and(|o| o.asked && o.choice.is_none()) => "cancel",
        (Some(newwin::Target::New), _) => "new",
        (Some(newwin::Target::Box(_)), _) => "box",
        _ => "here",
    };
    newwin::record(&here, policy, &found, out.as_ref(), choice);
    if code != ptxp_term::EXIT_ELSEWHERE {
        ptxp_metrics::flush(Duration::from_millis(300));
        return Ok(code);
    }
    let to = match target {
        Some(newwin::Target::New) => {
            let ui = Ui::new(false, false, None);
            let made = newwin::create(c, &ui, Some(&here.name), None, newwin::NewOpts::default()).await;
            ui.finish();
            match made {
                Ok(m) => m.b,
                // The window still opens: on the box it was opened for.
                Err(e) => {
                    ptxp_ui::warn(&format!("no new box ({}): this window opens on {}", short(&e), here.name));
                    here
                }
            }
        }
        Some(newwin::Target::Box(name)) => boxes::must(c, Some(&name)).await?,
        _ => here,
    };
    if std::env::var("PT_LINK").as_deref() != Ok("0") {
        let _ = ptxp_link::daemon::ensure_with(&to.name, g.profile.as_deref());
    }
    attach_box(c, to, opts).await
}

/// The box path of `cwd` (else this process's directory): a new window opens
/// where the last one was, as local terminals do (`~/Projects/x` is
/// `/work/Projects/x`; the holder falls back to its nearest existing parent).
/// Used by the hook, `ptxp attach` and bare `ptxp`.
fn start_dir(cwd: Option<&str>) -> Option<String> {
    let here = cwd.map(std::path::PathBuf::from).or_else(|| std::env::current_dir().ok())?;
    let home = ptxp_api::paths::home();
    ptxp_term::box_dir(&here, &home).or_else(|| {
        // A home reached through a symlink (or a cwd given by its real path).
        let real_home = std::fs::canonicalize(&home).ok()?;
        let real_here = std::fs::canonicalize(&here).ok()?;
        ptxp_term::box_dir(&real_here, &real_home)
    })
}

/// A box that restarted (or became a new sandbox) took its link agent and
/// secret with it: a running daemon is replaced, so the link prepares at
/// once instead of waiting for its heartbeat to run out.
pub(crate) fn relink(g: &Global, box_name: &str) {
    if ptxp_link::daemon::running(box_name) {
        let _ = ptxp_link::daemon::stop(box_name);
        let _ = ptxp_link::daemon::ensure_with(box_name, g.profile.as_deref());
    }
}

/// Onboarding ends with the link up: the box's ports on localhost and its
/// terminals on a second route from the first window on (`PT_LINK=0`: none).
fn link_after_onboard(g: &Global, box_name: &str) {
    if std::env::var("PT_LINK").as_deref() != Ok("0") {
        let _ = ptxp_link::daemon::ensure_with(box_name, g.profile.as_deref());
    }
}

/// Attach, and its timings as events (`attach.connect`, `attach.first_byte`, `attach.prompt`).
pub async fn attach_box(c: &Ctx, b: DevBox, o: ptxp_term::AttachOpts) -> anyhow::Result<i32> {
    attach_box_gated(c, b, o, None).await
}

async fn attach_box_gated(c: &Ctx, b: DevBox, o: ptxp_term::AttachOpts, gate: Option<ptxp_term::Gate>) -> anyhow::Result<i32> {
    let (name, id, region) = (b.name.clone(), b.id.clone(), b.region.clone());
    let r = ptxp_term::attach_gated(c, b, o, gate).await;
    if let Some(t) = ptxp_term::last_timings() {
        for (op, ms) in [("attach.connect", t.connect_ms), ("attach.first_byte", t.first_byte_ms), ("attach.prompt", t.drawn_ms.or(t.ready_ms))] {
            if let Some(ms) = ms {
                ptxp_metrics::record(
                    ptxp_metrics::Event::new(op, ms, true)
                        .on_box(&name, &id, region.as_deref())
                        .attr("reconnects", t.reconnects)
                        .attr("lookups", t.lookups)
                        .attr("via", if t.link { "link" } else { "api" }),
                );
            }
        }
        // `attach.echo`: the session's keystrokes, per path (ms = p50).
        for (via, us) in [("link", &t.echo_link_us), ("api", &t.echo_api_us)] {
            if us.is_empty() {
                continue;
            }
            let mut s: Vec<u64> = us.iter().map(|u| u.div_ceil(1000)).collect();
            s.sort_unstable();
            let p = |q: f64| ptxp_metrics::query::percentile(&s, q);
            ptxp_metrics::record(
                ptxp_metrics::Event::new("attach.echo", p(50.0), true)
                    .on_box(&name, &id, region.as_deref())
                    .attr("p90", p(90.0))
                    .attr("p99", p(99.0))
                    .attr("n", s.len())
                    .attr("via", via),
            );
        }
    }
    ptxp_metrics::flush(Duration::from_millis(300));
    r
}

async fn tabs(g: &Global, name: Option<String>) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let b = boxes::must(&c, name.as_deref()).await?;
    let t = if b.is_running() {
        match ptxp_term::list_tabs(&c, &b).await {
            Ok(t) => t,
            Err(_) if !crate::restart::answers(&c, &b).await => return Err(crate::restart::not_answering(&b)),
            Err(e) => return Err(e),
        }
    } else {
        Vec::new()
    };
    if g.output == Output::Json {
        json(&t)?;
        return Ok(0);
    }
    if t.is_empty() {
        ptxp_ui::note(&format!("no terminal sessions on {}{}", b.name, if b.is_running() { "" } else { " (it is asleep)" }));
        return Ok(0);
    }
    let mut tb = Table::new(["tab", "state", "reattach"]);
    for s in &t {
        let state = if s.saved { "saved (no window for a week)" } else { "live" };
        tb.row([s.tab.clone(), state.to_string(), format!("ptxp attach {} --tab {}", b.name, s.tab.trim_start_matches("tab-"))]);
    }
    out(&nl(tb.render(&out_caps())))?;
    Ok(0)
}

/// `ptxp fork`: a machine of its own for a task (`pt.role=extra`), or with
/// `--replace` the machine that takes over (a rescue: `pt.supersedes`, and
/// the primary moves to it). No source named: this machine, else the primary.
async fn fork(g: &Global, from: Option<String>, to: Option<String>, replace: bool) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    if let Some(t) = &to {
        check_name(t)?;
    }
    let all = boxes::list(&c).await?;
    let names: Vec<String> = all.iter().map(|b| b.name.clone()).collect();
    let src = match from.as_deref() {
        Some(f) => all.iter().find(|b| b.name == f).cloned().ok_or_else(|| CliError::new(format!("no machine named {f}")).hint("ptxp status -v   (lists your machines)"))?,
        None => boxes::must(&c, None).await?,
    };
    let to = match to {
        Some(t) if names.contains(&t) => return Err(CliError::new(format!("a machine named {t} exists")).hint("pick another name, or leave it out").into()),
        Some(t) => t,
        None => ptxp_term::newwin::next_free(&src.name, &names),
    };
    let to = to.as_str();
    let kind = if replace { boxes::Kind::Replaces(src.id.clone()) } else { boxes::Kind::Extra };
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task(if replace { "your computer, onto a new machine".to_string() } else { "a machine of its own".to_string() });
    let t0 = Instant::now();
    let r = async {
        let src = boxes::wake(&c, src).await?;
        tk.set("saving the disk and forking");
        let at = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms());
        let b = machine::fork_box(&c, &src, to, &kind).await?;
        setup::setup_or_remove(&c, &b, &tk).await?;
        if boxes::work_for_create(&c).await.volume().is_none() {
            if let Some(text) = newwin::work_origin_text(newwin::Origin::Fork, &src.name, &at, None, false) {
                let _ = ptxp_api::exec::exec(&c, &b, &newwin::work_origin_script(&b.name, &text), Duration::from_secs(20)).await;
            }
        }
        anyhow::Ok(b)
    }
    .await;
    let b = match r {
        Ok(b) => b,
        Err(e) => {
            tk.fail(&short(&e));
            ui.finish();
            return Err(e);
        }
    };
    if replace {
        // The primary moves now (a pin to the old machine would hold windows there).
        if ptxp_api::primary::pinned().as_deref() == Some(src_name_of(&all, &kind).as_str()) {
            let _ = std::fs::remove_file(ptxp_api::paths::default_box_file());
        }
        ptxp_api::primary::record(&b.name);
        tk.ok(Some("new windows open there; the old machine is kept and never offered again"));
    } else {
        tk.ok(Some(&format!("same home, a copy of /work as of now · ptxp attach --box {to}")));
    }
    ui.finish();
    if g.output == Output::Json {
        let mut v = pub_box(&b);
        v["ms"] = json!(t0.elapsed().as_millis() as u64);
        json(&v)?;
    }
    Ok(0)
}

/// The name of the machine `kind` replaces.
fn src_name_of(all: &[DevBox], kind: &boxes::Kind) -> String {
    match kind {
        boxes::Kind::Replaces(id) => all.iter().find(|b| &b.id == id).map(|b| b.name.clone()).unwrap_or_default(),
        _ => String::new(),
    }
}

/// `ptxp new`: a new machine for this terminal, then this terminal on it.
async fn new_cmd(g: &Global, a: NewArgs) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let ui = Ui::new(silent(g), false, None);
    let r = newwin::create(&c, &ui, a.from.as_deref(), a.name.as_deref(), newwin::NewOpts { saved: a.saved }).await;
    ui.finish();
    let made = r?;
    let attach_now = !a.no_attach && g.output != Output::Json && ptxp_term::raw::is_tty(0) && ptxp_term::raw::is_tty(1);
    if g.output == Output::Json {
        let mut v = pub_box(&made.b);
        v["ms"] = json!(made.ms);
        v["from"] = json!(made.from);
        json(&v)?;
    }
    if !attach_now {
        if g.output != Output::Json {
            ptxp_ui::note(&format!("ptxp attach --box {}", made.b.name));
        }
        return Ok(0);
    }
    if std::env::var("PT_LINK").as_deref() != Ok("0") {
        let _ = ptxp_link::daemon::ensure_with(&made.b.name, g.profile.as_deref());
    }
    attach_box(&c, made.b, ptxp_term::AttachOpts { tab: None, keep: false, quiet: g.quiet, from_hook: false, dir: start_dir(None) }).await
}

/// Box names become sandbox names (`box-<name>`) and file names.
pub(crate) fn check_name(n: &str) -> anyhow::Result<()> {
    let ok = !n.is_empty() && n.len() <= 48 && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') && n.as_bytes()[0].is_ascii_alphanumeric();
    if ok {
        Ok(())
    } else {
        Err(CliError::new(format!("{n:?} is not a box name")).hint("letters, digits, - and _ (up to 48)").code(2).into())
    }
}

/// Spawns in flight at once: below the smallest tier's in-flight cap (10).
const SCALE_CONCURRENCY: usize = 8;

async fn scale(g: &Global, n: u32, from: Option<String>, yes: bool) -> anyhow::Result<i32> {
    use futures_util::StreamExt;
    if !(1..=100).contains(&n) {
        return Err(CliError::new("scale takes 1 to 100 boxes").code(2).into());
    }
    let c = ctx(g)?;
    let ui = Ui::new(silent(g), false, None);
    let t0 = Instant::now();
    let have: Vec<String> = boxes::list(&c).await?.into_iter().map(|b| b.name).collect();
    // The source (newwin::extra_from_saved): with a shared /work your saved
    // machine; else the box named, or the default box, as it is now (its
    // live disk, committed once for every copy). A save is days old while
    // /work is per box: its repositories would be stale.
    let saved = if from.is_none() {
        let (m, work) = tokio::join!(machine::read(&c), boxes::work_for_create(&c));
        let m = m?.filter(|m| m.versions.iter().any(|v| v.current));
        m.filter(|_| newwin::extra_from_saved(false, work.volume().is_some(), true))
    } else {
        None
    };
    // The guard's billing reads start as soon as the size is known: they run
    // while the source disk is saved, and a slow one never holds the create.
    let fresh = |base: &str| (1..=n).filter(|i| !have.contains(&format!("{base}-{i}"))).count();
    let start_guard = |count: usize, size: spec::Size| {
        let c = c.clone();
        let h = tokio::spawn(async move { crate::usage::guard(&c, count, size).await });
        Box::pin(async move { h.await.unwrap_or_else(|_| crate::usage::Guard::from(count, size, None, None, None)) })
    };
    let (vol, at, base, size, what, home, mut guard_read) = match saved {
        Some(m) => {
            let size = match boxes::find(&c, None).await? {
                Some(b) => spec::Size { cpu: b.cpu.max(1), ram_mb: b.ram_mb.max(1024), disk_gb: b.disk_gb.max(1) },
                None => spec::DEFAULT_SIZE,
            };
            let base = spec::default_box();
            let read = start_guard(fresh(&base), size);
            (m.volume, machine::REF.to_string(), base, size, "your saved setup".to_string(), spec::home_volume(), read)
        }
        None => {
            let src = boxes::wake(&c, boxes::must(&c, from.as_deref()).await?).await?;
            let size = spec::Size { cpu: src.cpu.max(1), ram_mb: src.ram_mb.max(1024), disk_gb: src.disk_gb.max(1) };
            let read = start_guard(fresh(&src.name), size);
            let tk = ui.task(format!("Saving {}'s disk", src.name));
            let root = machine::root_volume(&c, &src).await?.ok_or_else(|| CliError::new(format!("{} has no root volume", src.name)))?;
            let commit = commit_volume(&c, &root).await.inspect_err(|e| tk.fail(&short(e)))?;
            tk.ok(Some("one commit for every copy"));
            (root, commit, src.name.clone(), size, format!("{}'s disk", src.name), src.home_volume(), read)
        }
    };
    let names: Vec<String> = (1..=n).map(|i| format!("{base}-{i}")).filter(|x| !have.contains(x)).collect();
    let skipped = n as usize - names.len();
    let mut cost = Value::Null;
    // Set when the guard had not answered before the create: it is told while the boxes boot.
    let mut late = false;
    if names.is_empty() {
        ui.note(&format!("{base}-1…{base}-{n} exist already"));
    } else {
        // The guard rail: what these boxes cost while they run, before any
        // exists (R28) — at the list rates when billing is slow to answer
        // (Platinum enforces the spend limits itself; the guard only tells).
        let (guard, answered) = crate::usage::guard_or_list(&mut guard_read, names.len(), size, crate::usage::SCALE_RATE_WAIT).await;
        late = !answered;
        ui.note(&guard.line());
        cost = json!({ "usd_per_hour": guard.usd_per_hour, "line": guard.line(), "rates": guard.rates });
        for w in guard.warnings() {
            ui.warn(&w);
        }
        if let Some(why) = guard.refusal() {
            ui.finish();
            return Err(crate::usage::refused(why));
        }
        if !yes && g.output != Output::Json {
            let go = ui.pause(|| confirm(g, &format!("Create {}?", onboard::plural(names.len() as u64, "box")), true));
            if !go? {
                ui.finish();
                return Ok(1);
            }
        }
    }
    let tell_late = async {
        if !late {
            return None;
        }
        let g = guard_read.await;
        ui.note(&g.line());
        for w in g.warnings().into_iter().chain(g.refusal()) {
            ui.warn(&w);
        }
        Some(json!({ "usd_per_hour": g.usd_per_hour, "line": g.line(), "rates": g.rates }))
    };
    let make = futures_util::stream::iter(names.into_iter().map(|name| {
        let (c, ui, vol, at, what, home) = (&c, &ui, &vol, &at, &what, &home);
        async move {
            let tk = ui.task(name.clone());
            tk.set(&format!("from {what}"));
            let t = Instant::now();
            let r = async {
                let b = machine::boot_from(c, vol, at, &name, size, home, "scale", &boxes::Kind::Extra).await?;
                tk.set("setting up");
                setup::setup_or_remove(c, &b, &tk).await?;
                anyhow::Ok(b)
            }
            .await;
            match r {
                Ok(b) => {
                    tk.ok(Some(&format!("{} · {}", b.size_label(), b.region.as_deref().unwrap_or("-"))));
                    json!({ "name": name, "ok": true, "id": b.id, "ms": t.elapsed().as_millis() as u64 })
                }
                Err(e) => {
                    tk.fail(&short(&e));
                    json!({ "name": name, "ok": false, "error": short(&e), "ms": t.elapsed().as_millis() as u64 })
                }
            }
        }
    }))
    .buffer_unordered(SCALE_CONCURRENCY)
    .collect::<Vec<Value>>();
    let (results, told) = tokio::join!(make, tell_late);
    if let Some(t) = told {
        cost = t;
    }
    let ok = results.iter().filter(|r| r["ok"] == true).count();
    ptxp_metrics::record(ptxp_metrics::Event::new("scale", t0.elapsed().as_millis() as u64, ok == results.len()).attr("boxes", results.len() as u64).attr("ok", ok as u64));
    ui.line("");
    ui.note(&format!("{ok}/{} running in {}{}", results.len(), ptxp_ui::fmt_duration(t0.elapsed()), if skipped > 0 { format!(" · {skipped} existed") } else { String::new() }));
    let mut first: Vec<&str> = results.iter().filter(|r| r["ok"] == true).filter_map(|r| r["name"].as_str()).collect();
    first.sort();
    if let Some(f) = first.first() {
        ui.line(&format!("  {} ptxp attach {f}", paint(Tone::Dim, ptxp_ui::glyphs().arrow)));
    }
    ui.finish();
    if g.output == Output::Json {
        let mut rs = results.clone();
        rs.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        json(&json!({ "ms": t0.elapsed().as_millis() as u64, "boxes": rs, "cost": cost }))?;
    }
    Ok(if ok == results.len() { 0 } else { 1 })
}

/// Commit a volume's live writers; the commit id (the head when none runs).
async fn commit_volume(c: &Ctx, vol: &str) -> anyhow::Result<String> {
    let seg = ptxp_api::volumes::volume_segment(vol)?;
    for attempt in 0..4 {
        match c.client.post(format!("/v1/volumes/{seg}/commit")).json(&json!({})).timeout(Duration::from_secs(150)).send::<Value>().await {
            Ok(v) => {
                if let Some(id) = v.get("commit_id").or_else(|| v.get("head_commit_id")).and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                    return Ok(id.to_string());
                }
                break;
            }
            Err(e) if attempt < 3 && e.is_commit_failed() => tokio::time::sleep(e.retry_wait(attempt)).await,
            Err(e) => return Err(e.into()),
        }
    }
    Ok("head".into())
}

/// Held sessions (`name\tcwd`) and the boot id, to reopen the sessions after
/// a restart.
const SESSIONS: &str = "cat /proc/sys/kernel/random/boot_id; runuser -u dev -- /usr/local/bin/ptxp hold --list 2>/dev/null";

fn reopen_script(sessions: &[(String, String)]) -> String {
    // Started as a managed process: an exec's children (the holders) are
    // reaped when it answers. Each holder detaches (setsid, double fork).
    let mut s = String::new();
    for (n, cwd) in sessions {
        s.push_str(&format!(
            "runuser -l dev -c {}\n",
            exec::sh_quote(&format!("/usr/local/bin/ptxp hold {n} --spawn --dir {}", exec::sh_quote(cwd)))
        ));
    }
    s.push_str("true\n");
    s
}

fn parse_sessions(stdout: &str) -> (String, Vec<(String, String)>) {
    let mut lines = stdout.lines();
    let boot = lines.next().unwrap_or("").trim().to_string();
    let sessions = lines
        .filter_map(|l| {
            let (n, cwd) = l.split_once('\t')?;
            let ok = n.starts_with("tab-") && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            ok.then(|| (n.to_string(), cwd.to_string()))
        })
        .collect();
    (boot, sessions)
}

async fn resize(g: &Global, a: ResizeArgs) -> anyhow::Result<i32> {
    if a.cpu.is_none() && a.ram.is_none() && a.disk.is_none() && a.autogrow.is_none() {
        return Err(CliError::new("pass --cpu, --ram, --disk and/or --autogrow").hint("ptxp resize --disk 200   ·   ptxp resize --cpu 8 --ram 16g").code(2).into());
    }
    if a.disk.is_some() && (a.cpu.is_some() || a.ram.is_some()) {
        return Err(CliError::new("grow the disk and change CPU or RAM in two commands").hint("ptxp resize --disk 200, then ptxp resize --cpu 8").code(2).into());
    }
    let c = ctx(g)?;
    let b = boxes::must(&c, a.name.as_deref()).await?;
    if a.disk.is_some() || a.autogrow.is_some() {
        return resize_disk(g, &c, &b, a.disk, a.autogrow).await;
    }
    let running = b.is_running();
    let (to_cpu, to_ram) = (a.cpu.unwrap_or(b.cpu), a.ram.unwrap_or(b.ram_mb));
    let to = spec::size_text(to_cpu, to_ram);
    let ui = Ui::new(silent(g), false, None);
    let t0 = Instant::now();
    // A running box changes in place when the platform can (nothing restarts,
    // no question asked). What it cannot do live is said, with the reason,
    // before anything restarts.
    let mut restart_why: Option<String> = None;
    if running {
        let known = b.live.as_ref().and_then(|l| l.why_not(to_cpu, to_ram));
        if let Some(why) = known {
            restart_why = Some(why);
        } else {
            let tk = ui.task(format!("Resizing {} live", b.name));
            tk.set(&format!("{} → {to}", b.size_label()));
            match boxes::resize_live(&c, &b, a.cpu, a.ram).await {
                Ok(boxes::LiveResize::Done { cpu, ram_mb, partial, in_use_mb }) => {
                    let got = spec::size_text(cpu, ram_mb);
                    let how = match (partial, in_use_mb) {
                        (true, Some(u)) => format!("live, nothing restarted; kept {} because {} is in use", spec::ram_text(ram_mb), spec::ram_text(u)),
                        (true, None) => format!("live, nothing restarted; the machine could give back only part of it (asked {to})"),
                        _ => "live, nothing restarted".to_string(),
                    };
                    tk.ok(Some(&format!("{got} · {how}")));
                    ui.finish();
                    if g.output == Output::Json {
                        let nb = boxes::get(&c, &b.id).await.unwrap_or_else(|_| b.clone());
                        let mut v = pub_box(&nb);
                        v["ms"] = json!(t0.elapsed().as_millis() as u64);
                        v["live"] = json!(true);
                        v["partial"] = json!(partial);
                        if let Some(u) = in_use_mb {
                            v["in_use_mb"] = json!(u);
                        }
                        json(&v)?;
                    }
                    return Ok(0);
                }
                Ok(boxes::LiveResize::NeedsRestart(why)) => {
                    tk.fail(&format!("cannot change to {to} while it runs"));
                    ui.finish();
                    restart_why = Some(why);
                }
                Err(e) => {
                    tk.fail(&short(&e));
                    ui.finish();
                    if let Some(h) = e.chain().find_map(|c| c.downcast_ref::<ptxp_api::ApiError>()).and_then(crate::api_hint) {
                        ptxp_ui::eprintln_above(&format!("    {} {h}", paint(Tone::Dim, "→")))?;
                    }
                    return Err(ptxp_api::Reported(1).into());
                }
            }
        }
    }
    if let Some(why) = &restart_why {
        ptxp_ui::eprintln_above(&format!("    {} {} cannot change to {to} live: {why}", paint(Tone::Dim, "→"), b.name))?;
        let q = format!("Restart {} at {to}? Its terminal sessions come back", b.name);
        if !a.yes && !confirm(g, &q, false)? {
            return Ok(1);
        }
    }
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task(format!("Resizing {}", b.name));
    let r = async {
        let before = if running { exec::exec(&c, &b, SESSIONS, Duration::from_secs(20)).await.map(|r| parse_sessions(&r.stdout)).unwrap_or_default() } else { Default::default() };
        tk.set(&format!("{} → {to}", b.size_label()));
        let nb = boxes::resize(&c, &b, a.cpu, a.ram).await?;
        if nb.is_running() && running {
            tk.set("setting up");
            setup::setup_box(&c, &nb, &tk).await?;
            if !before.1.is_empty() {
                tk.set(&format!("reopening {} terminal sessions", before.1.len()));
                let _ = exec::spawn(&c, &nb, &reopen_script(&before.1), Duration::from_secs(60)).await;
            }
            tk.set("reconnecting the link");
            relink(g, &nb.name);
        }
        anyhow::Ok((nb, before.1.len()))
    }
    .await;
    let (nb, sessions) = match r {
        Ok(x) => x,
        Err(e) => {
            // One line: the step's ✗ and the fix, never the request path.
            tk.fail(&short(&e));
            ui.finish();
            if let Some(h) = e.chain().find_map(|c| c.downcast_ref::<ptxp_api::ApiError>()).and_then(crate::api_hint) {
                ptxp_ui::eprintln_above(&format!("    {} {h}", paint(Tone::Dim, "→")))?;
            }
            return Err(ptxp_api::Reported(1).into());
        }
    };
    let how = if running {
        format!("restarted; {sessions} session{} reopened, open windows reconnect", if sessions == 1 { "" } else { "s" })
    } else {
        "applies at its next start".to_string()
    };
    tk.ok(Some(&format!("{} · {how}", nb.size_label())));
    ui.finish();
    if g.output == Output::Json {
        let mut v = pub_box(&nb);
        v["ms"] = json!(t0.elapsed().as_millis() as u64);
        v["live"] = json!(false);
        if let Some(why) = restart_why {
            v["restart_reason"] = json!(why);
        }
        json(&v)?;
    }
    Ok(0)
}

/// `ptxp resize --disk N` / `--autogrow`: the disk grows in place, live on a
/// running box (nothing restarts, nothing is copied), else at its next start.
async fn resize_disk(g: &Global, c: &Ctx, b: &boxes::DevBox, disk: Option<u32>, autogrow: Option<u32>) -> anyhow::Result<i32> {
    let ui = Ui::new(silent(g), false, None);
    if let Some(m) = autogrow {
        let tk = ui.task(format!("Disk autogrow on {}", b.name));
        match boxes::set_disk_autogrow(c, b, m).await {
            Ok(()) => tk.ok(Some(&if m == 0 { "off".to_string() } else { format!("grows by itself, live, up to {m} GB when 90% full") })),
            Err(e) => {
                tk.fail(&short(&e));
                ui.finish();
                return Err(ptxp_api::Reported(1).into());
            }
        }
    }
    let Some(to) = disk else {
        ui.finish();
        return Ok(0);
    };
    if to < b.disk_gb {
        ui.finish();
        return Err(CliError::new(format!("{} has a {} GB disk; a disk only grows", b.name, b.disk_gb)).code(2).into());
    }
    if to == b.disk_gb {
        ui.finish();
        step_ok(g, "Disk", format!("{} is already {to} GB", b.name), None);
        return Ok(0);
    }
    let tk = ui.task(format!("Growing {}'s disk", b.name));
    tk.set(&format!("{} → {to} GB", b.disk_gb));
    let t0 = Instant::now();
    let r = boxes::grow_disk(c, b, to).await;
    let how = match r {
        Ok(boxes::DiskGrow::Now(_)) => {
            let df = if b.is_running() {
                exec::exec(c, b, "df -h / | tail -1 | awk '{print $2\" total, \"$4\" free\"}'", Duration::from_secs(20)).await.map(|r| r.stdout.trim().to_string()).unwrap_or_default()
            } else {
                String::new()
            };
            let df = if df.is_empty() { String::new() } else { format!(" ({df})") };
            tk.ok(Some(&format!("{to} GB{df} · live, nothing restarted")));
            "now"
        }
        Ok(boxes::DiskGrow::NextStart(why)) => {
            tk.ok(Some(&format!("{to} GB at its next start · {why}")));
            "next_start"
        }
        Ok(boxes::DiskGrow::Pending) => {
            tk.ok(Some(&format!("{to} GB · asked; it lands within minutes, live (`ptxp status` shows it)")));
            "pending"
        }
        Err(e) => {
            tk.fail(&short(&e));
            ui.finish();
            if let Some(h) = e.chain().find_map(|c| c.downcast_ref::<ptxp_api::ApiError>()).and_then(crate::api_hint) {
                ptxp_ui::eprintln_above(&format!("    {} {h}", paint(Tone::Dim, "→")))?;
            } else {
                ptxp_ui::eprintln_above(&format!("    {} the platform did not grow the disk; nothing was changed or restarted", paint(Tone::Dim, "→")))?;
            }
            return Err(ptxp_api::Reported(1).into());
        }
    };
    ui.finish();
    if g.output == Output::Json {
        json(&json!({ "name": b.name, "disk_gb": to, "from_gb": b.disk_gb, "applies_at": how, "ms": t0.elapsed().as_millis() as u64 }))?;
    }
    Ok(0)
}

/// `--secrets` and `--skip-prod` as one level (a bad `--secrets` is a usage error).
fn secret_level(secrets: Option<&str>, skip_prod: bool) -> anyhow::Result<ptxp_move::envclass::SecretLevel> {
    ptxp_move::envclass::SecretLevel::from_flags(secrets, skip_prod).map_err(|e| CliError::new(e).code(2).into())
}

/// `secrets`: which repository secrets move (None: no env file, `--no-env-files`).
async fn move_cmd(g: &Global, path: &str, box_name: Option<&str>, worktrees: bool, secrets: Option<ptxp_move::envclass::SecretLevel>, sessions: bool) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let root = ptxp_move::resolve_folder(path, &ptxp_api::paths::home());
    let mut plans = tokio::task::spawn_blocking(move || ptxp_move::repos::plan_folder(&root, worktrees)).await?;
    match secrets {
        None => plans.iter_mut().for_each(|p| p.no_env_files()),
        Some(ptxp_move::envclass::SecretLevel::All) => {}
        Some(l) => plans.iter_mut().for_each(|p| p.limit_secrets(l)),
    }
    if plans.is_empty() {
        return Err(CliError::new(format!("no git repositories under {path}")).code(2).into());
    }
    // What stays here is never read over the link either.
    onboard::deny_held(onboard::held_paths(plans.iter()))?;
    let b = boxes::wake(&c, boxes::must(&c, box_name).await?).await?;
    let ui = Ui::new(silent(g), false, None);
    let mut rows = Vec::new();
    let mut moved = Vec::new();
    for p in &plans {
        let tk = ui.task(p.name.clone());
        match ptxp_move::repos::move_repo(&c, &b, p, &tk).await {
            Ok(r) => {
                let ok = r.result.ok();
                if ok {
                    tk.ok(Some(&format!("{} · {}", r.dest, p.branch)));
                    moved.push(ptxp_move::repos::Moved { from: p.path.clone(), to: r.dest.clone() });
                } else {
                    tk.fail(&format!("exit {}: {}", r.result.code, r.result.tail(200).lines().last().unwrap_or("")));
                }
                rows.push(json!({ "name": p.name, "dest": r.dest, "ok": ok, "stage_ms": r.stage_ms, "restore_ms": r.restore_ms, "staged_bytes": r.staged_bytes }));
            }
            Err(e) => {
                tk.fail(&short(&e));
                rows.push(json!({ "name": p.name, "dest": p.dest, "ok": false, "error": short(&e) }));
            }
        }
    }
    if !moved.is_empty() {
        let ok: Vec<&ptxp_move::RepoPlan> = plans.iter().filter(|p| moved.iter().any(|m| m.from == p.path)).collect();
        // The CLIs a moved repo needs (company: kortix), unless the box has them.
        let tools: Vec<_> = ptxp_move::tools::for_box(&ptxp_api::paths::home(), &ok).into_iter().filter(|t| t.why != "on this computer").collect();
        if !tools.is_empty() {
            let names: Vec<&str> = tools.iter().map(|t| t.name).collect();
            let script = onboard::cli_install_script(&[], &tools);
            if ptxp_api::exec::spawn(&c, &b, &script, std::time::Duration::from_secs(1800)).await.is_ok() {
                ui.note(&format!("{} installing in the background", names.join(", ")));
            }
        }
        onboard::register_worktrees(&c, &b, &ok, &ui).await;
        register_hook_folders(&ui, &moved.iter().map(|m| m.from.clone()).collect::<Vec<_>>());
        let _ = ptxp_move::repos::rekey(&c, &b, &moved).await;
        if let Ok(vol) = ptxp_api::volumes::Volume::open(&c.client, &b.home_volume()).await {
            let now = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms());
            let ok: Vec<ptxp_move::RepoPlan> = plans.iter().filter(|p| moved.iter().any(|m| m.from == p.path)).cloned().collect();
            let name = b.name.clone();
            let _ = ptxp_move::manifest::update(&vol, move |m| {
                for p in &ok {
                    m.record_repo(p, &name, &now);
                }
            })
            .await;
            let _ = crate::fresh::after_home_write(&c, &b.home_volume(), &Default::default()).await;
        }
        if sessions {
            for s in carry_sessions(&c, &b, &moved, &ui).await {
                if let Some(r) = rows.iter_mut().find(|r| r["dest"].as_str().is_some_and(|d| s.box_cwd == d || s.box_cwd.starts_with(&format!("{d}/")))) {
                    if let Some(a) = r["sessions"].as_array_mut() {
                        a.push(json!(s));
                    } else {
                        r["sessions"] = json!([s]);
                    }
                }
            }
        }
    }
    ui.finish();
    if g.output == Output::Json {
        json(&rows)?;
    }
    Ok(if rows.iter().all(|r| r["ok"] == true) { 0 } else { 1 })
}

/// `ptxp move --sessions`: the Claude Code and Codex conversation in
/// progress in the moved repos, onto the home under their box paths
/// (ptxp_move::sessions). Never fails the move: a session that cannot go
/// is a warning, and the repo has moved either way.
async fn carry_sessions(c: &Ctx, b: &boxes::DevBox, moved: &[ptxp_move::repos::Moved], ui: &Ui) -> Vec<ptxp_move::sessions::Session> {
    use ptxp_move::sessions;
    let mv: Vec<sessions::Moved> = moved.iter().map(|m| sessions::Moved::new(&m.from, &m.to)).collect();
    let tk = ui.task("Conversation");
    let home = ptxp_api::paths::home();
    // Inside Claude Code, the conversation that asked for the move.
    let want = std::env::var("CLAUDE_CODE_SESSION_ID").ok();
    let now = ptxp_metrics::time::now_ms();
    let mv2 = mv.clone();
    let found: Vec<sessions::Session> = tokio::task::spawn_blocking(move || sessions::claude(&home, &mv2, want.as_deref()).into_iter().chain(sessions::codex(&home, &mv2, now)).collect()).await.unwrap_or_default();
    if found.is_empty() {
        tk.ok(Some("no Claude Code or Codex session ran in it here"));
        return found;
    }
    let r = async {
        let vol = ptxp_api::volumes::Volume::open(&c.client, &b.home_volume()).await?;
        let sent = sessions::send(&vol, &found, &mv).await?;
        if !sent.uploaded.is_empty() {
            crate::setup::pull_home(c, b).await;
            let _ = ptxp_api::exec::exec(c, b, &sessions::chown_script(&found), std::time::Duration::from_secs(30)).await;
        }
        anyhow::Ok(sent)
    }
    .await;
    let names = found.iter().map(|s| format!("{} {}", s.agent, &s.id[..s.id.len().min(8)])).collect::<Vec<_>>().join(", ");
    match r {
        Ok(sent) if sent.uploaded.is_empty() => tk.ok(Some(&format!("{names}: already there (as long or longer)"))),
        Ok(sent) => tk.ok(Some(&format!("{names} · {} · resume: {}", ptxp_ui::fmt_bytes(sent.bytes), found[0].resume))),
        Err(e) => {
            tk.warn(&format!("{names} did not move: {}", short(&e)));
            return Vec::new();
        }
    }
    found
}

async fn move_file(g: &Global, path: &str) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let (dst, data) = crate::secrets::file_for_box(&ptxp_api::paths::home(), path)?;
    crate::secrets::put_home_file(&c, &dst, data).await?;
    if g.output == Output::Json {
        json(&json!({ "path": format!("~{dst}"), "mode": "0600" }))?;
    }
    step_ok(g, "Moved", format!("~{dst} → your home volume (0600)"), None);
    Ok(0)
}

async fn move_secret(g: &Global, a: MoveSecretArgs) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    if a.list {
        let have = crate::secrets::list(&c).await?;
        if g.output == Output::Json {
            json(&json!(have.iter().map(|(n, s)| json!({ "name": n, "source": s })).collect::<Vec<_>>()))?;
        } else if have.is_empty() {
            step_ok(g, "Secrets", "none moved yet", None);
        } else {
            let mut t = Table::new(["name", "source"]);
            for (n, s) in &have {
                t.row([n.clone(), s.to_string()]);
            }
            out(&nl(t.render(&out_caps())))?;
        }
        return Ok(0);
    }
    if let Some(n) = &a.rm {
        let gone = crate::secrets::remove(&c, n).await?;
        if g.output == Output::Json {
            json(&json!({ "removed": gone }))?;
        }
        step_ok(g, "Removed", format!("~{}/{gone}", crate::secrets::DIR), None);
        return Ok(0);
    }
    let (at, how) = crate::secrets::move_one(&c, a.keychain.as_deref(), a.account.as_deref(), a.env.as_deref()).await?;
    if g.output == Output::Json {
        json(&json!({ "path": at, "mode": "0600", "on_box": how }))?;
    }
    step_ok(g, "Moved", format!("{at} (0600) · on a box: {how}"), None);
    Ok(0)
}

async fn exec_cmd(g: &Global, name: &str, command: &[String]) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let b = boxes::wake(&c, boxes::must(&c, Some(name)).await?).await?;
    // A box the platform knows is not answering: say so now, never a 504 minutes later.
    if crate::restart::known_silent(&b) && !crate::restart::answers(&c, &b).await {
        return Err(crate::restart::not_answering(&b));
    }
    let script = command_line(command);
    // Both streams arrive here line by line, as they are written; the
    // result's stderr is the same lines again, so it is not printed twice.
    let said = std::sync::atomic::AtomicBool::new(false);
    let print = |l: &str| {
        said.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = out(&format!("{l}\n"));
    };
    let as_dev = exec::as_dev(&script);
    let run = exec::run_long(&c, &b, &as_dev, &print, Duration::from_secs(6 * 3600));
    tokio::pin!(run);
    // A box that hung before the platform saw it: a second, tiny exec beside
    // this one; when that does not come back and this one said nothing, the
    // box does not answer (a quiet command keeps running: its box answers).
    tokio::select! {
        r = &mut run => return Ok(r?.code),
        ok = crate::restart::answers(&c, &b) => {
            if !ok && !said.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(crate::restart::not_answering(&b));
            }
        }
    }
    Ok(run.await?.code)
}

/// [`command_line`] for the local computer: the box's shell already turned
/// `~/x` into `/home/dev/x`, a path the computer never has, so a word there
/// is the computer's own home (`"$HOME"'/x'`). `ptxp local exec -- ls
/// ~/Projects` lists the user's Projects, not the box's.
pub fn local_command_line(command: &[String]) -> String {
    if command.len() == 1 {
        return command[0].clone();
    }
    let home = ptxp_api::spec::HOME_MOUNT;
    command
        .iter()
        .map(|w| match w.strip_prefix(home).filter(|r| r.is_empty() || r.starts_with('/')) {
            Some("") => "\"$HOME\"".to_string(),
            Some(rest) => format!("\"$HOME\"{}", exec::sh_quote(rest)),
            None => quote_word(w),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// `--cwd` for the local computer: the box's `/home/dev/…` (what `~/…`
/// became on the box) is `~/…` there.
pub fn local_cwd(c: &str) -> String {
    match c.strip_prefix(ptxp_api::spec::HOME_MOUNT).filter(|r| r.is_empty() || r.starts_with('/')) {
        Some(rest) => format!("~{rest}"),
        None => c.to_string(),
    }
}

/// The shell line for `ptxp exec … -- <command…>` and `ptxp local exec --
/// <command…>`: one argument is a script as it is; several are a command
/// line, each word quoted as given (`zsh -lc 'supabase stop'` stays three
/// words, a path with spaces one).
pub fn command_line(command: &[String]) -> String {
    if command.len() == 1 {
        return command[0].clone();
    }
    command.iter().map(|w| quote_word(w)).collect::<Vec<_>>().join(" ")
}

/// One word for a shell line: as it is when nothing in it is special, else quoted.
fn quote_word(w: &str) -> String {
    if !w.is_empty() && w.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./=:,@%+".contains(&b)) {
        w.to_string()
    } else {
        exec::sh_quote(w)
    }
}

// ── link ─────────────────────────────────────────────────────────────────────

async fn link(g: &Global, a: LinkArgs) -> anyhow::Result<i32> {
    let changes = a.allow_files.is_some()
        || a.allow_write
        || a.deny_write
        || a.allow_exec
        || a.deny_exec
        || a.allow_paste
        || a.deny_paste
        || a.allow_temp
        || a.deny_temp
        || a.allow_paste_images
        || a.deny_paste_images
        || a.allow_localhost
        || a.deny_localhost;
    if changes {
        let mut p = ptxp_link::policy::read();
        if let Some(f) = &a.allow_files {
            p.files = if f.iter().any(|x| x == "none") { vec![] } else { f.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect() };
            p.choose("files");
        }
        if a.allow_write {
            p.write = true;
            p.write_files.clear(); // explicit: anywhere under `files`
        }
        if a.deny_write {
            p.write = false;
        }
        if a.allow_exec {
            p.exec = true;
        }
        if a.deny_exec {
            p.exec = false;
        }
        if a.allow_paste {
            p.paste = true;
        }
        if a.deny_paste {
            p.paste = false;
        }
        let temp = ptxp_link::protocol::TMPDIR_ROOT.to_string();
        if a.allow_temp && !p.read_only.contains(&temp) {
            p.read_only.push(temp.clone());
        }
        if a.deny_temp {
            p.read_only.retain(|r| *r != temp);
        }
        if a.allow_paste_images {
            p.paste_images = true;
        }
        if a.deny_paste_images {
            p.paste_images = false;
        }
        if a.allow_localhost {
            p.localhost = true;
        }
        if a.deny_localhost {
            p.localhost = false;
        }
        // What the user set by hand: a later change of defaults leaves it alone.
        for (key, set) in [("write", a.allow_write || a.deny_write), ("exec", a.allow_exec || a.deny_exec), ("paste", a.allow_paste || a.deny_paste), ("temp", a.allow_temp || a.deny_temp), ("paste_images", a.allow_paste_images || a.deny_paste_images), ("localhost", a.allow_localhost || a.deny_localhost)] {
            if set {
                p.choose(key);
            }
        }
        ptxp_link::policy::write(&p)?;
    }
    // A machine never links a machine (nor itself): two link clients took
    // the user's computer's `/link` from each other every few seconds.
    // `--stop` still works there, for a link started before this build.
    let on_machine = || -> anyhow::Error { CliError::new(spec::on_machine_text()).hint("ptxp link --stop   (stops a link started here)").code(2).into() };
    if a.daemon {
        if spec::on_machine() {
            return Err(on_machine());
        }
        let c = ctx(g)?;
        // The remembered box first: a box on another home (the bench's) is
        // not in this home's listing.
        let b = match cache::cached(a.name.as_deref()) {
            Some(cb) => match boxes::get(&c, &cb.id).await {
                Ok(b) => DevBox { name: cb.name, ..b },
                Err(_) => boxes::must(&c, a.name.as_deref()).await?,
            },
            None => boxes::must(&c, a.name.as_deref()).await?,
        };
        // The box key lives 30 days: renewed from here before it lapses.
        let (kc, home) = (c.clone(), b.home_volume());
        tokio::spawn(async move {
            loop {
                let _ = onboard::refresh_box_key(&kc, &home).await;
                tokio::time::sleep(Duration::from_secs(12 * 3600)).await;
            }
        });
        // Demand-driven scaling: the loop (one daemon holds it) and the box's scale requests.
        crate::autopilot::install(&c, &b.name);
        // The box's own ptxp kept current: each time the link is prepared on
        // it (this daemon's start: a new build here re-execs it; every box
        // start), and when a newer release appears.
        {
            let uc = c.clone();
            // And the primary kept on (made before it stayed on: its idle timer off, once).
            ptxp_link::daemon::set_on_prepared(std::sync::Arc::new(move |b| {
                let uc = uc.clone();
                tokio::spawn(async move {
                    tokio::join!(crate::setup::keep_primary_on(&uc), crate::setup::ensure_and_record(&uc, &b));
                });
            }));
            tokio::spawn(crate::setup::keep_box_current(c.clone(), b.name.clone()));
        }
        ptxp_link::daemon::run(&c, b).await?;
        return Ok(0);
    }
    let name = match &a.name {
        Some(n) => n.clone(),
        None => cache::cached(None).map(|b| b.name).unwrap_or_else(spec::default_box),
    };
    if a.stop {
        let stopped = ptxp_link::daemon::stop(&name)?;
        step_ok(g, "Link", if stopped { format!("stopped the link to {name}") } else { format!("no link to {name} was running") }, None);
        return Ok(0);
    }
    if changes || a.status {
        // Running is this computer's side; `connected` is the box's side too
        // (2026-12-29: `running true` while main never reached this computer).
        let running = ptxp_link::daemon::running(&name);
        let health = if running {
            let n = name.clone();
            tokio::task::spawn_blocking(move || ptxp_api::ws::link_health(&n, Duration::from_secs(2))).await.ok().flatten()
        } else {
            None
        };
        let (connected, line) = ptxp_link::daemon::status_line(&name, running, health.as_ref());
        let v = json!({ "box": name, "running": running, "connected": connected, "link": health, "policy": ptxp_link::policy::read() });
        if g.output == Output::Json {
            json(&v)?;
        } else {
            let p = ptxp_link::policy::read();
            let home = ptxp_api::paths::home();
            // Each read-only root as it resolves here (`$TMPDIR` → /var/folders/…/T).
            let ro: Vec<String> = p
                .read_only
                .iter()
                .map(|r| {
                    let real = std::fs::canonicalize(ptxp_link::policy::expand_root(r, &home)).map(|x| x.display().to_string()).unwrap_or_else(|_| "missing".into());
                    if r.starts_with('$') {
                        format!("{r} = {real}")
                    } else {
                        real
                    }
                })
                .collect();
            let write = match (p.write, p.write_files.is_empty()) {
                (false, _) => "false".to_string(),
                (true, true) => "true (anywhere under files)".to_string(),
                (true, false) => format!("true (only {})", p.write_files.join(", ")),
            };
            out(&format!(
                "box        {name}\nrunning    {}\nfiles      {}\nwrite      {write}\nread-only  {} (on a box: /mac, the same paths as here)\nopen       {}\nclipboard  {}\npaste      {}\nimages     {} (clipboard images, xclip/wl-paste on a box)\nexec       {}\nlocalhost  {} (ptxp local port: boxes reach this computer's localhost ports)\nheld back  {}\n",
                line,
                if p.files.is_empty() { "none".into() } else { p.files.join(", ") },
                if ro.is_empty() { "none".to_string() } else { ro.join(", ") },
                p.open,
                p.clipboard,
                p.paste,
                p.paste_images,
                p.exec,
                p.localhost,
                if p.deny.is_empty() { "none".to_string() } else { format!("{} (never read by a box)", onboard::plural(p.deny.len() as u64, "file")) }
            ))?;
        }
        return Ok(0);
    }
    if spec::on_machine() {
        return Err(on_machine());
    }
    let c = ctx(g)?;
    let b = boxes::must(&c, Some(&name)).await?;
    let started = ptxp_link::daemon::ensure_with(&b.name, g.profile.as_deref())?;
    step_ok(g, "Link", if started { format!("{}'s ports on your localhost; it can reach this computer", b.name) } else { format!("the link to {} is running", b.name) }, None);
    Ok(0)
}

async fn local(g: &Global, a: LocalCmd) -> anyhow::Result<i32> {
    use ptxp_link::local as l;
    let j = g.output == Output::Json;
    match a {
        LocalCmd::Info => {
            let v = l::info().await?;
            if j {
                json(&v)?;
            } else {
                out(&format!("{}\n", info_line(&v)))?;
            }
        }
        LocalCmd::Status => {
            let v = l::status().await?;
            if j {
                json(&v)?;
            } else {
                let on = v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false);
                let ports = port_list(v.get("forwarded").or_else(|| v.get("ports")));
                let fwd = if ports.is_empty() { " · no ports forwarded".to_string() } else { format!(" · forwarding {}", ports.join(", ")) };
                // The local computer's own ports reached from here (`ptxp local port`).
                let mine: Vec<String> = v
                    .get("local_ports")
                    .and_then(|x| x.as_array())
                    .map(|a| a.iter().filter_map(|f| Some(format!("its localhost:{} at localhost:{}", f.get("port")?.as_u64()?, f.get("box_port")?.as_u64()?))).collect())
                    .unwrap_or_default();
                let mine = if mine.is_empty() { String::new() } else { format!(" · {}", mine.join(", ")) };
                out(&format!("{}{}{mine}\n", if on { "connected" } else { "not connected" }, if on { fwd } else { String::new() }))?;
            }
        }
        LocalCmd::Ls { path } => {
            let es = l::ls(path.as_deref().unwrap_or("~")).await?;
            if j {
                json(&es)?;
            } else {
                for e in es {
                    out(&format!("{}\n", serde_json::to_value(&e).ok().and_then(|v| v.get("name").and_then(|n| n.as_str()).map(String::from)).unwrap_or_default()))?;
                }
            }
        }
        LocalCmd::Cat { path } => {
            use std::io::Write;
            let b = l::cat(&path).await?;
            let mut o = std::io::stdout().lock();
            o.write_all(&b)?;
            o.flush()?;
        }
        LocalCmd::Cp { src, dst } => {
            let to = l::cp(&src, &dst).await?;
            // stdout stays clean, like cp: `ptxp local cp … && sha256sum …` pipes.
            if j {
                json(&to)?;
            } else if !g.quiet {
                eprintln!("  {} copied {} → {}", ptxp_ui::paint(ptxp_ui::Tone::Accent, ptxp_ui::glyphs().ok), ptxp_ui::fmt_bytes(to.bytes), to.path);
            }
        }
        LocalCmd::Open { url } => l::open(&url).await?,
        LocalCmd::Copy => {
            use std::io::Read;
            let mut s = String::new();
            std::io::stdin().read_to_string(&mut s)?;
            l::copy(&s).await?;
        }
        LocalCmd::Paste => out(&l::paste().await?)?,
        LocalCmd::Notify { message, title } => l::notify(&message, title.as_deref()).await?,
        LocalCmd::Ports => return crate::ports_cmd::local_ports(g).await,
        LocalCmd::Url { port } => return crate::ports_cmd::local_url(port).await,
        LocalCmd::Share { port, ttl } => return crate::ports_cmd::local_share(g, port, ttl.as_deref()).await,
        LocalCmd::Exec { cwd, tty, no_stdin, timeout, command } => {
            let timeout = match timeout.as_deref() {
                Some(t) => Some(ptxp_link::local::parse_duration(t).ok_or_else(|| CliError::new(format!("--timeout {t}: say 30s, 10m or 2h")).code(2))?),
                None => None,
            };
            let o = l::ExecOpts { cmd: local_command_line(&command), cwd: cwd.as_deref().map(local_cwd), tty, timeout };
            if let Some(code) = l::exec_stream(&o, l::ExecIo::std(no_stdin, tty)).await? {
                return Ok(code);
            }
            // The computer's ptxp predates streaming: the whole output at the end.
            if tty {
                return Err(CliError::new("your computer's ptxp cannot open a terminal for a box (-t)").hint("update ptxp there: `ptxp update`").into());
            }
            // Piped stdin cannot reach it this way: said once, not silently dropped.
            // SAFETY: isatty on fd 0.
            if !no_stdin && unsafe { libc::isatty(0) } == 0 {
                eprintln!("ptxp: stdin is not sent and output comes at the end: this machine's link agent or your computer's ptxp is older (the agent catches up by itself once no window is open on it; your computer with `ptxp update`)");
            }
            let r = l::exec(&o.cmd, o.cwd.as_deref()).await?;
            out(&r.stdout)?;
            eprint!("{}", r.stderr);
            return Ok(r.code);
        }
        LocalCmd::Port { port, box_port, stop } => return local_port(g, port, box_port, stop).await,
        LocalCmd::Fs { .. } => {
            let v = l::fs_status().await?;
            if j {
                json(&v)?;
            } else {
                out(&fs_status_text(&v))?;
            }
        }
        LocalCmd::Xclip { args } => return shim_out(ptxp_link::shims::xclip(&shim_args(args)).await),
        LocalCmd::WlPaste { args } => return shim_out(ptxp_link::shims::wl_paste(&shim_args(args)).await),
        LocalCmd::WlCopy { args } => return shim_out(ptxp_link::shims::wl_copy(&shim_args(args)).await),
        LocalCmd::NotifySend { args } => return shim_out(ptxp_link::shims::notify_send(&shim_args(args)).await),
    }
    Ok(0)
}

/// `ptxp local port`: add, stop, or list the local computer's localhost ports here.
async fn local_port(g: &Global, port: Option<u16>, box_port: Option<u16>, stop: bool) -> anyhow::Result<i32> {
    use ptxp_link::local as l;
    let j = g.output == Output::Json;
    let Some(port) = port else {
        let v = l::port_list().await?;
        if j {
            json(&v)?;
        } else if v.is_empty() {
            out("no local computer ports forwarded here · ptxp local port <port> adds one\n")?;
        } else {
            for f in v {
                out(&format!("localhost:{} here → the local computer's localhost:{}\n", f.box_port, f.port))?;
            }
        }
        return Ok(0);
    };
    if stop {
        let v = l::port_stop(port).await?;
        if j {
            json(&v)?;
        } else if !g.quiet {
            eprintln!("  {} stopped: the local computer's localhost:{port} is no longer here", ptxp_ui::paint(ptxp_ui::Tone::Accent, ptxp_ui::glyphs().ok));
        }
        return Ok(0);
    }
    let v = l::port_add(port, box_port).await?;
    if j {
        json(&v)?;
        return Ok(0);
    }
    let bp = v["forward"]["box_port"].as_u64().unwrap_or(0);
    // The address alone on stdout: `psql -h localhost -p $(ptxp local port 5432 | cut -d: -f2)`.
    out(&format!("localhost:{bp}\n"))?;
    if !g.quiet {
        let shifted = if bp != u64::from(port) { format!(" (localhost:{port} was taken here)") } else { String::new() };
        eprintln!("  {} the local computer's localhost:{port} is at localhost:{bp} on this machine{shifted}", ptxp_ui::paint(ptxp_ui::Tone::Accent, ptxp_ui::glyphs().ok));
        if let Some(n) = v.get("note").and_then(|n| n.as_str()) {
            eprintln!("  {n}");
        }
    }
    Ok(0)
}

/// The shim's own arguments (box setup's scripts pass `--` first).
fn shim_args(mut a: Vec<String>) -> Vec<String> {
    if a.first().is_some_and(|x| x == "--") {
        a.remove(0);
    }
    a
}

/// Bytes as they are (an image), the tool's own error text, its exit code.
fn shim_out(o: ptxp_link::shims::Out) -> anyhow::Result<i32> {
    use std::io::Write;
    let mut so = std::io::stdout().lock();
    so.write_all(&o.stdout)?;
    so.flush()?;
    eprint!("{}", o.stderr);
    Ok(o.code)
}

/// `ptxp local fs status` for a person.
fn fs_status_text(v: &Value) -> String {
    use std::fmt::Write as _;
    let mut s = String::new();
    let mounted = v["mounted"].as_bool().unwrap_or(false);
    let connected = v["connected"].as_bool().unwrap_or(false);
    let _ = writeln!(
        s,
        "/mac       {} · your computer {}",
        if mounted { "mounted" } else { "not mounted" },
        if connected { "connected" } else { "not connected (reads answer EIO until it links)" }
    );
    if let Some(why) = v["why"].as_str() {
        let _ = writeln!(s, "           {why}");
    }
    if let Some(roots) = v["shared"]["roots"].as_array() {
        for (i, r) in roots.iter().enumerate() {
            let p = r["path"].as_str().unwrap_or("?");
            let under: Vec<&str> = r["write_under"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            let how = if r["write"].as_bool() == Some(true) {
                "read/write".to_string()
            } else if !under.is_empty() {
                format!("read, write to {}", under.join(", "))
            } else {
                "read-only".to_string()
            };
            let _ = writeln!(s, "{}{p} ({how})", if i == 0 { "shares     " } else { "           " });
        }
    }
    if let Some(home) = v["shared"]["home"].as_str().filter(|h| !h.is_empty()) {
        let _ = writeln!(s, "paths      {home} → /mac{home} (also /mac/home); /var/folders → /mac/private/var/folders");
    }
    if let Some(ops) = v["ops"].as_object().filter(|o| !o.is_empty()) {
        let parts: Vec<String> = ops
            .iter()
            .map(|(k, o)| {
                let errs = o["errors"].as_u64().unwrap_or(0);
                format!("{k} {} (p50 {:.1} ms{})", o["n"].as_u64().unwrap_or(0), o["p50_ms"].as_f64().unwrap_or(0.0), if errs > 0 { format!(", {errs} failed") } else { String::new() })
            })
            .collect();
        let _ = writeln!(s, "ops        {}", parts.join(" · "));
    }
    let b = |k: &str| ptxp_ui::fmt_bytes(v[k].as_u64().unwrap_or(0));
    let _ = writeln!(
        s,
        "bytes      {} from the computer · {} served · {} written · cache {} ({} hits, {} misses)",
        b("bytes_read"),
        b("bytes_served"),
        b("bytes_written"),
        ptxp_ui::fmt_bytes(v["cache"]["bytes"].as_u64().unwrap_or(0)),
        v["cache"]["hits"].as_u64().unwrap_or(0),
        v["cache"]["misses"].as_u64().unwrap_or(0)
    );
    if let Some(e) = v["last_error"].as_str() {
        let _ = writeln!(s, "last error {e}");
    }
    s
}

/// `3000, 5173` from the link's port list (numbers, or a box→local map).
fn port_list(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(a)) => a.iter().map(|p| p.to_string()).collect(),
        Some(Value::Object(m)) => m.iter().map(|(b, l)| if l.as_u64().map(|l| l.to_string()).as_deref() == Some(b.as_str()) { b.clone() } else { format!("{b}→{l}") }).collect(),
        _ => Vec::new(),
    }
}

/// `linked to MacBook-Pro (macOS) as marko · files ~ (read, write to …) · open ✓ · clipboard ✓ · exec off`.
fn info_line(v: &Value) -> String {
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("?").to_string();
    let os = match s("os").as_str() {
        "darwin" | "macos" => "macOS".to_string(),
        o => o.to_string(),
    };
    let p: ptxp_link::LinkPolicy = v.get("policy").cloned().and_then(|p| serde_json::from_value(p).ok()).unwrap_or_default();
    let g = ptxp_ui::glyphs();
    let yes = |b: bool| if b { g.ok } else { "off" };
    let files = if p.files.is_empty() {
        "no files".to_string()
    } else {
        let w = match (p.write, p.write_files.is_empty()) {
            (false, _) => "read".to_string(),
            (true, true) => "read/write".to_string(),
            (true, false) => format!("read, write to {}", p.write_files.join(", ")),
        };
        format!("files {} ({w})", p.files.join(", "))
    };
    let clip = match (p.clipboard, p.paste) {
        (true, true) => g.ok.to_string(),
        (true, false) => "copy only".to_string(),
        (false, _) => "off".to_string(),
    };
    format!("linked to {} ({os}) as {} · {files} · open {} · clipboard {clip} · exec {}", s("hostname"), s("user"), yes(p.open), if p.exec { "on" } else { "off" })
}

// ── image, doctor, machine ───────────────────────────────────────────────────

/// What the box image carries (`ptxp image -o json`), from docs "The box image".
pub const BAKED: &[&str] = &[
    "ubuntu 26.04", "node 22", "bun 1.4.3", "pnpm (corepack, packageManager)", "go", "uv", "python 3", "rust", "build-essential", "clang", "cmake", "docker", "git", "git-lfs", "gh", "delta",
    "ripgrep", "fd", "fzf", "bat", "eza", "zoxide", "jq", "tmux", "zsh", "neovim", "aws", "postgresql-client", "redis-tools", "playwright deps", "claude", "codex", "opencode", "pi",
    "cloudflared", "gitleaks", "dotenvx", "pt-postgres",
];

async fn image_cmd(g: &Global, rebuild: bool) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task("Machine image");
    let list: Value = c.client.get("/v1/templates").query("name", spec::TEMPLATE).query("limit", 200).send().await?;
    let rows: Vec<Value> = list.get("rows").or_else(|| list.get("data")).or_else(|| list.get("templates")).and_then(|r| r.as_array()).cloned().or_else(|| list.as_array().cloned()).unwrap_or_default();
    let ready = rows.iter().filter(|t| t["name"] == spec::TEMPLATE).find(|t| t["state"] == "ready").cloned();
    let detail = match &ready {
        Some(t) => c.client.get(format!("/v1/templates/{}", t["id"].as_str().unwrap_or(""))).send::<Value>().await.ok(),
        None => None,
    };
    let rev = detail.as_ref().and_then(image::template_rev);
    let stale = rev.as_deref() != Some(image::TEMPLATE_REV);
    if rebuild {
        tk.set("building (a few minutes)");
        if let Err(e) = boxes::ensure_template(&c, &image::template_spec(), true, &tk).await {
            tk.fail(&short(&e));
            ui.finish();
            return Err(e);
        }
        tk.ok(Some(&format!("{} rev {} ready", spec::TEMPLATE, image::TEMPLATE_REV)));
    } else {
        match (&ready, stale) {
            (None, _) => tk.warn("not built yet (onboarding builds it, or ptxp image --rebuild)"),
            (Some(_), true) => tk.warn(&format!("rev {} is older than this ptxp's rev {}: ptxp image --rebuild", rev.as_deref().unwrap_or("?"), image::TEMPLATE_REV)),
            (Some(_), false) => tk.ok(Some(&format!("{} rev {} ready", spec::TEMPLATE, image::TEMPLATE_REV))),
        }
    }
    ui.finish();
    if g.output == Output::Json {
        let base = detail.as_ref().and_then(|d| d.get("image").cloned()).unwrap_or(Value::Null);
        json(&json!({ "template": spec::TEMPLATE, "ready": ready.is_some() || rebuild, "rev": if rebuild { Some(image::TEMPLATE_REV.to_string()) } else { rev }, "current_rev": image::TEMPLATE_REV, "stale": stale && !rebuild, "base_image": base, "baked": BAKED }))?;
    }
    Ok(0)
}

async fn doctor_cmd(g: &Global, name: Option<String>, fix: bool) -> anyhow::Result<i32> {
    // Every stage has a budget: past it, one row names the stage that
    // stalled, and the rest still print (2026-12-29: the doctor sat until
    // Ctrl-C at 28 s while the link was broken, saying nothing).
    const LOCAL: Duration = Duration::from_secs(15);
    const API: Duration = Duration::from_secs(30);
    const WAKE: Duration = Duration::from_secs(180);
    // This computer first, with no network: it is checked (and with --fix
    // repaired) even while Platinum, the box or the network is down.
    let (local, mut repaired) = doctor::off_thread(move || crate::selfheal::local(fix), LOCAL).unwrap_or_else(|| {
        (vec![doctor::stalled("This computer", LOCAL, "ptxp link --stop, then ptxp doctor again (this computer's own checks, the link's status among them, did not finish)")], Vec::new())
    });
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task("Checking");
    let r: anyhow::Result<Vec<doctor::CheckResult>> = async {
        let c = ctx(g)?;
        tk.set("Platinum: finding the machine");
        let b = match doctor::within("Platinum", API, "ptxp status   (can this computer reach Platinum?)", boxes::must(&c, name.as_deref())).await {
            Ok(b) => b?,
            Err(row) => return Ok(vec![row]),
        };
        // A box that does not answer is one row with its fix, never minutes
        // of spinner ending in "did not answer in time".
        if b.is_running()
            && (crate::restart::known_silent(&b) || !crate::restart::answers(&c, &b).await)
        {
            let e = crate::restart::not_answering(&b);
            let hint = e
                .downcast_ref::<CliError>()
                .and_then(|c| c.hint.clone())
                .unwrap_or_default();
            return Ok(vec![doctor::CheckResult {
                check: "Your computer".into(),
                ok: false,
                detail: crate::ui::short(&e),
                fix: hint,
            }]);
        }
        tk.set(&format!("{}: waking it", b.name));
        let b = match doctor::within("Waking the machine", WAKE, &format!("ptxp status; ptxp restart {}", b.name), boxes::wake(&c, b.clone())).await {
            Ok(b) => b?,
            Err(row) => return Ok(vec![row]),
        };
        // The box's checks run at once (doctor::script): one check's limit, plus the exec.
        let budget = doctor::BOX_BUDGET + Duration::from_secs(20);
        let on_box = |what: &str| format!("{what} on {}", b.name);
        let restart = format!("ptxp restart {}   (if it stalls again)", b.name);
        tk.set(&format!("{}: every check at once (at most {} s)", b.name, budget.as_secs()));
        let rows = match doctor::within(&on_box("Checks"), budget, &restart, doctor::run(&c, &b)).await {
            Ok(r) => r?,
            Err(row) => return Ok(vec![row]),
        };
        if !fix {
            return Ok(rows);
        }
        // --fix: the repairs, then every check again.
        tk.set(&format!("{}: repairing", b.name));
        match doctor::within(&on_box("Repairs"), budget, &restart, doctor::fix(&c, &b, &rows)).await {
            Ok(r) => repaired.extend(r?),
            Err(row) => return Ok(vec![row]),
        }
        tk.set(&format!("{}: checking again", b.name));
        match doctor::within(&on_box("Checks"), budget, &restart, doctor::run(&c, &b)).await {
            Ok(r) => r,
            Err(row) => Ok(vec![row]),
        }
    }
    .await;
    tk.clear();
    ui.finish();
    // A failure to reach the box is a row too: the local rows still print.
    let remote = match r {
        Ok(rows) => rows,
        Err(e) => {
            let (line, hint) = match e.downcast_ref::<CliError>() {
                Some(c) => (c.message.clone(), c.hint.clone()),
                None => crate::diagnose(&e).unwrap_or_else(|| (crate::ui::short(&e), None)),
            };
            vec![doctor::CheckResult {
                check: "Your computer".into(),
                ok: false,
                detail: line,
                fix: hint.unwrap_or_default(),
            }]
        }
    };
    let named: Vec<String> = remote.iter().map(|r| r.check.clone()).collect();
    let rows: Vec<doctor::CheckResult> = local
        .into_iter()
        .filter(|l| !named.contains(&l.check))
        .chain(remote)
        .collect();
    if g.output == Output::Json {
        if fix {
            json(&json!({ "repaired": repaired, "checks": rows }))?;
        } else {
            json(&rows)?;
        }
    } else {
        for l in &repaired {
            let _ = ptxp_ui::eprintln_above(&format!("  {} {l}", paint(Tone::Accent, ptxp_ui::glyphs().ok)));
        }
        if !repaired.is_empty() {
            let _ = ptxp_ui::eprintln_above("");
        }
        let caps = ptxp_ui::caps();
        let arrow = ptxp_ui::glyphs().arrow;
        for r in &rows {
            let s = if r.ok { Step::ok(r.check.clone()).detail(r.detail.clone()) } else { Step::fail(r.check.clone()).detail(r.detail.clone()) };
            // Failures in full, wrapped under their detail, and the command that fixes each.
            for l in s.render_rows(caps, 16) {
                let _ = ptxp_ui::eprintln_above(&l);
            }
            if !r.ok && !r.fix.is_empty() {
                let _ = ptxp_ui::eprintln_above(&format!("  {:<18}  {} {}", "", paint(Tone::Dim, arrow), r.fix));
            }
        }
        let bad = rows.iter().filter(|r| !r.ok).count();
        let ok = rows.len() - bad;
        let summary = if bad == 0 { format!("{ok} ok") } else { format!("{ok} ok · {bad} need{} attention", if bad == 1 { "s" } else { "" }) };
        let _ = ptxp_ui::eprintln_above("");
        let _ = ptxp_ui::eprintln_above(&format!("  {summary}"));
    }
    Ok(if rows.iter().all(|r| r.ok) { 0 } else { 1 })
}

async fn verify_cmd(g: &Global, name: Option<String>, fix: bool) -> anyhow::Result<i32> {
    // --fix: this computer's own repairs first (files, hook, install, link).
    if fix {
        let (_, repaired) = crate::selfheal::local(true);
        if !silent(g) && g.output != Output::Json {
            for l in &repaired {
                let _ = ptxp_ui::eprintln_above(&format!(
                    "  {} {l}",
                    paint(Tone::Accent, ptxp_ui::glyphs().ok)
                ));
            }
        }
    }
    let c = ctx(g)?;
    let ui = Ui::new(silent(g), false, None);
    let r = async {
        let b = boxes::wake(&c, boxes::must(&c, name.as_deref()).await?).await?;
        crate::verify::run(&c, &b, fix, if fix { crate::verify::MAX_ROUNDS } else { 1 }, &ui).await
    }
    .await;
    ui.finish();
    let rep = r?;
    if g.output == Output::Json {
        let mut v = serde_json::to_value(&rep)?;
        v["user_actions"] = serde_json::to_value(rep.user_actions())?;
        json(&v)?;
    } else {
        let caps = ptxp_ui::caps();
        let arrow = ptxp_ui::glyphs().arrow;
        for r in &rep.rows {
            let label = if r.scope == "box" { r.check.clone() } else { format!("{} · {}", r.scope, r.check) };
            let s = if r.ok { Step::ok(label).detail(r.detail.clone()) } else { Step::fail(label).detail(r.detail.clone()) };
            for l in s.render_rows(caps, 24) {
                let _ = ptxp_ui::eprintln_above(&l);
            }
            for x in &r.repaired {
                let _ = ptxp_ui::eprintln_above(&format!("  {:<26}  {} {}", "", paint(Tone::Dim, "repaired:"), x));
            }
            if !r.ok && !r.action.is_empty() {
                let _ = ptxp_ui::eprintln_above(&format!("  {:<26}  {} {}", "", paint(Tone::Dim, arrow), r.action));
            }
        }
        // Not failures: the link shifts these ports here (the plan listed them too).
        for pc in &rep.port_collisions {
            let _ = ptxp_ui::eprintln_above(&format!("  {} {}", paint(Tone::Warn, "!"), crate::verify::collision_line(pc)));
        }
        let bad = rep.rows.iter().filter(|r| !r.ok).count();
        let _ = ptxp_ui::eprintln_above("");
        let _ = ptxp_ui::eprintln_above(&format!("  {} ok{} · {} round{}", rep.rows.len() - bad, if bad == 0 { String::new() } else { format!(" · {bad} left for you") }, rep.rounds, if rep.rounds == 1 { "" } else { "s" }));
    }
    Ok(if rep.ok { 0 } else { 1 })
}

async fn upgrade_cmd(g: &Global, name: Option<String>) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task("Upgrading");
    let r = async {
        let b = boxes::wake(&c, boxes::must(&c, name.as_deref()).await?).await?;
        crate::verify::upgrade(&c, &b, &tk).await
    }
    .await;
    match &r {
        Ok(u) => tk.ok(Some(&format!("{}: image rev {} → {} · {}", u.box_name, if u.from.is_empty() { "?" } else { &u.from }, u.rev, ptxp_ui::fmt_duration(Duration::from_millis(u.ms))))),
        Err(e) => tk.fail(&short(e)),
    }
    ui.finish();
    let u = r?;
    if g.output == Output::Json {
        json(&u)?;
    }
    Ok(0)
}

async fn save(g: &Global, name: Option<String>, list: bool) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    if list {
        let m = machine::read(&c).await?;
        let versions = m.as_ref().map(|m| m.versions.clone()).unwrap_or_default();
        if g.output == Output::Json {
            json(&json!({ "volume": machine::machine_volume(), "versions": versions }))?;
        } else if versions.is_empty() {
            ptxp_ui::note("nothing saved yet: ptxp save keeps your computer's whole disk as your saved setup");
        } else {
            let mut t = Table::new(["version", "saved", "", "commit"]);
            for v in &versions {
                t.row([v.version.clone(), v.at.clone().unwrap_or_default().chars().take(16).collect(), if v.current { "← new boxes start here".into() } else { String::new() }, v.commit_id.chars().take(12).collect()]);
            }
            out(&nl(t.render(&out_caps())))?;
        }
        return Ok(0);
    }
    let b = boxes::must(&c, name.as_deref()).await?;
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task(format!("Saving {}", b.name));
    let r = machine::save(&c, &b, &tk).await;
    let (s, nb) = match r {
        Ok(x) => x,
        Err(e) => {
            tk.fail(&short(&e));
            ui.finish();
            return Err(e);
        }
    };
    if s.first {
        tk.set("setting up");
        if let Err(e) = setup::setup_box(&c, &nb, &tk).await {
            tk.warn(&short(&e));
        }
        // A new sandbox under the same name.
        relink(g, &nb.name);
    }
    tk.ok(Some(&format!("{} · new boxes and scale start from it", s.version)));
    ui.finish();
    if g.output == Output::Json {
        json(&s)?;
    }
    Ok(0)
}

async fn restore(g: &Global, version: &str, name: Option<String>, yes: bool) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let target = match &name {
        Some(n) => Some(boxes::must(&c, Some(n)).await?),
        None => None,
    };
    if !yes && !confirm(g, &format!("reset {} to {version}? what it installed since is gone (the home is kept)", target.as_ref().map_or("your computer", |b| b.name.as_str())), false)? {
        return Ok(1);
    }
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task(format!("Restoring {version}"));
    let r = machine::restore(&c, version, target, &tk).await;
    let (v, b) = match r {
        Ok(x) => x,
        Err(e) => {
            tk.fail(&short(&e));
            ui.finish();
            return Err(e);
        }
    };
    if let Some(b) = &b {
        tk.set("setting up");
        let _ = setup::setup_box(&c, b, &tk).await;
        relink(g, &b.name);
    }
    tk.ok(Some(&match &b {
        Some(b) => format!("{} is at {}; new boxes start from it", b.name, v.version),
        None => format!("new boxes start from {}", v.version),
    }));
    ui.finish();
    if g.output == Output::Json {
        json(&json!({ "version": v.version, "tag": v.tag, "box": b.as_ref().map(|b| b.name.clone()) }))?;
    }
    Ok(0)
}

// ── login ────────────────────────────────────────────────────────────────────

async fn login(g: &Global, a: LoginArgs) -> anyhow::Result<i32> {
    let s = config::resolve(&overrides(g)?);
    let token = match a.token.as_deref() {
        Some("-") => Some(auth::read_token_stdin()?),
        Some(_) => return Err(CliError::new("a key is never an argument").hint("ptxp login --token -   (reads it from stdin)").code(2).into()),
        None => None,
    };
    let ui = Ui::new(silent(g), false, None);
    let tk = ui.task("Signing in");
    let o = auth::LoginOpts {
        org: a.org,
        no_browser: a.no_browser,
        token,
        no_input: g.no_input,
        remember_urls: g.api_url.is_some() || g.lane.is_some(),
        recorder: ptxp_metrics::api::api_recorder(),
        ..Default::default()
    };
    let paste = |q: &str| ui.pause(|| ptxp_ui::prompt::secret(q)).map_err(|e| std::io::Error::other(e.to_string()));
    let r = auth::login(&s, &o, &tk, &paste).await;
    match &r {
        Ok(l) => tk.ok(Some(&format!("{} · {} · {}", l.user, l.org, l.api_url))),
        Err(e) => tk.fail(&short(e)),
    }
    ui.finish();
    let l = r?;
    if g.output == Output::Json {
        json(&l)?;
    }
    Ok(0)
}

async fn logout(g: &Global, everywhere: bool) -> anyhow::Result<i32> {
    let s = config::resolve(&overrides(g)?);
    // Signed out: no box keeps reaching this computer's files, clipboard or ports.
    let links = ptxp_link::daemon::stop_all();
    let mut box_key = None;
    let mut removed_copies = 0;
    if everywhere {
        // Every box key of this user, by the api-keys list (any computer's,
        // any home); a home's copy goes only once its key no longer works.
        if let Ok(c) = ctx(g) {
            let mut homes = vec![spec::home_volume()];
            for b in cache::all() {
                let h = b.home_volume();
                if !homes.contains(&h) {
                    homes.push(h);
                }
            }
            box_key = Some(match onboard::revoke_box_keys(&c, &homes).await {
                Ok((n, 0)) => format!("{} revoked", onboard::plural(n as u64, "box key")),
                Ok((n, f)) => format!("{n} revoked, {f} not (ptxp logout --everywhere again)"),
                Err(e) => format!("not revoked: {}", short(&e)),
            });
            for h in homes {
                if onboard::remove_dead_box_key(&c, &h).await.unwrap_or(false) {
                    removed_copies += 1;
                }
            }
        }
    }
    let r = auth::logout(&s, true).await?;
    if g.output == Output::Json {
        let mut v = serde_json::to_value(&r)?;
        v["box_key"] = json!(box_key);
        v["box_key_copies_removed"] = json!(removed_copies);
        v["links_stopped"] = json!(links);
        json(&v)?;
    } else {
        let what = match (&r.revoked, r.removed) {
            (Some(_), true) => "this computer's key revoked and removed".to_string(),
            (None, true) => format!("key removed{}", r.revoke_error.as_deref().map(|e| format!(" (not revoked: {e})")).unwrap_or_default()),
            _ => "no key stored for this profile".to_string(),
        };
        step_ok(g, "Signed out", what, None);
        if !links.is_empty() {
            step_ok(g, "Link", format!("stopped ({}): boxes no longer reach this computer", links.join(", ")), None);
        }
        match box_key {
            Some(k) => step_ok(g, "Machine keys", k, None),
            None => ptxp_ui::note("your boxes keep their own key (30 days at most): ptxp logout --everywhere revokes it"),
        }
        if r.env_key {
            ptxp_ui::note("PLATINUM_API_KEY is still set in this shell");
        }
    }
    Ok(0)
}

// ── bench, update ────────────────────────────────────────────────────────────

/// The bench's hooks: the product's own box setup, link, fork, save,
/// reference boots, scan, home upload and windows (this binary in a pty).
struct Hooks {
    /// Global flags a child `ptxp attach` needs (the same profile and API).
    child_args: Vec<String>,
}

impl Hooks {
    fn new(g: &Global) -> Hooks {
        let mut child_args = Vec::new();
        for (flag, v) in [("--profile", &g.profile), ("--api-url", &g.api_url), ("--lane", &g.lane)] {
            if let Some(v) = v {
                child_args.extend([flag.to_string(), v.clone()]);
            }
        }
        Hooks { child_args }
    }
}

/// The path of the last window on `box_name`: its `attach.prompt` event's `via`.
fn last_via(box_name: &str) -> Option<String> {
    let text = std::fs::read_to_string(ptxp_metrics::state_dir().join("metrics.jsonl")).ok()?;
    text.lines().rev().take(2000).filter_map(|l| serde_json::from_str::<Value>(l).ok()).find(|e| e["op"] == "attach.prompt" && e["box"] == box_name).and_then(|e| e["attrs"]["via"].as_str().map(String::from))
}

/// The passwd entry's home: the bench uploads a HOME only when it is not this.
fn real_home() -> Option<PathBuf> {
    // SAFETY: getpwuid's static storage, copied at once.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        (!pw.is_null() && !(*pw).pw_dir.is_null()).then(|| PathBuf::from(std::ffi::CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned()))
    }
}

type HookFut<'a, T> = ptxp_metrics::bench::BoxFut<'a, anyhow::Result<T>>;

impl ptxp_metrics::bench::Hooks for Hooks {
    fn window<'a>(&'a self, b: &'a DevBox, way: ptxp_metrics::bench::WindowWay, keys: usize) -> Option<HookFut<'a, ptxp_metrics::bench::WindowStat>> {
        use ptxp_metrics::bench::WindowWay;
        Some(Box::pin(async move {
            let exe = std::env::current_exe()?;
            let mut args = self.child_args.clone();
            args.extend(["attach".into(), "--from-hook".into(), b.name.clone()]);
            if way == WindowWay::Uncached {
                cache::forget(&b.name);
            }
            let env: &[(&str, &str)] = if way == WindowWay::CachedApi { &[("PT_LINK_TERM", "0")] } else { &[] };
            let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            let r = tokio::task::spawn_blocking(move || {
                let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                crate::window::measure(&exe, &args, &env, keys)
            })
            .await?;
            cache::remember(b);
            let w = r?;
            Ok(ptxp_metrics::bench::WindowStat { first_byte_ms: w.first_byte_ms, prompt_ms: w.prompt_ms, echo_us: w.echo_us, lost: w.lost, via: last_via(&b.name) })
        }))
    }
    fn fork<'a>(&'a self, ctx: &'a Ctx, from: &'a DevBox, name: &'a str) -> Option<HookFut<'a, DevBox>> {
        Some(Box::pin(machine::fork_box(ctx, from, name, &boxes::Kind::Extra)))
    }
    fn save<'a>(&'a self, ctx: &'a Ctx, b: &'a DevBox, machine_vol: &'a str) -> Option<HookFut<'a, DevBox>> {
        Some(Box::pin(async move {
            // The bench's own machine volume, never the user's (machine_volume() reads it).
            std::env::set_var("PTXP_MACHINE_VOLUME", machine_vol);
            let (_, nb) = machine::save(ctx, b, &ptxp_ui::Quiet).await?;
            Ok(nb)
        }))
    }
    fn boot_reference<'a>(&'a self, ctx: &'a Ctx, machine_vol: &'a str, name: &'a str, home: &'a str, size: spec::Size) -> Option<HookFut<'a, DevBox>> {
        Some(Box::pin(async move { machine::boot_from(ctx, machine_vol, machine::REF, name, size, home, "reference", &boxes::Kind::Extra).await }))
    }
    fn upload_home<'a>(&'a self, ctx: &'a Ctx, volume: &'a str, cold: bool) -> Option<HookFut<'a, ptxp_metrics::bench::HomeUpload>> {
        Some(Box::pin(async move {
            use ptxp_move::kinds::{registry, this_os, GenSource};
            let home = ptxp_api::paths::home();
            let real = real_home();
            if real.is_none() || real.as_deref().and_then(|r| r.canonicalize().ok()) == home.canonicalize().ok() {
                return Err(CliError::new("--upload-home uploads HOME, and HOME is your real home").hint("run the bench with HOME set to a fixture home").code(2).into());
            }
            let h = home.clone();
            let (items, _) = tokio::task::spawn_blocking(move || {
                let found = ptxp_move::scan::scan(&h, HistoryWindow::default());
                let ids: Vec<KindId> = found.iter().filter(|f| f.default_on).map(|f| f.kind).collect();
                let kinds: Vec<_> = registry(this_os()).into_iter().filter(|k| ids.contains(&k.id)).collect();
                // Values from outside HOME (the keychain, gh) are this
                // computer's real logins: never read for a bench.
                let read = |g: &ptxp_move::kinds::Generated, h: &std::path::Path| match g.source {
                    GenSource::Keychain(_) | GenSource::GhHosts => None,
                    _ => ptxp_move::collect::read(g, h),
                };
                ptxp_move::home::plan(&h, &kinds, HistoryWindow::default(), ptxp_metrics::time::now_ms(), &read)
            })
            .await?;
            let bytes: u64 = items.iter().map(|i| i.size()).sum();
            let files = items.len() as u64;
            let cache_path = ptxp_metrics::state_dir().join(format!("bench-hashes-{volume}.json"));
            if cold {
                let _ = std::fs::remove_file(&cache_path);
            }
            let vol = ptxp_api::volumes::Volume::open(&ctx.client, volume).await?;
            // As onboarding uploads the home (ptxp_move::home::migrate).
            let opts = ptxp_api::volumes::UploadOpts { overwrite: true, hash_cache: Some(cache_path.clone()), skip_unchanged: true, ..Default::default() };
            let r = vol.upload(ptxp_move::home::uploader(items), opts, &ptxp_ui::Quiet).await;
            if !cold {
                let _ = std::fs::remove_file(&cache_path);
            }
            let r = r?;
            let p = r.phases;
            let phases = [("list", p.list_ms), ("hash", p.hash_ms), ("plan", p.plan_ms), ("blocks", p.blocks_ms), ("commit", p.commit_ms)].into_iter().filter(|(_, v)| *v > 0).map(|(k, v)| (k.to_string(), v)).collect();
            Ok(ptxp_metrics::bench::HomeUpload { files, bytes, sent_bytes: r.uploaded_bytes, wire_bytes: r.wire_bytes, skipped: r.skipped as u64, phases })
        }))
    }
    fn setup<'a>(&'a self, ctx: &'a Ctx, b: &'a DevBox) -> Option<ptxp_metrics::bench::BoxFut<'a, anyhow::Result<()>>> {
        Some(Box::pin(async move { setup::setup_box(ctx, b, &ptxp_ui::Quiet).await.map(drop) }))
    }
    fn link<'a>(&'a self, _ctx: &'a Ctx, b: &'a DevBox) -> Option<ptxp_metrics::bench::BoxFut<'a, anyhow::Result<()>>> {
        Some(Box::pin(async move {
            // The daemon finds the box by name in the cache (it is on the bench's home).
            cache::remember(b);
            ptxp_link::daemon::ensure(&b.name)?;
            // Up = the box's ports forward: what attach and onboarding leave running.
            let until = Instant::now() + Duration::from_secs(30);
            while !ptxp_link::daemon::ports_live(&b.name).await {
                anyhow::ensure!(Instant::now() < until, "the link to {} did not come up in 30 s", b.name);
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Ok(())
        }))
    }
    fn unlink<'a>(&'a self, _ctx: &'a Ctx, b: &'a DevBox) -> Option<ptxp_metrics::bench::BoxFut<'a, anyhow::Result<()>>> {
        Some(Box::pin(async move {
            ptxp_link::daemon::stop(&b.name)?;
            Ok(())
        }))
    }
    fn scan<'a>(&'a self) -> Option<ptxp_metrics::bench::BoxFut<'a, anyhow::Result<ptxp_metrics::bench::ScanStat>>> {
        Some(Box::pin(async move {
            let f = tokio::task::spawn_blocking(|| ptxp_move::scan::scan(&ptxp_api::paths::home(), HistoryWindow::default())).await?;
            Ok(ptxp_metrics::bench::ScanStat { files: f.iter().map(|k| k.files).sum(), kinds: f.len() as u64 })
        }))
    }
}

async fn bench(g: &Global, a: BenchArgs) -> anyhow::Result<i32> {
    use ptxp_metrics::bench;
    let c = ctx(g)?;
    let suite = bench::Suite::parse(&a.suite).ok_or_else(|| CliError::new(format!("{:?} is not a suite", a.suite)).hint("--suite quick|full|home").code(2))?;
    let opts = bench::BenchOpts {
        suite,
        boxes: a.boxes,
        prefix: a.prefix,
        home: a.home,
        keys: a.keys,
        keep: a.keep,
        scale: a.scale,
        upload_mib: a.upload_mib,
        upload_home: a.upload_home,
        windows: a.windows,
        ..Default::default()
    };
    opts.check()?;
    // Everything the suite runs through the product (setup, save's manifest
    // entry, the machine volume's name) reads the home from here: the bench's
    // test home, never the user's.
    std::env::set_var("PT_HOME_VOLUME", &opts.home);
    let ui = Ui::new(silent(g), true, Some(format!("bench · {} · {}", suite.as_str(), c.client.api_url())));
    let tk = ui.task("Benchmark");
    let r = bench::run(&c, &opts, &Hooks::new(g), &tk).await;
    let report = match r {
        Ok(r) => r,
        Err(e) => {
            tk.fail(&short(&e));
            ui.finish();
            return Err(e);
        }
    };
    tk.ok(Some(&format!("{} rows · {} failed", report.rows.len(), report.failed())));
    let cwd = std::env::current_dir().unwrap_or_default();
    let dir = a.out.map(PathBuf::from).or_else(|| bench::reports_dir(&cwd)).unwrap_or_else(|| ptxp_metrics::state_dir().join("reports"));
    let md = bench::write_report(&dir, &report)?;
    let trend = a.trend.map(PathBuf::from).unwrap_or_else(|| dir.join("trend.md"));
    let regressions = ptxp_metrics::trend::append(&trend, &report)?;
    ui.note(&format!("report {} · {} regression{}", md.display(), regressions.len(), if regressions.len() == 1 { "" } else { "s" }));
    ui.finish();
    if g.output == Output::Json {
        json(&bench::json(&report, &regressions))?;
    } else {
        out(&bench::markdown(&report))?;
    }
    Ok(if !regressions.is_empty() { 3 } else if report.failed() > 0 { 1 } else { 0 })
}

#[cfg(test)]
mod tests {
    #[test]
    fn work_never_borrows_the_machine_disks_size_or_growth() {
        let root = ptxp_api::root_disk::RootDisk::from_sandbox(&serde_json::json!({ "root_disk": { "volume_id": "vol_r", "mount_id": "m", "state": "mounted", "saved_at": null, "unsaved_bytes": 0, "warning": null, "size_gb": 300, "autogrow_max_gb": 500, "free_bytes": 206_000_000_000u64 } })).unwrap();
        let d = super::machine_disk_text(&root.size_line().unwrap());
        assert!(d.starts_with("machine (OS and tools) 300 GB") && d.contains("grows by itself"), "{d}");
        // /work as the API reports it today: no size, no growth.
        let bare = ptxp_api::root_disk::RootDisk::from_sandbox(&serde_json::json!({ "root_disk": { "volume_id": "vol_w", "mount_id": "m", "state": "mounted", "saved_at": null, "unsaved_bytes": 0, "warning": null } })).unwrap();
        let w = super::work_volume_text(&bare);
        assert_eq!(w, "vol_w at /work, this machine's own volume");
        // With its own figures: those, and still no growth sentence.
        let sized = ptxp_api::root_disk::RootDisk::from_sandbox(&serde_json::json!({ "root_disk": { "volume_id": "vol_w", "mount_id": "m", "state": "mounted", "saved_at": null, "unsaved_bytes": 0, "warning": null, "size_gb": 98, "free_bytes": 7_800_000_000u64, "autogrow_max_gb": 500 } })).unwrap();
        let w = super::work_volume_text(&sized);
        assert!(w.ends_with("· 98 GB, 7.8 GB free") && !w.contains("grows") && !w.contains("300"), "{w}");
    }

    use super::*;

    /// `ptxp local exec -- zsh -lc 'supabase stop'` ran `zsh -lc supabase stop`:
    /// the words were joined unquoted. Each word now reaches the shell as given.
    #[test]
    fn a_command_line_keeps_each_word() {
        let w = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(super::command_line(&w(&["supabase stop --all"])), "supabase stop --all", "one argument is a script");
        assert_eq!(super::command_line(&w(&["zsh", "-lc", "supabase stop"])), "zsh -lc 'supabase stop'");
        assert_eq!(super::command_line(&w(&["ls", "/tmp/a b", "it's", ""])), "ls '/tmp/a b' 'it'\\''s' ''");
        let out = std::process::Command::new("sh").arg("-c").arg(super::command_line(&w(&["printf", "%s|", "a b", "c"]))).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "a b|c|");
    }

    /// `ptxp local exec -- ls ~/Projects` on a box: the box's shell made it
    /// /home/dev/Projects. On the computer it is its own home.
    #[test]
    fn the_box_home_in_a_local_command_is_the_computers() {
        let w = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(super::local_command_line(&w(&["ls", "/home/dev/Projects", "/home/dev", "/home/devx", "a b"])), "ls \"$HOME\"'/Projects' \"$HOME\" /home/devx 'a b'");
        let line = super::local_command_line(&w(&["printf", "%s|", "/home/dev/My Files", "/home/dev"]));
        let out = std::process::Command::new("sh").arg("-c").arg(&line).env("HOME", "/Users/me").output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "/Users/me/My Files|/Users/me|", "{line}");
        assert_eq!(super::local_command_line(&w(&["ls ~/x"])), "ls ~/x", "a script is left to the computer's shell");
        assert_eq!((super::local_cwd("/home/dev/app"), super::local_cwd("/home/dev"), super::local_cwd("/Users/me/app")), ("~/app".into(), "~".into(), "/Users/me/app".into()));
    }

    #[test]
    fn status_warns_when_the_box_runs_an_older_ptxp() {
        let b = |v: &str| ptxp_api::build::Build::parse_version_line(&format!("ptxp {v}")).unwrap();
        let w = box_build_lag("main2", Some(&b("0.1.0")), &b("0.2.4179")).expect("main2's 2026-10-27 build lags");
        assert!(w.contains("0.1.0") && w.contains("0.2.4179"), "{w}");
        assert_eq!(box_build_lag("main2", Some(&b("0.2.4179")), &b("0.2.4179")), None);
        assert_eq!(box_build_lag("main2", Some(&b("0.2.4200")), &b("0.2.4179")), None, "a newer box is not behind");
        assert_eq!(box_build_lag("main2", None, &b("0.2.4179")), None, "not known yet: nothing said");
    }

    #[test]
    fn sessions_parse_and_reopen() {
        let (boot, s) = parse_sessions("abc-123\ntab-a1\t/work/x\nweird name\t/x\ntab-b2\t/home/dev\n");
        assert_eq!(boot, "abc-123");
        assert_eq!(s, [("tab-a1".to_string(), "/work/x".to_string()), ("tab-b2".to_string(), "/home/dev".to_string())]);
        let sc = reopen_script(&s);
        let o = std::process::Command::new("sh").arg("-n").arg("-c").arg(&sc).output().unwrap();
        assert!(o.status.success());
        assert!(sc.contains("ptxp hold tab-a1 --spawn --dir '\\''/work/x'\\''"), "{sc}");
    }

    #[test]
    fn the_disk_line_says_what_the_box_cleaned_and_what_to_do_when_full() {
        use serde_json::json;
        let b = |pct: u32| {
            DevBox::from_sandbox(&json!({"id":"sbx_1","name":"box-main","state":"running","root_disk":{"volume_id":"v","mount_id":"m","state":"mounted",
                "size_gb": 500, "max_gb": 500, "autogrow_max_gb": 500, "used_pct": pct, "free_bytes": 40_000_000_000u64}}))
            .unwrap()
        };
        let cleaned = Some("cleaned 12 finished worktrees, 9.6 GB, 2 h ago".to_string());
        assert_eq!(super::disk_line(&b(60), cleaned.clone()).unwrap(), "disk  main  500 GB, 40.0 GB free · at its largest size · cleaned 12 finished worktrees, 9.6 GB, 2 h ago");
        assert_eq!(
            super::disk_line(&b(93), None).unwrap(),
            "disk  main  500 GB, 40.0 GB free · at its largest size · 93% used: `ptxp doctor main --fix` cleans it now"
        );
        let old = DevBox::from_sandbox(&json!({"id":"sbx_2","name":"box-old","state":"running"})).unwrap();
        assert_eq!(super::disk_line(&old, None), None, "an older API and nothing cleaned: no line");
        assert_eq!(super::disk_line(&old, cleaned).unwrap(), "disk  old  cleaned 12 finished worktrees, 9.6 GB, 2 h ago");
    }

    #[test]
    fn the_computer_line_says_what_it_cost_today() {
        let mut c = Computer { state: "running", cpu: 16, ram_mb: 65536, machines: 1, usd_per_hour: 1.21, primary: None, today_usd: Some(14.5) };
        assert_eq!(computer_line(&c), "running · 16 CPU · 64 GB · 1 machine · $1.21/h · $14.50 today");
        c.state = "asleep";
        assert_eq!(computer_line(&c), "asleep · your next window wakes it · $0.00/h · $14.50 today");
        c.today_usd = None;
        assert_eq!(computer_line(&c), "asleep · your next window wakes it · $0.00/h");
    }

    #[test]
    fn status_warns_per_box_whose_disk_is_not_saving() {
        use serde_json::json;
        let v2 = DevBox::from_sandbox(&json!({"id":"sbx_9","name":"box-v2","state":"running",
            "root_disk":{"volume_id":"v","mount_id":"m","state":"mounted","saved_at":null,"unsaved_bytes":0,"warning":null},
            "work_disk":{"volume_id":"vol_w","mount_id":"vm_w","path":"/work","state":"unflushed","saved_at":null,"unsaved_bytes":2048,"warning":{"code":"unflushed","message":"x","detail":null}},
            "scratch_disk":{"size_gb":100,"allocated_bytes":12884901888u64,"host_id":"h","state":"present","expires_at":null}})).unwrap();
        assert!(disk_warning(&v2).unwrap().starts_with("work volume still saving"), "{:?}", disk_warning(&v2));
        let line = disk_line(&v2, None).unwrap();
        assert!(line.contains("work volume vol_w") && line.contains("scratch 100 GB, 12.9 GB used (never saved)"), "{line}");
        let ok = DevBox::from_sandbox(&json!({"id":"sbx_1","name":"box-main","state":"running","root_disk":{"volume_id":"v","mount_id":"m","state":"mounted","saved_at":null,"unsaved_bytes":0,"warning":null}})).unwrap();
        let old = DevBox::from_sandbox(&json!({"id":"sbx_2","name":"box-old","state":"running"})).unwrap();
        let bad = DevBox::from_sandbox(&json!({"id":"sbx_3","name":"box-api","state":"running","root_disk":{"volume_id":"v","mount_id":"m","state":"mounted",
            "saved_at":"2020-01-01T00:43:00Z","unsaved_bytes":14_600_000_000u64,"warning":{"code":"tree_too_large","message":"m","detail":"d"}}})).unwrap();
        assert_eq!(
            super::disk_warnings(&[ok.clone(), old, bad.clone()]),
            ["api: disk not saving since 2020-01-01 00:43 UTC (14.6 GB unsaved): the folder tree is too large to save — delete files (node_modules, caches, docker data) to recover; stopping the box now loses these changes"]
        );
        let j = super::pub_box(&bad);
        assert_eq!(j["root_disk"]["warning"]["code"], "tree_too_large");
        assert!(j["disk_warning"].as_str().unwrap().starts_with("disk not saving"));
        assert!(super::pub_box(&ok)["disk_warning"].is_null());
    }

    #[test]
    fn names() {
        assert!(check_name("main-1").is_ok() && check_name("e2e_x").is_ok());
        assert!(check_name("-x").is_err() && check_name("a b").is_err() && check_name("").is_err());
    }
}

#[cfg(test)]
mod session_tests {
    #[test]
    fn the_session_listing_is_shell() {
        let o = std::process::Command::new("sh").arg("-n").arg("-c").arg(super::SESSIONS).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert!(super::SESSIONS.contains("hold --list"));
    }
}

/// `ptxp use` (advanced, hidden): no name shows the primary and whether it
/// is pinned; `use <name>` pins it; `use auto` unpins (the primary is then
/// the system's choice again, docs/internal/ptxp-v2.md §11).
async fn use_box(g: &Global, name: Option<String>) -> anyhow::Result<i32> {
    let file = ptxp_api::paths::default_box_file();
    let c = ctx(g)?;
    let list = boxes::list(&c).await?;
    let Some(name) = name else {
        let pin = ptxp_api::primary::pinned();
        let p = ptxp_api::primary::resolve(&list).map(|b| b.name.clone());
        if g.output == Output::Json {
            json(&json!({ "primary": p, "pinned": pin }))?;
        } else {
            let how = match &pin {
                Some(x) if p.as_deref() == Some(x.as_str()) => " (pinned: ptxp use auto unpins)".to_string(),
                Some(x) => format!(" (the pin {x} is not a live machine, so it is ignored)"),
                None => " (chosen automatically)".to_string(),
            };
            out(&format!("{}{how}\n", p.unwrap_or_else(|| "-".into())))?;
        }
        return Ok(0);
    };
    if name == "auto" {
        let _ = std::fs::remove_file(&file);
        let p = ptxp_api::primary::resolve(&list).map(|b| b.name.clone()).unwrap_or_default();
        ptxp_ui::note(&format!("unpinned: new terminals open on your computer's primary ({p}), chosen automatically"));
        return Ok(0);
    }
    match list.iter().find(|b| b.name == name) {
        Some(b) if b.is_retired() => return Err(CliError::new(format!("{name} is retired")).hint("ptxp status -v").code(2).into()),
        Some(_) => {}
        None => return Err(CliError::new(format!("no machine named {name}")).hint("ptxp status -v").code(2).into()),
    }
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::write(&file, format!("{name}\n"))?;
    ptxp_ui::note(&format!("pinned: new terminals and commands open on {name} (ptxp use auto unpins)"));
    Ok(0)
}
