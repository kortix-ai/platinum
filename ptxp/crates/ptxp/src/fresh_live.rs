//! The stale-mount guard against the live platform. Ignored unless asked:
//!
//! ```text
//! PTXP_LIVE=1 cargo test -p ptxp fresh::live -- --ignored --nocapture --test-threads 1
//! ```
//!
//! Each test makes a volume `home-e2e-vc-<id>` and a box `e2e-vc-<id>` that
//! mounts it privately at /home/dev, writes files to the volume through the
//! files API while the box mounts it, then has the box change something and
//! commit through the mount. Both are deleted at the end. The token is read
//! in-process from the profile's credentials and only goes in a header.
//!
//! - `guarded_upload_survives_the_box_commit` (`…_with_open_files`): the
//!   guard runs after the upload (pull; refresh when a file is held open);
//!   the box sees the files, and its later commit keeps them.
//! - `diagnostic_unguarded_stale_commit` (the platform bug): no guard; the box
//!   never sees the upload and its commit is checked for what it deleted.
use super::*;
use ptxp_api::config::{self, Settings};
use ptxp_api::volumes::{UploadOpts, Uploader};
use ptxp_api::{Bytes, Secret};
use serde_json::json;

const FILES: usize = 120;

fn live_ctx() -> Ctx {
    // SAFETY: getpwuid's static storage, read at once.
    let home = unsafe { std::ffi::CStr::from_ptr((*libc::getpwuid(libc::getuid())).pw_dir).to_string_lossy().into_owned() };
    let token: Secret = config::stored_token_in(&std::path::Path::new(&home).join(".config/platinum"), "default").expect("a default login");
    let api = std::env::var("PTXP_LIVE_API").unwrap_or_else(|_| config::DEFAULT_API_URL.into());
    Ctx::new(Settings { profile: "default".into(), web_url: config::default_web_url(&api), api_url: api, region: None }, token).unwrap()
}

fn id() -> String {
    format!("{:x}", ptxp_metrics::time::now_ms() % 0xff_ffff)
}

struct Fixture {
    ctx: Ctx,
    vol: Volume,
    b: DevBox,
}

async fn sh(ctx: &Ctx, b: &DevBox, s: &str) -> (i32, String) {
    let r = ptxp_api::exec::exec(ctx, b, s, Duration::from_secs(60)).await.expect("exec");
    if r.code != 0 {
        eprintln!("exec exit {}: {}", r.code, r.tail(400));
    }
    (r.code, r.stdout)
}

impl Fixture {
    async fn new() -> Fixture {
        let ctx = live_ctx();
        let n = id();
        let vname = format!("home-e2e-vc-{n}");
        let vol = Volume::open(&ctx.client, &vname).await.expect("volume");
        vol.write("/seed.txt", Bytes::from_static(b"seed\n"), None).await.expect("seed");
        let name = format!("e2e-vc-{n}");
        let body = json!({
            "template": spec::TEMPLATE,
            "name": name,
            "cpu": 2, "ram_mb": 4096, "disk_gb": 40,
            "volumes": { spec::HOME_MOUNT: { "volume": vol.id(), "share": "private" } },
            "metadata": { spec::META_KIND: spec::KIND_BOX, spec::META_BOX: name, spec::META_HOME: vname },
            "auto_stop_minutes": 20, "auto_archive_days": 0, "auto_delete_days": 1,
        });
        let v: Value = match ctx.client.post("/v1/sandboxes").json(&body).query("wait_for_state", "running").query("wait_timeout_ms", 180_000).timeout(Duration::from_secs(220)).retry_refused(Duration::from_secs(120)).send().await {
            Ok(v) => v,
            Err(e) => {
                let _ = vol.delete().await;
                panic!("create: {e}");
            }
        };
        let sid = v["id"].as_str().expect("an id").to_string();
        let b = ptxp_api::boxes::wait_running(&ctx, &sid, Duration::from_secs(180)).await.expect("running");
        eprintln!("box {} ({}) on {}", b.name, b.id, vol.name());
        Fixture { ctx, vol, b }
    }

    async fn home_mount(&self) -> MountRow {
        let rows = volume_mounts(&self.ctx, self.vol.id()).await.expect("mounts");
        rows.into_iter().find(|m| m.sandbox_id == self.b.id && m.mount_path == spec::HOME_MOUNT).expect("the box's home mount")
    }

    async fn head(&self) -> String {
        Volume::get(&self.ctx.client, self.vol.id()).await.unwrap().data.head_commit_id
    }

    async fn upload(&self) -> Vec<String> {
        let mut up = Uploader::new();
        let mut paths = Vec::new();
        for i in 0..FILES {
            let p = format!("/up/f{i:03}.txt");
            up.bytes(Bytes::from(format!("uploaded {i}\n")), &p, 0o644);
            paths.push(p);
        }
        self.vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await.expect("upload");
        paths
    }

    async fn box_count(&self, dir: &str) -> usize {
        let (_, out) = sh(&self.ctx, &self.b, &format!("ls {}/{dir} 2>/dev/null | wc -l", spec::HOME_MOUNT)).await;
        out.trim().parse().unwrap_or(0)
    }

    /// Something of the box's own, committed through the mount.
    async fn box_writes_and_commits(&self, file: &str) -> Value {
        let (c, _) = sh(&self.ctx, &self.b, &format!("echo box > {}/{file} && sync", spec::HOME_MOUNT)).await;
        assert_eq!(c, 0);
        let m = self.home_mount().await;
        commit_mount(&self.ctx, &self.b, &m.id).await.expect("mount commit")
    }

    async fn head_count(&self, dir: &str) -> usize {
        self.vol.list(dir, false).await.map(|v| v.len()).unwrap_or(0)
    }

    async fn cleanup(self) {
        let _ = ptxp_api::boxes::delete(&self.ctx, &self.b).await;
        for _ in 0..60 {
            if self.vol.delete().await.is_ok() {
                eprintln!("deleted {} and {}", self.b.name, self.vol.name());
                return;
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        eprintln!("LEFT BEHIND: volume {} (still mounted?)", self.vol.name());
    }
}

impl Fixture {
    async fn fresh(&self) -> Freshness {
        let m = self.home_mount().await;
        let g = commits(&self.ctx, self.vol.id()).await.unwrap();
        freshness(&m, &self.head().await, &g)
    }
}

/// The guard after an API upload, `busy`: a process holds a file open under
/// the home (as a shell's cwd always does), so the pull is refused and the
/// guard refreshes in place. The box sees the files, and its own commit
/// afterwards keeps every one of them.
async fn guarded(busy: bool) {
    let f = Fixture::new().await;
    let r = async {
        eprintln!("first commit: {}", f.box_writes_and_commits("box-a.txt").await);
        if busy {
            let h = ptxp_api::exec::spawn(&f.ctx, &f.b, &format!("cd {} && exec sleep 900", spec::HOME_MOUNT), Duration::from_secs(900)).await.expect("holder");
            eprintln!("holder {h}");
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        let paths = f.upload().await;
        assert_eq!(f.fresh().await, Freshness::Stale, "an API write leaves the mount behind");
        let t0 = Instant::now();
        let rep = ensure_fresh(&f.ctx, f.vol.id(), std::slice::from_ref(&f.b), &Expect { paths: paths.clone() }).await.expect("guard");
        eprintln!("guard {} ms: {} · {}", t0.elapsed().as_millis(), rep.line(), serde_json::to_string(&rep).unwrap());
        assert!(rep.ok(), "{rep:?}");
        let want = if busy { vec![Repair::Pull, Repair::Refresh] } else { vec![Repair::Pull] };
        assert_eq!(rep.mounts[0].repairs, want);
        assert_eq!(f.fresh().await, Freshness::Current);
        assert_eq!(f.box_count("up").await, FILES, "the box sees the upload");
        eprintln!("second commit: {}", f.box_writes_and_commits("box-b.txt").await);
        assert_eq!(f.head_count("/up").await, FILES, "the box's commit kept the upload");
        for p in ["/seed.txt", "/box-a.txt", "/box-b.txt"] {
            assert!(f.vol.read_opt(p).await.unwrap().is_some(), "{p} at head");
        }
        // ptxp verify's check afterwards: nothing stale.
        let again = ensure_fresh(&f.ctx, f.vol.id(), std::slice::from_ref(&f.b), &Expect::default()).await.unwrap();
        assert_eq!(again.stale(), 0, "{again:?}");
    };
    let r = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(r)).await;
    f.cleanup().await;
    if let Err(e) = r {
        std::panic::resume_unwind(e);
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn guarded_upload_survives_the_box_commit() {
    if std::env::var("PTXP_LIVE").as_deref() == Ok("1") {
        guarded(false).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn guarded_upload_survives_the_box_commit_with_open_files() {
    if std::env::var("PTXP_LIVE").as_deref() == Ok("1") {
        guarded(true).await;
    }
}

async fn show(f: &Fixture, what: &str) -> usize {
    let m = f.home_mount().await;
    let head = f.head().await;
    let n = f.head_count("/up").await;
    eprintln!("{what}: mount {} mounted {:?} base {:?} head {head} → {:?} · box sees {} · head has {n} of {FILES}", m.id, m.mounted_commit_id, m.base_commit_id, f.fresh().await, f.box_count("up").await);
    n
}

/// The platform bug, without the guard: after an API upload the box's
/// mount stays on its old commit (never sees the files); the box then
/// commits a change of its own, is stopped (its final commit) and started
/// (the incident's path: the mount came back on its old commit), and
/// commits again. Prints what the head holds after each step; fails when any
/// step deleted uploaded files (the bug reproduced).
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn diagnostic_unguarded_stale_commit() {
    if std::env::var("PTXP_LIVE").as_deref() != Ok("1") {
        return;
    }
    let mut f = Fixture::new().await;
    let r = async {
        eprintln!("first commit: {}", f.box_writes_and_commits("box-a.txt").await);
        f.upload().await;
        let mut worst = show(&f, "after upload").await;
        eprintln!("stale commit: {}", f.box_writes_and_commits("box-b.txt").await);
        worst = worst.min(show(&f, "after the stale commit").await);
        sh(&f.ctx, &f.b, &format!("echo c > {}/box-c.txt; sync", spec::HOME_MOUNT)).await;
        ptxp_api::boxes::stop(&f.ctx, &f.b).await.expect("stop");
        eprintln!("stopped: head has {} of {FILES}", f.head_count("/up").await);
        let b = ptxp_api::boxes::get(&f.ctx, &f.b.id).await.unwrap();
        f.b = ptxp_api::boxes::wake(&f.ctx, b).await.expect("start");
        worst = worst.min(show(&f, "after stop/start").await);
        eprintln!("commit after restart: {}", f.box_writes_and_commits("box-d.txt").await);
        worst = worst.min(show(&f, "after the restart's commit").await);
        let v: Value = f.ctx.client.get(format!("/v1/volumes/{}/commits", f.vol.id())).query("limit", 30).send().await.unwrap();
        for c in v["commits"].as_array().cloned().unwrap_or_default().iter().rev() {
            eprintln!("  commit {} seq {} head {} kind {} author {} parent {} base {} merged {}", c["id"], c["seq"], c["on_head"], c["kind"], c["author"], c["parent_id"], c["base_id"], c["merged_from"]);
        }
        let seed = f.vol.read_opt("/seed.txt").await.unwrap().is_some();
        eprintln!("DIAGNOSTIC: worst head had {worst} of {FILES} uploaded files · seed {seed}");
        assert_eq!(worst, FILES, "PLATFORM BUG: a stale mount's commit deleted {} uploaded files it never saw", FILES - worst);
    };
    let r = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(r)).await;
    f.cleanup().await;
    if let Err(e) = r {
        std::panic::resume_unwind(e);
    }
}

/// Deletes every `e2e-vc-*` sandbox and `home-e2e-vc-*` volume a failed run left.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn cleanup_leftovers() {
    if std::env::var("PTXP_LIVE").as_deref() != Ok("1") {
        return;
    }
    let ctx = live_ctx();
    let v: Value = ctx.client.get("/v1/sandboxes").query("limit", 200).send().await.unwrap();
    let rows = v.as_array().cloned().or_else(|| v.get("rows").and_then(|r| r.as_array()).cloned()).or_else(|| v.get("sandboxes").and_then(|r| r.as_array()).cloned()).unwrap_or_default();
    for r in rows {
        let name = r["name"].as_str().unwrap_or("");
        if name.starts_with("e2e-vc-") && r["state"].as_str() != Some("deleted") {
            let id = r["id"].as_str().unwrap();
            let x = ctx.client.delete(format!("/v1/sandboxes/{id}")).send_unit().await;
            eprintln!("sandbox {name}: {x:?}");
        }
    }
    let v: Value = ctx.client.get("/v1/volumes").query("limit", 1000).send().await.unwrap();
    let rows = v.get("volumes").and_then(|r| r.as_array()).cloned().or_else(|| v.as_array().cloned()).unwrap_or_default();
    for r in rows {
        let name = r["name"].as_str().unwrap_or("");
        if name.starts_with("home-e2e-vc-") {
            let vol = Volume::get(&ctx.client, r["id"].as_str().unwrap()).await.unwrap();
            let mut res = vol.delete().await;
            for _ in 0..20 {
                if res.is_ok() {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
                res = vol.delete().await;
            }
            eprintln!("volume {name}: {res:?}");
        }
    }
}
