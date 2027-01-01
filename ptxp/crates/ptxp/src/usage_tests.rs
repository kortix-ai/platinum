//! `ptxp usage` and the scale guard from recorded `/v1/billing/*` answers
//! (shapes as production answered them on 2026-10-24; ids shortened).

use super::*;
use serde_json::json;

const NOW: u64 = 1_792_843_200_000; // 2026-10-24T12:00:00Z
const OCT: u64 = 1_790_812_800_000; // 2026-10-01T00:00:00Z

fn usage() -> Value {
    json!({
        "since": "2026-10-01T00:00:00.000Z",
        "by_event": {
            "sandbox.create/large": { "units": 12, "micros": 0, "rows": 12 },
            "sandbox.uptime/cpu": { "units": 1_800_000.0, "micros": 16_200_000.0, "rows": 9000 },
            "sandbox.uptime/ram_gib": { "units": 3_600_000.0, "micros": 10_800_000.0, "rows": 9000 },
            "sandbox.uptime/ram_mb": { "units": 36864.0, "micros": 10_800.0, "rows": 40 },
            "sandbox.uptime/storage": { "units": 1.0, "micros": 1_250_000.0, "rows": 9000 },
            "sandbox.requests/requests": { "units": 1200, "micros": 1200.0, "rows": 3 },
            "volume.storage/volume": { "units": 996.37, "micros": 81_284.0, "rows": 19 },
        },
        "total_micros": 28_343_284.0,
        "total_usd": 28.343284,
    })
}

fn by_box() -> Value {
    json!({
        "since": "2026-10-01T00:00:00.000Z",
        "truncated": false,
        "by_sandbox": [
            { "sandbox_id": "sbx_main", "sandbox_name": "box-main", "cpu_seconds": 1_152_000, "requests": 0, "cpu_hours": 320.0, "ram_gb_hours": 640.0, "disk_gb_hours": 12800.0, "cost_usd": 17.6 },
            { "sandbox_id": "sbx_ci", "sandbox_name": "ci-runner-7", "cpu_seconds": 360_000, "requests": 1200, "cpu_hours": 100.0, "ram_gb_hours": 200.0, "disk_gb_hours": 0.0, "cost_usd": 5.4 },
            { "sandbox_id": "sbx_m1", "sandbox_name": "box-main-1", "cpu_seconds": 144_000, "requests": 0, "cpu_hours": 40.0, "ram_gb_hours": 80.0, "disk_gb_hours": 0.0, "cost_usd": 2.2 },
            { "sandbox_id": "sbx_gone", "sandbox_name": null, "cpu_seconds": 3600, "requests": 0, "cpu_hours": 1.0, "ram_gb_hours": 2.0, "disk_gb_hours": 0.0, "cost_usd": 0.05 },
            { "sandbox_id": "sbx_old_main", "sandbox_name": "box-main", "cpu_seconds": 7200, "requests": 0, "cpu_hours": 2.0, "ram_gb_hours": 4.0, "disk_gb_hours": 0.0, "cost_usd": 0.1 },
        ],
    })
}

fn volumes() -> Value {
    json!({"from_day":"2026-10-01","to_day":"2026-10-24","total_gib_hours":996.3682131280289,"total_metered_micros":81284,"total_debited_micros":0,"total_pending_micros":0,
        "by_kind":[{"resource_kind":"volume","gib_hours":996.3682131280289,"metered_micros":81284,"debited_micros":0}],
        "resources":[{"resource_kind":"volume","resource_id":"vol_home","gib_hours":757.124521963097,"metered_micros":62079,"debited_micros":0,"uniform":false,"days":10},
                     {"resource_kind":"volume","resource_id":"vol_x","gib_hours":77.7830496583501,"metered_micros":6377,"debited_micros":0,"uniform":false,"days":4}]})
}

fn limits() -> Value {
    json!({"usage_limit_usd": 100.0, "usage_alert_usd": 25.0, "period_spend_usd": 28.343284, "period_start": "2026-10-01T00:00:00.000Z", "my_limit_usd": null, "my_period_spend_usd": 20.0})
}

fn tier() -> Value {
    json!({"enabled":false,"managed":false,"currentTier":"ultra","limits":{"poolCpu":0,"poolRamMb":524288,"poolDiskGb":0,"maxCpu":16,"maxRamMb":32768,"maxDiskGb":100,"inflight":100,"templates":1000}})
}

fn quota() -> Value {
    json!({"tier":"ultra","suspended":null,"sandboxes":{"used":340,"cap":2048},"inflight":{"used":0,"cap":100},"templates":{"used":316,"cap":1000,"atomicAdmission":true},"perSandbox":{"maxCpu":16,"maxRamMb":32768,"maxDiskGb":100},"pool":{"cpu":{"used":44,"cap":null},"ramMb":{"used":87040,"cap":524288},"diskGb":{"used":310,"cap":null}}})
}

fn dev(id: &str, name: &str, state: &str, cpu: u32, ram_mb: u32) -> DevBox {
    DevBox::from_sandbox(&json!({"id": id, "name": format!("box-{name}"), "state": state, "cpu": cpu, "ram_mb": ram_mb, "metadata": {"pt.experience": "box", "pt.box": name, "pt.home": "home"}})).unwrap()
}

fn answers() -> Answers {
    Answers {
        usage: usage(),
        by_box: Some(by_box()),
        series: None,
        volumes: Some(volumes()),
        volume_names: [("vol_home".to_string(), "home".to_string())].into(),
        limits: Some(limits()),
        account: Some(json!({"balance_micros": 12_500_000, "balance_usd": 12.5})),
        tier: Some(tier()),
        quota: Some(quota()),
        boxes: vec![dev("sbx_main", "main", "running", 16, 32768), dev("sbx_m1", "main-1", "stopped", 16, 32768)],
        rates_from: None,
        unread: vec![],
    }
}

#[test]
fn the_total_is_the_api_s_to_the_cent() {
    let r = report(&answers(), Some(OCT), OCT, NOW, None);
    assert_eq!(r.total_usd, 28.343284, "passed through, never re-added");
    let kinds: Vec<(&str, f64)> = r.by_kind.iter().map(|l| (l.kind, (l.usd * 1e6).round() / 1e6)).collect();
    assert_eq!(kinds, [("compute", 16.2), ("memory", 10.8108), ("disk", 1.25), ("volumes", 0.081284), ("other", 0.0012)]);
    let sum: f64 = r.by_kind.iter().map(|l| l.usd).sum();
    assert!((sum - r.total_usd).abs() < 1e-9, "the kinds add up to the total: {sum}");
    assert_eq!(r.since.as_deref(), Some("2026-10-01T00:00:00.000Z"));
    assert_eq!(r.since_ms, Some(OCT));
}

#[test]
fn boxes_are_named_and_the_rest_of_the_org_is_one_line() {
    let r = report(&answers(), Some(OCT), OCT, NOW, None);
    let names: Vec<(&str, f64)> = r.by_box.iter().map(|b| (b.name.as_str(), b.usd)).collect();
    assert_eq!(names, [("main", 17.6), ("main-1", 2.2), ("main", 0.1)]);
    assert_eq!(r.other_sandboxes, Others { count: 2, usd: 5.45 });
    assert!(!r.truncated);
    let t = report(&Answers { by_box: Some(json!({"truncated": true, "by_sandbox": []})), ..answers() }, Some(OCT), OCT, NOW, None);
    assert!(t.truncated && t.by_box.is_empty());
}

#[test]
fn one_box_adds_every_sandbox_it_has_been() {
    let r = report(&answers(), Some(OCT), OCT, NOW, Some("main"));
    let b = r.r#box.clone().unwrap();
    assert_eq!((b.name.as_str(), b.sandbox_id.as_str()), ("main", "sbx_main"));
    assert!((b.usd - 17.7).abs() < 1e-9 && (b.cpu_hours - 322.0).abs() < 1e-9, "{b:?}");
    assert!(r.by_box.iter().all(|x| x.name == "main"));
    assert_eq!(r.running.len(), 1);
    let none = report(&answers(), Some(OCT), OCT, NOW, Some("nope")).r#box.unwrap();
    assert_eq!(none.usd, 0.0);
}

#[test]
fn the_run_rate_is_the_org_s_own_rates_times_what_runs() {
    let r = report(&answers(), Some(OCT), OCT, NOW, None);
    assert!(r.rates.measured);
    // 16.2 $ / 500 cpu-h = 0.0324; (10.8 + 0.0108) $ / (1000 + 0.36) GiB-h ≈ 0.0108.
    assert!((r.rates.usd_per_cpu_hour - 0.0324).abs() < 1e-9, "{:?}", r.rates);
    assert!((r.rates.usd_per_gib_hour - 0.0108).abs() < 1e-4, "{:?}", r.rates);
    assert_eq!(r.running.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(), ["main"], "a stopped box pays storage only");
    assert!((r.running_usd_per_hour - (16.0 * 0.0324 + 32.0 * r.rates.usd_per_gib_hour)).abs() < 1e-9);
    let fresh = report(&Answers { usage: json!({"since": "2026-10-01T00:00:00.000Z", "by_event": {}, "total_micros": 0, "total_usd": 0}), ..answers() }, Some(OCT), OCT, NOW, None);
    assert_eq!(fresh.rates, billing::FALLBACK, "no usage to divide: the list rates, said so");
    let (_, notes) = render(&fresh, &ptxp_ui::Caps::plain());
    assert!(notes[0].contains("list rates"), "{notes:?}");
}

#[test]
fn the_month_is_the_period_at_its_pace() {
    let r = report(&answers(), Some(OCT), OCT, NOW, None);
    // 28.343284 $ over 23.5 days × 30.4.
    let want = 28.343284 / 23.5 * 30.4;
    assert!((r.month_projected_usd.unwrap() - want).abs() < 1e-9, "{:?}", r.month_projected_usd);
    assert_eq!(projection(10.0, NOW, NOW), None);
    assert!((projection(1.0, NOW - 60_000, NOW).unwrap() - 24.0 * 30.4).abs() < 1e-9, "the first minutes count as an hour");
    // No limits answer: the usage total stands in only when it covers the period.
    let a = Answers { limits: None, ..answers() };
    assert!(report(&a, Some(OCT), OCT, NOW, None).month_projected_usd.is_some());
    assert_eq!(report(&a, Some(NOW - 86_400_000), OCT, NOW, None).month_projected_usd, None);
}

#[test]
fn the_period_is_the_limits_else_the_utc_month() {
    assert_eq!(period_start(Some(&limits()), NOW), OCT);
    assert_eq!(period_start(None, NOW), OCT);
    assert_eq!(month_start(OCT), OCT);
    assert_eq!(month_start(OCT - 1), 1_788_220_800_000, "2026-09-01");
}

#[test]
fn volumes_tiers_credits_and_limits() {
    let r = report(&answers(), Some(OCT), OCT, NOW, None);
    let v = r.volumes.clone().unwrap();
    assert_eq!(v.by_volume[0].name, "home");
    assert_eq!(v.by_volume[1].name, "vol_x", "an unnamed volume reads as its id");
    assert!((v.metered_usd - 0.081284).abs() < 1e-12 && v.debited_usd == 0.0);
    let t = r.tier.clone().unwrap();
    assert_eq!((t.name.as_deref(), t.source), (Some("ultra"), "billing/tier"));
    assert_eq!(t.box_cap, Some(spec::Size { cpu: 16, ram_mb: 32768, disk_gb: 100 }));
    // A member: the tier is forbidden, the quota names the cap.
    let m = report(&Answers { tier: None, ..answers() }, Some(OCT), OCT, NOW, None).tier.unwrap();
    assert_eq!((m.name.as_deref(), m.source), (Some("ultra"), "orgs/quota"));
    assert_eq!(r.credits_usd, Some(12.5));
    assert_eq!(r.limits.clone().unwrap().usage_limit_usd, Some(100.0));
    let (text, notes) = render(&r, &ptxp_ui::Caps::plain());
    assert!(text.contains("since 2026-10-01") && text.contains("$28.34") && text.contains("other sandboxes (2)") && text.contains("home"), "{text}");
    let tail = notes.last().unwrap();
    assert!(tail.contains("credits $12.50") && tail.contains("spend limit $100.00 ($28.34 spent)") && tail.contains("tier ultra (a box up to 16 cpu · 32 GB)"), "{tail}");
}

#[test]
fn the_series_is_per_day_or_hour() {
    let s = json!({"since": "2026-10-22T00:00:00.000Z", "bucket": "day", "points": [
        {"bucket": "2026-10-22T00:00:00.000Z", "cpu_seconds": 115200, "ram_gib_seconds": 230400.0, "requests": 0, "cost_usd": 1.728},
        {"bucket": "2026-10-23T00:00:00.000Z", "cpu_seconds": 0, "ram_gib_seconds": 0, "requests": 0, "cost_usd": 0.0034},
    ]});
    let r = report(&Answers { series: Some(s), ..answers() }, Some(OCT), OCT, NOW, None);
    let se = r.series.clone().unwrap();
    assert_eq!(se.bucket, "day");
    assert_eq!(se.points[0], Point { bucket: "2026-10-22T00:00:00.000Z".into(), usd: 1.728, cpu_hours: 32.0, ram_gib_hours: 64.0 });
    let (text, _) = render(&r, &ptxp_ui::Caps::plain());
    assert!(text.contains("2026-10-22") && text.contains("$1.73") && text.contains("<$0.01"), "{text}");
}

#[test]
fn json_has_every_number() {
    let v = serde_json::to_value(report(&answers(), Some(OCT), OCT, NOW, None)).unwrap();
    for k in ["since", "since_ms", "total_usd", "by_kind", "by_box", "other_sandboxes", "volumes", "rates", "running", "running_usd_per_hour", "period_spend_usd", "month_projected_usd", "tier", "credits_usd", "limits"] {
        assert!(v.get(k).is_some(), "{k} missing");
    }
    assert!(v.get("box").is_none() && v.get("series").is_none(), "not asked");
}

#[test]
fn the_scale_guard_shows_the_rate_and_respects_the_limits() {
    let size = spec::Size { cpu: 16, ram_mb: 32768, disk_gb: 40 };
    let g = Guard::from(3, size, Some(&usage()), Some(&limits()), Some(&quota()));
    let per = 16.0 * 0.0324 + 32.0 * g.rates.usd_per_gib_hour;
    assert!((g.usd_per_hour - 3.0 * per).abs() < 1e-9);
    let line = g.line();
    assert!(line.starts_with("3 × 16 cpu · 32 GB ≈ $"), "{line}");
    assert!(line.contains("/h while running · spend limit $100.00 ($28.34 spent, "), "{line}");
    assert_eq!(g.refusal(), None);
    assert_eq!(g.warnings(), ["past your spend alert ($28.34 of $25.00)"]);
    // The org's limit reached: nothing is created.
    let over = Guard::from(1, size, None, Some(&json!({"usage_limit_usd": 20.0, "period_spend_usd": 20.5})), None);
    assert!(over.refusal().unwrap().contains("spend limit is reached: $20.50 of $20.00"));
    assert!(over.line().contains("≈ (list rates)"));
    // Your own limit reached.
    let mine = Guard::from(1, size, None, Some(&json!({"usage_limit_usd": null, "period_spend_usd": 3.0, "my_limit_usd": 5.0, "my_period_spend_usd": 5.0})), None);
    assert!(mine.refusal().unwrap().starts_with("your spend limit"));
    assert!(mine.line().contains("no spend limit (pt billing limits)"));
    // More boxes than the pool holds.
    let pool = Guard::from(20, size, None, None, Some(&quota()));
    assert_eq!(pool.warnings(), ["your org's pool fits 13 more of this size: the rest will be refused"]);
    assert!(pool.line().ends_with("spend limit not read (Platinum did not answer)"), "limits unread: not claimed either way");
}

/// Production, 2026-10-24: the author's org's month answered 503 (the
/// roll-up outlasts the statement timeout) while the limits and a day read.
#[test]
fn a_period_too_big_to_add_up_is_the_limits_exact_spend() {
    let u = Answers::period_from_limits(&limits(), OCT).unwrap();
    let a = Answers { usage: u, rates_from: Some(usage()), ..answers() };
    let r = report(&a, Some(OCT), OCT, NOW, None);
    assert_eq!((r.total_usd, r.total_from.as_str()), (28.343284, "billing/limits"));
    assert!(r.by_kind.iter().all(|l| l.usd == 0.0));
    assert!(r.rates.measured, "the rates from the last day");
    let (_, notes) = render(&r, &ptxp_ui::Caps::plain());
    assert!(notes[0].starts_with("by kind: Platinum could not add this period up"), "{notes:?}");
    assert_eq!(report(&answers(), Some(OCT), OCT, NOW, None).total_from, "billing/usage");
    assert!(Answers::period_from_limits(&json!({"usage_limit_usd": null}), OCT).is_none());
}

#[tokio::test]
async fn a_slow_guard_read_never_holds_a_scale() {
    let size = spec::Size { cpu: 4, ram_mb: 8192, disk_gb: 40 };
    let slow = Guard::from(2, size, Some(&usage()), Some(&limits()), None);
    let mut read = Box::pin(async move {
        tokio::time::sleep(std::time::Duration::from_secs(12)).await;
        slow
    });
    let t0 = std::time::Instant::now();
    let (g, answered) = guard_or_list(&mut read, 2, size, std::time::Duration::from_millis(50)).await;
    assert!(!answered && t0.elapsed() < std::time::Duration::from_secs(2), "went on at the list rates");
    assert_eq!(g, Guard::from(2, size, None, None, None));
    assert!(g.line().contains("≈ (list rates)") && g.refusal().is_none());
    let quick = Guard::from(2, size, Some(&usage()), Some(&limits()), None);
    let (g, answered) = guard_or_list(&mut Box::pin(std::future::ready(quick.clone())), 2, size, std::time::Duration::from_millis(50)).await;
    assert!(answered);
    assert_eq!(g, quick);
}
