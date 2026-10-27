//! Machine names are handles (docs/internal/ptxp-v2.md §5, P0): `ptxp
//! rename`, `retire` and `repoint`, advanced and hidden since compute is
//! implicit (§11: the primary moves by itself). A name moves; storage (named
//! by id), the home and running processes do not, and nothing is deleted.
//!
//! Why: after a rescue the old box kept its name and stayed in every picker,
//! so a new window could land on the stale box. A retired box is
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

/// The pin (`ptxp use`) and the primary record follow a rename; a retired
/// machine is neither.
fn follow_default(from: &str, to: Option<&str>) {
    let live = to.filter(|t| !t.starts_with(spec::RETIRED_PREFIX));
    let file = ptxp_api::paths::default_box_file();
    if ptxp_api::primary::pinned().as_deref() == Some(from) {
        match live {
            Some(t) => {
                let _ = std::fs::write(&file, format!("{t}\n"));
            }
            None => {
                let _ = std::fs::remove_file(&file);
            }
        }
    }
    if ptxp_api::primary::recorded().as_deref() == Some(from) {
        if let Some(t) = live {
            ptxp_api::primary::record(t);
        }
    }
}

/// Renames and follows: the cache, the default, the link, the box's own name file.
async fn do_rename(c: &Ctx, b: &DevBox, to: &str) -> anyhow::Result<DevBox> {
    let linked = ptxp_link::daemon::running(&b.name);
    let out = boxes::rename(c, b, to).await?;
    follow_default(&b.name, Some(to));
    if linked {
        let _ = ptxp_link::daemon::stop(&b.name);
    }
    if out.is_running() {
        // Its new shells read their name from here ($PT_BOX); best effort.
        let s = format!("printf %s {} > {f} && chmod 644 {f}", exec::sh_quote(to), f = spec::BOX_NAME_FILE);
        let _ = exec::exec(c, &out, &s, Duration::from_secs(20)).await;
        if linked && !to.starts_with(spec::RETIRED_PREFIX) {
            let _ = ptxp_link::daemon::ensure_with(to, None);
        }
    }
    Ok(out)
}

/// A box name that is free: no box (retired or not) has it.
async fn must_be_free(c: &Ctx, name: &str) -> anyhow::Result<()> {
    if boxes::list_all(c).await?.iter().any(|b| b.name == name) {
        return Err(CliError::new(format!("a machine named {name} already exists")).hint("ptxp status --all").code(2).into());
    }
    Ok(())
}

pub async fn rename(g: &Global, from: &str, to: &str) -> anyhow::Result<i32> {
    check_name(to)?;
    let c = ctx(g)?;
    let b = boxes::must(&c, Some(from)).await?;
    if b.name == to {
        return Ok(0);
    }
    must_be_free(&c, to).await?;
    let out = do_rename(&c, &b, to).await?;
    if g.output == Output::Json {
        json(&json!({ "id": out.id, "from": b.name, "name": out.name, "retired": out.is_retired() }))?;
    } else {
        let extra = if out.is_running() { " · shells opened from now on show the new name" } else { "" };
        step_ok(g, &b.name, format!("is now {to}{extra}"), None);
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
