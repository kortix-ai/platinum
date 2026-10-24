//! `~/.pt/context.md` on a box: what an agent reads before heavy work (the
//! skill's "where am I"). The home is shared, so the file there is a link
//! to this box's own `/run/pt-experience/context.md`, rewritten every 20 s
//! by `ptxp context --watch` (started by box setup, as dev).

use ptxp_api::{boxes, Ctx};
use std::fmt::Write as _;
use std::path::Path;
use std::time::Duration;

pub const DIR: &str = "/run/pt-experience";
pub const FILE: &str = "/run/pt-experience/context.md";
pub const PID: &str = "/run/pt-experience/context.pid";
const EVERY: Duration = Duration::from_secs(20);

/// This box, from /proc and statvfs (Linux; elsewhere what it can read).
pub fn local_facts(proc_root: &Path) -> String {
    let read = |p: &str| std::fs::read_to_string(proc_root.join(p)).unwrap_or_default();
    let n = read("cpuinfo").lines().filter(|l| l.starts_with("processor")).count();
    let cpus = if n > 0 { n } else { std::thread::available_parallelism().map_or(1, |n| n.get()) };
    let mem = read("meminfo");
    let kb = |k: &str| mem.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
    let (total, avail) = (kb("MemTotal:"), kb("MemAvailable:"));
    let load = read("loadavg").split_whitespace().take(3).collect::<Vec<_>>().join(" ");
    let pressure = read("pressure/memory").lines().find(|l| l.starts_with("some")).and_then(|l| l.split_whitespace().find_map(|w| w.strip_prefix("avg10="))).unwrap_or("?").to_string();
    let gb = |k: u64| format!("{:.1} GB", k as f64 / 1_048_576.0);
    let mut s = String::new();
    let _ = writeln!(s, "- size: {cpus} vCPU · {} RAM · /work {}", gb(total), disk("/work"));
    let _ = writeln!(s, "- load (1/5/15 min): {load} on {cpus} vCPU{}", if load.split_whitespace().next().and_then(|l| l.parse::<f64>().ok()).is_some_and(|l| l > cpus as f64) { " (busy: run heavy work on another box)" } else { "" });
    let _ = writeln!(s, "- memory: {} free of {} · pressure {pressure}% (avg10)", gb(avail), gb(total));
    s
}

fn disk(path: &str) -> String {
    let Ok(c) = std::ffi::CString::new(path) else { return "?".into() };
    // SAFETY: statvfs fills the zeroed struct; the path is a valid C string.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return "?".into();
    }
    let (free, total) = (st.f_bavail as u64 * st.f_frsize as u64, st.f_blocks as u64 * st.f_frsize as u64);
    format!("{} free of {}", ptxp_ui::fmt_bytes(free), ptxp_ui::fmt_bytes(total))
}

/// The whole file: this box, the other boxes, the saved machine, the link.
pub async fn render(ctx: Option<&Ctx>) -> String {
    let name = std::fs::read_to_string(ptxp_api::spec::BOX_NAME_FILE).map(|s| s.trim().to_string()).unwrap_or_else(|_| ptxp_api::spec::default_box());
    let now = ptxp_metrics::time::iso(ptxp_metrics::time::now_ms());
    let mut s = format!("# This box: {name}\n\nA snapshot from {now} (refreshed every {}s): read it again before heavy work.\n\n", EVERY.as_secs());
    s.push_str(&local_facts(Path::new("/proc")));
    let t = Duration::from_secs(8);
    if let Some(c) = ctx {
        let (list, m) = tokio::join!(tokio::time::timeout(t, boxes::list(c)), tokio::time::timeout(t, crate::machine::read(c)));
        s.push_str("\n## Boxes on this home\n\n");
        match list {
            Ok(Ok(bs)) if !bs.is_empty() => {
                for b in bs {
                    let _ = writeln!(s, "- {}{} · {} · {}", b.name, if b.name == name { " (this one)" } else { "" }, b.state, b.size_label());
                }
            }
            Ok(Ok(_)) => s.push_str("- none listed\n"),
            _ => s.push_str("- unavailable right now (ptxp status -o json)\n"),
        }
        s.push_str("\n## Saved machine\n\n");
        match m {
            Ok(Ok(Some(m))) if !m.versions.is_empty() => {
                let cur = m.versions.iter().find(|v| v.current).map(|v| v.version.clone()).unwrap_or_else(|| "none".into());
                let _ = writeln!(s, "- {} versions; new boxes and scale start from {cur} (ptxp save keeps this box's disk as the next)", m.versions.len());
            }
            Ok(Ok(_)) => s.push_str("- nothing saved: new boxes start from the image (ptxp save keeps this box's disk)\n"),
            _ => s.push_str("- unavailable right now (ptxp save --list)\n"),
        }
    }
    s.push_str("\n## The user's computer\n\n");
    match tokio::time::timeout(Duration::from_secs(3), ptxp_link::local::status()).await {
        Ok(Ok(v)) => {
            let on = v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false);
            let ports: Vec<String> = v.get("ports").and_then(|p| p.as_array()).map(|a| a.iter().map(|p| p.to_string()).collect()).unwrap_or_default();
            let _ = writeln!(s, "- {}{}", if on { "connected (ptxp local …)" } else { "not connected" }, if ports.is_empty() { String::new() } else { format!(" · forwarding {}", ports.join(", ")) });
        }
        _ => s.push_str("- not linked (it links when the user attaches)\n"),
    }
    s
}

/// `ptxp context --watch`: rewrite [`FILE`] every 20 s until killed.
pub async fn watch(mut ctx: Option<Ctx>) -> anyhow::Result<()> {
    std::fs::create_dir_all(DIR)?;
    std::fs::write(PID, format!("{}\n", std::process::id()))?;
    loop {
        // The box's key may land on the home after this started (onboarding).
        if ctx.is_none() {
            ctx = Ctx::from_env(&Default::default()).ok();
        }
        let text = render(ctx.as_ref()).await;
        let _ = ptxp_api::config::write_atomic(Path::new(FILE), text.as_bytes(), 0o644);
        tokio::time::sleep(EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn facts_from_a_fake_proc() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path();
        std::fs::write(p.join("cpuinfo"), "processor\t: 0\nprocessor\t: 1\n").unwrap();
        std::fs::write(p.join("meminfo"), "MemTotal:       8000000 kB\nMemAvailable:   2000000 kB\n").unwrap();
        std::fs::write(p.join("loadavg"), "9.50 3.00 1.00 2/300 999\n").unwrap();
        std::fs::create_dir_all(p.join("pressure")).unwrap();
        std::fs::write(p.join("pressure/memory"), "some avg10=1.25 avg60=0.00 avg300=0.00 total=1\n").unwrap();
        let s = super::local_facts(p);
        assert!(s.contains("load (1/5/15 min): 9.50 3.00 1.00"), "{s}");
        assert!(s.contains("busy") && s.contains("pressure 1.25%") && s.contains("7.6 GB RAM"), "{s}");
    }
}
