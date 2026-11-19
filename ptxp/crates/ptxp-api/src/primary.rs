//! The primary machine: where a window lands when nobody names a machine
//! (docs/internal/ptxp-v2.md §11). The user has one computer on Platinum;
//! machines (boxes) sit underneath it, and the system picks the one that
//! holds the current work. A rescue (main → main2) moves the primary by
//! itself, without a rename, a repoint or a `ptxp use`.
//!
//! Order: `--box` ([`super::spec::target`]) → `$PT_BOX` → a pin (`ptxp use`,
//! `default-box`) that names a live machine → the automatic primary
//! ([`choose`]). The choice is recorded (`primary`) on every listing, so a
//! new window reads it with no listing.

use super::boxes::{BoxState, DevBox};
use super::{paths, spec};
use std::path::Path;

/// What a machine is to the primary rule.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// Where windows land.
    Primary,
    /// Asked for (`ptxp new`, `fork`, `scale`, the autopilot): never the primary while one exists.
    Extra,
    /// A newer machine took over its work (a rescue): never a window's target.
    Superseded,
    /// Kept but never offered (`retired-…`).
    Retired,
    /// Neither: the primary line, not chosen now (another candidate is newer or recorded).
    Standby,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Primary => "primary",
            Role::Extra => "extra",
            Role::Superseded => "superseded",
            Role::Retired => "retired",
            Role::Standby => "standby",
        }
    }
}

fn secs(s: &Option<String>) -> Option<u64> {
    s.as_deref().and_then(super::root_disk::unix_secs)
}

fn alive(b: &DevBox) -> bool {
    !b.is_retired() && !b.state.is_dead()
}

/// `pt.role=extra`, or (made before roles) `<another machine>-N`: the only
/// name `ptxp new`, `fork`, `scale` and the autopilot ever gave.
pub fn is_extra(b: &DevBox, all: &[DevBox]) -> bool {
    if let Some(r) = b.role.as_deref() {
        return r == spec::ROLE_EXTRA;
    }
    if b.supersedes.is_some() {
        return false;
    }
    match b.name.rsplit_once('-') {
        Some((base, n)) if !base.is_empty() && !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()) => all.iter().any(|o| o.id != b.id && o.name == base),
        _ => false,
    }
}

/// `b` gave its work to `other`: `other` names it in `pt.supersedes`, or
/// `b` is asleep and was last used before `other` was made (a rescue's
/// signature; unknown times never supersede).
pub fn superseded_by(b: &DevBox, other: &DevBox) -> bool {
    if b.id == other.id {
        return false;
    }
    if other.supersedes.as_deref().is_some_and(|s| s == b.id || s == b.name) {
        return true;
    }
    if matches!(b.state, BoxState::Running | BoxState::Starting | BoxState::Unarchiving | BoxState::Migrating) {
        return false;
    }
    matches!((secs(&b.last_active_at), secs(&other.created_at)), (Some(used), Some(made)) if used <= made)
}

/// The candidates for the primary: live, not extra, not superseded (each
/// rule relaxed in turn when it would leave none).
fn candidates(boxes: &[DevBox]) -> Vec<&DevBox> {
    let live: Vec<&DevBox> = boxes.iter().filter(|b| alive(b)).collect();
    let line: Vec<&DevBox> = live.iter().copied().filter(|b| !is_extra(b, boxes)).collect();
    let line = if line.is_empty() { live } else { line };
    let current: Vec<&DevBox> = line.iter().copied().filter(|b| !line.iter().any(|o| superseded_by(b, o))).collect();
    if current.is_empty() {
        line
    } else {
        current
    }
}

/// The primary among `boxes`: the pin when it names a live machine, else
/// the recorded primary while it is still a candidate (sticky: starting or
/// stopping something never moves windows), else running before asleep,
/// then the newest, then `main`.
pub fn choose<'a>(boxes: &'a [DevBox], pinned: Option<&str>, recorded: Option<&str>) -> Option<&'a DevBox> {
    if let Some(p) = pinned.filter(|p| !p.is_empty()) {
        if let Some(b) = boxes.iter().find(|b| b.name == p && alive(b)) {
            return Some(b);
        }
    }
    let c = candidates(boxes);
    if let Some(r) = recorded.filter(|r| !r.is_empty()) {
        if let Some(b) = c.iter().find(|b| b.name == r) {
            return Some(b);
        }
    }
    c.into_iter().max_by(|a, b| {
        let key = |x: &DevBox| (x.state == BoxState::Running, secs(&x.created_at).unwrap_or(0), x.name == "main");
        key(a).cmp(&key(b)).then_with(|| b.name.cmp(&a.name))
    })
}

/// Each machine's role, given the chosen primary.
pub fn role_of(b: &DevBox, all: &[DevBox], primary: Option<&DevBox>) -> Role {
    if primary.is_some_and(|p| p.id == b.id) {
        return Role::Primary;
    }
    if b.is_retired() {
        return Role::Retired;
    }
    if is_extra(b, all) {
        return Role::Extra;
    }
    if all.iter().filter(|o| alive(o) && !is_extra(o, all)).any(|o| superseded_by(b, o)) {
        return Role::Superseded;
    }
    Role::Standby
}

// ── how messages name a machine ──────────────────────────────────────────────

/// How a message names the machine called `name`: `your computer` for the
/// primary (what the user never has to name), else its handle. A machine
/// asked for by `--box` keeps its name.
pub fn label(name: &str) -> String {
    label_with(name, spec::target().as_deref(), pinned().as_deref(), recorded().as_deref())
}

pub fn label_with(name: &str, target: Option<&str>, pinned: Option<&str>, recorded: Option<&str>) -> String {
    let primary = pinned.or(recorded);
    if target.is_none() && primary.is_none_or(|p| p == name) {
        "your computer".into()
    } else {
        name.to_string()
    }
}

/// `ptxp <verb>` for the primary, `ptxp <verb> --box <name>` for another
/// machine: the command a hint names.
pub fn cmd(verb: &str, name: &str) -> String {
    if label(name) == name {
        format!("ptxp {verb} --box {name}")
    } else {
        format!("ptxp {verb}")
    }
}

// ── the files ────────────────────────────────────────────────────────────────

fn read_name(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// The pin (`ptxp use <name>`): `default-box`.
pub fn pinned() -> Option<String> {
    read_name(&paths::default_box_file())
}

/// The last automatic choice: `primary`.
pub fn recorded() -> Option<String> {
    recorded_in(&paths::config_dir())
}

pub fn recorded_in(dir: &Path) -> Option<String> {
    read_name(&dir.join(paths::PRIMARY_FILE))
}

/// Remember `name` as the primary (best effort; never fails the caller).
pub fn record(name: &str) {
    record_in(&paths::config_dir(), name)
}

pub fn record_in(dir: &Path, name: &str) {
    if name.is_empty() || recorded_in(dir).as_deref() == Some(name) {
        return;
    }
    let _ = std::fs::create_dir_all(dir);
    let _ = super::config::write_atomic(&dir.join(paths::PRIMARY_FILE), format!("{name}\n").as_bytes(), 0o644);
}

/// [`choose`] with this computer's pin and record, and the choice recorded.
pub fn resolve(boxes: &[DevBox]) -> Option<&DevBox> {
    let p = choose(boxes, pinned().as_deref(), recorded().as_deref());
    if let Some(b) = p {
        record(&b.name);
    }
    p
}

/// What the migration did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Migrated {
    Nothing,
    /// An older `ptxp use` / `repoint` pin became the record.
    PinToRecord(String),
}

/// Once per computer: an older build's `default-box` (written by `ptxp use`
/// and `repoint` to move the default) becomes the primary record, so it is
/// no longer a pin and a later rescue moves the primary by itself. A
/// computer that already has a record was migrated (or pinned since).
pub fn migrate() -> Migrated {
    migrate_in(&paths::config_dir())
}

pub fn migrate_in(dir: &Path) -> Migrated {
    let rec = dir.join(paths::PRIMARY_FILE);
    if rec.exists() {
        return Migrated::Nothing;
    }
    let pin = dir.join(paths::DEFAULT_BOX_FILE);
    match read_name(&pin) {
        Some(name) => {
            if super::config::write_atomic(&rec, format!("{name}\n").as_bytes(), 0o644).is_ok() {
                let _ = std::fs::remove_file(&pin);
            }
            Migrated::PinToRecord(name)
        }
        None => Migrated::Nothing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn m(name: &str, state: &str, created: Option<&str>, active: Option<&str>, md: serde_json::Value) -> DevBox {
        let mut v = json!({"id": format!("sbx_{name}"), "name": format!("box-{name}"), "state": state, "metadata": md});
        if let Some(c) = created {
            v["created_at"] = json!(c);
        }
        if let Some(a) = active {
            v["last_activity_at"] = json!(a);
        }
        DevBox::from_sandbox(&v).unwrap()
    }
    fn plain(name: &str, state: &str, created: &str, active: &str) -> DevBox {
        m(name, state, Some(created), Some(active), json!({"pt.experience": "box"}))
    }
    fn pick<'a>(v: &'a [DevBox], pin: Option<&str>, rec: Option<&str>) -> &'a str {
        choose(v, pin, rec).map(|b| b.name.as_str()).unwrap_or("-")
    }

    #[test]
    fn one_machine_is_the_primary() {
        let v = [plain("main", "stopped", "2026-10-20T10:00:00Z", "2026-10-27T04:00:00Z")];
        assert_eq!(pick(&v, None, None), "main");
        assert_eq!(pick(&[], None, None), "-");
    }

    #[test]
    fn a_rescue_moves_the_primary_without_a_rename() {
        // prod 2026-10-27: main asleep since 04:32, main2 made at 14:48 from it.
        let main = plain("main", "stopped", "2026-10-25T14:09:00Z", "2026-10-27T04:32:48Z");
        let main2 = plain("main2", "running", "2026-10-27T14:48:25Z", "2026-10-27T15:00:00Z");
        let v = [main.clone(), main2.clone()];
        assert_eq!(pick(&v, None, None), "main2");
        assert_eq!(pick(&v, None, Some("main")), "main2", "a recorded but superseded primary moves");
        assert_eq!(role_of(&main, &v, choose(&v, None, None)), Role::Superseded);
        // main2 asleep too: still main2 (main was last used before main2 was made).
        let asleep = [main.clone(), plain("main2", "stopped", "2026-10-27T14:48:25Z", "2026-10-27T20:00:00Z")];
        assert_eq!(pick(&asleep, None, Some("main")), "main2");
        // An explicit supersede wins even while the old one runs.
        let replaced = [plain("main", "running", "2026-10-25T14:09:00Z", "2026-10-27T15:00:00Z"), m("main2", "stopped", Some("2026-10-27T14:48:25Z"), None, json!({"pt.experience": "box", "pt.supersedes": "sbx_main"}))];
        assert_eq!(pick(&replaced, None, Some("main")), "main2");
    }

    /// A lost or never-provisioned machine never runs again: it is never
    /// chosen, pinned or recorded, so new windows do not target it.
    #[test]
    fn a_lost_machine_is_never_the_primary() {
        let main = plain("main", "stopped", "2026-10-20T10:00:00Z", "2026-10-27T04:00:00Z");
        for dead in ["lost", "failed-provision"] {
            let gone = plain("new", dead, "2026-10-27T10:00:00Z", "2026-10-27T10:00:00Z");
            let v = [main.clone(), gone];
            assert_eq!(pick(&v, None, None), "main", "{dead}: newest but dead");
            assert_eq!(pick(&v, Some("new"), Some("new")), "main", "{dead}: a pin or record on it does not hold");
        }
    }

    #[test]
    fn extras_are_never_the_primary() {
        let main = plain("main", "stopped", "2026-10-20T10:00:00Z", "2026-10-27T12:00:00Z");
        let scaled = plain("main-1", "running", "2026-10-27T11:00:00Z", "2026-10-27T12:30:00Z");
        let tagged = m("spike", "running", Some("2026-10-27T13:00:00Z"), Some("2026-10-27T13:30:00Z"), json!({"pt.experience": "box", "pt.role": "extra"}));
        let v = [main.clone(), scaled.clone(), tagged.clone()];
        assert_eq!(pick(&v, None, None), "main", "asleep, but extras never take over");
        let p = choose(&v, None, None);
        assert_eq!((role_of(&scaled, &v, p), role_of(&tagged, &v, p)), (Role::Extra, Role::Extra));
        // A `-N` name with no base machine is not an extra.
        assert!(!is_extra(&plain("api-2", "running", "2026-10-27T11:00:00Z", "2026-10-27T11:00:00Z"), std::slice::from_ref(&main)));
        // Its base gone, a `-N` machine is the line again; only tagged extras left: the newest.
        assert_eq!(pick(&[scaled, tagged.clone()], None, None), "main-1");
        let older = m("exp", "running", Some("2026-10-27T10:00:00Z"), None, json!({"pt.experience": "box", "pt.role": "extra"}));
        assert_eq!(pick(&[older, tagged], None, None), "spike");
    }

    #[test]
    fn the_record_is_sticky_and_the_pin_wins() {
        let a = plain("main", "running", "2026-10-20T10:00:00Z", "2026-10-27T12:00:00Z");
        let b = plain("work2", "running", "2026-10-26T10:00:00Z", "2026-10-27T12:00:00Z");
        let v = [a, b];
        assert_eq!(pick(&v, None, None), "work2", "running, then the newest");
        assert_eq!(pick(&v, None, Some("main")), "main", "the recorded primary stays");
        assert_eq!(pick(&v, Some("main"), Some("work2")), "main", "a pin wins");
        assert_eq!(pick(&v, Some("gone"), Some("work2")), "work2", "a pin to nothing is ignored");
        let retired = [plain("retired-main-20261027", "stopped", "2026-10-20T10:00:00Z", "2026-10-27T04:00:00Z"), plain("main2", "stopped", "2026-10-27T14:48:25Z", "2026-10-27T15:00:00Z")];
        assert_eq!(pick(&retired, Some("retired-main-20261027"), None), "main2", "never a retired machine");
    }

    #[test]
    fn running_beats_newer_asleep_and_unknown_times_never_supersede() {
        let a = m("main", "running", None, None, json!({"pt.experience": "box"}));
        let b = m("other", "stopped", None, None, json!({"pt.experience": "box"}));
        assert_eq!(pick(&[a.clone(), b.clone()], None, None), "main");
        assert!(!superseded_by(&b, &a) && !superseded_by(&a, &b));
        let failed = plain("main3", "failed", "2026-10-28T10:00:00Z", "2026-10-28T10:00:00Z");
        assert_eq!(pick(&[a, failed], None, None), "main", "a failed machine is never the primary");
    }

    #[test]
    fn messages_name_the_primary_your_computer() {
        assert_eq!(label_with("main2", None, None, Some("main2")), "your computer");
        assert_eq!(label_with("main", None, None, None), "your computer", "nothing recorded yet: the one in use");
        assert_eq!(label_with("main-2", None, None, Some("main2")), "main-2", "another machine keeps its handle");
        assert_eq!(label_with("main2", Some("main2"), None, Some("main2")), "main2", "asked for by --box: its name");
        assert_eq!(label_with("spike", None, Some("spike"), Some("main2")), "your computer", "the pin is the primary");
    }

    #[test]
    fn the_migration_turns_an_old_pin_into_the_record_once() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("platinum");
        assert_eq!(migrate_in(&dir), Migrated::Nothing);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("default-box"), "main2\n").unwrap();
        assert_eq!(migrate_in(&dir), Migrated::PinToRecord("main2".into()));
        assert_eq!(recorded_in(&dir).as_deref(), Some("main2"));
        assert!(!dir.join("default-box").exists(), "no longer a pin");
        // A pin made after the migration stays a pin.
        std::fs::write(dir.join("default-box"), "spike\n").unwrap();
        assert_eq!(migrate_in(&dir), Migrated::Nothing);
        assert!(dir.join("default-box").exists());
        record_in(&dir, "main3");
        assert_eq!(recorded_in(&dir).as_deref(), Some("main3"));
    }
}
