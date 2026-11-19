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

/// What box `b` cost since `since_ms` (`GET /v1/sandboxes/:id/usage`, the
/// box's own metered usage). Reading it is not activity: it never keeps the
/// box awake. None when Platinum did not answer in time.
pub async fn box_cost_since(ctx: &Ctx, b: &super::boxes::DevBox, since_ms: u64) -> Option<f64> {
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let v: Value = c.get(format!("/v1/sandboxes/{}/usage", b.id)).query("since_ms", since_ms).timeout(Duration::from_secs(10)).send().await.ok()?;
    v.get("cost_usd")?.as_f64()
}

/// The last midnight at or before `now_ms` in this computer's time zone
/// ("today" in `$X today`). A box runs in UTC, so on a box it is UTC's.
pub fn midnight_ms(now_ms: u64) -> u64 {
    // SAFETY: localtime_r and mktime on a zeroed tm we own.
    let local = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        // `as _`: time_t is the platform's (and changes width on musl).
        let secs = (now_ms / 1000) as _;
        if libc::localtime_r(&secs, &mut tm).is_null() {
            return now_ms - now_ms % 86_400_000;
        }
        tm.tm_hour = 0;
        tm.tm_min = 0;
        tm.tm_sec = 0;
        tm.tm_isdst = -1;
        libc::mktime(&mut tm)
    };
    if local < 0 || local as u64 * 1000 > now_ms {
        now_ms - now_ms % 86_400_000
    } else {
        local as u64 * 1000
    }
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
    ctx.client.get("/v1/billing/limits").timeout(Duration::from_secs(45)).send().await
}

/// `/v1/billing/account`: the credit balance (owner/admin).
pub async fn account(ctx: &Ctx) -> super::Result<Value> {
    ctx.client.get("/v1/billing/account").timeout(Duration::from_secs(45)).send().await
}

/// `/v1/billing/tier` (owner/admin).
pub async fn tier(ctx: &Ctx) -> super::Result<Value> {
    ctx.client.get("/v1/billing/tier").timeout(Duration::from_secs(45)).send().await
}

/// `/v1/billing/usage?series=day|hour`: one point per non-empty bucket.
pub async fn series(ctx: &Ctx, since_ms: Option<u64>, bucket: &str) -> super::Result<Value> {
    ctx.client.get("/v1/billing/usage").query("series", bucket).query_opt("since_ms", since_ms).timeout(Duration::from_secs(90)).send().await
}

/// `/v1/billing/volume-usage`: volumes keep their own receipts (per UTC day).
pub async fn volume_usage(ctx: &Ctx, since_ms: Option<u64>) -> super::Result<Value> {
    ctx.client.get("/v1/billing/volume-usage").query_opt("since_ms", since_ms).query("limit", 1000).timeout(Duration::from_secs(60)).send().await
}

/// `/v1/auth/orgs/quota`: the plan caps every member may read (per box,
/// the pool and what it uses now).
pub async fn quota(ctx: &Ctx) -> super::Result<Value> {
    ctx.client.get("/v1/auth/orgs/quota").timeout(Duration::from_secs(10)).send().await
}

/// The largest box in a `/v1/billing/tier` answer (`limits.maxCpu`, …).
pub fn cap_from_tier(v: &Value) -> Option<super::spec::Size> {
    size_of(v.get("limits")?)
}

/// The largest box in a `/v1/auth/orgs/quota` answer (`perSandbox`).
pub fn cap_from_quota(v: &Value) -> Option<super::spec::Size> {
    size_of(v.get("perSandbox")?)
}

fn size_of(l: &Value) -> Option<super::spec::Size> {
    let n = |k: &str| l.get(k).and_then(|x| x.as_u64()).filter(|x| *x > 0);
    // A box's disk is a root volume: its cap is maxRootDiskGb (an API from
    // before it: the plain per-sandbox disk cap).
    let disk = n("maxRootDiskGb").or_else(|| n("maxDiskGb")).unwrap_or(super::spec::DEFAULT_SIZE.disk_gb as u64);
    Some(super::spec::Size { cpu: n("maxCpu")? as u32, ram_mb: n("maxRamMb")? as u32, disk_gb: disk as u32 })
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
    fn today_starts_at_the_last_local_midnight() {
        let now = 1_800_000_000_000u64 + 12_345;
        let m = midnight_ms(now);
        assert!(m <= now && now - m < 25 * 3_600_000, "{m} {now}");
        assert_eq!(m % 1000, 0);
        assert_eq!(midnight_ms(m), m, "midnight is its own day's start");
        assert_eq!(midnight_ms(m + 1), m);
    }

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

    /// Recorded from production (2026-10-24): an owner reads the tier, every
    /// member the quota; either names the per-box cap.
    #[test]
    fn the_box_cap_comes_from_the_tier_or_the_quota() {
        let tier = json!({"enabled":false,"managed":false,"currentTier":"ultra","limits":{"poolCpu":0,"poolRamMb":524288,"poolDiskGb":0,"maxCpu":16,"maxRamMb":32768,"maxDiskGb":100,"inflight":100,"templates":1000}});
        let quota = json!({"tier":"t2","sandboxes":{"used":3,"cap":64},"perSandbox":{"maxCpu":8,"maxRamMb":16384,"maxDiskGb":50},"pool":{"cpu":{"used":4,"cap":128},"ramMb":{"used":8192,"cap":262144},"diskGb":{"used":40,"cap":2000}}});
        assert_eq!(cap_from_tier(&tier), Some(crate::spec::Size { cpu: 16, ram_mb: 32768, disk_gb: 100 }));
        assert_eq!(cap_from_quota(&quota), Some(crate::spec::Size { cpu: 8, ram_mb: 16384, disk_gb: 50 }));
        assert_eq!(cap_from_tier(&json!({"error":"owner/admin only","code":"forbidden"})), None);
        assert_eq!(cap_from_quota(&json!({"perSandbox":{"maxCpu":0,"maxRamMb":0}})), None);
    }
}
