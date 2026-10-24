//! What boxes cost, as the API says it (`/v1/billing/*`): ptxp never makes
//! up a charge it can read. `ptxp usage`, and the run rate `ptxp scale`
//! shows before it creates anything.

use super::{Ctx, Value};
use std::time::Duration;

/// The org's effective prices, from its own usage (µ$ charged ÷ units
/// used). `measured` is false when the org has no usage to divide yet and
/// the spec's effective rates (docs/internal/ptxp.md "Size and cost") stand in.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct Rates {
    pub usd_per_cpu_hour: f64,
    pub usd_per_gib_hour: f64,
    pub measured: bool,
}

pub const FALLBACK: Rates = Rates { usd_per_cpu_hour: 0.032, usd_per_gib_hour: 0.011, measured: false };

impl Rates {
    /// $ per running hour of a box this size.
    pub fn hourly(&self, cpu: u32, ram_mb: u32) -> f64 {
        cpu as f64 * self.usd_per_cpu_hour + ram_mb as f64 / 1024.0 * self.usd_per_gib_hour
    }
}

/// One line of the period's spend, by kind of resource.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Line {
    pub kind: &'static str,
    pub usd: f64,
}

/// `/v1/billing/usage` (since `since_ms`, default the API's 30 days).
pub async fn usage(ctx: &Ctx, since_ms: Option<u64>) -> super::Result<Value> {
    let mut r = ctx.client.get("/v1/billing/usage").timeout(Duration::from_secs(90));
    if let Some(s) = since_ms {
        r = r.query("since_ms", s);
    }
    r.send().await
}

/// `/v1/billing/usage?group=sandbox`.
pub async fn usage_by_box(ctx: &Ctx, since_ms: Option<u64>) -> super::Result<Value> {
    let mut r = ctx.client.get("/v1/billing/usage").query("group", "sandbox").query("limit", 1000).timeout(Duration::from_secs(90));
    if let Some(s) = since_ms {
        r = r.query("since_ms", s);
    }
    r.send().await
}

/// `/v1/billing/limits`: the spend limit and this period's spend.
pub async fn limits(ctx: &Ctx) -> super::Result<Value> {
    ctx.client.get("/v1/billing/limits").timeout(Duration::from_secs(10)).send().await
}

/// `/v1/billing/account`: the credit balance (owner/admin).
pub async fn account(ctx: &Ctx) -> super::Result<Value> {
    ctx.client.get("/v1/billing/account").timeout(Duration::from_secs(10)).send().await
}

/// `/v1/billing/tier` (owner/admin).
pub async fn tier(ctx: &Ctx) -> super::Result<Value> {
    ctx.client.get("/v1/billing/tier").timeout(Duration::from_secs(10)).send().await
}

/// The rates in a `/v1/billing/usage` answer.
pub fn rates_in(usage: &Value) -> Rates {
    let ev = |k: &str| usage.pointer(&format!("/by_event/{}", k.replace('/', "~1")));
    let pair = |k: &str| ev(k).map(|e| (e.get("units").and_then(|u| u.as_f64()).unwrap_or(0.0), e.get("micros").and_then(|m| m.as_f64()).unwrap_or(0.0)));
    let (cpu_s, cpu_m) = pair("sandbox.uptime/cpu").unwrap_or((0.0, 0.0));
    // RAM: legacy rows count 10 MB-seconds a unit, new rows GiB-seconds.
    let (mb10, mb_m) = pair("sandbox.uptime/ram_mb").unwrap_or((0.0, 0.0));
    let (gib, gib_m) = pair("sandbox.uptime/ram_gib").unwrap_or((0.0, 0.0));
    let ram_gib_s = mb10 * 10.0 / 1024.0 + gib;
    if cpu_s <= 0.0 || ram_gib_s <= 0.0 {
        return FALLBACK;
    }
    Rates { usd_per_cpu_hour: cpu_m / cpu_s * 3600.0 / 1e6, usd_per_gib_hour: (mb_m + gib_m) / ram_gib_s * 3600.0 / 1e6, measured: true }
}

/// The period's spend by kind: compute, memory, disk, volumes, other.
pub fn lines_in(usage: &Value) -> Vec<Line> {
    let mut out = vec![Line { kind: "compute", usd: 0.0 }, Line { kind: "memory", usd: 0.0 }, Line { kind: "disk", usd: 0.0 }, Line { kind: "volumes", usd: 0.0 }, Line { kind: "other", usd: 0.0 }];
    if let Some(m) = usage.get("by_event").and_then(|b| b.as_object()) {
        for (k, e) in m {
            let usd = e.get("micros").and_then(|m| m.as_f64()).unwrap_or(0.0) / 1e6;
            let i = match k.as_str() {
                "sandbox.uptime/cpu" => 0,
                "sandbox.uptime/ram_mb" | "sandbox.uptime/ram_gib" => 1,
                "sandbox.uptime/storage" => 2,
                k if k.starts_with("volume.") => 3,
                _ => 4,
            };
            out[i].usd += usd;
        }
    }
    out
}

/// The answer's total in dollars.
pub fn total_in(usage: &Value) -> f64 {
    usage.get("total_usd").and_then(|v| v.as_f64()).or_else(|| usage.get("total_micros").and_then(|v| v.as_f64()).map(|m| m / 1e6)).unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rates_come_from_the_org_s_own_usage() {
        let u = json!({ "by_event": {
            "sandbox.uptime/cpu": { "units": 3600.0, "micros": 32000.0 },
            "sandbox.uptime/ram_gib": { "units": 7200.0, "micros": 22000.0 },
            "sandbox.uptime/storage": { "units": 1.0, "micros": 1_000_000.0 },
            "volume.storage/home": { "units": 1.0, "micros": 500_000.0 },
            "sandbox.requests/requests": { "units": 1.0, "micros": 10.0 },
        }, "total_micros": 1_554_010.0 });
        let r = rates_in(&u);
        assert!(r.measured && (r.usd_per_cpu_hour - 0.032).abs() < 1e-9 && (r.usd_per_gib_hour - 0.011).abs() < 1e-9, "{r:?}");
        assert!((r.hourly(16, 32768) - (16.0 * 0.032 + 32.0 * 0.011)).abs() < 1e-9);
        let l = lines_in(&u);
        assert_eq!(l.iter().map(|l| l.kind).collect::<Vec<_>>(), ["compute", "memory", "disk", "volumes", "other"]);
        assert!((l[2].usd - 1.0).abs() < 1e-9 && (l[3].usd - 0.5).abs() < 1e-9);
        assert!((total_in(&u) - 1.55401).abs() < 1e-9);
        assert_eq!(rates_in(&json!({})), FALLBACK);
    }
}
