//! The suite against the signed-in profile, without the binary (no setup,
//! link or scan hooks): `PTXP_STATE_DIR=/tmp/x cargo run -p ptxp-metrics
//! --example bench_live -- [quick|full] [boxes] [out-dir]`. Creates only
//! bench-* boxes on home-bench and a home-perf-* volume, and deletes them.

use ptxp_metrics::bench::{self, BenchOpts, BoxFut, Hooks, Suite};
use std::time::Duration;

/// A stand-in for the binary's box setup: only the `dev` user (uid 1000)
/// the suite's shells run as (renaming an image's `ubuntu` that holds
/// uid 1000: lesson 3), not the full bootstrap.
struct MinimalSetup;
impl Hooks for MinimalSetup {
    fn setup<'a>(&'a self, ctx: &'a ptxp_api::Ctx, b: &'a ptxp_api::boxes::DevBox) -> Option<BoxFut<'a, anyhow::Result<()>>> {
        Some(Box::pin(async move {
            let script = "set -e; if ! id -u dev >/dev/null 2>&1; then u=$(getent passwd 1000 | cut -d: -f1); \
                          if [ -n \"$u\" ]; then usermod -l dev -d /home/dev \"$u\"; groupmod -n dev \"$u\" 2>/dev/null || true; \
                          else useradd -M -u 1000 -d /home/dev -s /bin/bash dev; fi; fi; \
                          getent passwd dev; mkdir -p /home/dev/.pt; chown dev:dev /home/dev /home/dev/.pt; command -v tmux python3";
            let r = ptxp_api::exec::exec(ctx, b, script, Duration::from_secs(60)).await?;
            anyhow::ensure!(r.ok(), "setup exited {}: {} {}", r.code, r.stdout.trim(), r.stderr.trim());
            Ok(())
        }))
    }
}

struct Stderr;
impl ptxp_ui::Sink for Stderr {
    fn status(&self, msg: &str) {
        eprintln!("  … {msg}");
    }
    fn step(&self, s: ptxp_ui::Step) {
        let mark = match s.status {
            ptxp_ui::Status::Ok => "ok",
            ptxp_ui::Status::Fail => "FAIL",
            _ => "--",
        };
        let took = s.took.map(|d| ptxp_metrics::query::fmt_ms(d.as_millis() as u64)).unwrap_or_default();
        eprintln!("  {mark:4} {:<28} {took:>7}  {}", s.label, s.detail.unwrap_or_default());
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let suite = args.first().and_then(|s| Suite::parse(s)).unwrap_or(Suite::Quick);
    let boxes = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let out = args.get(2).map(std::path::PathBuf::from).unwrap_or_else(|| ptxp_metrics::state_dir().join("reports"));
    let ctx = ptxp_api::Ctx::from_env(&Default::default())?;
    ptxp_metrics::set_context(ptxp_metrics::Context::for_api(ctx.client.api_url(), ctx.region()));
    let ctx = match ptxp_metrics::api::api_recorder() {
        Some(r) => ctx.with_recorder(r),
        None => ctx,
    };
    let opts = BenchOpts { suite, boxes, ..BenchOpts::default() };
    if args.first().map(String::as_str) == Some("leftovers") {
        let run = args.get(1).cloned().unwrap_or_default();
        return leftovers(&ctx, &run).await;
    }
    let report = bench::run(&ctx, &opts, &MinimalSetup, &Stderr).await?;
    leftovers(&ctx, &report.run).await?;
    let md = bench::write_report(&out, &report)?;
    let regressions = ptxp_metrics::trend::append(&out.join("trend.md"), &report)?;
    ptxp_metrics::flush(Duration::from_secs(2));
    println!("{}", bench::markdown(&report));
    eprintln!("report {} · {} failed · {} regressions", md.display(), report.failed(), regressions.len());
    Ok(())
}

/// Sandboxes of run `run` (or any bench-*) that are still there.
async fn leftovers(ctx: &ptxp_api::Ctx, run: &str) -> anyhow::Result<()> {
    let v: serde_json::Value = ctx.client.get("/v1/sandboxes").query("limit", 200).send().await?;
    let rows = v.get("data").or_else(|| v.get("sandboxes")).cloned().unwrap_or(v.clone());
    let mut n = 0;
    for r in rows.as_array().into_iter().flatten() {
        let name = r["name"].as_str().unwrap_or("");
        let md = r["metadata"]["pt.box"].as_str().unwrap_or("");
        let state = r["state"].as_str().unwrap_or("");
        if state != "deleted" && (name.contains(&format!("bench-{run}")) || md.contains(&format!("bench-{run}"))) {
            eprintln!("  LEFT {} {name} {state}", r["id"].as_str().unwrap_or(""));
            n += 1;
        }
    }
    let v: serde_json::Value = ctx.client.get("/v1/volumes").query("limit", 200).send().await?;
    let vols = v.get("data").or_else(|| v.get("volumes")).cloned().unwrap_or(v.clone());
    for r in vols.as_array().into_iter().flatten() {
        let name = r["name"].as_str().unwrap_or("");
        if name.starts_with(&format!("home-perf-{run}")) {
            eprintln!("  LEFT volume {name}");
            n += 1;
        }
    }
    eprintln!("leftovers for bench-{run}: {n}");
    Ok(())
}
