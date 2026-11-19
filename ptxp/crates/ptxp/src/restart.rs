//! A box that does not answer: `ptxp restart`, the honest `ptxp stop`, the
//! line `ptxp status` shows, and the check `up`/`exec` make before they
//! wait on it.
//!
//! 2026-11-04, main2: the guest stopped answering (a freeze storm), every
//! exec 504'd, the hook bricked each new terminal, and the only thing ptxp
//! said was the API's "do not stop the box until this clears". A restart
//! works on a box that does not answer: the platform saves the disk from the
//! host as it stands (crash-consistent: what reached the disk is kept, what
//! was only in memory is not), kills the VM and starts it again, on another
//! host with `--elsewhere` (apps/api boxRestart.ts, `POST /:id/restart`).
//! Platinum does the same by itself after a few minutes of silence (the
//! heal); `status` says when, and what it kept.

use crate::cli::Global;
use crate::commands::{confirm, ctx, silent};
use crate::output::{json, Output};
use crate::ui::{short, Ui};
use ptxp_api::boxes::{self, BoxState, DevBox, Restart};
use ptxp_api::primary::{cmd, label};
use ptxp_api::{exec, CliError, Ctx};
use serde_json::json;
use std::time::{Duration, Instant};

/// How long the answering check may take: a healthy box answers an exec in
/// well under a second.
pub const PROBE: Duration = Duration::from_secs(6);
/// How long `ptxp restart` follows a restart before it leaves it to run on.
const FOLLOW: Duration = Duration::from_secs(15 * 60);
/// After it runs again: how long it may take to answer.
const ANSWER_WAIT: Duration = Duration::from_secs(90);
/// A finished heal shows in `status` for this long.
const HEALED_SHOWN_MS: u64 = 24 * 3600 * 1000;
/// A finished user restart (and a failed one) for this long.
const RESTARTED_SHOWN_MS: u64 = 15 * 60 * 1000;

/// Whether the box answers one exec within [`PROBE`].
pub async fn answers(c: &Ctx, b: &DevBox) -> bool {
    matches!(tokio::time::timeout(PROBE, exec::exec(c, b, "true", PROBE)).await, Ok(Ok(r)) if r.ok())
}

/// The error for a box that does not answer: what is wrong and the fix.
pub fn not_answering(b: &DevBox) -> anyhow::Error {
    let heal = b.health.as_ref().and_then(|h| h.heal_after_s).map(|_| "; Platinum restarts it by itself if it stays like this").unwrap_or("");
    CliError::new(format!("{} is not answering{heal}", label(&b.name))).hint(format!("{}   (saves its disk and starts it again)", cmd("restart", &b.name))).into()
}

/// The platform already knows it does not answer (the host's probe).
pub fn known_silent(b: &DevBox) -> bool {
    b.is_running() && b.health.as_ref().is_some_and(|h| h.answering == Some(false))
}

/// `HH:MM UTC` of an ISO time.
fn hm(iso: &str) -> String {
    iso.get(11..16).map(|t| format!("{t} UTC")).unwrap_or_else(|| iso.to_string())
}

/// `HH:MM:SS UTC` of an ISO time (a loss is said to the second).
fn hms(iso: &str) -> String {
    iso.get(11..19).map(|t| format!("{t} UTC")).unwrap_or_else(|| iso.to_string())
}

fn ago_ms(iso: &str, now_ms: u64) -> Option<u64> {
    ptxp_metrics::time::parse_iso(iso).map(|t| now_ms.saturating_sub(t))
}

fn mins(ms: u64) -> String {
    let m = ms.div_ceil(60_000).max(1);
    format!("{m} min")
}

/// vold's write-storm signature only: the guest writes faster than its
/// device can save (the heal waits longer then, a storm drains by itself).
/// A freeze or thaw that failed is not a storm: a guest that does not
/// answer fails every freeze, and the platform heals it at the normal time
/// (the CP's own test matches the same words, #2705).
fn storm(b: &DevBox) -> bool {
    [b.root_disk.as_ref(), b.work_disk.as_ref()]
        .into_iter()
        .flatten()
        .filter_map(|d| d.warning.as_ref())
        .map(|w| w.detail.as_deref().unwrap_or(&w.message).to_lowercase())
        .any(|d| STORM_WORDS.iter().any(|k| d.contains(k)))
}

/// What vold says in a write storm's warning.
const STORM_WORDS: [&str; 3] = ["writing hard", "writing_hard", "writes faster than its device"];

/// The line `ptxp status` shows for a box that does not answer, is being
/// restarted, or was healed: what is going on and the next step. None when
/// there is nothing to say.
pub fn health_line(b: &DevBox, now_ms: u64) -> Option<String> {
    let h = b.health.as_ref()?;
    let who = label(&b.name);
    if let Some(r) = h.restart.as_ref() {
        let age = ago_ms(r.finished_at.as_deref().unwrap_or(&r.requested_at), now_ms).unwrap_or(0);
        if r.active() {
            let why = if r.reason == "heal" { format!(" by itself: it stopped answering{}", r.hung_since.as_deref().map(|t| format!(" at {}", hm(t))).unwrap_or_default()) } else { String::new() };
            return Some(format!("{who} is restarting{why} ({}) · nothing to do, new windows wait for it", phase_text(r, b)));
        }
        if r.phase == "failed" && age < RESTARTED_SHOWN_MS {
            return Some(format!("the last restart of {who} did not finish ({}) · {}", r.error.as_deref().unwrap_or("unknown"), cmd("restart", &b.name)));
        }
        // Its host went silent: Platinum started it on another host with
        // the same volumes, by itself (the platform's `host_lost`).
        if r.phase == "done" && r.reason == "host_lost" && age < HEALED_SHOWN_MS && h.answering != Some(false) {
            let since = r.hung_since.as_deref().map(|t| format!(" at {}", hm(t))).unwrap_or_default();
            let lost = r.lost_after().map(|t| format!(" (changes after {} were lost)", hms(t))).unwrap_or_else(|| " (everything written to disk is kept)".into());
            return Some(format!("moved at {}: its host stopped answering{since}, so Platinum started it on another host{lost}", r.finished_at.as_deref().map(hm).unwrap_or_default()));
        }
        if r.phase == "done" && r.fenced && age < HEALED_SHOWN_MS && h.answering != Some(false) {
            let lost = r.lost_after().map(|t| format!("; changes after {} were lost", hms(t))).unwrap_or_default();
            return Some(format!("restarted {}: it could not be stopped on its host, so it was moved to another one{lost}", r.finished_at.as_deref().map(hm).unwrap_or_default()));
        }
        if r.phase == "done" && r.reason == "heal" && age < HEALED_SHOWN_MS && h.answering != Some(false) {
            let at = r.finished_at.as_deref().map(hm).unwrap_or_default();
            return Some(format!("healed at {at}: it stopped answering{} and Platinum restarted it; {}", r.hung_since.as_deref().map(|t| format!(" at {}", hm(t))).unwrap_or_default(), r.note.as_deref().unwrap_or("its disk was saved")));
        }
        if r.phase == "done" && r.reason == "user" && age < RESTARTED_SHOWN_MS && h.answering != Some(false) {
            return Some(format!("restarted {}: {}", r.finished_at.as_deref().map(hm).unwrap_or_default(), r.note.as_deref().unwrap_or("its disk was saved")));
        }
    }
    if !b.is_running() || h.answering != Some(false) {
        return None;
    }
    let since = h.silent_since.as_deref();
    let silent_ms = since.and_then(|s| ago_ms(s, now_ms));
    let for_ = match (since, silent_ms) {
        (Some(s), Some(ms)) => format!(" since {} ({})", hm(s), mins(ms)),
        _ => String::new(),
    };
    let fix = cmd("restart", &b.name);
    let after = if storm(b) { h.heal_after_storm_s.or(h.heal_after_s) } else { h.heal_after_s };
    let next = match (after, silent_ms) {
        (Some(a), Some(ms)) if a * 1000 > ms => format!("Platinum restarts it by itself in ~{} if it stays like this, or {fix} now", mins(a * 1000 - ms)),
        (Some(_), _) => format!("Platinum is restarting it by itself, or {fix} now"),
        (None, _) => format!("{fix} saves its disk and starts it again"),
    };
    let why = if storm(b) { "; its disk is saving a burst of writes, which usually clears by itself" } else { "" };
    Some(format!("{who} is not answering{for_}{why} · {next}"))
}

fn phase_text(r: &Restart, b: &DevBox) -> &'static str {
    match (r.phase.as_str(), &b.state) {
        ("stopping", BoxState::Stopping | BoxState::Running) => "saving what it can and stopping",
        ("stopping", _) | ("starting", BoxState::Stopped | BoxState::FailedStart) => "saving its disk",
        ("starting", _) => "starting",
        _ => "restarting",
    }
}

/// `ptxp restart [--elsewhere] [--force]`.
pub async fn run(g: &Global, name: Option<String>, force: bool, elsewhere: bool) -> anyhow::Result<i32> {
    if ptxp_api::spec::on_machine() && !force {
        return Err(CliError::new("this would restart the machine this shell runs on").hint("ptxp restart --force   (from your own computer: ptxp restart)").code(2).into());
    }
    let c = ctx(g)?;
    let b = tokio::time::timeout(Duration::from_secs(20), boxes::must(&c, name.as_deref().or(g.box_name.as_deref())))
        .await
        .map_err(|_| CliError::new("cannot reach Platinum").hint("ptxp status"))??;
    let ui = Ui::new(silent(g) || g.output == Output::Json, false, None);
    let tk = ui.task(format!("Restarting {}", label(&b.name)));
    let t0 = Instant::now();
    // Answering: a restart stops its running programs, so it asks first.
    let hung = if b.is_running() {
        tk.set("is it answering?");
        known_silent(&b) || !answers(&c, &b).await
    } else {
        false
    };
    if b.is_running() && !hung && !force {
        tk.clear();
        ui.finish();
        if !confirm(g, &format!("{} is answering; restart it anyway? its running programs stop (files are kept)", label(&b.name)), false)? {
            return Ok(1);
        }
    }
    let r = follow(&c, &tk, b.clone(), hung, elsewhere).await;
    match r {
        Ok((nb, rec)) => {
            let note = rec.as_ref().and_then(|r| r.note.clone()).unwrap_or_else(|| if hung { "everything written to disk is kept; running programs are gone".into() } else { "nothing on disk was lost; running programs were restarted".into() });
            let moved = rec.as_ref().is_some_and(|r| r.host_to.is_some() && r.host_to != r.host_from);
            tk.ok(Some(&format!("running again{} · {note}", if moved { " on another host" } else { "" })));
            ui.finish();
            crate::commands::relink(g, &nb.name);
            if g.output == Output::Json {
                json(&json!({ "name": nb.name, "state": nb.state.as_str(), "was_answering": !hung, "restart": rec, "ms": t0.elapsed().as_millis() as u64 }))?;
            }
            Ok(0)
        }
        Err(e) => {
            tk.fail(&short(&e));
            ui.finish();
            Err(e)
        }
    }
}

/// Asks for the restart and follows it to a box that answers again.
async fn follow(c: &Ctx, tk: &crate::ui::Tk, b: DevBox, hung: bool, elsewhere: bool) -> anyhow::Result<(DevBox, Option<Restart>)> {
    tk.set(if hung { "saving its disk from the host (it is not answering) and stopping it" } else { "saving its disk and stopping it" });
    let asked = boxes::restart(c, &b, elsewhere).await?;
    let Some(asked) = asked else {
        // An API without the route: stop, then start, from here.
        let nb = stop_and_report(c, tk, &b).await?;
        tk.set("starting");
        let nb = boxes::wake(c, nb).await?;
        answer_after(c, tk, &nb).await?;
        return Ok((nb, None));
    };
    let t0 = Instant::now();
    let mut last = String::new();
    loop {
        if t0.elapsed() > FOLLOW {
            return Err(CliError::new(format!("{} is still restarting after {} min", label(&b.name), FOLLOW.as_secs() / 60)).hint("ptxp status   (it goes on by itself)").into());
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
        let Ok(Ok(nb)) = tokio::time::timeout(Duration::from_secs(10), boxes::get(c, &b.id)).await else { continue };
        let rec = nb.health.as_ref().and_then(|h| h.restart.clone()).filter(|r| r.id == asked.id);
        let Some(rec) = rec else {
            // An API that answered but does not serve the record yet: the state is enough.
            if nb.is_running() && t0.elapsed() > Duration::from_secs(5) {
                answer_after(c, tk, &nb).await?;
                return Ok((nb, None));
            }
            continue;
        };
        let phase = phase_text(&rec, &nb).to_string();
        if phase != last && rec.active() {
            tk.set(&format!("{phase} · {}s", t0.elapsed().as_secs()));
            last = phase;
        }
        match rec.phase.as_str() {
            "done" => {
                ptxp_api::cache::remember(&nb);
                answer_after(c, tk, &nb).await?;
                return Ok((nb, Some(rec)));
            }
            "failed" => {
                return Err(CliError::new(format!("the restart did not finish: {}", rec.error.as_deref().unwrap_or("unknown"))).hint(format!("{}   (or {} --elsewhere: another host)", cmd("restart", &b.name), cmd("restart", &b.name))).into());
            }
            _ => {}
        }
    }
}

/// Running again: until it answers (its guest boots and the agent comes up).
async fn answer_after(c: &Ctx, tk: &crate::ui::Tk, b: &DevBox) -> anyhow::Result<()> {
    tk.set("waiting for it to answer");
    let t0 = Instant::now();
    while t0.elapsed() < ANSWER_WAIT {
        if answers(c, b).await {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    Err(not_answering(b))
}

/// `ptxp stop`, honest: waits for the stop the API may still be finishing,
/// and returns the box as it is then.
pub async fn stop_and_report(c: &Ctx, tk: &crate::ui::Tk, b: &DevBox) -> anyhow::Result<DevBox> {
    boxes::stop(c, b).await?;
    let t0 = Instant::now();
    let mut misses = 0;
    loop {
        let Some(nb) = boxes::poll_get(c, &b.id, &mut misses).await? else {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        };
        if !matches!(nb.state, BoxState::Stopping | BoxState::Running)
            || t0.elapsed() > Duration::from_secs(240)
        {
            return Ok(nb);
        }
        tk.set(&format!("saving its disk and stopping · {}s", t0.elapsed().as_secs()));
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// What `ptxp stop` says happened, from what it knew before and sees after.
pub fn stop_text(was_silent: bool, after: &DevBox) -> String {
    let saving = after.disk_warning().is_some() || after.root_disk.as_ref().is_some_and(|d| d.warning.as_ref().is_some_and(|w| w.code == "unflushed"));
    let state = match after.state {
        BoxState::Stopping => "still stopping (it goes on by itself)",
        BoxState::Stopped => "asleep",
        _ => "stopped",
    };
    let disk = match (was_silent, saving) {
        (_, true) => "its disk is still saving from the host; it starts again only once that is done",
        (true, false) => "it was not answering: what reached its disk is saved, running programs ended",
        (false, false) => "its disks are saved",
    };
    format!("{state}: {disk} (your next window wakes it)")
}

#[cfg(test)]
mod tests {
    use super::*;
    use ptxp_api::boxes::Health;

    const NOW: &str = "2026-11-04T04:00:00Z";
    fn now() -> u64 {
        ptxp_metrics::time::parse_iso(NOW).unwrap()
    }

    fn b(h: Health) -> DevBox {
        let mut b = DevBox::from_sandbox(&json!({"id": "sbx_1", "name": "box-main2", "state": "running", "metadata": {"pt.experience": "box"}})).unwrap();
        b.health = Some(h);
        b
    }

    fn silent(since: &str) -> Health {
        Health { answering: Some(false), silent_since: Some(since.into()), heal_after_s: Some(300), heal_after_storm_s: Some(900), restart: None }
    }

    #[test]
    fn a_silent_box_says_since_when_when_it_heals_and_the_fix() {
        let l = health_line(&b(silent("2026-11-04T03:58:00Z")), now()).unwrap();
        assert!(l.contains("is not answering since 03:58 UTC (2 min)"), "{l}");
        assert!(l.contains("Platinum restarts it by itself in ~3 min if it stays like this, or ptxp restart"), "{l}");
        assert!(!l.contains("do not stop"), "{l}");
    }

    fn with_disk_warning(h: Health, detail: &str) -> DevBox {
        let mut x = b(h);
        x.root_disk = ptxp_api::root_disk::RootDisk::from_sandbox(&json!({ "root_disk": { "volume_id": "v", "mount_id": "m", "state": "mounted", "saved_at": null, "unsaved_bytes": 1, "warning": { "code": "c", "message": detail, "detail": detail } } }));
        x
    }

    #[test]
    fn a_hung_guest_that_fails_every_freeze_heals_at_the_normal_time() {
        // A guest that does not answer fails every freeze: not a write storm.
        let x = with_disk_warning(silent("2026-11-04T03:58:00Z"), "freeze_failed: the guest could not be frozen; thaw retried");
        let l = health_line(&x, now()).unwrap();
        assert!(l.contains("in ~3 min"), "the 5 min heal, not the storm's 15: {l}");
        assert!(!l.contains("burst of writes"), "{l}");
        // vold's write-storm signature still waits for the storm to drain.
        let y = with_disk_warning(silent("2026-11-04T03:58:00Z"), "writing_hard: the guest writes faster than its device can save");
        let l = health_line(&y, now()).unwrap();
        assert!(l.contains("in ~13 min") && l.contains("burst of writes"), "{l}");
    }

    #[test]
    fn past_its_heal_time_it_says_platinum_is_on_it() {
        let l = health_line(&b(silent("2026-11-04T03:49:00Z")), now()).unwrap();
        assert!(l.contains("Platinum is restarting it by itself"), "{l}");
    }

    #[test]
    fn a_box_that_is_not_healed_by_itself_names_the_fix() {
        let l = health_line(&b(Health { heal_after_s: None, heal_after_storm_s: None, ..silent("2026-11-04T03:58:00Z") }), now()).unwrap();
        assert!(l.ends_with("saves its disk and starts it again"), "{l}");
    }

    #[test]
    fn an_answering_box_says_nothing() {
        assert_eq!(health_line(&b(Health { answering: Some(true), ..Default::default() }), now()), None);
    }

    #[test]
    fn a_box_moved_off_a_lost_host_says_so_and_what_was_lost() {
        let mut r = rec("done", "host_lost");
        r.data = Some("lost".into());
        r.losses = vec![
            ptxp_api::boxes::Loss { mount_path: "/work".into(), saved_at: Some("2026-11-04T03:48:31Z".into()) },
            ptxp_api::boxes::Loss { mount_path: "/home/dev".into(), saved_at: Some("2026-11-04T03:48:52Z".into()) },
        ];
        let l = health_line(&b(Health { answering: Some(true), restart: Some(r.clone()), ..Default::default() }), now()).unwrap();
        assert_eq!(l, "moved at 03:58 UTC: its host stopped answering at 03:49 UTC, so Platinum started it on another host (changes after 03:48:31 UTC were lost)");
        r.losses.clear();
        r.data = Some("saved".into());
        let l = health_line(&b(Health { answering: Some(true), restart: Some(r.clone()), ..Default::default() }), now()).unwrap();
        assert!(l.ends_with("(everything written to disk is kept)"), "{l}");
        let mut f = rec("done", "user");
        f.fenced = true;
        let l = health_line(&b(Health { answering: Some(true), restart: Some(f), ..Default::default() }), now()).unwrap();
        assert_eq!(l, "restarted 03:58 UTC: it could not be stopped on its host, so it was moved to another one");
    }

    #[test]
    fn an_older_restart_record_still_reads() {
        let r: ptxp_api::boxes::Restart = serde_json::from_value(serde_json::json!({"reason": "heal", "phase": "done"})).unwrap();
        assert!(!r.fenced && r.losses.is_empty() && r.lost_after().is_none());
    }

    fn rec(phase: &str, reason: &str) -> Restart {
        Restart { id: "rst_1".into(), reason: reason.into(), phase: phase.into(), requested_at: "2026-11-04T03:55:00Z".into(), finished_at: Some("2026-11-04T03:58:10Z".into()), hung: true, hung_since: Some("2026-11-04T03:49:00Z".into()), note: Some("everything written to disk is kept; running programs, and writes still in its memory (it stopped answering at 03:49 UTC), are gone".into()), ..Default::default() }
    }

    #[test]
    fn a_heal_shows_when_and_what_it_kept() {
        let l = health_line(&b(Health { answering: Some(true), restart: Some(rec("done", "heal")), ..Default::default() }), now()).unwrap();
        assert!(l.starts_with("healed at 03:58 UTC: it stopped answering at 03:49 UTC and Platinum restarted it; everything written to disk is kept"), "{l}");
    }

    #[test]
    fn a_restart_going_on_says_so_and_that_nothing_is_needed() {
        let mut x = b(Health { answering: Some(false), restart: Some(Restart { finished_at: None, ..rec("stopping", "heal") }), ..Default::default() });
        x.state = BoxState::Stopping;
        let l = health_line(&x, now()).unwrap();
        assert!(l.contains("is restarting by itself: it stopped answering at 03:49 UTC (saving what it can and stopping)"), "{l}");
    }

    #[test]
    fn a_failed_restart_names_the_fix() {
        let l = health_line(&b(Health { answering: Some(false), restart: Some(Restart { error: Some("start refused: capacity".into()), ..rec("failed", "user") }), ..Default::default() }), now()).unwrap();
        assert!(l.contains("did not finish (start refused: capacity)") && l.contains("ptxp restart"), "{l}");
    }

    #[test]
    fn stop_says_what_was_saved() {
        let mut s = b(Health::default());
        s.state = BoxState::Stopped;
        assert_eq!(stop_text(false, &s), "asleep: its disks are saved (your next window wakes it)");
        assert_eq!(stop_text(true, &s), "asleep: it was not answering: what reached its disk is saved, running programs ended (your next window wakes it)");
    }

    #[test]
    fn the_not_answering_error_names_restart() {
        let e = not_answering(&b(silent("2026-11-04T03:58:00Z")));
        let c = e.downcast_ref::<CliError>().unwrap();
        assert!(c.message.ends_with("is not answering; Platinum restarts it by itself if it stays like this"), "{}", c.message);
        assert!(c.hint.as_deref().unwrap().starts_with("ptxp restart"), "{:?}", c.hint);
    }
}
