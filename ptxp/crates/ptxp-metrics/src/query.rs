//! `ptxp metrics`: p50/p90/p99 and counts per op, from the local log (or
//! any JSONL of events, e.g. a day file from the shared volume).
//! Percentiles are over successful events only; failures are counted.

use crate::event::Event;
use crate::time;
use ptxp_ui::{Align, Table};
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::Path;

/// `--op`, `--since`, `--lane`, `--region`, `--box`.
#[derive(Clone, Debug, Default)]
pub struct Filter {
    /// Comma-separated; `box.*` globs, `box` also matches `box.create`.
    pub op: Option<String>,
    /// Unix ms; events before it are skipped.
    pub since_ms: Option<u64>,
    pub lane: Option<String>,
    pub region: Option<String>,
    pub box_name: Option<String>,
}

impl Filter {
    pub fn matches(&self, ev: &Event) -> bool {
        if let Some(ops) = &self.op {
            if !ops.split(',').map(str::trim).filter(|p| !p.is_empty()).any(|p| op_matches(p, &ev.op)) {
                return false;
            }
        }
        if let Some(t) = self.since_ms {
            if ev.at_ms() < t {
                return false;
            }
        }
        let eq = |want: &Option<String>, got: &Option<String>| want.as_ref().is_none_or(|w| got.as_deref() == Some(w.as_str()));
        eq(&self.lane, &ev.lane) && eq(&self.region, &ev.region) && eq(&self.box_name, &ev.box_name)
    }
}

/// `bench.*` / `*.start` / `box` (itself and `box.…`).
pub fn op_matches(pattern: &str, op: &str) -> bool {
    if let Some((head, tail)) = pattern.split_once('*') {
        return op.len() >= head.len() + tail.len() && op.starts_with(head) && op[head.len()..].ends_with(tail.trim_start_matches('*'));
    }
    op == pattern || (op.starts_with(pattern) && op.as_bytes().get(pattern.len()) == Some(&b'.'))
}

/// `30m`, `24h`, `7d`, `2w`, `90s`, or a date / ISO instant (UTC) → unix ms.
pub fn parse_since(s: &str, now_ms: u64) -> Option<u64> {
    let s = s.trim();
    if let Some(t) = time::parse_iso(s) {
        return Some(t);
    }
    let (num, unit) = s.split_at(s.find(|c: char| !c.is_ascii_digit())?);
    let n: u64 = num.parse().ok()?;
    let ms = match unit {
        "s" => 1_000,
        "m" | "min" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        "w" => 7 * 86_400_000,
        _ => return None,
    };
    Some(now_ms.saturating_sub(n.checked_mul(ms)?))
}

/// Every matching event of `path` (and its rotated `.1`, older first).
/// Unreadable lines are skipped; a missing file is no events.
pub fn load(path: &Path, f: &Filter) -> Vec<Event> {
    let mut out = Vec::new();
    for p in [crate::recorder::rotated(path), path.to_path_buf()] {
        let Ok(file) = std::fs::File::open(&p) else { continue };
        out.extend(parse_lines(BufReader::new(file), f));
    }
    out
}

pub fn parse_lines(r: impl BufRead, f: &Filter) -> Vec<Event> {
    r.lines()
        .map_while(Result::ok)
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str::<Event>(&l).ok())
        .filter(|e| f.matches(e))
        .collect()
}

/// Nearest-rank percentile of sorted `xs` (`p` in 0..=100). 0 when empty.
pub fn percentile(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct PhaseStats {
    pub n: usize,
    pub p50: u64,
    pub p90: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct OpStats {
    pub op: String,
    /// Events, ok and failed.
    pub n: usize,
    pub ok: usize,
    pub failed: usize,
    pub p50: u64,
    pub p90: u64,
    pub p99: u64,
    pub max: u64,
    pub mean: u64,
    /// Bytes of the ok events (uploads), summed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// The most frequent failure codes, most first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<(String, usize)>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub phases: BTreeMap<String, PhaseStats>,
    pub last: String,
}

/// One row per op, ordered by op.
pub fn summarize(events: &[Event]) -> Vec<OpStats> {
    let mut by: BTreeMap<&str, Vec<&Event>> = BTreeMap::new();
    for e in events {
        by.entry(e.op.as_str()).or_default().push(e);
    }
    by.into_iter()
        .map(|(op, evs)| {
            let mut ms: Vec<u64> = evs.iter().filter(|e| e.ok).map(|e| e.ms).collect();
            ms.sort_unstable();
            let mut phases: BTreeMap<String, Vec<u64>> = BTreeMap::new();
            let mut errors: BTreeMap<String, usize> = BTreeMap::new();
            let mut bytes: Option<u64> = None;
            for e in &evs {
                if e.ok {
                    for (k, v) in &e.phases {
                        phases.entry(k.clone()).or_default().push(*v);
                    }
                    if let Some(b) = e.bytes {
                        *bytes.get_or_insert(0) += b;
                    }
                } else {
                    *errors.entry(e.error_code.clone().unwrap_or_else(|| "error".into())).or_default() += 1;
                }
            }
            let mut errors: Vec<(String, usize)> = errors.into_iter().collect();
            errors.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            errors.truncate(3);
            OpStats {
                op: op.to_string(),
                n: evs.len(),
                ok: ms.len(),
                failed: evs.len() - ms.len(),
                p50: percentile(&ms, 50.0),
                p90: percentile(&ms, 90.0),
                p99: percentile(&ms, 99.0),
                max: ms.last().copied().unwrap_or(0),
                mean: if ms.is_empty() { 0 } else { ms.iter().sum::<u64>() / ms.len() as u64 },
                bytes,
                errors,
                phases: phases
                    .into_iter()
                    .map(|(k, mut v)| {
                        v.sort_unstable();
                        (k, PhaseStats { n: v.len(), p50: percentile(&v, 50.0), p90: percentile(&v, 90.0) })
                    })
                    .collect(),
                last: evs.iter().map(|e| e.ts.as_str()).max().unwrap_or("").to_string(),
            }
        })
        .collect()
}

/// The order phases happen in, so a row reads left to right as time passes.
const PHASE_ORDER: &[&str] = &[
    "accept", "provisioning", "starting", "running", "exec", "home", "setup", "stop", "resize", "start", "connect", "first_byte", "shell",
    "listen", "forward", "plan", "hash", "blocks", "commit", "retry_wait", "headers", "body",
];

pub fn ordered_phases(p: &BTreeMap<String, PhaseStats>) -> Vec<(&str, &PhaseStats)> {
    let rank = |k: &str| PHASE_ORDER.iter().position(|x| *x == k).unwrap_or(PHASE_ORDER.len());
    let mut v: Vec<(&str, &PhaseStats)> = p.iter().map(|(k, s)| (k.as_str(), s)).collect();
    v.sort_by(|a, b| rank(a.0).cmp(&rank(b.0)).then(a.0.cmp(b.0)));
    v
}

/// `op  n  ok  p50  p90  p99  max  phases (p50)`, numbers right-aligned.
pub fn table(stats: &[OpStats]) -> Table {
    let mut t = Table::new(["op", "n", "failed", "p50", "p90", "p99", "max", "phases (p50)"]);
    for c in 1..=6 {
        t = t.align(c, Align::Right);
    }
    for s in stats {
        let phases: Vec<String> = ordered_phases(&s.phases).into_iter().map(|(k, p)| format!("{k} {}", fmt_ms(p.p50))).collect();
        let dash = |v: u64| if s.ok == 0 { "–".to_string() } else { fmt_ms(v) };
        t.row([
            s.op.clone(),
            s.n.to_string(),
            if s.failed == 0 { String::new() } else { s.failed.to_string() },
            dash(s.p50),
            dash(s.p90),
            dash(s.p99),
            dash(s.max),
            phases.join(" · "),
        ]);
    }
    t
}

/// `{"ops": [...], "events": n}` for `--json`.
pub fn json(stats: &[OpStats]) -> serde_json::Value {
    serde_json::json!({ "events": stats.iter().map(|s| s.n).sum::<usize>(), "ops": stats })
}

/// `340ms`, `1.2s`, `12s`, `3m04s` (the ptxp-ui duration style).
pub fn fmt_ms(ms: u64) -> String {
    match ms {
        0..=999 => format!("{ms}ms"),
        1_000..=9_999 => format!("{:.1}s", ms as f64 / 1000.0),
        10_000..=59_999 => format!("{}s", ms / 1000),
        _ => format!("{}m{:02}s", ms / 60_000, ms / 1000 % 60),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(op: &str, ms: u64, ok: bool, ts: &str) -> Event {
        let mut e = Event::new(op, ms, ok);
        e.ts = ts.into();
        e
    }

    #[test]
    fn percentiles_are_nearest_rank() {
        let xs: Vec<u64> = (1..=100).collect();
        assert_eq!(percentile(&xs, 50.0), 50);
        assert_eq!(percentile(&xs, 90.0), 90);
        assert_eq!(percentile(&xs, 99.0), 99);
        assert_eq!(percentile(&xs, 100.0), 100);
        assert_eq!(percentile(&xs, 0.0), 1);
        assert_eq!(percentile(&[7], 99.0), 7);
        assert_eq!(percentile(&[1, 2], 50.0), 1);
        assert_eq!(percentile(&[], 50.0), 0);
    }

    #[test]
    fn op_patterns() {
        assert!(op_matches("box", "box"));
        assert!(op_matches("box", "box.create"));
        assert!(!op_matches("box", "boxes"));
        assert!(op_matches("bench.*", "bench.echo"));
        assert!(!op_matches("bench.*", "box.create"));
        assert!(op_matches("*.start", "box.start"));
        assert!(op_matches("*", "anything"));
        assert!(!op_matches("box.create", "box"));
    }

    #[test]
    fn since() {
        let now = time::parse_iso("2026-10-24T12:00:00Z").unwrap();
        assert_eq!(parse_since("2h", now), time::parse_iso("2026-10-24T10:00:00Z"));
        assert_eq!(parse_since("7d", now), time::parse_iso("2026-10-17T12:00:00Z"));
        assert_eq!(parse_since("1w", now), parse_since("7d", now));
        assert_eq!(parse_since("30m", now), time::parse_iso("2026-10-24T11:30:00Z"));
        assert_eq!(parse_since("2026-10-20", now), time::parse_iso("2026-10-20T00:00:00Z"));
        assert_eq!(parse_since("7y", now), None);
        assert_eq!(parse_since("d", now), None);
        assert_eq!(parse_since("99999999999999999d", now), None);
    }

    #[test]
    fn filters_and_summaries() {
        let mut evs = vec![];
        for i in 1..=10 {
            let mut e = ev("box.create", i * 100, true, "2026-10-24T10:00:00Z");
            e.lane = Some("prod".into());
            e.box_name = Some(if i % 2 == 0 { "main".into() } else { "b".into() });
            e.phases.insert("accept".into(), i * 10);
            e.phases.insert("setup".into(), 5);
            evs.push(e);
        }
        let mut f = ev("box.create", 99_999, false, "2026-10-24T10:00:01Z");
        f.error_code = Some("http_503".into());
        f.lane = Some("prod".into());
        evs.push(f);
        let mut other = ev("scan", 300, true, "2026-10-20T10:00:00Z");
        other.lane = Some("dev".into());
        other.bytes = Some(10);
        evs.push(other);

        let s = summarize(&evs);
        assert_eq!(s.len(), 2);
        let c = &s[0];
        assert_eq!((c.op.as_str(), c.n, c.ok, c.failed), ("box.create", 11, 10, 1));
        assert_eq!((c.p50, c.p90, c.p99, c.max, c.mean), (500, 900, 1000, 1000, 550));
        assert_eq!(c.errors, vec![("http_503".to_string(), 1)]);
        assert_eq!(c.phases["accept"], PhaseStats { n: 10, p50: 50, p90: 90 });
        assert_eq!(c.last, "2026-10-24T10:00:01Z");
        assert_eq!(s[1].bytes, Some(10));

        let only = |f: Filter| evs.iter().filter(|e| f.matches(e)).count();
        assert_eq!(only(Filter { lane: Some("dev".into()), ..Filter::default() }), 1);
        assert_eq!(only(Filter { box_name: Some("main".into()), ..Filter::default() }), 5);
        assert_eq!(only(Filter { op: Some("scan, bench.*".into()), ..Filter::default() }), 1);
        assert_eq!(only(Filter { since_ms: time::parse_iso("2026-10-21"), ..Filter::default() }), 11);
        assert_eq!(only(Filter { region: Some("eu-west".into()), ..Filter::default() }), 0);

        let t = table(&s);
        assert_eq!(t.rows[0][..7], ["box.create", "11", "1", "500ms", "900ms", "1.0s", "1.0s"]);
        assert_eq!(t.rows[0][7], "accept 50ms · setup 5ms");
        assert_eq!(t.align[3], Align::Right);
        let j = json(&s);
        assert_eq!(j["events"], 12);
        assert_eq!(j["ops"][0]["p90"], 900);
        assert_eq!(j["ops"][0]["errors"][0][0], "http_503");
    }

    #[test]
    fn a_failure_only_op_shows_dashes() {
        let s = summarize(&[ev("box.fork", 5, false, "2026-10-24T10:00:00Z")]);
        assert_eq!(table(&s).rows[0][3], "–");
    }

    #[test]
    fn loads_rotated_then_current_and_skips_garbage() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("metrics.jsonl");
        let line = |op: &str| serde_json::to_string(&ev(op, 1, true, "2026-10-24T10:00:00Z")).unwrap();
        std::fs::write(crate::recorder::rotated(&p), format!("{}\n", line("old"))).unwrap();
        std::fs::write(&p, format!("{}\nnot json\n\n{{\"half\":\n{}\n", line("a"), line("b"))).unwrap();
        let evs = load(&p, &Filter::default());
        assert_eq!(evs.iter().map(|e| e.op.as_str()).collect::<Vec<_>>(), ["old", "a", "b"]);
        assert!(load(&dir.path().join("missing"), &Filter::default()).is_empty());
    }

    #[test]
    fn phases_read_in_time_order() {
        let mut p = BTreeMap::new();
        for k in ["setup", "zeta", "running", "accept", "provisioning"] {
            p.insert(k.to_string(), PhaseStats::default());
        }
        let names: Vec<&str> = ordered_phases(&p).into_iter().map(|x| x.0).collect();
        assert_eq!(names, ["accept", "provisioning", "running", "setup", "zeta"]);
    }

    #[test]
    fn durations() {
        assert_eq!(fmt_ms(340), "340ms");
        assert_eq!(fmt_ms(1234), "1.2s");
        assert_eq!(fmt_ms(12_800), "12s");
        assert_eq!(fmt_ms(184_000), "3m04s");
    }
}
