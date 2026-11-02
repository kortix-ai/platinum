//! `ptxp update`: this computer gets the newest released ptxp, and the
//! box builds install.sh keeps beside it (DESIGN.md "Releases").
//!
//! Once a day a command (and the link daemon) asks in the background
//! (`ptxp update --auto`, [`spawn_daily`]): a newer release is downloaded,
//! checked against its `.sha256` and its own build stamp, and renamed over
//! this binary. Releases are not public: every request carries the user's
//! Platinum key, and platinum.dev serves them only to orgs with PTXP. A running link daemon sees its binary change and re-execs
//! (ptxp-link daemon.rs); the next box setup sends the new build to boxes.

use crate::cli::Global;
use crate::output::{json, Output};
use anyhow::Context as _;
use ptxp_api::build::{self, Build};
use ptxp_api::CliError;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The box builds install.sh and `ptxp update` keep (`ptxp-<target>`).
const BOX_TARGETS: [&str; 2] = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"];

/// The newest release's version (`<base>/latest`).
pub async fn latest(auth: &ptxp_api::Secret) -> anyhow::Result<String> {
    let base = crate::setup::releases();
    let http = reqwest::Client::builder().timeout(Duration::from_secs(20)).user_agent(concat!("ptxp/", env!("CARGO_PKG_VERSION"))).build()?;
    let r = http.get(format!("{base}/latest")).bearer_auth(auth.expose()).send().await?.error_for_status().with_context(|| format!("{base}/latest"))?;
    let v = r.text().await?.trim().trim_start_matches("ptxp-v").trim_start_matches('v').to_string();
    anyhow::ensure!(Build::parse_version_line(&format!("ptxp {v}")).is_some(), "{base}/latest is not a version: {v:?}");
    Ok(v)
}

/// This binary, when it is an installed one (not a build in a checkout's
/// `target/`, and in a folder this user can write).
fn installed_exe() -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe().and_then(|p| p.canonicalize()).context("this ptxp's path")?;
    if exe.ancestors().any(|a| a.file_name().is_some_and(|n| n == "target")) {
        anyhow::bail!(CliError::new(format!("{} is a build in a checkout: update installs over an installed ptxp", exe.display()))
            .hint("curl -fsSL -H \"Authorization: Bearer $PLATINUM_API_KEY\" https://platinum.dev/ptxp/install.sh | sh"));
    }
    Ok(exe)
}

/// `bytes` to `dest` by a rename beside it (a running ptxp keeps its inode).
fn replace(dest: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let dir = dest.parent().context("no folder")?;
    let tmp = dir.join(format!(".ptxp.update.{}", std::process::id()));
    std::fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    std::fs::rename(&tmp, dest).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(())
}

/// The outcome, for the line and `-o json`.
#[derive(Debug, serde::Serialize)]
pub struct Outcome {
    pub from: String,
    pub latest: String,
    pub updated: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub box_builds: Vec<String>,
}

/// Install release `ver` over this binary, and over the box builds kept
/// in ~/.local/share/ptxp (those present).
pub async fn install(ver: &str, auth: &ptxp_api::Secret) -> anyhow::Result<Vec<String>> {
    let exe = installed_exe()?;
    let bin = crate::setup::fetch_release(ver, build::TARGET, Some(auth)).await?;
    let got = Build::of_binary(&bin).map(|b| b.version);
    anyhow::ensure!(got.as_deref() == Some(ver), "the release ptxp-v{ver} for {} says it is {}", build::TARGET, got.unwrap_or_else(|| "no build".into()));
    replace(&exe, &bin)?;
    let mut boxes = Vec::new();
    let share = ptxp_api::paths::home().join(".local/share/ptxp");
    for t in BOX_TARGETS {
        let p = share.join(format!("ptxp-{t}"));
        if !p.is_file() {
            continue;
        }
        let b = crate::setup::fetch_release(ver, t, Some(auth)).await?;
        anyhow::ensure!(Build::of_binary(&b).is_some_and(|x| x.version == ver), "the release ptxp-v{ver} for {t} is not {ver}");
        replace(&p, &b)?;
        boxes.push(t.to_string());
    }
    Ok(boxes)
}

/// `ptxp update [--check] [--auto]`.
pub async fn run(g: &Global, check: bool, auto: bool) -> anyhow::Result<i32> {
    let me = Build::this();
    if auto {
        if !build::update_due() {
            return Ok(0);
        }
        build::mark_update_checked();
    }
    // Releases go to signed-in users of orgs with PTXP: the user's key asks.
    let c = match crate::commands::ctx(g) {
        Ok(c) => c,
        Err(_) if auto => return Ok(0),
        Err(e) => return Err(e),
    };
    let auth = c.client.token().clone();
    let latest = latest(&auth).await?;
    let newer = Build { version: latest.clone(), sha: None }.newer_than(&me);
    let mut o = Outcome { from: me.label(), latest: latest.clone(), updated: false, box_builds: Vec::new() };
    if newer && !check {
        o.box_builds = install(&latest, &auth).await?;
        o.updated = true;
        ptxp_metrics::record(ptxp_metrics::Event::new("update", 0, true).attr("from", me.version.clone()).attr("to", latest.clone()).attr("auto", auto));
    }
    if g.output == Output::Json {
        json(&o)?;
    } else if !auto && !crate::commands::silent(g) {
        ptxp_ui::note(&match (newer, o.updated) {
            (_, true) => format!("ptxp {} → {latest}{}", me.label(), if o.box_builds.is_empty() { String::new() } else { format!(" (and the box builds: {})", o.box_builds.join(", ")) }),
            (true, false) => format!("ptxp {latest} is out (this is {}): ptxp update", me.label()),
            (false, _) => format!("ptxp {} is the newest (latest release {latest})", me.label()),
        });
    }
    Ok(0)
}

/// Once a day, in the background: `ptxp update --auto` as its own process
/// (it outlives this command; nothing waits for it or prints).
pub fn spawn_daily() {
    if !build::update_due() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else { return };
    if exe.ancestors().any(|a| a.file_name().is_some_and(|n| n == "target")) {
        return;
    }
    use std::os::unix::process::CommandExt;
    let mut c = std::process::Command::new(exe);
    c.args(["update", "--auto"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    // SAFETY: setsid only, between fork and exec.
    unsafe {
        c.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let _ = c.spawn();
}
