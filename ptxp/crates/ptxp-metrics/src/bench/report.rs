//! The bench report: `reports/experience/bench-<stamp>.{md,json}` when run
//! from the repo, the same table on stdout otherwise.

use super::Report;
use crate::query::fmt_ms;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

/// The run as markdown: a summary per op, then every row with its phases.
pub fn markdown(r: &Report) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "# ptxp bench — {}\n", r.started);
    let _ = writeln!(
        s,
        "Suite `{}` · {} box{} · lane `{}` · API {}{} · region {} · run `{}` · {} total\n",
        r.suite.as_str(),
        r.boxes,
        if r.boxes == 1 { "" } else { "es" },
        r.lane,
        r.api_url,
        r.api_sha.as_ref().map(|s| format!(" at `{s}`")).unwrap_or_default(),
        r.region.as_deref().unwrap_or("default"),
        r.run,
        fmt_ms(r.wall_ms),
    );
    s.push_str("| Op | n | Failed | p50 | p90 |\n|---|---:|---:|---:|---:|\n");
    for o in r.summary() {
        let _ = writeln!(s, "| {} | {} | {} | {} | {} |", o.op, o.n, o.failed, cell(o.n, o.p50), cell(o.n, o.p90));
    }
    s.push_str("\n| Op | Box | Time | Phases | Detail |\n|---|---|---:|---|---|\n");
    for row in &r.rows {
        let time = if row.skipped { "skipped".to_string() } else if row.ok { fmt_ms(row.ms) } else { format!("✗ {}", fmt_ms(row.ms)) };
        let phases: Vec<String> = crate::query::ordered_phases(
            &row.phases.iter().map(|(k, v)| (k.clone(), crate::query::PhaseStats { n: 1, p50: *v, p90: *v })).collect(),
        )
        .into_iter()
        .map(|(k, p)| format!("{k} {}", fmt_ms(p.p50)))
        .collect();
        let mut detail = String::new();
        if !row.attrs.is_empty() {
            detail = format!("`{}`", serde_json::to_string(&row.attrs).unwrap_or_default());
        }
        if let Some(e) = row.error.as_ref().or(row.error_code.as_ref()) {
            if !detail.is_empty() {
                detail.push(' ');
            }
            detail.push_str(&escape(e));
        }
        let _ = writeln!(s, "| {} | {} | {} | {} | {} |", row.op, row.box_name.as_deref().unwrap_or(""), time, phases.join(" · "), detail);
    }
    s
}

fn cell(n: usize, v: u64) -> String {
    if n == 0 { "–".into() } else { fmt_ms(v) }
}

fn escape(s: &str) -> String {
    s.replace('|', "\\|").replace('\n', " ")
}

/// `reports/experience` of the repo `start` is in (the dir that has
/// `ptxp/Cargo.toml`), created when missing; None outside the repo.
pub fn reports_dir(start: &Path) -> Option<PathBuf> {
    start.ancestors().find(|d| d.join("ptxp/Cargo.toml").is_file() && d.join("docs/internal/ptxp.md").is_file()).map(|d| d.join("reports/experience"))
}

/// Writes `bench-<stamp>.md` and `.json` into `dir`; returns the markdown's path.
pub fn write_report(dir: &Path, r: &Report) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let stamp: String = r.started.chars().take(19).map(|c| if c == ':' { '-' } else { c }).collect();
    let md = dir.join(format!("bench-{stamp}.md"));
    std::fs::write(&md, markdown(r))?;
    let json = serde_json::json!({ "report": r, "summary": r.summary() });
    std::fs::write(dir.join(format!("bench-{stamp}.json")), serde_json::to_vec_pretty(&json).unwrap_or_default())?;
    Ok(md)
}

#[cfg(test)]
mod tests {
    use super::super::{Row, Suite};
    use super::*;

    fn report() -> Report {
        let mut spawn = Row::new("spawn");
        spawn.ok = true;
        spawn.ms = 4200;
        spawn.box_name = Some("bench-ab12-1".into());
        spawn.phases.insert("setup".into(), 400);
        spawn.phases.insert("accept".into(), 300);
        spawn.phases.insert("provisioning".into(), 3500);
        let mut fork = Row::new("fork");
        fork.ms = 900;
        fork.error = Some("POST /v1/sandboxes/x/fork: 503 | at capacity".into());
        Report {
            run: "ab12".into(),
            suite: Suite::Quick,
            lane: "prod".into(),
            api_url: "https://api.platinum.dev".into(),
            api_sha: Some("cd911ea52c73".into()),
            boxes: 2,
            started: "2026-10-24T03:24:30.421Z".into(),
            wall_ms: 61_000,
            rows: vec![spawn, fork, Row::skipped("port", "no_link")],
            ..Report::default()
        }
    }

    #[test]
    fn renders_summary_and_rows() {
        let md = markdown(&report());
        assert!(md.starts_with("# ptxp bench — 2026-10-24T03:24:30.421Z"));
        assert!(md.contains("lane `prod` · API https://api.platinum.dev at `cd911ea52c73`"));
        assert!(md.contains("| spawn | 1 | 0 | 4.2s | 4.2s |"));
        assert!(md.contains("| fork | 0 | 1 | – | – |"));
        assert!(md.contains("| spawn | bench-ab12-1 | 4.2s | accept 300ms · provisioning 3.5s · setup 400ms |"));
        assert!(md.contains("503 \\| at capacity"));
        assert!(md.contains("| port |  | skipped |"));
    }

    #[test]
    fn writes_into_the_repo_reports() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        std::fs::create_dir_all(repo.join("ptxp")).unwrap();
        std::fs::create_dir_all(repo.join("docs/internal")).unwrap();
        std::fs::write(repo.join("ptxp/Cargo.toml"), "").unwrap();
        std::fs::write(repo.join("docs/internal/ptxp.md"), "").unwrap();
        let deep = repo.join("ptxp/crates/x");
        std::fs::create_dir_all(&deep).unwrap();
        let out = reports_dir(&deep).unwrap();
        assert_eq!(out, repo.join("reports/experience"));
        let md = write_report(&out, &report()).unwrap();
        assert_eq!(md.file_name().unwrap(), "bench-2026-10-24T03-24-30.md");
        let j: serde_json::Value = serde_json::from_slice(&std::fs::read(out.join("bench-2026-10-24T03-24-30.json")).unwrap()).unwrap();
        assert_eq!(j["summary"][0]["op"], "spawn");
        assert!(reports_dir(Path::new("/")).is_none());
    }
}
