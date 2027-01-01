//! A live smoke run against the configured API, with test resources only:
//! `cargo run -p ptxp-api --example live` (a `home-e2e-api-*` volume, deleted
//! at the end). Read-only otherwise: whoami and the box list.
use ptxp_api::config::Overrides;
use ptxp_api::volumes::{UploadOpts, Uploader, Volume};
use ptxp_api::{auth, boxes, util, Bytes, Ctx};
use std::time::Instant;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ctx = Ctx::from_env(&Overrides::default())?;
    let t = Instant::now();
    let me = auth::whoami(&ctx).await?;
    println!("whoami {} @ {} lane={} scopes={:?} ({} ms)", me.user, me.org, me.lane, me.scopes, t.elapsed().as_millis());
    let t = Instant::now();
    let bs = boxes::list(&ctx).await?;
    println!("boxes {} ({} ms): {:?}", bs.len(), t.elapsed().as_millis(), bs.iter().map(|b| format!("{} {}", b.name, b.state)).collect::<Vec<_>>());

    let name = format!("home-e2e-api-{}", util::rand_hex(4));
    let t = Instant::now();
    let vol = Volume::open(&ctx.client, &name).await?;
    println!("open {name} {} ({} ms)", vol.id(), t.elapsed().as_millis());
    let r = async {
        let dir = tempfile::tempdir()?;
        let mut up = Uploader::new();
        let big: Vec<u8> = (0..3 * 1_048_576 + 99).map(|i| (i * 7 % 251) as u8).collect();
        std::fs::write(dir.path().join("big"), &big)?;
        up.file(dir.path().join("big"), "/data/big", None)?;
        up.bytes(Bytes::from_static(b"hello\n"), "/hello.txt", 0o644).mkdir("/Desktop");
        let t = Instant::now();
        let u = vol.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await?;
        println!("upload files={} blocks={} bytes={} ({} ms)", u.files, u.uploaded_blocks, u.uploaded_bytes, t.elapsed().as_millis());
        let t = Instant::now();
        let back = vol.read("/data/big").await?;
        anyhow::ensure!(back[..] == big[..], "read back differs");
        println!("read {} bytes ({} ms)", back.len(), t.elapsed().as_millis());
        vol.write("/.pt/manifest.json", Bytes::from_static(b"{\"version\":1}"), Some(0o600)).await?;
        anyhow::ensure!(vol.read_opt("/nope").await?.is_none());
        let ls = vol.list("/", true).await?;
        println!("list {:?}", ls.iter().map(|e| format!("{} {}", e.kind, e.path)).collect::<Vec<_>>());
        vol.remove("/hello.txt", false).await?;
        let mut again = Uploader::new();
        again.file(dir.path().join("big"), "/data/big2", None)?;
        let u2 = vol.upload(again, UploadOpts::default(), &ptxp_ui::Quiet).await?;
        println!("re-upload of the same bytes: blocks={} (want 0)", u2.uploaded_blocks);
        anyhow::Ok(())
    }
    .await;
    vol.delete().await?;
    println!("deleted {name}");
    r
}
