//! A machine's name moved (`ptxp rename`, the web page, another computer):
//! what this computer keys on the name follows it. The pin (`default-box`),
//! the primary record, the box cache (`boxes.json`), each terminal path's
//! echo times (`term-paths.json`) and the share links (`shares.json`). The
//! link daemon re-keys its own files (`link-<name>.*`), since it holds them.
//!
//! Idempotent and best effort: every caller that sees the rename (the
//! command, the daemon, a listing) runs it, and the first one wins.

use super::{paths, spec, Value};
use std::path::Path;

/// The longest machine name (it is `box-<name>` on the API, which takes 63).
pub const NAME_MAX: usize = 48;

/// Why `name` cannot be a machine's new name, or None. Letters, digits, `-`
/// and `_`, starting with a letter or digit, up to [`NAME_MAX`]: the name
/// keys files on every computer and rides in shell commands. `retired-…`
/// is what `ptxp retire` gives, and `auto` is what `ptxp use auto` means.
pub fn problem(name: &str) -> Option<String> {
    if name.is_empty() {
        return Some("a name cannot be empty".into());
    }
    if name.len() > NAME_MAX {
        return Some(format!("a name has at most {NAME_MAX} characters ({} given)", name.len()));
    }
    if !name.as_bytes()[0].is_ascii_alphanumeric() {
        return Some("a name starts with a letter or a digit".into());
    }
    if let Some(c) = name.chars().find(|c| !(c.is_ascii_alphanumeric() || *c == '-' || *c == '_')) {
        return Some(format!("{c:?} is not allowed: letters, digits, - and _"));
    }
    if name.to_ascii_lowercase().starts_with(spec::RETIRED_PREFIX) {
        return Some(format!("{}… names are for retired machines", spec::RETIRED_PREFIX));
    }
    if name.eq_ignore_ascii_case("auto") {
        return Some("auto is reserved (`ptxp use auto` unpins)".into());
    }
    None
}

/// `name` is taken by one of `names` other than `except`: compared without
/// case, since the name keys files on a case-insensitive disk (macOS).
pub fn taken<'a>(name: &str, names: impl IntoIterator<Item = &'a str>, except: &str) -> Option<&'a str> {
    names.into_iter().find(|n| *n != except && n.eq_ignore_ascii_case(name))
}

/// This computer's files follow `from` → `to`.
pub fn follow(from: &str, to: &str) {
    follow_in(&paths::config_dir(), from, to)
}

pub fn follow_in(dir: &Path, from: &str, to: &str) {
    if from == to || from.is_empty() || to.is_empty() {
        return;
    }
    let live = !to.starts_with(spec::RETIRED_PREFIX);
    // The pin and the record: a retired machine is neither.
    let pin = dir.join(paths::DEFAULT_BOX_FILE);
    if read_name(&pin).as_deref() == Some(from) {
        if live {
            let _ = super::config::write_atomic(&pin, format!("{to}\n").as_bytes(), 0o644);
        } else {
            let _ = std::fs::remove_file(&pin);
        }
    }
    if live && super::primary::recorded_in(dir).as_deref() == Some(from) {
        let _ = super::config::write_atomic(&dir.join(paths::PRIMARY_FILE), format!("{to}\n").as_bytes(), 0o644);
    }
    rekey_map(&dir.join("boxes.json"), from, to, 0o644, |v| {
        v["name"] = Value::from(to);
        if v.get("sandbox_name").and_then(Value::as_str).is_some_and(|s| s.starts_with(spec::BOX_PREFIX)) {
            v["sandbox_name"] = Value::from(spec::sandbox_name(to));
        }
    });
    rekey_map(&dir.join("term-paths.json"), from, to, 0o644, |_| {});
    // Share links: a list of {box, port, url, …}, 0600 (a private link is a credential).
    let shares = dir.join("shares.json");
    if let Some(Value::Array(mut rows)) = std::fs::read(&shares).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
        let mut changed = false;
        for r in rows.iter_mut().filter(|r| r.get("box").and_then(Value::as_str) == Some(from)) {
            r["box"] = Value::from(to);
            changed = true;
        }
        if changed {
            if let Ok(b) = serde_json::to_vec_pretty(&Value::Array(rows)) {
                let _ = super::config::write_atomic(&shares, &b, 0o600);
            }
        }
    }
}

/// As dev on the machine after a rename (HOME is dev's): the session
/// records move to the new name (running sessions follow it by themselves:
/// ptxp-term `record::current`), and the report under the old name leaves
/// the shared home. A tmux there takes the new name for its titles. No
/// link is left under the old name: the home volume merges a path that
/// changed from a folder to a link into a `(conflict …)` copy.
pub fn dev_script(from: &str, to: &str) -> String {
    let (f, t) = (super::exec::sh_quote(from), super::exec::sh_quote(to));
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
        t = super::exec::sh_quote(to),
        file = spec::BOX_NAME_FILE,
        dev = super::exec::sh_quote(&format!("HOME=/home/dev; {}", dev_script(from, to))),
    )
}

fn read_name(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// A JSON object keyed by machine name: `from`'s entry moves to `to` (one
/// already under `to` is the newer and stays), changed by `edit`.
fn rekey_map(path: &Path, from: &str, to: &str, mode: u32, edit: impl Fn(&mut Value)) {
    let Some(Value::Object(mut m)) = std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return };
    let Some(mut v) = m.remove(from) else { return };
    if !m.contains_key(to) {
        edit(&mut v);
        m.insert(to.to_string(), v);
    }
    if let Ok(b) = serde_json::to_vec_pretty(&Value::Object(m)) {
        let _ = super::config::write_atomic(path, &b, mode);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_are_checked_with_a_reason() {
        for ok in ["main", "Marko-Mac", "a", "dev_box-2", &"x".repeat(48)] {
            assert_eq!(problem(ok), None, "{ok}");
        }
        for (bad, why) in [
            ("", "empty"),
            (&"x".repeat(49) as &str, "at most 48"),
            ("-x", "starts with"),
            ("_x", "starts with"),
            ("my box", "' ' is not allowed"),
            ("a.b", "'.' is not allowed"),
            ("ü", "starts with"),
            ("a/b", "'/' is not allowed"),
            ("retired-main", "retired"),
            ("Retired-x", "retired"),
            ("auto", "reserved"),
            ("AUTO", "reserved"),
        ] {
            let p = problem(bad).unwrap_or_else(|| panic!("{bad:?} passed"));
            assert!(p.contains(why), "{bad:?}: {p}");
        }
    }

    #[test]
    fn a_name_is_taken_without_regard_to_case() {
        let names = ["main", "Spike", "dev"];
        assert_eq!(taken("spike", names, "main"), Some("Spike"));
        assert_eq!(taken("MAIN", names, "main"), None, "its own name, in another case, is free");
        assert_eq!(taken("other", names, "main"), None);
    }

    #[test]
    fn this_computers_files_follow_a_rename() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("platinum");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("default-box"), "main2\n").unwrap();
        std::fs::write(dir.join("primary"), "main2\n").unwrap();
        let cached = json!({"main2": {"id": "sbx_1", "name": "main2", "sandbox_name": "box-main2", "state": "running"}, "other": {"id": "sbx_2", "name": "other", "sandbox_name": "box-other"}});
        std::fs::write(dir.join("boxes.json"), cached.to_string()).unwrap();
        std::fs::write(dir.join("term-paths.json"), json!({"main2": {"link": {"p50_us": 9, "n": 30, "at": 1}}}).to_string()).unwrap();
        std::fs::write(dir.join("shares.json"), json!([{"box": "main2", "port": 3000, "url": "u", "public": false, "expires": 9, "created": 1}, {"box": "other", "port": 1, "url": "v", "public": true, "expires": 0, "created": 1}]).to_string()).unwrap();

        follow_in(&dir, "main2", "marko");
        let read = |f: &str| std::fs::read_to_string(dir.join(f)).unwrap();
        assert_eq!(read("default-box").trim(), "marko");
        assert_eq!(read("primary").trim(), "marko");
        let c: Value = serde_json::from_str(&read("boxes.json")).unwrap();
        assert!(c.get("main2").is_none());
        assert_eq!((c["marko"]["id"].as_str(), c["marko"]["name"].as_str(), c["marko"]["sandbox_name"].as_str()), (Some("sbx_1"), Some("marko"), Some("box-marko")));
        assert_eq!(c["other"]["name"], "other", "other machines stay");
        let t: Value = serde_json::from_str(&read("term-paths.json")).unwrap();
        assert_eq!(t["marko"]["link"]["n"], 30);
        let s: Value = serde_json::from_str(&read("shares.json")).unwrap();
        assert_eq!((s[0]["box"].as_str(), s[1]["box"].as_str()), (Some("marko"), Some("other")));
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(dir.join("shares.json")).unwrap().permissions().mode() & 0o777, 0o600, "share links stay private");

        // Again (the daemon after the command): nothing changes.
        follow_in(&dir, "main2", "marko");
        assert_eq!(read("primary").trim(), "marko");
        assert!(serde_json::from_str::<Value>(&read("boxes.json")).unwrap().get("marko").is_some());
    }

    #[test]
    fn a_retired_name_is_neither_pinned_nor_recorded() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        std::fs::write(dir.join("default-box"), "main\n").unwrap();
        std::fs::write(dir.join("primary"), "main\n").unwrap();
        follow_in(dir, "main", "retired-main-20261028");
        assert!(!dir.join("default-box").exists(), "the pin goes");
        assert_eq!(std::fs::read_to_string(dir.join("primary")).unwrap().trim(), "main", "the record waits for the next choice");
        // Another machine's pin and record are not touched; no files: nothing happens.
        follow_in(dir, "x", "y");
        assert_eq!(std::fs::read_to_string(dir.join("primary")).unwrap().trim(), "main");
        follow_in(&dir.join("missing"), "a", "b");
    }
}
