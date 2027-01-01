//! A live run of the box lifecycle with test resources only: a `home-e2e-*`
//! volume and `e2e-*` boxes, all deleted at the end. The token is the
//! configured one, read in-process; everything ptxp writes locally (the box
//! cache) goes to a fixture config dir, never the real one.
//!
//!     cargo run -p ptxp-api --example e2e_box
use ptxp_api::config::{self, Overrides};
use ptxp_api::spec::Size;
use ptxp_api::{boxes, exec, sandbox, util, volumes, ws, Bytes, Ctx};
use std::time::{Duration, Instant};

fn lap(t: &mut Instant, what: &str) {
    println!("{:>7} ms  {what}", t.elapsed().as_millis());
    *t = Instant::now();
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let settings = config::resolve(&Overrides::default());
    let token = config::token(&settings.profile).ok_or_else(|| anyhow::anyhow!("not signed in"))?;
    let fixture = tempfile::tempdir()?;
    let tag = util::rand_hex(3);
    std::env::set_var("XDG_CONFIG_HOME", fixture.path());
    std::env::set_var("PT_HOME_VOLUME", format!("home-e2e-{tag}"));
    let ctx = Ctx::new(settings, token)?;
    let name = format!("e2e-{tag}");
    let mut t = Instant::now();
    let home = boxes::ensure_home(&ctx).await?;
    lap(&mut t, &format!("home {} (node share {})", home.name, home.node_share));
    let mut made = Vec::new();
    let r = run(&ctx, &name, &mut made, &mut t).await;
    if let Err(e) = &r {
        println!("FAILED: {e:#}");
    }
    for b in made.iter().rev() {
        let _ = boxes::delete(&ctx, b).await;
        lap(&mut t, &format!("deleted {}", b.name));
    }
    let vol = volumes::Volume::get(&ctx.client, &home.name).await?;
    for i in 0..30 {
        match vol.delete().await {
            Ok(()) => break,
            Err(e) if i < 29 => {
                if i == 0 {
                    println!("          home delete: {e}; waiting for its mounts to end");
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            Err(e) => println!("could not delete {}: {e}", home.name),
        }
    }
    lap(&mut t, &format!("deleted {}", home.name));
    r
}

async fn run(ctx: &Ctx, name: &str, made: &mut Vec<boxes::DevBox>, t: &mut Instant) -> anyhow::Result<()> {
    let b = boxes::create(ctx, name, Size::default()).await?;
    made.push(b.clone());
    lap(t, &format!("create {} {} {} {}", b.name, b.id, b.state, b.size_label()));

    let all = boxes::list(ctx).await?;
    anyhow::ensure!(all.iter().any(|x| x.id == b.id), "list finds the new box");
    lap(t, &format!("list: {:?}", all.iter().map(|x| format!("{} {}", x.name, x.state)).collect::<Vec<_>>()));

    let r = exec::exec(ctx, &b, "uname -m; id -u dev 2>/dev/null || echo no-dev; ls -d /home/dev", Duration::from_secs(30)).await?;
    lap(t, &format!("exec code={} out={:?}", r.code, r.stdout.trim()));

    sandbox::put_file(ctx, &b, "/tmp/ptxp-e2e", Bytes::from_static(b"atomic ok\n"), 0o755, true).await?;
    let r = exec::exec(ctx, &b, "cat /tmp/ptxp-e2e; stat -c %a /tmp/ptxp-e2e", Duration::from_secs(30)).await?;
    anyhow::ensure!(r.stdout.contains("atomic ok") && r.stdout.contains("755"), "put_file: {:?}", r.stdout);
    lap(t, "put_file atomic + mode");

    let lines = std::sync::Mutex::new(Vec::new());
    let r = exec::run_long(ctx, &b, "for i in 1 2 3; do echo line $i; sleep 1; done; echo oops >&2; exit 3", &|l: &str| lines.lock().unwrap().push(l.to_string()), Duration::from_secs(120)).await?;
    anyhow::ensure!(r.code == 3 && r.stdout.contains("line 3") && r.stderr.contains("oops"), "run_long: {r:?}");
    lap(t, &format!("run_long code={} lines={:?}", r.code, lines.lock().unwrap()));

    let ms = sandbox::mounts(ctx, &b).await?;
    lap(t, &format!("mounts {:?}", ms.iter().map(|m| format!("{} {} {:?}", m.mount_path, m.state, m.share_effective)).collect::<Vec<_>>()));

    let p = sandbox::expose(ctx, &b, 8080, Duration::from_secs(600)).await?;
    lap(t, &format!("expose 8080 -> {} (token hidden: {})", p.url, p.token));

    let url = sandbox::terminal_ws_url(ctx, &b);
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let mut sock = ws::connect_authed(&c, &url, &[], Duration::from_secs(15)).await?;
    let _ = sock.close(None).await;
    lap(t, &format!("terminal websocket {url}"));

    boxes::stop(ctx, &b).await?;
    lap(t, "stop");
    let all = boxes::list(ctx).await?;
    let st = all.iter().find(|x| x.id == b.id).map(|x| x.state.to_string());
    lap(t, &format!("list after stop: this box is {st:?}"));
    anyhow::ensure!(st.is_some(), "a stopped box is still listed (its home mount is parked)");

    let got = boxes::get(ctx, &b.id).await?;
    let b = boxes::wake(ctx, got).await?;
    lap(t, &format!("wake -> {}", b.state));

    let b = boxes::resize(ctx, &b, Some(8), Some(16384)).await?;
    lap(t, &format!("resize -> {} {}", b.size_label(), b.state));

    let f = boxes::fork(ctx, &b, &format!("{name}-f")).await?;
    made.push(f.clone());
    let fm = sandbox::mounts(ctx, &f).await?;
    anyhow::ensure!(fm.iter().any(|m| m.mount_path == "/home/dev"), "the fork has the home");
    lap(t, &format!("fork {} {} {} (home mounted)", f.name, f.sandbox_name, f.state));
    Ok(())
}
