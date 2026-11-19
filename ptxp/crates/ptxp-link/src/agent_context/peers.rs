//! What each box reports about itself to the others: a small JSON file per
//! box on the shared home (`~/.pt/boxes/<box>.json`), rewritten by that box's
//! `ptxp agent` with the context. The API knows every box's state and size;
//! only the box knows its load, its terminal sessions and which coding agents
//! run on it, so every box's context lists every box through these files.
//!
//! The file holds counts and numbers, never a command line, a path or an
//! environment value. It is not written while onboarding's home upload is on
//! its way (a box mount that commits before the upload is pulled is the
//! stale-mount merge in docs/internal/ptxp.md "Known issues").

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Under the home: one `<box>.json` per box.
pub const DIR: &str = ".pt/boxes";
/// A report older than this says nothing about the box now.
pub const FRESH_SECS: u64 = 180;
/// A report older than this is deleted by whichever box reads it.
pub const GONE_SECS: u64 = 7 * 86_400;

/// The coding agents counted, by the program name they run as.
pub const AGENTS: [&str; 4] = ["claude", "codex", "opencode", "pi"];

/// One box's report.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Report {
    pub name: String,
    /// Unix seconds when it was written.
    pub at: u64,
    pub cpus: usize,
    pub ram_mb: u64,
    /// 1-minute load average.
    pub load1: Option<f64>,
    pub busy: bool,
    pub sessions: Option<usize>,
    /// `claude` → 2: agent processes running there (not their children).
    #[serde(default)]
    pub agents: BTreeMap<String, usize>,
}

/// `claude 2, codex 1`, or `no agents`.
pub fn agents_text(a: &BTreeMap<String, usize>) -> String {
    let v: Vec<String> = AGENTS.iter().filter_map(|k| a.get(*k).filter(|n| **n > 0).map(|n| format!("{k} {n}"))).collect();
    if v.is_empty() {
        "no agents".into()
    } else {
        v.join(", ")
    }
}

/// The agent a process is, from its argv: `claude`, `/usr/bin/codex`,
/// `node /…/bin/claude`, `bun …/opencode`, `node …/pi`. Only the program
/// names are looked at, never kept.
pub fn agent_of(argv0: &str, argv1: Option<&str>) -> Option<&'static str> {
    let base = |s: &str| s.rsplit('/').next().unwrap_or(s).to_string();
    let b0 = base(argv0);
    let pick = |b: &str| AGENTS.iter().copied().find(|a| b == *a || b.strip_prefix(a).is_some_and(|r| r.starts_with(['-', '.'])) && !b.ends_with(".sh"));
    if let Some(a) = pick(&b0) {
        return Some(a);
    }
    if matches!(b0.as_str(), "node" | "bun" | "deno" | "nodejs") {
        let a1 = argv1?;
        // A package's entry point run directly (`node …/claude-code/cli.js`).
        const PACKAGES: [(&str, &str); 4] = [("/claude-code/", "claude"), ("/@openai/codex/", "codex"), ("/opencode-ai/", "opencode"), ("/pi-coding-agent/", "pi")];
        return pick(&base(a1)).or_else(|| PACKAGES.iter().find(|(p, _)| a1.contains(p)).map(|(_, a)| *a));
    }
    None
}

/// The agent processes under `proc_root`, counted per agent; a process
/// whose parent is the same agent (a worker it started) is not counted.
pub fn census(proc_root: &Path) -> BTreeMap<String, usize> {
    let mut seen: BTreeMap<u32, (&'static str, u32)> = BTreeMap::new();
    let Ok(rd) = std::fs::read_dir(proc_root) else { return BTreeMap::new() };
    for e in rd.flatten() {
        let Some(pid) = e.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
        let Ok(raw) = std::fs::read(e.path().join("cmdline")) else { continue };
        let mut args = raw.split(|b| *b == 0).filter(|a| !a.is_empty()).map(|a| String::from_utf8_lossy(a).into_owned());
        let Some(a0) = args.next() else { continue };
        let a1 = args.next();
        let Some(agent) = agent_of(&a0, a1.as_deref()) else { continue };
        seen.insert(pid, (agent, ppid(&e.path()).unwrap_or(0)));
    }
    let mut out = BTreeMap::new();
    for (agent, parent) in seen.values() {
        if seen.get(parent).is_some_and(|(a, _)| a == agent) {
            continue;
        }
        *out.entry((*agent).to_string()).or_insert(0) += 1;
    }
    out
}

fn ppid(dir: &Path) -> Option<u32> {
    let stat = std::fs::read_to_string(dir.join("stat")).ok()?;
    // `pid (comm) state ppid …`; comm may hold spaces and parentheses.
    stat.rsplit_once(") ")?.1.split_whitespace().nth(1)?.parse().ok()
}

fn file(dir: &Path, name: &str) -> Option<PathBuf> {
    let ok = !name.is_empty() && name.len() <= 64 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.') && !name.starts_with('.');
    ok.then(|| dir.join(format!("{name}.json")))
}

/// This box's report, atomically (only rewritten when something but the
/// time changed, or every [`FRESH_SECS`] / 2, so the home is not churned).
pub fn publish(dir: &Path, r: &Report) -> std::io::Result<bool> {
    let Some(p) = file(dir, &r.name) else { return Ok(false) };
    if let Some(old) = std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Report>(&t).ok()) {
        let same = Report { at: r.at, ..old.clone() } == *r;
        if same && r.at.saturating_sub(old.at) < FRESH_SECS / 2 {
            return Ok(false);
        }
    }
    let text = serde_json::to_string(r).map_err(std::io::Error::other)?;
    super::write(&p, &format!("{text}\n"))?;
    Ok(true)
}

/// Every other box's fresh report, by name; reports past [`GONE_SECS`]
/// removed (not while the home is held: `prune` false).
pub fn read_all(dir: &Path, me: &str, now: u64) -> BTreeMap<String, Report> {
    read_all_with(dir, me, now, true)
}

pub fn read_all_with(dir: &Path, me: &str, now: u64, prune: bool) -> BTreeMap<String, Report> {
    let mut out = BTreeMap::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Some(r) = std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Report>(&t).ok()) else { continue };
        if now.saturating_sub(r.at) > GONE_SECS {
            if prune {
                let _ = std::fs::remove_file(&p);
            }
            continue;
        }
        if r.name == me || now.saturating_sub(r.at) > FRESH_SECS {
            continue;
        }
        out.insert(r.name.clone(), r);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agents_are_known_by_their_program_names_only() {
        for (a0, a1, want) in [
            ("claude", None, Some("claude")),
            ("/home/dev/.local/bin/claude", Some("--resume"), Some("claude")),
            ("node", Some("/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"), Some("claude")),
            ("node", Some("/work/app/server.js"), None),
            ("node", Some("/home/dev/.npm-global/bin/pi"), Some("pi")),
            ("/usr/local/bin/codex", Some("exec"), Some("codex")),
            ("codex-linux-x64", None, Some("codex")),
            ("bun", Some("/opt/pt/bin/opencode"), Some("opencode")),
            ("opencode", Some("run"), Some("opencode")),
            ("pip", None, None),
            ("ping", None, None),
            ("zsh", Some("claude"), None),
            ("/usr/bin/python3", Some("claude"), None),
        ] {
            assert_eq!(agent_of(a0, a1), want, "{a0} {a1:?}");
        }
    }

    #[test]
    fn the_census_counts_agents_not_their_workers() {
        let d = tempfile::tempdir().unwrap();
        let put = |pid: u32, ppid: u32, argv: &[&str]| {
            let p = d.path().join(pid.to_string());
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join("cmdline"), argv.iter().map(|a| format!("{a}\0")).collect::<String>()).unwrap();
            std::fs::write(p.join("stat"), format!("{pid} (we ird) name) S {ppid} 1 1 0\n")).unwrap();
        };
        put(10, 1, &["zsh"]);
        put(11, 10, &["claude", "--token=SECRET"]);
        put(12, 11, &["claude"]); // its worker
        put(13, 10, &["claude"]);
        put(20, 1, &["codex", "exec"]);
        put(30, 1, &["node", "/x/bin/pi"]);
        std::fs::create_dir_all(d.path().join("self")).unwrap();
        let c = census(d.path());
        assert_eq!(c.get("claude"), Some(&2));
        assert_eq!((c.get("codex"), c.get("pi"), c.get("opencode")), (Some(&1), Some(&1), None));
        assert_eq!(agents_text(&c), "claude 2, codex 1, pi 1");
        assert_eq!(agents_text(&BTreeMap::new()), "no agents");
        assert!(!format!("{c:?}").contains("SECRET"));
    }

    #[test]
    fn reports_are_shared_fresh_only_and_written_only_on_change() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join(".pt/boxes");
        let me = Report { name: "main".into(), at: 1000, cpus: 4, ram_mb: 8192, load1: Some(0.5), busy: false, sessions: Some(1), agents: BTreeMap::from([("claude".into(), 1)]) };
        assert!(publish(&dir, &me).unwrap());
        assert!(!publish(&dir, &Report { at: 1030, ..me.clone() }).unwrap(), "only the time changed");
        assert!(publish(&dir, &Report { at: 1030, sessions: Some(2), ..me.clone() }).unwrap());
        assert!(publish(&dir, &Report { at: 1030 + FRESH_SECS, sessions: Some(2), ..me.clone() }).unwrap(), "kept fresh");
        let other = Report { name: "main-1".into(), at: 1000 + FRESH_SECS, ..me.clone() };
        publish(&dir, &other).unwrap();
        publish(&dir, &Report { name: "old".into(), at: 10, ..me.clone() }).unwrap();
        assert!(!publish(&dir, &Report { name: "../x".into(), ..me.clone() }).unwrap(), "a name is never a path");
        let now = 1000 + FRESH_SECS + 5;
        let all = read_all(&dir, "main", now);
        assert_eq!(all.keys().collect::<Vec<_>>(), ["main-1"], "{all:?}");
        let later = read_all(&dir, "main", GONE_SECS + 100);
        assert!(later.is_empty() && !dir.join("old.json").exists(), "a week-old report is removed");
    }
}
