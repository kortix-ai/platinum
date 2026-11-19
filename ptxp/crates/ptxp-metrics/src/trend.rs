//! `reports/experience/trend.md`: per op p50/p90 of every bench run over
//! time, with the API's deployed commit, so a slower op can be bisected to
//! the deploy that made it slower. The file is a markdown table that is
//! also the machine record: [`append`] parses it back to judge a new run
//! against the 7-day median of the same lane, suite and op.

use crate::bench::Report;
use serde::Serialize;
use std::path::Path;

/// A p50 this much over the median is a regression (> 20 %).
pub const THRESHOLD: f64 = 1.2;
pub const WINDOW_MS: u64 = 7 * 86_400_000;
/// Fewer earlier runs than this in the window: no verdict yet.
pub const MIN_HISTORY: usize = 3;
/// And never for less than this: a 9 ms → 12 ms echo is noise, not news.
pub const MIN_DELTA_MS: u64 = 10;

const HEADER: &str = "# ptxp trend

Per op p50/p90 of each `ptxp bench` run, newest last, written by
`verify/experience/loop.sh`. `API` is the deployed commit from the API's public
manifest. A flag marks a p50 more than 20 % over the op's 7-day median on the
same lane and suite (`slower`), or an op that failed in that run (`failed`).

| At | Lane | API | Suite | Op | n | Failed | p50 ms | p90 ms | Flag |
|---|---|---|---|---|---:|---:|---:|---:|---|
";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct TrendRow {
    pub at: String,
    pub lane: String,
    pub api_sha: String,
    pub suite: String,
    pub op: String,
    pub n: usize,
    pub failed: usize,
    /// None when every sample failed.
    pub p50: Option<u64>,
    pub p90: Option<u64>,
    pub flag: String,
}

impl TrendRow {
    fn line(&self) -> String {
        let num = |v: Option<u64>| v.map(|x| x.to_string()).unwrap_or_else(|| "–".into());
        format!(
            "| {} | {} | {} | {} | {} | {} | {} | {} | {} | {} |",
            self.at,
            self.lane,
            if self.api_sha.is_empty() { "?" } else { &self.api_sha },
            self.suite,
            self.op,
            self.n,
            self.failed,
            num(self.p50),
            num(self.p90),
            self.flag
        )
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Regression {
    pub lane: String,
    pub suite: String,
    pub op: String,
    /// `slower` or `failed`.
    pub kind: String,
    pub p50: Option<u64>,
    pub median: Option<u64>,
    /// p50 / median.
    pub ratio: Option<f64>,
    pub history: usize,
    pub api_sha: String,
}

impl std::fmt::Display for Regression {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match (self.kind.as_str(), self.p50, self.median, self.ratio) {
            ("slower", Some(p), Some(m), Some(r)) => write!(
                f,
                "{} {} {}: p50 {} vs 7-day median {} (+{:.0} %) at API {}",
                self.lane,
                self.suite,
                self.op,
                crate::query::fmt_ms(p),
                crate::query::fmt_ms(m),
                (r - 1.0) * 100.0,
                self.api_sha
            ),
            _ => write!(f, "{} {} {}: failed at API {}", self.lane, self.suite, self.op, self.api_sha),
        }
    }
}

/// The rows of a trend file (anything else in it is ignored).
pub fn parse(text: &str) -> Vec<TrendRow> {
    text.lines()
        .filter_map(|l| {
            let l = l.trim();
            let inner = l.strip_prefix('|')?.strip_suffix('|')?;
            let c: Vec<&str> = inner.split('|').map(str::trim).collect();
            if c.len() != 10 || crate::time::parse_iso(c[0]).is_none() {
                return None;
            }
            let num = |s: &str| s.parse::<u64>().ok();
            Some(TrendRow {
                at: c[0].into(),
                lane: c[1].into(),
                api_sha: if c[2] == "?" { String::new() } else { c[2].into() },
                suite: c[3].into(),
                op: c[4].into(),
                n: c[5].parse().ok()?,
                failed: c[6].parse().ok()?,
                p50: num(c[7]),
                p90: num(c[8]),
                flag: c[9].into(),
            })
        })
        .collect()
}

/// The run's rows, one per op, unflagged.
pub fn rows_for(r: &Report) -> Vec<TrendRow> {
    let at = r.started.get(..19).map(|s| format!("{s}Z")).unwrap_or_else(|| r.started.clone());
    r.summary()
        .into_iter()
        .map(|o| TrendRow {
            at: at.clone(),
            lane: r.lane.clone(),
            api_sha: r.api_sha.clone().unwrap_or_default(),
            suite: r.suite.as_str().into(),
            op: o.op,
            n: o.n,
            failed: o.failed,
            p50: (o.n > 0).then_some(o.p50),
            p90: (o.n > 0).then_some(o.p90),
            flag: String::new(),
        })
        .collect()
}

/// Flags `new` against `history`; returns what regressed.
pub fn judge(history: &[TrendRow], new: &mut [TrendRow]) -> Vec<Regression> {
    let mut out = Vec::new();
    for row in new.iter_mut() {
        let at = crate::time::parse_iso(&row.at).unwrap_or(0);
        let mut prior: Vec<u64> = history
            .iter()
            .filter(|h| h.lane == row.lane && h.suite == row.suite && h.op == row.op)
            .filter(|h| crate::time::parse_iso(&h.at).is_some_and(|t| t < at && at - t <= WINDOW_MS))
            .filter_map(|h| h.p50)
            .collect();
        prior.sort_unstable();
        let median = median(&prior);
        let base = Regression {
            lane: row.lane.clone(),
            suite: row.suite.clone(),
            op: row.op.clone(),
            kind: String::new(),
            p50: row.p50,
            median,
            ratio: None,
            history: prior.len(),
            api_sha: row.api_sha.clone(),
        };
        if row.failed > 0 {
            row.flag = "failed".into();
            out.push(Regression { kind: "failed".into(), ..base });
            continue;
        }
        let (Some(p), Some(m)) = (row.p50, median) else { continue };
        if prior.len() < MIN_HISTORY {
            continue;
        }
        let ratio = p as f64 / m.max(1) as f64;
        if ratio > THRESHOLD && p.saturating_sub(m) >= MIN_DELTA_MS {
            row.flag = format!("slower +{:.0} %", (ratio - 1.0) * 100.0);
            out.push(Regression { kind: "slower".into(), ratio: Some((ratio * 100.0).round() / 100.0), ..base });
        }
    }
    out
}

/// Median of sorted `xs` (the mean of the middle two when even).
pub fn median(sorted: &[u64]) -> Option<u64> {
    let n = sorted.len();
    match n {
        0 => None,
        _ if n % 2 == 1 => Some(sorted[n / 2]),
        _ => Some((sorted[n / 2 - 1] + sorted[n / 2]).div_ceil(2)),
    }
}

/// Appends the run to the trend file (created with its header when
/// missing), flagged against what the file already holds.
pub fn append(path: &Path, r: &Report) -> std::io::Result<Vec<Regression>> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e),
    };
    let history = parse(&text);
    let mut rows = rows_for(r);
    let regressions = judge(&history, &mut rows);
    let mut out = if text.trim().is_empty() { HEADER.to_string() } else { text };
    if !out.ends_with('\n') {
        out.push('\n');
    }
    for row in &rows {
        out.push_str(&row.line());
        out.push('\n');
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("md.tmp");
    std::fs::write(&tmp, out)?;
    std::fs::rename(&tmp, path)?;
    Ok(regressions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bench::{Row, Suite};

    fn report(at: &str, sha: &str, spawn_ms: &[u64], fork_ok: bool) -> Report {
        let mut rows: Vec<Row> = spawn_ms
            .iter()
            .map(|ms| Row { op: "spawn".into(), ok: true, ms: *ms, ..Row::default() })
            .collect();
        rows.push(Row { op: "fork".into(), ok: fork_ok, ms: 12_000, ..Row::default() });
        Report { run: "x".into(), suite: Suite::Quick, lane: "dev".into(), api_sha: Some(sha.into()), started: at.into(), rows, ..Report::default() }
    }

    #[test]
    fn appends_parses_and_flags() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reports/experience/trend.md");
        for (i, ms) in [4000u64, 4100, 3900, 4200].iter().enumerate() {
            let at = format!("2026-10-2{}T03:00:00.000Z", i);
            assert!(append(&path, &report(&at, "aaaaaaaaaaaa", &[*ms], true)).unwrap().is_empty());
        }
        // 4050 median; 5000 is +23 %.
        let regs = append(&path, &report("2026-10-24T03:00:00.000Z", "bbbbbbbbbbbb", &[5000, 5000], false)).unwrap();
        assert_eq!(regs.len(), 2);
        let slow = regs.iter().find(|r| r.kind == "slower").unwrap();
        assert_eq!((slow.op.as_str(), slow.p50, slow.median, slow.history), ("spawn", Some(5000), Some(4050), 4));
        assert_eq!(slow.api_sha, "bbbbbbbbbbbb");
        assert!(slow.to_string().contains("+23 %"), "{slow}");
        assert!(regs.iter().any(|r| r.kind == "failed" && r.op == "fork"));

        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("# ptxp trend"));
        assert_eq!(text.matches("| At |").count(), 1);
        let rows = parse(&text);
        assert_eq!(rows.len(), 10);
        let last = &rows[8];
        assert_eq!((last.op.as_str(), last.n, last.p50, last.flag.as_str()), ("spawn", 2, Some(5000), "slower +23 %"));
        assert_eq!((rows[9].op.as_str(), rows[9].p50, rows[9].flag.as_str()), ("fork", None, "failed"));
        assert_eq!(rows[0].at, "2026-10-20T03:00:00Z");
    }

    #[test]
    fn no_verdict_without_history_or_outside_the_window() {
        let old = |at: &str, p: u64| TrendRow { at: at.into(), lane: "dev".into(), suite: "quick".into(), op: "spawn".into(), n: 1, p50: Some(p), ..TrendRow::default() };
        let mut new = vec![TrendRow { at: "2026-10-24T00:00:00Z".into(), ..old("x", 9000) }];
        // Two prior runs only.
        assert!(judge(&[old("2026-10-22T00:00:00Z", 4000), old("2026-10-23T00:00:00Z", 4000)], &mut new).is_empty());
        // Three, but older than 7 days.
        let stale = [old("2026-10-01T00:00:00Z", 4000), old("2026-10-02T00:00:00Z", 4000), old("2026-10-03T00:00:00Z", 4000)];
        assert!(judge(&stale, &mut new).is_empty());
        // Another lane does not count.
        let other: Vec<TrendRow> = ["2026-10-21", "2026-10-22", "2026-10-23"].iter().map(|d| TrendRow { lane: "prod".into(), ..old(&format!("{d}T00:00:00Z"), 4000) }).collect();
        assert!(judge(&other, &mut new).is_empty());
        // A tiny absolute change is noise.
        let fast: Vec<TrendRow> = ["2026-10-21", "2026-10-22", "2026-10-23"].iter().map(|d| old(&format!("{d}T00:00:00Z"), 20)).collect();
        let mut echo = vec![TrendRow { at: "2026-10-24T00:00:00Z".into(), ..old("x", 29) }];
        assert!(judge(&fast, &mut echo).is_empty());
        let mut echo = vec![TrendRow { at: "2026-10-24T00:00:00Z".into(), ..old("x", 31) }];
        assert_eq!(judge(&fast, &mut echo).len(), 1);
    }

    #[test]
    fn medians() {
        assert_eq!(median(&[]), None);
        assert_eq!(median(&[5]), Some(5));
        assert_eq!(median(&[1, 2, 3, 100]), Some(3));
        assert_eq!(median(&[1, 3, 9]), Some(3));
    }

    #[test]
    fn foreign_lines_are_ignored() {
        let rows = parse("# x\n| At | Lane |\n|---|---|\n| not a date | a | b | c | d | 1 | 0 | 2 | 3 | |\nprose | with | pipes\n");
        assert!(rows.is_empty());
    }
}
