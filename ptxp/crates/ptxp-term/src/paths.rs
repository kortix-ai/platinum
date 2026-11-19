//! Which terminal path a new window leads with, from the echoes earlier
//! sessions on that box measured (`attach.echo`): the link (straight to the
//! box's host) or the platform's `/terminal` (the API's edge, then the API).
//! Near the region the link is a hop shorter; farther away the edge's
//! backbone can beat the public route to the host (live 2026-10-24 from
//! Belgrade to eu-west: link p50 62 ms, `/terminal` 44 ms, region RTT 56 ms).
//!
//! Each path's median is kept per box in `term-paths.json` (config dir). A
//! path never measured, or a loser measured more than a day ago, leads once
//! so both stay known; the other still joins the race after the head start,
//! so a window never waits on the slower path's failure.

use std::collections::BTreeMap;
use std::path::Path;

/// A session needs this many echoes to count (a few keys say nothing).
pub const MIN_SAMPLES: usize = 20;
/// The link stays the lead unless `/terminal` is faster by more than this.
pub const MARGIN_US: u64 = 3_000;
/// A losing path is tried again after this.
pub const RETRY_LOSER_MS: u64 = 24 * 3_600_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lead {
    Link,
    Api,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Stat {
    pub p50_us: u64,
    pub n: u64,
    /// Unix ms of the session that measured it.
    pub at: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Paths {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<Stat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<Stat>,
}

fn file() -> std::path::PathBuf {
    ptxp_api::paths::config_dir().join("term-paths.json")
}

fn load(p: &Path) -> BTreeMap<String, Paths> {
    std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// The lead for a new window on `box_name` (the link only when it serves one).
pub fn lead(box_name: &str) -> Lead {
    decide(load(&file()).get(box_name).copied().unwrap_or_default(), ptxp_api::util::now_ms())
}

pub fn decide(p: Paths, now: u64) -> Lead {
    match (p.link, p.api) {
        // Unknown: the link (a hop shorter wherever the route is direct).
        (None, None) => Lead::Link,
        // One side never measured: it leads once.
        (Some(_), None) => Lead::Api,
        (None, Some(_)) => Lead::Link,
        (Some(l), Some(a)) => {
            let api_wins = a.p50_us + MARGIN_US < l.p50_us;
            let (winner, loser) = if api_wins { (Lead::Api, l) } else { (Lead::Link, a) };
            let other = if api_wins { Lead::Link } else { Lead::Api };
            // A loser measured long ago may have become the faster one (the
            // user moved, a route changed): it leads one window.
            if now.saturating_sub(loser.at) > RETRY_LOSER_MS { other } else { winner }
        }
    }
}

/// The median of µs samples.
fn median(v: &[u64]) -> u64 {
    let mut s = v.to_vec();
    s.sort_unstable();
    s[s.len() / 2]
}

/// A session's echoes on one path, when there were enough of them.
pub fn record(box_name: &str, link: bool, samples_us: &[u64]) {
    record_in(&file(), box_name, link, samples_us, ptxp_api::util::now_ms());
}

pub fn record_in(p: &Path, box_name: &str, link: bool, samples_us: &[u64], now: u64) {
    if samples_us.len() < MIN_SAMPLES {
        return;
    }
    let mut all = load(p);
    let e = all.entry(box_name.to_string()).or_default();
    let s = Some(Stat { p50_us: median(samples_us), n: samples_us.len() as u64, at: now });
    if link {
        e.link = s;
    } else {
        e.api = s;
    }
    if let Ok(b) = serde_json::to_vec(&all) {
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = ptxp_api::config::write_atomic(p, &b, 0o600);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stat(p50_ms: u64, at: u64) -> Option<Stat> {
        Some(Stat { p50_us: p50_ms * 1000, n: 100, at })
    }

    #[test]
    fn the_faster_path_leads() {
        let now = 10 * RETRY_LOSER_MS;
        assert_eq!(decide(Paths::default(), now), Lead::Link);
        // Belgrade → eu-west: the edge's backbone wins.
        assert_eq!(decide(Paths { link: stat(62, now), api: stat(44, now) }, now), Lead::Api);
        // Berlin: the link is a hop shorter.
        assert_eq!(decide(Paths { link: stat(38, now), api: stat(43, now) }, now), Lead::Link);
        // Within the margin: the link.
        assert_eq!(decide(Paths { link: stat(45, now), api: stat(43, now) }, now), Lead::Link);
    }

    #[test]
    fn unknown_and_stale_paths_get_one_window() {
        let now = 10 * RETRY_LOSER_MS;
        assert_eq!(decide(Paths { link: stat(40, now), api: None }, now), Lead::Api);
        assert_eq!(decide(Paths { link: None, api: stat(40, now) }, now), Lead::Link);
        let old = now - RETRY_LOSER_MS - 1;
        assert_eq!(decide(Paths { link: stat(62, old), api: stat(44, now) }, now), Lead::Link);
        assert_eq!(decide(Paths { link: stat(38, now), api: stat(44, old) }, now), Lead::Api);
    }

    #[test]
    fn sessions_record_medians_per_box() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("term-paths.json");
        record_in(&p, "main", true, &[1000; 5], 1);
        assert!(!p.exists(), "a few keys are not a measurement");
        let xs: Vec<u64> = (1..=41).map(|i| i * 1000).collect();
        record_in(&p, "main", true, &xs, 7);
        record_in(&p, "main", false, &[30_000; 25], 8);
        record_in(&p, "other", false, &[50_000; 25], 9);
        let all = load(&p);
        assert_eq!(all["main"].link, Some(Stat { p50_us: 21_000, n: 41, at: 7 }));
        assert_eq!(all["main"].api.map(|s| s.p50_us), Some(30_000));
        assert!(all["other"].link.is_none());
        assert_eq!(decide(all["main"], 10), Lead::Link);
    }
}
