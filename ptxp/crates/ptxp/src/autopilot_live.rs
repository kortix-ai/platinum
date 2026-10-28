//! The autopilot against the live platform, on throwaway boxes. Ignored
//! unless asked:
//!
//! ```text
//! PTXP_LIVE=1 cargo test -p ptxp --lib autopilot::live -- --ignored --nocapture --test-threads 1
//! ```
//!
//! A fixture HOME (its own ptxp.toml, boxes cache, state), a home volume
//! `home-e2e-vc-<id>`, a primary box `e2e-vc-<id>` and an extra box
//! `e2e-vc-<id>-1` on it. The token is read in-process from the profile's
//! credentials and only goes in a header. Everything is deleted at the end.
//!
//! 1. The fleet reads both boxes (load, agents, attached).
//! 2. An agent on the extra box (a process named `claude`) keeps it from
//!    being stopped however long it was idle before; without it, the box
//!    idle past the window is stopped, and `main` never is.
//! 3. `scale --for-agent 1` from the primary: the sleeping extra box is
//!    started, after a yes (the threshold is $0); a no gets nothing.
//! 4. Once more, after its boot's load passed: the extra box, running and
//!    idle, is handed over as is; a second agent is refused by `max_boxes = 2`.
use super::*;
use ptxp_api::config::{self, Settings};
use ptxp_api::volumes::Volume;
use ptxp_api::Secret;

fn live_ctx() -> Ctx {
    // SAFETY: getpwuid's static storage, read at once.
    let home = unsafe { std::ffi::CStr::from_ptr((*libc::getpwuid(libc::getuid())).pw_dir).to_string_lossy().into_owned() };
    let token: Secret = config::stored_token_in(&Path::new(&home).join(".config/platinum"), "default").expect("a default login");
    let api = std::env::var("PTXP_LIVE_API").unwrap_or_else(|_| config::DEFAULT_API_URL.into());
    Ctx::new(Settings { profile: "default".into(), web_url: config::default_web_url(&api), api_url: api, region: None }, token).unwrap()
}

async fn create(ctx: &Ctx, name: &str, vol: &Volume) -> DevBox {
    let body = json!({
        "template": spec::TEMPLATE,
        "name": name,
        "cpu": 2, "ram_mb": 4096, "disk_gb": 40,
        "volumes": { spec::HOME_MOUNT: { "volume": vol.id(), "share": "private" } },
        "metadata": { spec::META_KIND: spec::KIND_BOX, spec::META_BOX: name, spec::META_HOME: vol.name() },
        "auto_stop_minutes": 30, "auto_archive_days": 0, "auto_delete_days": 1,
    });
    let v: Value = ctx.client.post("/v1/sandboxes").json(&body).query("wait_for_state", "running").query("wait_timeout_ms", 180_000).timeout(Duration::from_secs(220)).retry_refused(Duration::from_secs(120)).send().await.expect("create");
    boxes::wait_running(ctx, v["id"].as_str().unwrap(), Duration::from_secs(180)).await.expect("running")
}

async fn state_of(ctx: &Ctx, id: &str) -> String {
    boxes::get(ctx, id).await.map(|b| b.state.as_str().to_string()).unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn autopilot_live_smoke() {
    if std::env::var("PTXP_LIVE").as_deref() != Ok("1") {
        return;
    }
    let fixture = tempfile::tempdir().unwrap();
    let n = format!("{:x}", ptxp_metrics::time::now_ms() % 0xff_ffff);
    let (vname, main, extra) = (format!("home-e2e-vc-{n}"), format!("e2e-vc-{n}"), format!("e2e-vc-{n}-1"));
    // SAFETY: one test at a time (--test-threads 1); nothing else reads these meanwhile.
    unsafe {
        std::env::set_var("HOME", fixture.path());
        std::env::set_var("PT_HOME_VOLUME", &vname);
        std::env::set_var("PT_BOX", &main);
        std::env::set_var("PTXP_TELEMETRY", "0");
    }
    let ctx = live_ctx();
    let vol = Volume::open(&ctx.client, &vname).await.expect("volume");
    let (pm, px) = tokio::join!(create(&ctx, &main, &vol), create(&ctx, &extra, &vol));
    eprintln!("boxes {} ({}) and {} ({}) on {vname}", pm.name, pm.id, px.name, px.id);
    set_at(&config_path(), &[("enabled".into(), toml::Value::Boolean(true)), check_value("idle-stop-minutes", "1").unwrap(), check_value("max-boxes", "2").unwrap(), check_value("max-hourly-usd", "10").unwrap(), check_value("ask-above-usd", "0").unwrap()]).unwrap();
    let c = read_config();
    let r = async {
        // 1. Both boxes read.
        let views = fleet(&ctx).await.expect("fleet");
        for v in &views {
            eprintln!("  {} {} reading {:?}", v.name, v.state, v.reading.as_ref().map(|r| (r.load.summary(), &r.agents, r.attached)));
        }
        let x = views.iter().find(|v| v.name == extra).expect("the extra box listed");
        assert!(x.reading.as_ref().is_some_and(|r| r.idle()), "a fresh box is idle: {:?}", x.reading);
        assert!(views.iter().any(|v| v.name == main && v.primary));

        // 2. An agent keeps the extra box; without it, it is stopped; main never.
        let agent = ptxp_api::exec::spawn(&ctx, &px, "cp /bin/sleep /tmp/claude && exec /tmp/claude 900", Duration::from_secs(900)).await.expect("agent");
        tokio::time::sleep(Duration::from_secs(2)).await;
        let mut mem = Memory::default();
        let long_ago = ptxp_metrics::time::now_ms() - 30 * 60_000;
        mem.idle_since.insert(extra.clone(), long_ago);
        mem.idle_since.insert(main.clone(), long_ago);
        let d = run_tick(&ctx, &c, &mut mem, "smoke").await.expect("tick");
        eprintln!("tick with an agent: {d:?}");
        assert!(!d.iter().any(|d| matches!(d, Decision::Stop { .. })), "{d:?}");
        let st = read_status().expect("status written");
        let row = st.boxes.iter().find(|b| b["name"] == extra.as_str()).unwrap();
        assert_eq!(row["agents"]["claude"], 1, "{row}");
        let _ = ptxp_api::exec::exec(&ctx, &px, "pkill -f /tmp/claude; true", Duration::from_secs(20)).await;
        let _ = agent;
        tokio::time::sleep(Duration::from_secs(2)).await;
        mem.idle_since.insert(extra.clone(), long_ago);
        let d = run_tick(&ctx, &c, &mut mem, "smoke").await.expect("tick");
        eprintln!("tick without: {d:?}");
        assert_eq!(d.iter().filter(|d| matches!(d, Decision::Stop { .. })).map(Decision::box_name).collect::<Vec<_>>(), vec![extra.as_str()]);
        assert_eq!(state_of(&ctx, &px.id).await, "stopped");
        assert_eq!(state_of(&ctx, &pm.id).await, "running", "main is never stopped");

        // 3. A scale for one agent: asked (the threshold is $0); a no gets nothing, a yes starts the sleeper.
        let no = |_: String, _: String| async { false };
        let g = scale_for_agents(&ctx, &main, 1, Some("smoke"), &no).await.expect("scale");
        assert!(g.declined && g.boxes.is_empty(), "{g:?}");
        assert_eq!(state_of(&ctx, &px.id).await, "stopped");
        let yes = |t: String, b: String| async move {
            eprintln!("asked: {t} — {b}");
            true
        };
        let t0 = std::time::Instant::now();
        let g = scale_for_agents(&ctx, &main, 1, Some("smoke"), &yes).await.expect("scale");
        eprintln!("granted in {} ms: {}", t0.elapsed().as_millis(), serde_json::to_string(&g).unwrap());
        assert!(g.plan.ask && !g.declined);
        assert_eq!(g.boxes.len(), 1);
        assert_eq!((g.boxes[0]["name"].as_str(), g.boxes[0]["how"].as_str(), g.boxes[0]["ok"].as_bool()), (Some(extra.as_str()), Some("started"), Some(true)));
        assert_eq!(state_of(&ctx, &px.id).await, "running");

        // 4. Again: the running idle box as is; a second agent over max_boxes = 2.
        // (Once its boot's load has passed: a box just started is not idle.)
        let t0 = std::time::Instant::now();
        while t0.elapsed() < Duration::from_secs(240) {
            let v = fleet(&ctx).await.expect("fleet");
            if v.iter().any(|v| v.name == extra && v.reading.as_ref().is_some_and(|r| r.idle())) {
                break;
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
        eprintln!("idle again after {} s", t0.elapsed().as_secs());
        let g = scale_for_agents(&ctx, &main, 2, None, &yes).await.expect("scale");
        eprintln!("again: {}", serde_json::to_string(&g.plan).unwrap());
        assert_eq!(g.plan.take.iter().map(|t| t.how).collect::<Vec<_>>(), vec![How::Idle]);
        assert_eq!(g.plan.refused, 1);
        assert!(g.plan.why.as_deref().unwrap_or("").contains("max 2 boxes"), "{:?}", g.plan.why);
        assert!(!g.plan.ask, "an idle box adds nothing to the run rate");
    };
    let r = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(r)).await;
    for b in [&pm, &px] {
        let _ = boxes::delete(&ctx, b).await;
    }
    let mut gone = false;
    for _ in 0..60 {
        if vol.delete().await.is_ok() {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    eprintln!("{} {main}, {extra}, {vname}", if gone { "deleted" } else { "LEFT BEHIND (volume)" });
    if let Err(e) = r {
        std::panic::resume_unwind(e);
    }
}
