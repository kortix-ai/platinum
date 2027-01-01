//! What the box last cleaned by itself (`ptxp agent` runs the cleanup,
//! crates/ptxp/src/cleanup.rs), as every reader states it: one quiet line in
//! the box context, `ptxp status` and `ptxp doctor`.
//!
//! The record is box-local ([`FILE`], tmpfs) because the home is shared by
//! every box. The agent pushes it to the computer on `/ports` as a
//! `{"clean": …}` message (an older daemon ignores it: it reads only
//! `{"ports"…}`), and the daemon keeps it in `link-<box>.clean` for
//! `ptxp status` there.

use std::fmt::Write as _;

/// The record on the box (beside the context file; created by box setup, dev's).
pub const FILE: &str = "/run/pt/clean.json";

/// The box's cleanup state: the last pass, and the last one that freed something.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Record {
    /// Unix seconds of the last pass (whether or not it removed anything).
    #[serde(default)]
    pub ran_at: u64,
    /// Unix seconds of the last pass the disk's fill started (rate limit).
    #[serde(default)]
    pub pressure_at: u64,
    /// Bytes that pressure pass freed (a pass that frees little backs off).
    #[serde(default)]
    pub pressure_freed: u64,
    /// The last pass that removed something; None until one has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last: Option<Pass>,
}

/// One pass that removed something.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Pass {
    /// Unix seconds.
    pub at: u64,
    /// `schedule` (the daily pass), `disk` (the disk passed its threshold), `asked` (`ptxp doctor --fix`).
    pub why: String,
    /// Finished worktrees removed (their branches stay).
    #[serde(default)]
    pub worktrees: u64,
    /// Idle worktrees whose rebuildable folders (dependencies, build output) went.
    #[serde(default)]
    pub trimmed: u64,
    /// Package-manager caches and stores pruned or removed.
    #[serde(default)]
    pub caches: u64,
    /// Docker build cache or dangling images pruned (`Docker cache`).
    #[serde(default)]
    pub docker: bool,
    /// What it freed, about (files linked from elsewhere stay).
    #[serde(default)]
    pub bytes: u64,
    /// The disk's use before and after, in percent (/work's on a box that has one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_pct_before: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_pct_after: Option<u32>,
}

impl Record {
    pub fn read(path: &std::path::Path) -> Option<Record> {
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    }

    /// `cleaned 12 finished worktrees, 9.6 GB, 2 h ago`; None before the first pass that removed anything.
    pub fn line(&self, now: u64) -> Option<String> {
        self.last.as_ref().map(|p| p.line(now))
    }
}

impl Pass {
    /// `cleaned 12 finished worktrees and 2 package caches, 9.6 GB, 2 h ago`.
    pub fn line(&self, now: u64) -> String {
        let mut what: Vec<String> = Vec::new();
        let n = |k: u64, one: &str, many: &str| format!("{k} {}", if k == 1 { one } else { many });
        if self.worktrees > 0 {
            what.push(n(self.worktrees, "finished worktree", "finished worktrees"));
        }
        if self.trimmed > 0 {
            what.push(format!("build output of {}", n(self.trimmed, "idle worktree", "idle worktrees")));
        }
        if self.caches > 0 {
            what.push(n(self.caches, "package cache", "package caches"));
        }
        if self.docker {
            what.push("Docker cache".into());
        }
        let what = match what.len() {
            0 => "this box's disk".to_string(),
            1 => what.remove(0),
            _ => {
                let last = what.pop().unwrap_or_default();
                format!("{} and {last}", what.join(", "))
            }
        };
        let mut s = format!("cleaned {what}");
        if self.bytes > 0 {
            let _ = write!(s, ", {}", ptxp_api::root_disk::human_bytes(self.bytes));
        }
        let _ = write!(s, ", {}", ago(now.saturating_sub(self.at)));
        s
    }
}

/// `just now`, `12 min ago`, `2 h ago`, `3 days ago`.
pub fn ago(s: u64) -> String {
    match s {
        0..=59 => "just now".into(),
        60..=3599 => format!("{} min ago", s / 60),
        3600..=172_799 => format!("{} h ago", s / 3600),
        _ => format!("{} days ago", s / 86_400),
    }
}

/// The agent → daemon message on `/ports`.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CleanMsg {
    pub clean: Record,
}

impl CleanMsg {
    pub fn parse(text: &str) -> Option<CleanMsg> {
        text.starts_with("{\"clean\"").then(|| serde_json::from_str(text).ok()).flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pass() -> Pass {
        Pass { at: 1_000, why: "disk".into(), worktrees: 12, trimmed: 0, caches: 0, docker: false, bytes: 9_600_000_000, used_pct_before: Some(84), used_pct_after: Some(61) }
    }

    #[test]
    fn the_line_says_what_and_when() {
        assert_eq!(pass().line(1_000 + 2 * 3600 + 50), "cleaned 12 finished worktrees, 9.6 GB, 2 h ago");
        let p = Pass { worktrees: 1, caches: 2, docker: true, ..pass() };
        assert_eq!(p.line(1_030), "cleaned 1 finished worktree, 2 package caches and Docker cache, 9.6 GB, just now");
        let p = Pass { worktrees: 0, caches: 1, bytes: 0, ..pass() };
        assert_eq!(p.line(1_000 + 3 * 86_400), "cleaned 1 package cache, 3 days ago");
        let p = Pass { worktrees: 3, trimmed: 5, caches: 1, ..pass() };
        assert_eq!(p.line(1_000), "cleaned 3 finished worktrees, build output of 5 idle worktrees and 1 package cache, 9.6 GB, just now");
        // A record an older box wrote (no `trimmed`) still reads.
        let old: Pass = serde_json::from_str(r#"{"at":1,"why":"disk","worktrees":2,"bytes":5}"#).unwrap();
        assert_eq!(old.trimmed, 0);
        assert_eq!(Record::default().line(5), None, "nothing removed yet: nothing to say");
    }

    #[test]
    fn the_message_round_trips_and_an_older_reader_skips_it() {
        let m = CleanMsg { clean: Record { ran_at: 7, last: Some(pass()), ..Default::default() } };
        let t = serde_json::to_string(&m).unwrap();
        assert_eq!(CleanMsg::parse(&t), Some(m));
        assert!(crate::protocol::PortsMsg::parse(&t).is_none(), "a daemon that knows only ports ignores it");
        assert!(CleanMsg::parse("{\"ports\":[]}").is_none());
    }
}
