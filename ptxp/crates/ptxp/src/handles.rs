//! Machine names are handles (docs/internal/ptxp-v2.md §5, P0). `ptxp
//! rename` is the user's: a machine is called whatever its user likes.
//! `retire` and `repoint` stay advanced and hidden, since compute is
//! implicit (§11: the primary moves by itself). A name moves; storage
//! (named by id), the home and running processes do not, and nothing is
//! deleted. A rename of the machine in use is seamless: the link daemon
//! re-keys itself (its forwarded ports and open terminals stay), and the
//! pin, the primary record, the box cache, the machine's own name file,
//! its session records and its context follow.
//!
//! Why retire: after a rescue the old box kept its name and stayed in every
//! picker, so a new window could land on the stale box. A retired box is
//! `retired-<name>-<yyyymmdd>` (the API cannot change metadata yet, so the
//! name carries it) and [`ptxp_api::boxes::list`] never offers it.

use crate::cli::Global;
use crate::commands::{check_name, confirm, ctx, silent, step_ok};
use crate::output::{json, Output};
use ptxp_api::boxes::{self, DevBox};
use ptxp_api::{exec, spec, CliError, Ctx};
use serde_json::json;
use std::time::Duration;

/// `retired-<name>-<yyyymmdd>`, within the 48 characters a box name has.
pub fn retired_name(name: &str, day: &str) -> String {
    let suffix = format!("-{}", day.replace('-', ""));
    let room = 48 - spec::RETIRED_PREFIX.len() - suffix.len();
    let base: String = name.chars().take(room).collect();
    format!("{}{}{suffix}", spec::RETIRED_PREFIX, base.trim_end_matches(['-', '_']))
}

/// The box this runs on, if any.
fn here() -> Option<String> {
    if !crate::autopilot::on_box() {
        return None;
    }
    std::env::var("PT_BOX").ok().filter(|s| !s.is_empty()).or_else(|| std::fs::read_to_string(spec::BOX_NAME_FILE).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
}

/// As dev on the machine after a rename (HOME is dev's): the session
/// records move to the new name (running sessions follow it by themselves:
/// ptxp-term `record::current`), and the report under the old name leaves
/// the shared home. A tmux there takes the new name for its titles. No
/// link is left under the old name: the home volume merges a path that
/// changed from a folder to a link into a `(conflict …)` copy.
pub fn dev_script(from: &str, to: &str) -> String {
    let (f, t) = (exec::sh_quote(from), exec::sh_quote(to));
    format!(
        r#"d=$HOME/.pt/sessions; o={f}; n={t}
[ -L "$d/$n" ] && rm -f "$d/$n"
if [ -d "$d/$o" ] && [ ! -L "$d/$o" ]; then
  if [ -e "$d/$n" ]; then
    for x in "$d/$o"/*; do [ -e "$x" ] && mv -n "$x" "$d/$n"/; done
    rm -rf "$d/$o"
  else
    mv "$d/$o" "$d/$n"
  fi
fi
rm -f "$HOME/.pt/boxes/$o.json"
command -v tmux >/dev/null 2>&1 && tmux set-environment -g PT_BOX "$n" 2>/dev/null
true"#
    )
}

/// Root on the machine after a rename: its name file (`$PT_BOX` for new
/// shells and each prompt, its context, notifications), then [`dev_script`].
pub fn on_box_script(from: &str, to: &str) -> String {
    format!(
        "printf %s {t} > {file} && chmod 644 {file}\nsu dev -s /bin/sh -c {dev} 2>/dev/null || true",
        t = exec::sh_quote(to),
        file = spec::BOX_NAME_FILE,
        dev = exec::sh_quote(&format!("HOME=/home/dev; {}", dev_script(from, to))),
    )
}

/// Renames and follows: this computer's files ([`ptxp_api::renamed`]), the
/// link (re-keyed in place: nothing it carries drops), and the machine's
/// own name file, session records and context.
async fn do_rename(c: &Ctx, b: &DevBox, to: &str) -> anyhow::Result<DevBox> {
    use ptxp_link::daemon;
    let linked = daemon::running(&b.name);
    let out = boxes::rename(c, b, to).await?;
    ptxp_api::renamed::follow(&b.name, to);
    if linked {
        if to.starts_with(spec::RETIRED_PREFIX) {
            let _ = daemon::stop(&b.name);
        } else if !(daemon::ask_rekey(&b.name) && became(to, Duration::from_secs(8)).await) {
            // Another build's daemon (a SIGUSR1 would end it), or it did
            // not answer: restarted under the new name.
            let _ = daemon::stop(&b.name);
            if out.is_running() {
                let _ = daemon::ensure_with(to, None);
            }
        }
    }
    if out.is_running() {
        // Best effort: a machine that cannot be reached now gets its name
        // at its next setup.
        let _ = exec::exec(c, &out, &on_box_script(&b.name, to), Duration::from_secs(20)).await;
    }
    Ok(out)
}

/// A link daemon runs under `name` within `wait`.
async fn became(name: &str, wait: Duration) -> bool {
    let until = std::time::Instant::now() + wait;
    while std::time::Instant::now() < until {
        if ptxp_link::daemon::running(name) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    ptxp_link::daemon::running(name)
}

/// A box name that is free: no box (retired or not) has it, in any case.
async fn must_be_free(c: &Ctx, name: &str, except: &str) -> anyhow::Result<()> {
    let all = boxes::list_all(c).await?;
    if let Some(t) = ptxp_api::renamed::taken(name, all.iter().map(|b| b.name.as_str()), except) {
        let same = if t == name { String::new() } else { format!(" ({t}: names differ in more than case)") };
        return Err(CliError::new(format!("a machine named {name} already exists{same}")).hint("ptxp status -v --all   (lists your machines)").code(2).into());
    }
    Ok(())
}

/// `ptxp rename <name>`: your computer (the primary) is called `name`;
/// `ptxp rename <machine> <name>`: that machine is.
pub async fn rename(g: &Global, first: &str, second: Option<&str>) -> anyhow::Result<i32> {
    let (from, to) = match second {
        Some(t) => (Some(first), t),
        None => (None, first),
    };
    if let Some(why) = ptxp_api::renamed::problem(to) {
        return Err(CliError::new(format!("{to:?} cannot be a machine's name: {why}")).hint("e.g. ptxp rename marko-mac").code(2).into());
    }
    let c = ctx(g)?;
    let b = boxes::must(&c, from).await?;
    if b.name == to {
        if g.output == Output::Json {
            json(&json!({ "id": b.id, "from": b.name, "name": b.name, "retired": b.is_retired() }))?;
        } else {
            step_ok(g, &b.name, "already has that name".to_string(), None);
        }
        return Ok(0);
    }
    must_be_free(&c, to, &b.name).await?;
    let out = do_rename(&c, &b, to).await?;
    if g.output == Output::Json {
        json(&json!({ "id": out.id, "from": b.name, "name": out.name, "retired": out.is_retired() }))?;
    } else {
        let what = if from.is_none() { "your computer".to_string() } else { b.name.clone() };
        let extra = if out.is_running() { " · open windows and forwarded ports carry on" } else { "" };
        step_ok(g, &what, format!("is now {to}{extra}"), None);
    }
    Ok(0)
}

/// Stops `b` and renames it `retired-…`; returns the new name.
async fn do_retire(c: &Ctx, b: &DevBox) -> anyhow::Result<String> {
    if b.is_retired() {
        return Err(CliError::new(format!("{} is already retired", b.name)).code(2).into());
    }
    if here().as_deref() == Some(b.name.as_str()) {
        return Err(CliError::new(format!("this terminal runs on {}: retire it from another machine or this computer", b.name)).code(2).into());
    }
    let day = ptxp_metrics::time::day(ptxp_metrics::time::now_ms());
    let mut name = retired_name(&b.name, &day);
    let taken: Vec<String> = boxes::list_all(c).await?.into_iter().map(|x| x.name).collect();
    let base = name.clone();
    let mut n = 2;
    while taken.contains(&name) {
        name = format!("{}-{n}", &base[..base.len().min(45)]);
        n += 1;
    }
    let _ = ptxp_link::daemon::stop(&b.name);
    if !matches!(b.state, boxes::BoxState::Stopped | boxes::BoxState::Archived) {
        boxes::stop(c, b).await?;
    }
    let stopped = DevBox { state: boxes::BoxState::Stopped, ..b.clone() };
    do_rename(c, &stopped, &name).await?;
    Ok(name)
}

pub async fn retire(g: &Global, name: &str, yes: bool) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let b = boxes::must(&c, Some(name)).await?;
    let q = format!("retire {}? it stops (running processes end; its disk is saved) and is renamed, nothing is deleted", b.name);
    if !yes && !confirm(g, &q, false)? {
        return Ok(1);
    }
    let to = do_retire(&c, &b).await?;
    if g.output == Output::Json {
        json(&json!({ "id": b.id, "from": b.name, "name": to, "retired": true }))?;
    } else if !silent(g) {
        step_ok(g, &b.name, format!("retired as {to}"), None);
        ptxp_ui::note(&format!("back: ptxp rename {to} {} · delete: ptxp rm {to}", b.name));
    }
    Ok(0)
}

pub async fn repoint(g: &Global, name: &str, to: &str, yes: bool) -> anyhow::Result<i32> {
    check_name(name)?;
    let c = ctx(g)?;
    let target = boxes::must(&c, Some(to)).await?;
    if target.name == name {
        return Ok(0);
    }
    if target.is_retired() {
        return Err(CliError::new(format!("{} is retired: rename it first", target.name)).code(2).into());
    }
    let old = boxes::list_all(&c).await?.into_iter().find(|b| b.name == name);
    if let Some(o) = &old {
        if here().as_deref() == Some(o.name.as_str()) {
            return Err(CliError::new(format!("this terminal runs on {name}: repoint from another machine or this computer")).code(2).into());
        }
    }
    let q = match &old {
        Some(_) => format!("retire {name} (it stops; nothing is deleted), rename {} to {name} and make it the default?", target.name),
        None => format!("rename {} to {name} and make it the default?", target.name),
    };
    if !yes && !confirm(g, &q, false)? {
        return Ok(1);
    }
    let retired = match &old {
        Some(o) => Some(do_retire(&c, o).await?),
        None => None,
    };
    let from = target.name.clone();
    do_rename(&c, &target, name).await?;
    // `name` is the primary now: recorded, not pinned (a pin would hold
    // windows there after the next rescue).
    ptxp_api::primary::record(name);
    if g.output == Output::Json {
        json(&json!({ "name": name, "id": target.id, "from": from, "retired": retired }))?;
    } else {
        if let Some(r) = &retired {
            step_ok(g, name, format!("old machine retired as {r}"), None);
        }
        step_ok(g, name, format!("now the machine that was {from}; new terminals open there"), None);
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(script: &str, home: &std::path::Path) -> std::process::Output {
        std::process::Command::new("/bin/sh").arg("-c").arg(script).env("HOME", home).env("PATH", "/usr/bin:/bin").output().unwrap()
    }

    #[test]
    fn the_machine_takes_its_new_name() {
        let n = std::process::Command::new("/bin/sh").arg("-n").arg("-c").arg(on_box_script("main2", "marko")).output().unwrap();
        assert!(n.status.success(), "{}", String::from_utf8_lossy(&n.stderr));
        let s = on_box_script("main2", "marko");
        assert!(s.starts_with("printf %s 'marko' > /etc/pt-experience/box && chmod 644 /etc/pt-experience/box\nsu dev -s /bin/sh -c "), "{s}");

        let d = tempfile::tempdir().unwrap();
        let home = d.path();
        let sessions = home.join(".pt/sessions");
        std::fs::create_dir_all(sessions.join("main2")).unwrap();
        std::fs::write(sessions.join("main2/tab-a.json"), "{}").unwrap();
        std::fs::create_dir_all(home.join(".pt/boxes")).unwrap();
        std::fs::write(home.join(".pt/boxes/main2.json"), "{}").unwrap();
        std::fs::write(home.join(".pt/boxes/other.json"), "{}").unwrap();
        assert!(sh(&dev_script("main2", "marko"), home).status.success());
        assert!(sessions.join("marko/tab-a.json").is_file(), "the records moved");
        assert!(!sessions.join("main2").exists(), "nothing left under the old name (no link: the home would merge it into a conflict copy)");
        assert!(!home.join(".pt/boxes/main2.json").exists() && home.join(".pt/boxes/other.json").exists());
        // Again: nothing moves twice.
        assert!(sh(&dev_script("main2", "marko"), home).status.success());
        assert!(sessions.join("marko/tab-a.json").is_file());
        // An older holder wrote under the old name meanwhile: merged in, never over a newer record.
        std::fs::create_dir_all(sessions.join("main2")).unwrap();
        std::fs::write(sessions.join("main2/tab-b.json"), "{}").unwrap();
        std::fs::write(sessions.join("main2/tab-a.json"), "old").unwrap();
        assert!(sh(&dev_script("main2", "marko"), home).status.success());
        assert!(sessions.join("marko/tab-b.json").is_file());
        assert_eq!(std::fs::read_to_string(sessions.join("marko/tab-a.json")).unwrap(), "{}", "the newer record stays");
        assert!(!sessions.join("main2").exists());
        // And back.
        assert!(sh(&dev_script("marko", "main2"), home).status.success());
        assert!(sessions.join("main2/tab-a.json").is_file() && !sessions.join("marko").exists());
        // A machine with no records yet: nothing to do.
        assert!(sh(&dev_script("fresh", "new"), home).status.success());
        assert!(!sessions.join("new").exists());
    }

    #[test]
    fn retired_names_fit_a_box_name() {
        assert_eq!(retired_name("main", "2026-10-27"), "retired-main-20261027");
        let long = "a".repeat(48);
        let r = retired_name(&long, "2026-10-27");
        assert_eq!(r.len(), 48);
        assert!(r.starts_with("retired-a") && r.ends_with("-20261027"));
        assert!(check_name(&r).is_ok());
        assert_eq!(retired_name(&format!("{}-x", "b".repeat(30)), "2026-10-27"), format!("retired-{}-20261027", "b".repeat(30)), "no dangling hyphen");
    }

    #[test]
    fn a_retired_box_is_never_offered() {
        use serde_json::json;
        let b = |sandbox: &str, md: serde_json::Value| DevBox::from_sandbox(&json!({"id": format!("sbx_{sandbox}"), "name": sandbox, "state": "stopped", "metadata": md})).unwrap();
        // Renamed after create: the sandbox name wins over pt.box.
        let old = b("box-retired-main-20261027", json!({"pt.experience": "box", "pt.box": "main"}));
        assert_eq!(old.name, "retired-main-20261027");
        assert!(old.is_retired());
        let main = b("box-main", json!({"pt.experience": "box", "pt.box": "main2"}));
        assert_eq!(main.name, "main", "main2 renamed to main");
        let legacy = b("my sandbox", json!({"pt.experience": "box", "pt.box": "dev"}));
        assert_eq!(legacy.name, "dev", "a sandbox not named box-…: pt.box");
        let offered = boxes::offered(vec![old.clone(), main.clone(), legacy]);
        assert_eq!(offered.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), ["main", "dev"]);
        // The default never falls on a retired box.
        assert_eq!(boxes::pick(&boxes::offered(vec![old.clone()]), None), None);
        assert_eq!(boxes::pick(&[old], Some("retired-main-20261027")).map(|b| b.id.as_str()), Some("sbx_box-retired-main-20261027"));
    }
}
