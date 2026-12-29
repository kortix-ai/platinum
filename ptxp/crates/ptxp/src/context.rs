//! `~/.pt/context.md` on a box: what an agent reads before heavy work (the
//! skill's "where am I"). The home is shared, so the file there is a link
//! to this box's own `/run/pt/context.md`, rewritten every 15 s and on every
//! link event by `ptxp agent` (ptxp-link's agent_context.rs). This module
//! adds what only the `ptxp` binary knows: the other boxes on the same home
//! and the saved machine (the API), and the terminal sessions held here.
//! `ptxp context` prints the same text once.
//!
//! It also gives the box's writer the shared home's `~/.pt/boxes` (each box's
//! load, sessions and agents for the others) and the onboarding hold under
//! which nothing is written to the home.

use ptxp_api::{boxes, Ctx, Value};
use ptxp_link::agent_context::{self, peers, ContextOpts, Fleet, FleetFn, Link, Other};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

pub use agent_context::{DIR, FILE};

/// How often the spend limit is read (`/v1/billing/limits` is slow, ~30 s).
const LIMITS_EVERY: Duration = Duration::from_secs(600);

/// `Running now: 3 boxes ≈ $1.29/h (list rates). Spend limit $50.00, $12.30 spent this period.`
/// `running` are the running boxes' (cpu, ram_mb); `limits` the
/// `/v1/billing/limits` answer, when there is one.
pub fn spend_line(running: &[(u32, u32)], limits: Option<&Value>) -> String {
    let r = ptxp_api::billing::FALLBACK;
    let per_hour: f64 = running.iter().map(|(c, m)| r.hourly(*c, *m)).sum();
    let n = running.len();
    let mut s = format!("Running now: {n} machine{} ≈ {}/h (list rates).", if n == 1 { "" } else { "s" }, crate::usage::usd(per_hour));
    let of = |k: &str| limits.and_then(|l| l.get(k)).and_then(|x| x.as_f64());
    match (of("usage_limit_usd"), of("period_spend_usd")) {
        (Some(x), sp) => {
            let sp = sp.unwrap_or(0.0);
            s.push_str(&format!(" Spend limit {}, {} spent this period", crate::usage::usd(x), crate::usage::usd(sp)));
            if per_hour > 0.0 && x > sp {
                s.push_str(&format!(", about {:.0} h left at this rate.", (x - sp) / per_hour));
            } else if sp >= x {
                s.push_str(": reached, new machines are refused.");
            } else {
                s.push('.');
            }
        }
        (None, Some(sp)) => s.push_str(&format!(" No spend limit; {} spent this period.", crate::usage::usd(sp))),
        (None, None) => s.push_str(" Spend limit: not read yet (`ptxp usage`)."),
    }
    s
}

/// The facts from the API, for the box `name`. `ctx` None: only the sessions.
pub async fn fleet(ctx: Option<&Ctx>, name: &str) -> Fleet {
    fleet_with(ctx, name, None).await
}

/// [`fleet`] with the last spend-limit answer (read on its own clock).
pub async fn fleet_with(ctx: Option<&Ctx>, name: &str, limits: Option<&Value>) -> Fleet {
    let sessions = tokio::task::spawn_blocking(|| ptxp_term::hold::list(&ptxp_term::hold::dir()).len()).await.ok();
    let Some(c) = ctx else { return Fleet { sessions, unavailable: true, ..Fleet::default() } };
    let t = Duration::from_secs(8);
    let (list, m, vl) = tokio::join!(tokio::time::timeout(t, boxes::list(c)), tokio::time::timeout(t, crate::machine::read(c)), tokio::time::timeout(t, ptxp_api::volumes::limits(&c.client)));
    let Ok(Ok(all)) = list else { return Fleet { sessions, unavailable: true, ..Fleet::default() } };
    let node_share = match vl {
        Ok(Ok(l)) => Some(l.node_share == Some(true)),
        _ => None,
    };
    let me = all.iter().find(|b| b.name == name);
    let workspace = crate::work::box_tick(node_share).await;
    let home = me.map(|b| b.home_volume()).unwrap_or_else(ptxp_api::spec::home_volume);
    let mine: Vec<&boxes::DevBox> = all.iter().filter(|b| b.home_volume() == home).collect();
    let others = mine.iter().filter(|b| b.name != name).map(|b| Other::new(&b.name, &b.state.to_string(), &b.size_label(), b.is_running())).collect();
    let running: Vec<(u32, u32)> = mine.iter().filter(|b| b.is_running() || b.name == name).map(|b| (b.cpu, b.ram_mb)).collect();
    let spend = Some(spend_line(&running, limits));
    let reference = match m {
        Ok(Ok(Some(m))) => m.versions.iter().find(|v| v.current).or(m.versions.last()).map(|v| match v.at.as_deref().and_then(|a| a.get(..10)) {
            Some(day) => format!("{} ({day})", v.version),
            None => v.version.clone(),
        }),
        _ => None,
    };
    let disk_warning = me.and_then(disk_warning_of);
    let disk_autogrow_gb = me.and_then(|b| b.root_disk.as_ref()).and_then(|d| d.autogrow_max_gb);
    let live = me.and_then(|b| b.live.as_ref()).map(|l| ptxp_link::agent_context::LiveSize { min_cpu: l.min_cpu, max_cpu: l.max_cpu, min_ram_mb: l.min_ram_mb, max_ram_mb: l.max_ram_mb, supported: l.supported });
    let primary = ptxp_api::primary::choose(&all, None, None).map(|b| b.name.clone());
    Fleet { region: me.and_then(|b| b.region.clone()), disk_gb: me.map(|b| b.disk_gb).filter(|d| *d > 0), others, primary, reference, unavailable: false, sessions, node_share, spend, workspace, disk_warning, disk_autogrow_gb, live }
}

/// This box's `root_disk.warning` as the context file states it: the
/// server's sentence, else the short line `ptxp status` prints.
pub fn disk_warning_of(b: &boxes::DevBox) -> Option<agent_context::DiskWarning> {
    let d = b.root_disk.as_ref()?;
    let Some(w) = d.warning() else {
        // The client's RPO watch: changes unsaved for over a minute.
        return b.save_behind().map(|message| agent_context::DiskWarning { code: "save_behind".into(), message });
    };
    let message = if w.message.trim().is_empty() { b.disk_warning()? } else { w.message.trim().to_string() };
    Some(agent_context::DiskWarning { code: w.code.clone(), message })
}

/// The agent's [`FleetFn`]: signs in from the box's key when it can (the key
/// may land on the home after the agent started: onboarding), once.
pub fn fleet_fn() -> FleetFn {
    let held: Arc<tokio::sync::Mutex<Option<Ctx>>> = Arc::default();
    // The spend limit: read in the background every LIMITS_EVERY, never waited on.
    let limits: Arc<std::sync::Mutex<(Option<Value>, Option<std::time::Instant>)>> = Arc::default();
    Arc::new(move || {
        let (held, limits) = (held.clone(), limits.clone());
        Box::pin(async move {
            let mut g = held.lock().await;
            if g.is_none() {
                *g = Ctx::from_env(&Default::default()).ok();
            }
            let due = limits.lock().map(|l| l.1.is_none_or(|t| t.elapsed() >= LIMITS_EVERY)).unwrap_or(false);
            if let (true, Some(c)) = (due, g.clone()) {
                if let Ok(mut l) = limits.lock() {
                    l.1 = Some(std::time::Instant::now());
                }
                let l2 = limits.clone();
                tokio::spawn(async move {
                    if let Ok(Ok(v)) = tokio::time::timeout(Duration::from_secs(60), ptxp_api::billing::limits(&c)).await {
                        if let Ok(mut l) = l2.lock() {
                            l.0 = Some(v);
                        }
                    }
                });
            }
            let last = limits.lock().ok().and_then(|l| l.0.clone());
            fleet_with(g.as_ref(), &agent_context::box_name(), last.as_ref()).await
        })
    })
}

/// The shared home's `~/.pt/boxes`.
pub fn peers_dir() -> std::path::PathBuf {
    ptxp_api::paths::home().join(peers::DIR)
}

/// The box's writer options for `ptxp agent`: the API's facts, the boxes'
/// reports on the home, nothing written there while onboarding uploads it.
pub fn opts() -> ContextOpts {
    ContextOpts { fleet: Some(fleet_fn()), peers_dir: Some(peers_dir()), hold: Some(crate::skill_box::HOME_PENDING.into()), ..ContextOpts::default() }
}

/// The whole file, now (`ptxp context`).
pub async fn render(ctx: Option<&Ctx>) -> String {
    let name = agent_context::box_name();
    let f = fleet(ctx, &name).await;
    let local = agent_context::read_local(Path::new("/proc"), Path::new("/work"), name);
    let link = match tokio::time::timeout(Duration::from_secs(3), ptxp_link::local::status()).await {
        Ok(Ok(v)) => Link {
            connected: v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false),
            ports: v.get("ports").and_then(|p| p.as_array()).map(|a| a.iter().filter_map(|p| p.as_u64()).filter_map(|p| u16::try_from(p).ok()).collect()).unwrap_or_default(),
            forwarded: v.get("tables").and_then(|t| t.get(0)).and_then(|t| t.get("ports")).cloned().and_then(|p| serde_json::from_value(p).ok()).unwrap_or_default(),
            mac_fs: v.get("mac_fs").and_then(|x| x.as_bool()).unwrap_or(false),
            competing: v.get("competing").and_then(|x| x.as_str()).map(String::from),
        },
        _ => Link::default(),
    };
    let me = local.name.clone();
    let others = tokio::task::spawn_blocking(move || {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        peers::read_all_with(&peers_dir(), &me, now, false)
    })
    .await
    .unwrap_or_default();
    agent_context::render_full(&agent_context::now_iso(), &local, (ctx.is_some()).then_some(&f), &link, &others)
}

/// How often the box tells Platinum it is in use while it is (the idle
/// timer is 30 min for an extra box; one call well inside it). The primary
/// has none (it runs until `ptxp stop`), so for it the call changes nothing.
const AWAKE_EVERY: Duration = Duration::from_secs(4 * 60);
/// A box running this long says so on the user's computer (and again each
/// time this much more has passed).
pub const LONG_RUN: Duration = Duration::from_secs(12 * 3600);
/// The last verdict, for `ptxp doctor` and the E2E: `<unix> busy|idle <why>`.
pub const AWAKE_FILE: &str = "awake.last";

/// The notification a box that has run [`LONG_RUN`] sends the user's
/// computer. What it says about sleep is the box's own idle timer
/// (`auto_stop_minutes` as the API reports it): the primary has none and
/// runs until `ptxp stop` (CONTEXT.md "Idle"); an extra sleeps when idle.
pub fn long_run_message(name: &str, up_secs: u64, today_usd: Option<f64>, auto_stop_minutes: Option<u32>) -> String {
    let cost = today_usd.map(|u| format!(" · {} today", crate::usage::usd(u))).unwrap_or_default();
    let stop = ptxp_api::primary::cmd("stop", name);
    let tail = match auto_stop_minutes {
        Some(0) => format!("It stays on until `{stop}`."),
        Some(m) => format!("It sleeps by itself after {m} min with nothing going on; `{stop}` stops it now."),
        None => format!("`{stop}` stops it."),
    };
    format!("{name} has been running for {} h{cost}. {tail}", up_secs / 3600)
}

/// The box key at `path` made this user's again when it is there but cannot
/// be read: the files API writes the home as root (0600), so a key renewed
/// or repaired through it is root's until box setup hands it back, and
/// until then `keep_awake` cannot tell Platinum the box is in use (main2,
/// 2026-11-26: stopped three times in a day with its sessions busy). A box
/// lets dev sudo; true when the key reads now.
fn reclaim_key(path: &Path) -> bool {
    match std::fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {}
        _ => return false,
    }
    // SAFETY: getuid and getgid cannot fail.
    let owner = unsafe { format!("{}:{}", libc::getuid(), libc::getgid()) };
    let config = path.with_file_name("config.toml");
    let mut files = vec![path.as_os_str()];
    if config.exists() {
        files.push(config.as_os_str());
    }
    let ok = std::process::Command::new("sudo")
        .args(["-n", "chown", &owner])
        .args(&files)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    ok && std::fs::File::open(path).is_ok()
}

/// Seconds since this box booted (`/proc/uptime`): how long it has run.
fn uptime_secs() -> Option<u64> {
    std::fs::read_to_string("/proc/uptime").ok()?.split_whitespace().next()?.parse::<f64>().ok().map(|s| s as u64)
}

/// `ptxp agent`: while something real happens in a held session (input,
/// output, its processes working: `ptxp_term::hold::activity`), the box
/// counts as in use, so its idle timer never stops it under a running build
/// or an agent at work. Platinum's idle timer only sees API calls (a
/// terminal's open WebSocket is not one); `GET /metrics` is the cheap call
/// that counts. An open window, or `claude`, `vim` or a dev server idle at
/// its prompt, is not activity: such a box with an idle timer (an extra
/// machine; the primary has none) sleeps that timer after the activity
/// window, and no input at all for 8 h lets it sleep whatever runs.
/// A box that has run [`LONG_RUN`] tells the user's computer, with what it
/// cost today.
pub async fn keep_awake() {
    let hold_dir = ptxp_term::hold::dir();
    let mut ctx: Option<Ctx> = None;
    let mut me: Option<boxes::DevBox> = None;
    let mut told_at = 0u64;
    loop {
        tokio::time::sleep(AWAKE_EVERY).await;
        let d = hold_dir.clone();
        let v = tokio::task::spawn_blocking(move || ptxp_term::hold::busy(&d))
            .await
            .unwrap_or(ptxp_term::hold::activity::Verdict { busy: false, why: "the check failed".into() });
        let _ = std::fs::write(hold_dir.join(AWAKE_FILE), format!("{} {} {}\n", ptxp_term::hold::activity::now(), if v.busy { "busy" } else { "idle" }, v.why));
        let up = uptime_secs().unwrap_or(0);
        let long = LONG_RUN.as_secs();
        let notice = up >= long && up / long > told_at / long;
        if !v.busy && !notice {
            continue;
        }
        if ctx.is_none() {
            ctx = Ctx::from_env(&Default::default()).ok();
            if ctx.is_none() && reclaim_key(&ptxp_api::config::credentials_path()) {
                ctx = Ctx::from_env(&Default::default()).ok();
            }
        }
        let Some(c) = ctx.as_ref() else {
            // In use, and Platinum is not told: its idle timer stops the box
            // under its user. Said in the verdict, for `ptxp doctor`.
            if v.busy {
                let _ = std::fs::write(hold_dir.join(AWAKE_FILE), format!("{} busy {} (not told: this box has no readable key)\n", ptxp_term::hold::activity::now(), v.why));
            }
            continue;
        };
        if me.is_none() {
            me = boxes::find(c, Some(&agent_context::box_name())).await.ok().flatten();
        }
        let Some(b) = me.as_ref() else { continue };
        if v.busy {
            let r: Result<Value, _> = c.client.for_origin(b.api_url.as_deref()).get(format!("/v1/sandboxes/{}/metrics", b.id)).timeout(Duration::from_secs(20)).send().await;
            if let Err(e) = r {
                if e.is_not_found() {
                    me = None;
                    continue;
                }
            }
        }
        if notice {
            let now = ptxp_metrics::time::now_ms();
            let usd = ptxp_api::billing::box_cost_since(c, b, ptxp_api::billing::midnight_ms(now)).await;
            // Its timer as it is now (the link may have turned it off since `me` was read).
            let stop = boxes::get(c, &b.id).await.ok().and_then(|nb| nb.auto_stop_minutes).or(b.auto_stop_minutes);
            let msg = long_run_message(&b.name, up, usd, stop);
            // Said once per LONG_RUN; a computer not linked right now hears it on the next tick.
            if ptxp_link::local::notify(&msg, None).await.is_ok() {
                told_at = up;
            }
        }
    }
}

/// `ptxp context --watch`: rewrite [`FILE`] every 15 s until killed (by
/// hand; `ptxp agent` does this on a box).
pub async fn watch(ctx: Option<Ctx>) -> anyhow::Result<()> {
    loop {
        let text = render(ctx.as_ref()).await;
        let _ = agent_context::write(Path::new(FILE), &text);
        tokio::time::sleep(agent_context::EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    /// Only a key that is there and unreadable is reclaimed: a readable one
    /// and a missing one are left alone (no sudo, no chown).
    #[test]
    fn reclaim_key_leaves_a_readable_or_missing_key_alone() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("credentials");
        assert!(!super::reclaim_key(&p), "no key: nothing to reclaim");
        std::fs::write(&p, "default = pt_live_x\n").unwrap();
        assert!(!super::reclaim_key(&p), "a readable key is not touched");
    }

    #[tokio::test]
    async fn without_a_key_only_the_sessions() {
        let f = super::fleet(None, "main").await;
        assert!(f.unavailable && f.others.is_empty() && f.sessions.is_some());
    }

    #[test]
    fn the_context_carries_the_servers_disk_warning() {
        use serde_json::json;
        let b = |w: serde_json::Value| ptxp_api::boxes::DevBox::from_sandbox(&json!({"id":"sbx_1","name":"box-main","state":"running",
            "root_disk":{"volume_id":"v","mount_id":"m","state":"mounted","saved_at":"2020-01-01T00:43:00Z","unsaved_bytes":100_000,"warning":w}})).unwrap();
        let w = super::disk_warning_of(&b(json!({"code":"tree_too_large","message":"This box's disk is not being saved: too large.","detail":"d"}))).unwrap();
        assert_eq!((w.code.as_str(), w.message.as_str()), ("tree_too_large", "This box's disk is not being saved: too large."));
        let w = super::disk_warning_of(&b(json!({"code":"tree_too_large","message":"","detail":null}))).unwrap();
        assert!(w.message.starts_with("disk not saving since"), "the short line when the server sent none");
        // No server warning, 100 KB unsaved since 2020: the client's RPO watch.
        let w = super::disk_warning_of(&b(json!(null))).unwrap();
        assert_eq!(w.code, "save_behind");
        assert!(w.message.starts_with("disk last saved ") && w.message.contains("(100 KB unsaved)"), "{}", w.message);
        let fresh = ptxp_api::boxes::DevBox::from_sandbox(&json!({"id":"sbx_1","name":"box-main","state":"running",
            "root_disk":{"volume_id":"v","mount_id":"m","state":"mounted","saved_at":null,"unsaved_bytes":0,"warning":null}})).unwrap();
        assert!(super::disk_warning_of(&fresh).is_none());
        // An idle box: the thaw's 4 KiB and a save hours old. No warning.
        let idle = ptxp_api::boxes::DevBox::from_sandbox(&json!({"id":"sbx_1","name":"box-main","state":"running",
            "root_disk":{"volume_id":"v","mount_id":"m","state":"mounted","saved_at":"2020-01-01T00:43:00Z","unsaved_bytes":4096,"warning":null}})).unwrap();
        assert!(super::disk_warning_of(&idle).is_none());
    }

    #[test]
    fn a_long_running_box_says_how_long_and_what_it_cost_today() {
        let m = super::long_run_message("main2", 12 * 3600 + 300, Some(14.52), Some(0));
        assert!(m.starts_with("main2 has been running for 12 h · $14.52 today."), "{m}");
        assert!(m.contains("It stays on until") && m.contains("stop"), "the primary never sleeps by itself (2026-12-12): {m}");
        assert!(!m.contains("sleeps"), "{m}");
        assert!(super::long_run_message("x-1", 13 * 3600, None, Some(30)).starts_with("x-1 has been running for 13 h. It sleeps by itself after 30 min"));
        let unknown = super::long_run_message("x", 13 * 3600, None, None);
        assert!(!unknown.contains("sleeps") && unknown.contains("stop"), "an unknown timer promises nothing: {unknown}");
    }

    #[test]
    fn the_spend_line_prices_running_boxes_and_reads_the_limit() {
        use serde_json::json;
        let run = [(4, 8192), (16, 32768)];
        assert_eq!(super::spend_line(&run, None), "Running now: 2 machines ≈ $1.08/h (list rates). Spend limit: not read yet (`ptxp usage`).");
        let lim = json!({"usage_limit_usd": 50.0, "period_spend_usd": 12.3});
        assert_eq!(super::spend_line(&run[..1], Some(&lim)), "Running now: 1 machine ≈ $0.22/h (list rates). Spend limit $50.00, $12.30 spent this period, about 175 h left at this rate.");
        let hit = json!({"usage_limit_usd": 10.0, "period_spend_usd": 10.0});
        assert!(super::spend_line(&run, Some(&hit)).ends_with("spent this period: reached, new machines are refused."));
        assert!(super::spend_line(&run, Some(&json!({"period_spend_usd": 3.0}))).ends_with("No spend limit; $3.00 spent this period."));
    }
}
