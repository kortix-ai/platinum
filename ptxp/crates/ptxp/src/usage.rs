//! `ptxp usage` and the `ptxp scale` guard rail (R28): what boxes cost, as
//! the API says it. Every number is read from `/v1/billing/*` (or divided
//! from what it read: the org's own rates, the run rate, the month at this
//! pace); nothing is priced from a table in this binary except, with no
//! usage yet to divide, the list rates `billing::FALLBACK` (and it says so).
//!
//! The report is built by [`report`] from the answers alone, so it is tested
//! with recorded responses; [`run`] only reads them and prints.

use crate::cli::{Global, UsageArgs};
use crate::commands::{ctx, nl, out_caps, silent};
use crate::output::{json, out, Output};
use crate::ui::Ui;
use ptxp_api::billing::{self, Line, Rates};
use ptxp_api::boxes::{self, DevBox};
use ptxp_api::{spec, CliError, Ctx, Value};
use ptxp_ui::{Align, Table};
use serde::Serialize;
use std::collections::HashMap;
use std::time::Duration;

/// What the API answered (None: not asked, or it failed).
#[derive(Default)]
pub struct Answers {
    pub usage: Value,
    pub by_box: Option<Value>,
    pub series: Option<Value>,
    pub volumes: Option<Value>,
    /// Volume id → name (`/v1/volumes`).
    pub volume_names: HashMap<String, String>,
    pub limits: Option<Value>,
    pub account: Option<Value>,
    pub tier: Option<Value>,
    pub quota: Option<Value>,
    /// This org's PTXP boxes, now.
    pub boxes: Vec<DevBox>,
    /// A shorter `/v1/billing/usage` to divide the rates from, when the
    /// period's could not be read ([`Answers::period_from_limits`]).
    pub rates_from: Option<Value>,
    /// What Platinum did not answer (shown, never guessed).
    pub unread: Vec<String>,
}

impl Answers {
    /// The period's total when Platinum could not add the period up by kind
    /// (a large org's month can outlast the API's statement timeout: 503):
    /// the spend limit's own exact period count, `by_event` empty.
    pub fn period_from_limits(limits: &Value, period_start_ms: u64) -> Option<Value> {
        let spent = limits.get("period_spend_usd").and_then(|v| v.as_f64())?;
        Some(serde_json::json!({ "since": ptxp_metrics::time::iso(period_start_ms), "by_event": {}, "total_usd": spent, "from": "billing/limits" }))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct BoxRow {
    pub name: String,
    pub sandbox_id: String,
    pub usd: f64,
    pub cpu_hours: f64,
    pub ram_gb_hours: f64,
    pub disk_gb_hours: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Others {
    pub count: usize,
    pub usd: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Point {
    pub bucket: String,
    pub usd: f64,
    pub cpu_hours: f64,
    pub ram_gib_hours: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Series {
    pub bucket: String,
    pub points: Vec<Point>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct VolumeRow {
    pub name: String,
    pub id: String,
    pub gib_hours: f64,
    pub usd: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Volumes {
    pub from_day: Option<String>,
    pub to_day: Option<String>,
    pub gib_hours: f64,
    /// What the meter computed.
    pub metered_usd: f64,
    /// What was taken from the wallet (0 while enforcement is off).
    pub debited_usd: f64,
    pub pending_usd: f64,
    pub by_volume: Vec<VolumeRow>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Running {
    pub name: String,
    pub cpu: u32,
    pub ram_mb: u32,
    pub usd_per_hour: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Tier {
    pub name: Option<String>,
    pub box_cap: Option<spec::Size>,
    /// `billing/tier` (owner/admin) or `orgs/quota` (any member).
    pub source: &'static str,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Limits {
    pub usage_limit_usd: Option<f64>,
    pub usage_alert_usd: Option<f64>,
    pub period_spend_usd: Option<f64>,
    pub my_limit_usd: Option<f64>,
    pub my_period_spend_usd: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Report {
    /// The window the API reported (`since` of `/v1/billing/usage`).
    pub since: Option<String>,
    pub since_ms: Option<u64>,
    pub period_start: Option<String>,
    /// `/v1/billing/usage` `total_usd`, as answered.
    pub total_usd: f64,
    /// Where the total was read: `billing/usage`, or `billing/limits` (the
    /// period's exact spend, no kinds) when the usage read failed.
    pub total_from: String,
    pub by_kind: Vec<Line>,
    /// PTXP boxes, by spend.
    pub by_box: Vec<BoxRow>,
    /// The org's other sandboxes in the same answer.
    pub other_sandboxes: Others,
    /// `group=sandbox` answered with its first 1000 sandboxes only.
    pub truncated: bool,
    /// `--box`: that box's row (zero when it spent nothing).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#box: Option<BoxRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series: Option<Series>,
    pub volumes: Option<Volumes>,
    pub rates: Rates,
    pub running: Vec<Running>,
    pub running_usd_per_hour: f64,
    pub period_spend_usd: Option<f64>,
    pub month_projected_usd: Option<f64>,
    pub tier: Option<Tier>,
    pub credits_usd: Option<f64>,
    pub limits: Option<Limits>,
    /// Parts Platinum did not answer this time.
    pub unread: Vec<String>,
}

fn f(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0)
}
fn of(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(|x| x.as_f64())
}
fn st(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(|x| x.as_str()).map(String::from)
}

/// The first instant of the UTC month `now_ms` is in (the billing period).
pub fn month_start(now_ms: u64) -> u64 {
    let iso = ptxp_metrics::time::iso(now_ms);
    ptxp_metrics::time::parse_iso(&format!("{}-01T00:00:00Z", &iso[..7])).unwrap_or(now_ms)
}

/// The billing period's start: `/v1/billing/limits` `period_start`, else
/// the UTC month.
pub fn period_start(limits: Option<&Value>, now_ms: u64) -> u64 {
    limits.and_then(|l| l.get("period_start")).and_then(|v| v.as_str()).and_then(ptxp_metrics::time::parse_iso).unwrap_or_else(|| month_start(now_ms))
}

/// The month at this pace: what the period spent so far ÷ the days it has
/// run × 30.4 (at least an hour of it, so the first minutes do not explode).
pub fn projection(period_spend: f64, period_start_ms: u64, now_ms: u64) -> Option<f64> {
    (now_ms > period_start_ms).then(|| {
        let days = (now_ms - period_start_ms) as f64 / 86_400_000.0;
        period_spend / days.max(1.0 / 24.0) * 30.4
    })
}

/// The report from the answers. `since_ms` is what was asked (None: the
/// API's default), `box_name` the `--box` filter.
pub fn report(a: &Answers, since_ms: Option<u64>, period_start_ms: u64, now_ms: u64, box_name: Option<&str>) -> Report {
    let rates = billing::rates_in(a.rates_from.as_ref().unwrap_or(&a.usage));
    let ids: HashMap<&str, &DevBox> = a.boxes.iter().map(|b| (b.id.as_str(), b)).collect();
    let mut by_box = Vec::new();
    let mut others = Others::default();
    let rows = a.by_box.as_ref().and_then(|p| p.get("by_sandbox")).and_then(|r| r.as_array()).cloned().unwrap_or_default();
    for r in &rows {
        let id = r.get("sandbox_id").and_then(|x| x.as_str()).unwrap_or("");
        let named = r.get("sandbox_name").and_then(|x| x.as_str());
        let name = ids.get(id).map(|b| b.name.clone()).or_else(|| named.and_then(|n| n.strip_prefix(spec::BOX_PREFIX)).map(String::from));
        let usd = f(r, "cost_usd");
        match name {
            Some(name) => by_box.push(BoxRow { name, sandbox_id: id.into(), usd, cpu_hours: f(r, "cpu_hours"), ram_gb_hours: f(r, "ram_gb_hours"), disk_gb_hours: f(r, "disk_gb_hours") }),
            None => {
                others.count += 1;
                others.usd += usd;
            }
        }
    }
    by_box.sort_by(|x, y| y.usd.total_cmp(&x.usd).then(x.name.cmp(&y.name)));
    let the_box = box_name.map(|w| {
        let mine: Vec<&BoxRow> = by_box.iter().filter(|r| r.name == w).collect();
        // A name can have been several sandboxes (deleted and made again): one row.
        let mut row = BoxRow { name: w.into(), ..BoxRow::default() };
        for r in &mine {
            row.usd += r.usd;
            row.cpu_hours += r.cpu_hours;
            row.ram_gb_hours += r.ram_gb_hours;
            row.disk_gb_hours += r.disk_gb_hours;
        }
        row.sandbox_id = a.boxes.iter().find(|b| b.name == w).map(|b| b.id.clone()).or_else(|| mine.first().map(|r| r.sandbox_id.clone())).unwrap_or_default();
        row
    });
    if let Some(w) = box_name {
        by_box.retain(|r| r.name == w);
    }
    let series = a.series.as_ref().map(|s| Series {
        bucket: st(s, "bucket").unwrap_or_else(|| "day".into()),
        points: s.get("points").and_then(|p| p.as_array()).map(|ps| ps.iter().map(|p| Point { bucket: st(p, "bucket").unwrap_or_default(), usd: f(p, "cost_usd"), cpu_hours: f(p, "cpu_seconds") / 3600.0, ram_gib_hours: f(p, "ram_gib_seconds") / 3600.0 }).collect()).unwrap_or_default(),
    });
    let volumes = a.volumes.as_ref().map(|v| Volumes {
        from_day: st(v, "from_day"),
        to_day: st(v, "to_day"),
        gib_hours: f(v, "total_gib_hours"),
        metered_usd: f(v, "total_metered_micros") / 1e6,
        debited_usd: f(v, "total_debited_micros") / 1e6,
        pending_usd: f(v, "total_pending_micros") / 1e6,
        by_volume: v
            .get("resources")
            .and_then(|r| r.as_array())
            .map(|rs| {
                rs.iter()
                    .map(|r| {
                        let id = st(r, "resource_id").unwrap_or_default();
                        let name = a.volume_names.get(&id).cloned().unwrap_or_else(|| id.clone());
                        VolumeRow { name, id, gib_hours: f(r, "gib_hours"), usd: f(r, "metered_micros") / 1e6 }
                    })
                    .collect()
            })
            .unwrap_or_default(),
    });
    let running: Vec<Running> = a.boxes.iter().filter(|b| b.is_running()).filter(|b| box_name.is_none_or(|w| w == b.name)).map(|b| Running { name: b.name.clone(), cpu: b.cpu, ram_mb: b.ram_mb, usd_per_hour: rates.hourly(b.cpu, b.ram_mb) }).collect();
    let running_usd_per_hour = running.iter().map(|r| r.usd_per_hour).sum();
    let total = billing::total_in(&a.usage);
    let limits = a.limits.as_ref().map(|l| Limits { usage_limit_usd: of(l, "usage_limit_usd"), usage_alert_usd: of(l, "usage_alert_usd"), period_spend_usd: of(l, "period_spend_usd"), my_limit_usd: of(l, "my_limit_usd"), my_period_spend_usd: of(l, "my_period_spend_usd") });
    // The period's spend: the limits' own number, else this answer's when it covers the period.
    let asked_period = since_ms.is_none_or(|s| s == period_start_ms);
    let period_spend = limits.as_ref().and_then(|l| l.period_spend_usd).or(asked_period.then_some(total).filter(|_| since_ms.is_some()));
    let tier = match (&a.tier, &a.quota) {
        (Some(t), _) if billing::cap_from_tier(t).is_some() => Some(Tier { name: st(t, "currentTier"), box_cap: billing::cap_from_tier(t), source: "billing/tier" }),
        (_, Some(q)) => Some(Tier { name: st(q, "tier"), box_cap: billing::cap_from_quota(q), source: "orgs/quota" }),
        (Some(t), None) => Some(Tier { name: st(t, "currentTier"), box_cap: None, source: "billing/tier" }),
        _ => None,
    };
    Report {
        since: st(&a.usage, "since"),
        since_ms,
        period_start: Some(ptxp_metrics::time::iso(period_start_ms)),
        total_usd: total,
        total_from: st(&a.usage, "from").unwrap_or_else(|| "billing/usage".into()),
        by_kind: billing::lines_in(&a.usage),
        by_box,
        other_sandboxes: others,
        truncated: a.by_box.as_ref().and_then(|p| p.get("truncated")).and_then(|t| t.as_bool()).unwrap_or(false),
        r#box: the_box,
        series,
        volumes,
        rates,
        running,
        running_usd_per_hour,
        period_spend_usd: period_spend,
        month_projected_usd: period_spend.and_then(|s| projection(s, period_start_ms, now_ms)),
        tier,
        credits_usd: a.account.as_ref().and_then(|x| of(x, "balance_usd")),
        limits,
        unread: a.unread.clone(),
    }
}

/// `$1.23`; amounts under a cent that are not zero read `<$0.01`.
pub fn usd(x: f64) -> String {
    if x > 0.0 && x < 0.005 {
        "<$0.01".into()
    } else {
        format!("${x:.2}")
    }
}

fn hours(x: f64) -> String {
    if x >= 100.0 {
        format!("{x:.0}")
    } else {
        format!("{x:.1}")
    }
}

/// The text `ptxp usage` prints (tables, then notes).
pub fn render(r: &Report, caps: &ptxp_ui::Caps) -> (String, Vec<String>) {
    let mut s = String::new();
    let since = r.since.as_deref().map(|x| x.chars().take(10).collect::<String>()).unwrap_or_default();
    if let Some(b) = &r.r#box {
        let mut t = Table::new(["box", "usd", "cpu-h", "GB-h", "disk GB-h"]).align(1, Align::Right).align(2, Align::Right).align(3, Align::Right).align(4, Align::Right);
        t.row([format!("{} since {since}", b.name), usd(b.usd), hours(b.cpu_hours), hours(b.ram_gb_hours), hours(b.disk_gb_hours)]);
        s.push_str(&nl(t.render(caps)));
    } else {
        let mut t = Table::new(["", "usd"]).align(1, Align::Right);
        t.row([format!("since {since}"), usd(r.total_usd)]);
        for l in r.by_kind.iter().filter(|l| l.usd.abs() >= 0.005) {
            t.row([format!("  {}", l.kind), usd(l.usd)]);
        }
        s.push_str(&nl(t.render(caps)));
        if !r.by_box.is_empty() || r.other_sandboxes.count > 0 {
            let mut bt = Table::new(["box", "usd", "cpu-h", "GB-h"]).align(1, Align::Right).align(2, Align::Right).align(3, Align::Right);
            for b in &r.by_box {
                bt.row([b.name.clone(), usd(b.usd), hours(b.cpu_hours), hours(b.ram_gb_hours)]);
            }
            if r.other_sandboxes.count > 0 {
                bt.row([format!("other sandboxes ({})", r.other_sandboxes.count), usd(r.other_sandboxes.usd), String::new(), String::new()]);
            }
            s.push('\n');
            s.push_str(&nl(bt.render(caps)));
        }
        if let Some(v) = r.volumes.as_ref().filter(|v| !v.by_volume.is_empty()) {
            let mut vt = Table::new(["volume", "usd", "GiB-h"]).align(1, Align::Right).align(2, Align::Right);
            for x in v.by_volume.iter().take(8) {
                vt.row([x.name.clone(), usd(x.usd), hours(x.gib_hours)]);
            }
            if v.by_volume.len() > 8 {
                let rest = &v.by_volume[8..];
                vt.row([format!("{} more", rest.len()), usd(rest.iter().map(|x| x.usd).sum()), hours(rest.iter().map(|x| x.gib_hours).sum())]);
            }
            s.push('\n');
            s.push_str(&nl(vt.render(caps)));
        }
    }
    if let Some(se) = r.series.as_ref().filter(|se| !se.points.is_empty()) {
        let top = se.points.iter().map(|p| p.usd).fold(0.0, f64::max);
        // The series is the org's (the API has no per-box series).
        let head = if r.r#box.is_some() { format!("org, per {}", se.bucket) } else { se.bucket.clone() };
        let mut st = Table::new([head.as_str(), "usd", "cpu-h", ""]).align(1, Align::Right).align(2, Align::Right);
        for p in &se.points {
            let when = if se.bucket == "hour" { p.bucket.get(5..16).unwrap_or(&p.bucket).replace('T', " ") } else { p.bucket.chars().take(10).collect() };
            let bar = if top > 0.0 { "▇".repeat(((p.usd / top) * 24.0).round() as usize) } else { String::new() };
            st.row([when, usd(p.usd), hours(p.cpu_hours), bar]);
        }
        s.push('\n');
        s.push_str(&nl(st.render(caps)));
    }
    let mut notes = Vec::new();
    let est = if r.rates.measured { "" } else { " (list rates: no usage to price from yet)" };
    let what = match r.running.len() {
        0 => "no box".to_string(),
        1 => "1 box".to_string(),
        n => format!("{n} boxes"),
    };
    if r.total_from == "billing/limits" && r.r#box.is_none() {
        notes.push("by kind: Platinum could not add this period up just now (try again, or --since 7d); the total is the period's spend as the spend limit counts it".into());
    }
    notes.push(format!("running now: {what} at {}/h{est}", usd(r.running_usd_per_hour)));
    if r.r#box.is_none() {
        if let Some(p) = r.month_projected_usd {
            notes.push(format!("this month at this pace: {}", usd(p)));
        }
    }
    let mut tail = Vec::new();
    if let Some(b) = r.credits_usd {
        tail.push(format!("credits {}", usd(b)));
    }
    if let Some(l) = &r.limits {
        tail.push(match (l.usage_limit_usd, l.period_spend_usd) {
            (Some(x), Some(sp)) => format!("spend limit {} ({} spent)", usd(x), usd(sp)),
            (Some(x), None) => format!("spend limit {}", usd(x)),
            (None, _) => "no spend limit".into(),
        });
        if let (Some(x), Some(sp)) = (l.my_limit_usd, l.my_period_spend_usd) {
            tail.push(format!("your limit {} ({} spent)", usd(x), usd(sp)));
        }
    }
    if let Some(t) = &r.tier {
        let name = t.name.as_deref().unwrap_or("?");
        tail.push(match t.box_cap {
            Some(c) => format!("tier {name} (a box up to {})", spec::size_text(c.cpu, c.ram_mb)),
            None => format!("tier {name}"),
        });
    }
    if !tail.is_empty() {
        notes.push(tail.join(" · "));
    }
    if !r.unread.is_empty() {
        notes.push(format!("not read just now (Platinum did not answer): {}", r.unread.join(", ")));
    }
    if r.truncated {
        notes.push("the per-box table lists the org's 1000 most expensive sandboxes".into());
    }
    (s, notes)
}

/// `ptxp usage`.
pub async fn run(g: &Global, a: UsageArgs) -> anyhow::Result<i32> {
    let c = ctx(g)?;
    let now = ptxp_metrics::time::now_ms();
    let bucket = match a.series.as_deref() {
        None => None,
        Some(b @ ("day" | "hour")) => Some(b.to_string()),
        Some(b) => return Err(CliError::new(format!("--series {b:?}: day or hour")).code(2).into()),
    };
    let tk = Ui::new(silent(g), false, None).task("Reading your usage");
    // The period is the UTC month (the API's usagePeriod; the limits name
    // it too): known here, so every read goes at once.
    let period = month_start(now);
    let since = match &a.since {
        Some(s) => ptxp_metrics::query::parse_since(s, now).ok_or_else(|| CliError::new(format!("--since {s:?}: 24h, 7d or a date")).code(2))?,
        None => period,
    };
    let series = async {
        match &bucket {
            Some(b) => billing::series(&c, Some(since), b).await.ok(),
            None => None,
        }
    };
    let (u, limits, per, vols, names, acct, tier, quota, list, series) = tokio::join!(
        billing::usage(&c, Some(since)),
        billing::limits(&c),
        billing::usage_by_box(&c, Some(since)),
        billing::volume_usage(&c, Some(since)),
        volume_names(&c),
        billing::account(&c),
        billing::tier(&c),
        billing::quota(&c),
        boxes::list(&c),
        series,
    );
    tk.clear();
    let mut unread = Vec::new();
    let mut seen = |what: &str, r: Result<Value, ptxp_api::ApiError>| match r {
        Ok(v) => Some(v),
        // A member may not read the tier or the credits: not a failure.
        Err(e) if e.status() == Some(403) => None,
        Err(_) => {
            unread.push(what.to_string());
            None
        }
    };
    let limits = seen("spend limit", limits);
    let (per, vols, acct, tier) = (seen("per box", per), seen("volumes", vols), seen("credits", acct), seen("tier", tier));
    let quota = quota.ok();
    let period = period_start(limits.as_ref(), now).min(period);
    let (usage, rates_from) = match u {
        Ok(u) => (u, None),
        // The period's roll-up failed: its exact total from the limits, the rates from the last day.
        Err(e) => match limits.as_ref().filter(|_| since == period).and_then(|l| Answers::period_from_limits(l, period)) {
            Some(u) => {
                let day = billing::usage(&c, Some(now.saturating_sub(86_400_000))).await.ok();
                (u, day)
            }
            None => return Err(CliError::new(format!("cannot read your usage: {}", e.human())).hint("try again in a minute, or a shorter window: --since 7d").into()),
        },
    };
    if bucket.is_some() && series.is_none() {
        unread.push(format!("per {}", bucket.as_deref().unwrap_or("day")));
    }
    let answers = Answers { usage, by_box: per, series, volumes: vols, volume_names: names, limits, account: acct, tier, quota, boxes: list.unwrap_or_default(), rates_from, unread };
    let r = report(&answers, Some(since), period, now, g.box_name.as_deref());
    if g.output == Output::Json {
        json(&r)?;
        return Ok(0);
    }
    let (text, notes) = render(&r, &out_caps());
    out(&text)?;
    for n in notes {
        ptxp_ui::note(&n);
    }
    Ok(0)
}

async fn volume_names(c: &Ctx) -> HashMap<String, String> {
    let v: Value = match c.client.get("/v1/volumes").query("limit", 1000).timeout(Duration::from_secs(20)).send().await {
        Ok(v) => v,
        Err(_) => return HashMap::new(),
    };
    let rows = v.get("volumes").and_then(|r| r.as_array()).or_else(|| v.as_array()).cloned().unwrap_or_default();
    rows.iter().filter_map(|r| Some((st(r, "id")?, st(r, "name")?))).collect()
}

// ── the scale guard rail ────────────────────────────────────────────────────

/// What `n` new boxes cost while they run, against the spend limits and the
/// org's pool, shown (and asked) before any exists.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Guard {
    pub boxes: usize,
    pub size: spec::Size,
    pub usd_per_hour: f64,
    pub rates: Rates,
    pub limits: Option<Limits>,
    /// RAM the org's pool has left (MiB), when it has a cap.
    pub pool_ram_free_mb: Option<u64>,
    pub pool_cpu_free: Option<u64>,
}

impl Guard {
    pub fn from(boxes: usize, size: spec::Size, recent_usage: Option<&Value>, limits: Option<&Value>, quota: Option<&Value>) -> Guard {
        let rates = recent_usage.map(billing::rates_in).unwrap_or(billing::FALLBACK);
        let limits = limits.map(|l| Limits { usage_limit_usd: of(l, "usage_limit_usd"), usage_alert_usd: of(l, "usage_alert_usd"), period_spend_usd: of(l, "period_spend_usd"), my_limit_usd: of(l, "my_limit_usd"), my_period_spend_usd: of(l, "my_period_spend_usd") });
        let free = |k: &str| {
            let p = quota?.pointer(&format!("/pool/{k}"))?;
            let cap = p.get("cap").and_then(|c| c.as_u64())?;
            Some(cap.saturating_sub(p.get("used").and_then(|u| u.as_u64()).unwrap_or(0)))
        };
        Guard { boxes, size, usd_per_hour: rates.hourly(size.cpu, size.ram_mb) * boxes as f64, rates, limits, pool_ram_free_mb: free("ramMb"), pool_cpu_free: free("cpu") }
    }

    /// `3 × 16 cpu · 32 GB ≈ $2.59/h while running · spend limit $50.00 ($12.30 spent)`.
    pub fn line(&self) -> String {
        let approx = if self.rates.measured { "≈" } else { "≈ (list rates)" };
        let lim = match self.limits.as_ref().and_then(|l| l.usage_limit_usd.map(|x| (x, l.period_spend_usd.unwrap_or(0.0)))) {
            Some((x, sp)) => {
                let left = x - sp;
                let hrs = if self.usd_per_hour > 0.0 && left > 0.0 { format!(", {} at this rate", ptxp_ui::fmt_duration(Duration::from_secs_f64((left / self.usd_per_hour * 3600.0).min(1e9)))) } else { String::new() };
                format!(" · spend limit {} ({} spent{hrs})", usd(x), usd(sp))
            }
            None if self.limits.is_some() => " · no spend limit (pt billing limits)".into(),
            None => " · spend limit not read (Platinum did not answer)".into(),
        };
        format!("{} × {} {approx} {}/h while running{lim}", self.boxes, spec::size_text(self.size.cpu, self.size.ram_mb), usd(self.usd_per_hour))
    }

    /// Why nothing should be created: a spend limit reached (the org's or
    /// yours). Boxes made past it are refused or stopped by the platform.
    pub fn refusal(&self) -> Option<String> {
        let l = self.limits.as_ref()?;
        if let (Some(x), Some(sp)) = (l.usage_limit_usd, l.period_spend_usd) {
            if sp >= x {
                return Some(format!("your org's spend limit is reached: {} of {} this period", usd(sp), usd(x)));
            }
        }
        if let (Some(x), Some(sp)) = (l.my_limit_usd, l.my_period_spend_usd) {
            if sp >= x {
                return Some(format!("your spend limit is reached: {} of {} this period", usd(sp), usd(x)));
            }
        }
        None
    }

    /// What should be said before asking: past the alert, or more than the pool holds.
    pub fn warnings(&self) -> Vec<String> {
        let mut w = Vec::new();
        if let Some(l) = &self.limits {
            if let (Some(a), Some(sp)) = (l.usage_alert_usd, l.period_spend_usd) {
                if sp >= a {
                    w.push(format!("past your spend alert ({} of {})", usd(sp), usd(a)));
                }
            }
        }
        let fits_ram = self.pool_ram_free_mb.map(|f| f / self.size.ram_mb.max(1) as u64);
        let fits_cpu = self.pool_cpu_free.map(|f| f / self.size.cpu.max(1) as u64);
        if let Some(fit) = fits_ram.into_iter().chain(fits_cpu).min() {
            if (fit as usize) < self.boxes {
                w.push(format!("your org's pool fits {fit} more of this size: the rest will be refused"));
            }
        }
        w
    }
}

/// The guard for `n` boxes of `size`: the org's rates from its last day (a
/// quick read; the list rates when it is slow), the limits, the pool. At
/// most 12 s: Platinum enforces the limits itself, the guard only tells.
pub async fn guard(c: &Ctx, n: usize, size: spec::Size) -> Guard {
    guard_within(c, n, size, Duration::from_secs(12)).await
}

/// [`guard`] in at most `t` (`ptxp new`: one box the user asked for in a
/// window that is waiting; a slow usage read prices at the list rates).
pub async fn guard_within(c: &Ctx, n: usize, size: spec::Size, t: Duration) -> Guard {
    let day = ptxp_metrics::time::now_ms().saturating_sub(86_400_000);
    let (u, lim, q) = tokio::join!(tokio::time::timeout(t, billing::usage(c, Some(day))), tokio::time::timeout(t, billing::limits(c)), tokio::time::timeout(t, billing::quota(c)));
    let u = u.ok().and_then(|u| u.ok());
    let lim = lim.ok().and_then(|l| l.ok());
    let q = q.ok().and_then(|q| q.ok());
    Guard::from(n, size, u.as_ref(), lim.as_ref(), q.as_ref())
}

/// How long `ptxp scale` waits for its guard before it goes on at the list
/// rates (the read keeps going and is shown when it answers).
pub const SCALE_RATE_WAIT: Duration = Duration::from_millis(2500);

/// The guard `read` answers within `wait` (`true`), else the list-rate guard
/// for `n` boxes of `size` now (`false`): a slow billing read never holds a
/// create. `read` is left running for the caller to finish.
pub async fn guard_or_list<F: std::future::Future<Output = Guard> + Unpin>(read: &mut F, n: usize, size: spec::Size, wait: Duration) -> (Guard, bool) {
    match tokio::time::timeout(wait, read).await {
        Ok(g) => (g, true),
        Err(_) => (Guard::from(n, size, None, None, None), false),
    }
}

/// A guard's refusal as the command's error.
pub fn refused(why: String) -> anyhow::Error {
    CliError::new(why).hint("raise it with `pt billing limits`, or stop boxes you do not need (`ptxp stop`)").code(2).into()
}

#[cfg(test)]
#[path = "usage_tests.rs"]
mod tests;
