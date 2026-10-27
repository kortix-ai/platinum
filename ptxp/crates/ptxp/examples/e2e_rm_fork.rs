//! A live check that `ptxp rm` leaves no root volume behind: a created box,
//! a fork through the sandbox fork API, and a fork the way `ptxp fork` and
//! `ptxp new` make one (a volume fork booted with `delete_with_sandbox`).
//! Test resources only: a `home-e2e-fu-*` volume and `e2e-fu-*` boxes, all
//! deleted at the end with any root volume left. The token is the configured
//! one, read in-process; the box cache and metrics go to fixture dirs.
//!
//!     cargo run -p ptxp --example e2e_rm_fork
use ptxp_api::config::{self, Overrides};
use ptxp_api::spec::Size;
use ptxp_api::{boxes, util, volumes, Ctx};
use std::time::{Duration, Instant};

async fn exists(ctx: &Ctx, vol: &str) -> bool {
    volumes::Volume::get(&ctx.client, vol).await.is_ok()
}

/// `ptxp rm`, then whether the root volume is gone within 90 s.
async fn rm_and_watch(ctx: &Ctx, b: &boxes::DevBox, root: Option<&str>, t0: Instant) -> anyhow::Result<bool> {
    let t = Instant::now();
    let (named, fate) = ptxp::machine::remove_box(ctx, b).await?;
    println!("{:>6} ms  remove_box {} in {} ms: {named:?} {fate:?}", t0.elapsed().as_millis(), b.name, t.elapsed().as_millis());
    let Some(root) = root else { return Ok(true) };
    for _ in 0..45 {
        if !exists(ctx, root).await {
            println!("{:>6} ms  rm {}: root volume {root} gone", t0.elapsed().as_millis(), b.name);
            return Ok(true);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    println!("{:>6} ms  rm {}: root volume {root} LEFT BEHIND", t0.elapsed().as_millis(), b.name);
    Ok(false)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let settings = config::resolve(&Overrides::default());
    let token = config::token(&settings.profile).ok_or_else(|| anyhow::anyhow!("not signed in"))?;
    let fixture = tempfile::tempdir()?;
    let tag = util::rand_hex(3);
    std::env::set_var("XDG_CONFIG_HOME", fixture.path().join("config"));
    std::env::set_var("XDG_STATE_HOME", fixture.path().join("state"));
    std::env::set_var("PTXP_METRICS_SHARE", "0");
    std::env::set_var("PT_HOME_VOLUME", format!("home-e2e-fu-{tag}"));
    let ctx = Ctx::new(settings, token)?;
    let t0 = Instant::now();
    let home = boxes::ensure_home(&ctx).await?;
    let mut made: Vec<boxes::DevBox> = Vec::new();
    let mut roots: Vec<String> = Vec::new();
    let r = async {
        let a = boxes::create(&ctx, &format!("e2e-fu-{tag}"), Size { cpu: 2, ram_mb: 4096, disk_gb: 40 }).await?;
        made.push(a.clone());
        let mounts = ptxp_api::sandbox::mounts(&ctx, &a).await?;
        println!("{:>6} ms  created {} · mounts {:?}", t0.elapsed().as_millis(), a.name, mounts.iter().map(|m| format!("{} {:?} {:?}", m.mount_path, m.share_effective, m.share_fallback_reason)).collect::<Vec<_>>());
        let ra = ptxp::machine::root_volume(&ctx, &a).await?;
        roots.extend(ra.clone());
        let mut ok = true;
        // The sandbox fork API.
        let f = boxes::fork(&ctx, &a, &format!("e2e-fu-{tag}-2")).await?;
        made.push(f.clone());
        let rf = ptxp::machine::root_volume(&ctx, &f).await?;
        roots.extend(rf.clone());
        println!("{:>6} ms  api fork {} · root {rf:?}", t0.elapsed().as_millis(), f.name);
        ok &= rm_and_watch(&ctx, &f, rf.as_deref(), t0).await?;
        made.retain(|b| b.id != f.id);
        // `ptxp fork` / `ptxp new`: a volume fork booted as the root disk.
        let g = ptxp::machine::fork_box(&ctx, &a, &format!("e2e-fu-{tag}-3"), &boxes::Kind::Extra).await?;
        made.push(g.clone());
        let rg = ptxp::machine::root_volume(&ctx, &g).await?;
        roots.extend(rg.clone());
        println!("{:>6} ms  ptxp fork {} · root {rg:?}", t0.elapsed().as_millis(), g.name);
        ok &= rm_and_watch(&ctx, &g, rg.as_deref(), t0).await?;
        made.retain(|b| b.id != g.id);
        ok &= rm_and_watch(&ctx, &a, ra.as_deref(), t0).await?;
        made.retain(|b| b.id != a.id);
        anyhow::ensure!(ok, "a deleted box left its root volume");
        anyhow::Ok(())
    }
    .await;
    if let Err(e) = &r {
        println!("FAILED: {e:#}");
    }
    for b in made.iter().rev() {
        let _ = boxes::delete(&ctx, b).await;
    }
    for v in roots.iter().map(String::as_str).chain([home.name.as_str()]) {
        for i in 0..45 {
            match volumes::Volume::get(&ctx.client, v).await {
                Err(_) => break,
                Ok(vol) => match vol.delete().await {
                    Ok(()) => break,
                    Err(_) if i < 44 => tokio::time::sleep(Duration::from_secs(2)).await,
                    Err(e) => println!("could not delete {v}: {e}"),
                },
            }
        }
    }
    // Anything an earlier run of this check left.
    let v: ptxp_api::Value = ctx.client.get("/v1/volumes").query("q", "e2e-fu").query("limit", 200).send().await?;
    let vols: Vec<String> = v.get("volumes").and_then(|r| r.as_array()).into_iter().flatten().filter_map(|r| r.get("name").and_then(|n| n.as_str()).map(String::from)).collect();
    let sbx: Vec<String> = boxes::list(&ctx).await?.into_iter().filter(|b| b.name.starts_with("e2e-fu-")).map(|b| b.name).collect();
    println!("{:>6} ms  cleaned up · e2e-fu volumes left {vols:?} · boxes left {sbx:?}", t0.elapsed().as_millis());
    r
}
