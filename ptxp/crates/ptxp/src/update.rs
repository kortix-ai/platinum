//! `ptxp update`: this computer gets the newest released ptxp, and the
//! box builds kept beside it in ~/.local/share/ptxp (DESIGN.md "Releases").
//!
//! Once a day a command (and the link daemon) asks in the background
//! (`ptxp update --auto`, [`spawn_daily`]). Releases are not public: every
//! request carries the user's Platinum key, and platinum.dev serves them only
//! to orgs with PTXP. A running link daemon sees its binary change and
//! re-execs (ptxp-link daemon.rs); the link brings boxes up to it.
//!
//! Never half-installed: every build is downloaded and checked first (its
//! archive's sha256, its build stamp, and for this computer's build that it
//! runs and says its version), staged beside its destination, and only then
//! renamed into place, all together. The binary it replaced is kept
//! (`ptxp update --rollback` puts it back). When platinum.dev cannot serve
//! the release (its download route answered 404 while the release token is
//! not set), the same release comes from GitHub through an authed `gh`,
//! checked against the release's SHA256SUMS; without `gh` the error names
//! the exact commands that install it by hand.

use crate::cli::Global;
use crate::output::{json, Output};
use anyhow::Context as _;
use ptxp_api::build::{self, Build};
use ptxp_api::CliError;
use sha2::Digest as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The box builds install.sh and `ptxp update` keep (`ptxp-<target>`).
const BOX_TARGETS: [&str; 2] = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"];
/// The GitHub repository the releases are cut in (`PTXP_RELEASES_REPO`).
const REPO: &str = "kortix-ai/platinum";
/// How long a staged binary has to answer `--version`.
const RUNS_WITHIN: Duration = Duration::from_secs(10);
/// One `gh` download.
const GH_WITHIN: Duration = Duration::from_secs(300);

fn repo() -> String {
    std::env::var("PTXP_RELEASES_REPO")
        .ok()
        .filter(|r| !r.trim().is_empty())
        .unwrap_or_else(|| REPO.to_string())
}

/// Where a release came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Platinum,
    Github,
}

/// The newest release's version (`<base>/latest`), else GitHub's newest
/// `ptxp-v*` release through `gh`.
pub async fn latest(auth: &ptxp_api::Secret) -> anyhow::Result<String> {
    latest_with_source(auth).await.map(|(v, _)| v)
}

/// [`latest`], and where it was learned.
pub async fn latest_with_source(auth: &ptxp_api::Secret) -> anyhow::Result<(String, Source)> {
    match latest_platinum(auth).await {
        Ok(v) => Ok((v, Source::Platinum)),
        Err(e) => match tokio::task::spawn_blocking(latest_gh).await? {
            Ok(v) => Ok((v, Source::Github)),
            Err(g) => Err(no_release(None, &e, &g)),
        },
    }
}

async fn latest_platinum(auth: &ptxp_api::Secret) -> anyhow::Result<String> {
    let base = crate::setup::releases();
    anyhow::ensure!(ptxp_api::util::bearer_url_ok(&base), "{base} is plain http: the release base must be https (your Platinum key rides on it)");
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .user_agent(concat!("ptxp/", env!("CARGO_PKG_VERSION")))
        .build()?;
    let r = http
        .get(format!("{base}/latest"))
        .bearer_auth(auth.expose())
        .send()
        .await?
        .error_for_status()?;
    let v = r
        .text()
        .await?
        .trim()
        .trim_start_matches("ptxp-v")
        .trim_start_matches('v')
        .to_string();
    anyhow::ensure!(is_version(&v), "{base}/latest is not a version: {v:?}");
    Ok(v)
}

fn is_version(v: &str) -> bool {
    Build::parse_version_line(&format!("ptxp {v}")).is_some()
}

/// `0.2.4320` as numbers, for ordering tags.
fn version_key(v: &str) -> Vec<u64> {
    v.split('.').map(|p| p.parse().unwrap_or(0)).collect()
}

/// `gh`, when it is installed and signed in (no network: `gh auth token`
/// reads its own config; the token is read and dropped, never shown).
fn gh_ready() -> bool {
    let mut c = std::process::Command::new("gh");
    c.args(["auth", "token"]).stdin(std::process::Stdio::null());
    matches!(ptxp_api::util::output_within(&mut c, Duration::from_secs(10), true), Ok(o) if o.status.success() && !o.stdout.is_empty())
}

fn gh(args: &[&str], limit: Duration) -> anyhow::Result<std::process::Output> {
    let mut c = std::process::Command::new("gh");
    c.args(args).stdin(std::process::Stdio::null());
    let o = ptxp_api::util::output_within(&mut c, limit, true).context("running gh")?;
    anyhow::ensure!(
        o.status.success(),
        "gh {}: {}",
        args.first().unwrap_or(&""),
        String::from_utf8_lossy(&o.stderr)
            .lines()
            .last()
            .unwrap_or("failed")
    );
    Ok(o)
}

fn latest_gh() -> anyhow::Result<String> {
    anyhow::ensure!(gh_ready(), "gh is not installed or not signed in");
    let o = gh(
        &[
            "release",
            "list",
            "-R",
            &repo(),
            "--limit",
            "40",
            "--json",
            "tagName,isDraft",
        ],
        Duration::from_secs(30),
    )?;
    let v: serde_json::Value = serde_json::from_slice(&o.stdout).context("gh release list")?;
    v.as_array()
        .into_iter()
        .flatten()
        .filter(|r| r.get("isDraft").and_then(|d| d.as_bool()) != Some(true))
        .filter_map(|r| {
            r.get("tagName")
                .and_then(|t| t.as_str())
                .and_then(|t| t.strip_prefix("ptxp-v"))
                .map(String::from)
        })
        .filter(|v| is_version(v))
        .max_by_key(|v| version_key(v))
        .context("no ptxp release on GitHub")
}

/// Release `ver`'s `ptxp` for `target` through `gh`, its archive checked
/// against the release's SHA256SUMS.
fn fetch_gh(ver: &str, target: &str) -> anyhow::Result<Vec<u8>> {
    anyhow::ensure!(gh_ready(), "gh is not installed or not signed in");
    let dir = ptxp_api::util::ScratchDir::new("ptxp-gh")
        .context("a temporary folder for the download")?;
    let d = dir.path().to_string_lossy().to_string();
    let file = format!("ptxp-{target}.tar.gz");
    gh(
        &[
            "release",
            "download",
            &format!("ptxp-v{ver}"),
            "-R",
            &repo(),
            "-p",
            &file,
            "-p",
            "SHA256SUMS",
            "-D",
            &d,
            "--clobber",
        ],
        GH_WITHIN,
    )?;
    let tgz = std::fs::read(dir.path().join(&file)).with_context(|| format!("reading {file}"))?;
    let sums =
        std::fs::read_to_string(dir.path().join("SHA256SUMS")).context("reading SHA256SUMS")?;
    let want = sums
        .lines()
        .find_map(|l| {
            let mut w = l.split_whitespace();
            let (sum, name) = (w.next()?, w.next()?);
            (name.trim_start_matches('*') == file).then(|| sum.to_ascii_lowercase())
        })
        .with_context(|| format!("SHA256SUMS of ptxp-v{ver} does not list {file}"))?;
    let got: String = sha2::Sha256::digest(&tgz)
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect();
    anyhow::ensure!(got == want, "{file} from GitHub does not match SHA256SUMS");
    crate::setup::untar_ptxp(&tgz)
}

/// `ver`'s build for `target`: platinum.dev, else GitHub through `gh`.
async fn fetch(
    ver: &str,
    target: &str,
    auth: &ptxp_api::Secret,
    prefer: Source,
) -> anyhow::Result<(Vec<u8>, Source)> {
    if prefer == Source::Platinum {
        match crate::setup::fetch_release(ver, target, Some(auth)).await {
            Ok(b) => return Ok((b, Source::Platinum)),
            Err(e) => {
                let (v, t) = (ver.to_string(), target.to_string());
                return match tokio::task::spawn_blocking(move || fetch_gh(&v, &t)).await? {
                    Ok(b) => Ok((b, Source::Github)),
                    Err(g) => Err(no_release(Some(ver), &e, &g)),
                };
            }
        }
    }
    let (v, t) = (ver.to_string(), target.to_string());
    match tokio::task::spawn_blocking(move || fetch_gh(&v, &t)).await? {
        Ok(b) => Ok((b, Source::Github)),
        Err(e) => Err(no_release(Some(ver), &e, &e)),
    }
}

/// Neither platinum.dev nor `gh` could give the release: one line, and the
/// exact commands that install it by hand.
fn no_release(ver: Option<&str>, why: &anyhow::Error, gh_why: &anyhow::Error) -> anyhow::Error {
    let one = |e: &anyhow::Error| crate::diagnose(e).map(|d| d.0).unwrap_or_else(|| format!("{e:#}").lines().next().unwrap_or("").to_string());
    let gh = if gh_ready() { format!("and GitHub did not either ({})", one(gh_why)) } else { "and gh is not signed in".to_string() };
    CliError::new(format!("cannot download ptxp from platinum.dev ({}), {gh}", one(why))).hint(manual(ver)).into()
}

/// The commands that install release `ver` (or the newest) by hand: gh,
/// the checksum, a check that it runs, then the move into place.
pub fn manual(ver: Option<&str>) -> String {
    let target = build::TARGET;
    let dest = installed_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "~/.local/bin/ptxp".into());
    let tag = match ver {
        Some(v) => format!("ptxp-v{v}"),
        None => format!("$(gh release list -R {} --limit 40 --json tagName -q '[.[].tagName|select(startswith(\"ptxp-v\"))][0]')", repo()),
    };
    let gh_first = if which("gh") {
        "gh auth status >/dev/null || gh auth login; "
    } else {
        "brew install gh && gh auth login; "
    };
    format!(
        "{gh_first}d=$(mktemp -d) && gh release download {tag} -R {repo} -p ptxp-{target}.tar.gz -p SHA256SUMS -D \"$d\" && cd \"$d\" && shasum -a 256 -c --ignore-missing SHA256SUMS && tar xzf ptxp-{target}.tar.gz && ./ptxp --version && mv ptxp {dest}",
        repo = repo()
    )
}

fn which(prog: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(prog).is_file()))
}

/// This binary, when it is an installed one (not a build in a checkout's
/// `target/`, and in a folder this user can write).
fn installed_exe() -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .context("this ptxp's path")?;
    if exe
        .ancestors()
        .any(|a| a.file_name().is_some_and(|n| n == "target"))
    {
        anyhow::bail!(CliError::new(format!("{} is a build in a checkout: update installs over an installed ptxp", exe.display()))
            .hint("curl -fsSL -H \"Authorization: Bearer $PLATINUM_API_KEY\" https://platinum.dev/ptxp/install.sh | sh"));
    }
    Ok(exe)
}

/// A build written beside its destination, not yet in place. Dropped
/// without [`Staged::commit`]: removed (nothing half-installed stays).
struct Staged {
    tmp: PathBuf,
    dest: PathBuf,
    done: bool,
}

impl Drop for Staged {
    fn drop(&mut self) {
        if !self.done {
            let _ = std::fs::remove_file(&self.tmp);
        }
    }
}

/// `bytes` to a temp file beside `dest` (0755, synced to disk).
fn stage(dest: &Path, bytes: &[u8]) -> anyhow::Result<Staged> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let dir = dest.parent().context("no folder")?;
    let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or("ptxp");
    let tmp = dir.join(format!(".{name}.update.{}", ptxp_api::util::rand_hex(4)));
    let s = Staged {
        tmp: tmp.clone(),
        dest: dest.to_path_buf(),
        done: false,
    };
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o755)
        .open(&tmp)
        .with_context(|| format!("writing {}", tmp.display()))?;
    f.write_all(bytes)
        .with_context(|| format!("writing {}", tmp.display()))?;
    f.sync_all()
        .with_context(|| format!("writing {}", tmp.display()))?;
    Ok(s)
}

/// The staged binary runs here and says it is `ver` (a build that cannot
/// start, a wrong arch, a hang: never renamed over the working one).
fn check_runs(path: &Path, ver: &str) -> anyhow::Result<()> {
    let mut c = std::process::Command::new(path);
    c.arg("--version")
        .env("PTXP_NO_UPDATE", "1")
        .stdin(std::process::Stdio::null());
    let o = ptxp_api::util::output_within(&mut c, RUNS_WITHIN, true)
        .with_context(|| format!("the new ptxp {ver} did not run"))?;
    let line = String::from_utf8_lossy(&o.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    anyhow::ensure!(
        o.status.success() && Build::parse_version_line(&line).is_some_and(|b| b.version == ver),
        "the new ptxp {ver} does not run here (it said {line:?})"
    );
    Ok(())
}

impl Staged {
    fn commit(&mut self) -> std::io::Result<()> {
        std::fs::rename(&self.tmp, &self.dest)?;
        self.done = true;
        if let Some(d) = self.dest.parent() {
            if let Ok(f) = std::fs::File::open(d) {
                let _ = f.sync_all();
            }
        }
        Ok(())
    }
}

/// Where the binary an update replaced is kept.
pub fn backup_path() -> PathBuf {
    ptxp_api::paths::state_dir().join("ptxp.prev")
}

/// Keep `exe` as it is now (a hard link to the same file when the folders
/// share a disk, else a copy).
fn keep_backup(exe: &Path) -> anyhow::Result<()> {
    let b = backup_path();
    if let Some(d) = b.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = b.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    if std::fs::hard_link(exe, &tmp).is_err() {
        std::fs::copy(exe, &tmp).with_context(|| format!("keeping a copy of {}", exe.display()))?;
    }
    std::fs::rename(&tmp, &b)?;
    Ok(())
}

/// The outcome, for the line and `-o json`.
#[derive(Debug, serde::Serialize)]
pub struct Outcome {
    pub from: String,
    pub latest: String,
    pub updated: bool,
    pub source: Source,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub box_builds: Vec<String>,
}

/// Install release `ver` over this binary, and over the box builds kept
/// in ~/.local/share/ptxp (those present): all downloaded, checked and
/// staged before any is renamed into place.
pub async fn install(
    ver: &str,
    auth: &ptxp_api::Secret,
    prefer: Source,
) -> anyhow::Result<(Vec<String>, Source)> {
    let exe = installed_exe()?;
    let (bin, source) = fetch(ver, build::TARGET, auth, prefer).await?;
    let got = Build::of_binary(&bin).map(|b| b.version);
    anyhow::ensure!(
        got.as_deref() == Some(ver),
        "the release ptxp-v{ver} for {} says it is {}",
        build::TARGET,
        got.unwrap_or_else(|| "no build".into())
    );
    let mut staged = vec![stage(&exe, &bin)?];
    check_runs(&staged[0].tmp, ver)?;
    let mut boxes = Vec::new();
    let share = ptxp_api::paths::home().join(".local/share/ptxp");
    for t in BOX_TARGETS {
        let p = share.join(format!("ptxp-{t}"));
        if !p.is_file() {
            continue;
        }
        let (b, _) = fetch(ver, t, auth, source).await?;
        anyhow::ensure!(
            Build::of_binary(&b).is_some_and(|x| x.version == ver),
            "the release ptxp-v{ver} for {t} is not {ver}"
        );
        staged.push(stage(&p, &b)?);
        boxes.push(t.to_string());
    }
    // Everything is here and checked: keep the old one, then swap them in.
    let _ = keep_backup(&exe);
    for s in &mut staged {
        s.commit()
            .with_context(|| format!("installing {}", s.dest.display()))?;
    }
    Ok((boxes, source))
}

/// `ptxp update --rollback`: the binary the last update replaced, back.
pub fn rollback(g: &Global) -> anyhow::Result<i32> {
    let exe = installed_exe()?;
    let b = backup_path();
    let bytes = std::fs::read(&b).map_err(|_| {
        CliError::new("no earlier ptxp is kept (an update keeps the one it replaces)")
            .hint(manual(None))
    })?;
    let ver = Build::of_binary(&bytes)
        .map(|x| x.version)
        .unwrap_or_default();
    let mut s = stage(&exe, &bytes)?;
    if !ver.is_empty() {
        check_runs(&s.tmp, &ver)?;
    }
    s.commit()
        .with_context(|| format!("installing {}", exe.display()))?;
    if !crate::commands::silent(g) {
        ptxp_ui::note(&format!(
            "ptxp {} is back (was {})",
            if ver.is_empty() {
                "the earlier build".into()
            } else {
                ver
            },
            Build::this().label()
        ));
    }
    Ok(0)
}

/// One update at a time on this computer (a second one says so, or, in
/// the background, quietly does nothing).
fn lock() -> Option<std::fs::File> {
    use std::os::unix::io::AsRawFd;
    let p = ptxp_api::paths::state_dir().join("update.lock");
    if let Some(d) = p.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&p)
        .ok()?;
    // SAFETY: flock on a descriptor we own; released when it closes.
    (unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0).then_some(f)
}

/// `ptxp update [--check] [--auto] [--rollback]`.
pub async fn run(g: &Global, check: bool, auto: bool) -> anyhow::Result<i32> {
    let me = Build::this();
    if auto {
        if !build::update_due() {
            return Ok(0);
        }
        build::mark_update_checked();
    }
    let Some(_lock) = lock() else {
        if auto {
            return Ok(0);
        }
        return Err(
            CliError::new("another ptxp update is running on this computer")
                .hint("ptxp --version   (in a minute)")
                .into(),
        );
    };
    // Releases go to signed-in users of orgs with PTXP: the user's key asks.
    let c = match crate::commands::ctx(g) {
        Ok(c) => c,
        Err(_) if auto => return Ok(0),
        Err(e) => return Err(e),
    };
    let auth = c.client.token().clone();
    let r = async {
        let (latest, source) = latest_with_source(&auth).await?;
        let newer = Build {
            version: latest.clone(),
            sha: None,
        }
        .newer_than(&me);
        let mut o = Outcome {
            from: me.label(),
            latest: latest.clone(),
            updated: false,
            source,
            box_builds: Vec::new(),
        };
        if newer && !check {
            let (boxes, from) = install(&latest, &auth, source).await?;
            o.box_builds = boxes;
            o.source = from;
            o.updated = true;
            ptxp_metrics::record(
                ptxp_metrics::Event::new("update", 0, true)
                    .attr("from", me.version.clone())
                    .attr("to", latest.clone())
                    .attr("auto", auto),
            );
        }
        anyhow::Ok((o, newer))
    }
    .await;
    let (o, newer) = match r {
        Ok(x) => x,
        Err(_) if auto => return Ok(0),
        Err(e) => return Err(e),
    };
    if g.output == Output::Json {
        json(&o)?;
    } else if !auto && !crate::commands::silent(g) {
        let via = if o.source == Source::Github {
            " (from GitHub: platinum.dev could not serve it)"
        } else {
            ""
        };
        ptxp_ui::note(&match (newer, o.updated) {
            (_, true) => format!(
                "ptxp {} → {}{}{via}",
                me.label(),
                o.latest,
                if o.box_builds.is_empty() {
                    String::new()
                } else {
                    format!(" (and the box builds: {})", o.box_builds.join(", "))
                }
            ),
            (true, false) => format!(
                "ptxp {} is out (this is {}): ptxp update",
                o.latest,
                me.label()
            ),
            (false, _) => format!(
                "ptxp {} is the newest (latest release {})",
                me.label(),
                o.latest
            ),
        });
    }
    Ok(0)
}

/// Once a day, in the background: `ptxp update --auto` as its own process
/// (it outlives this command; nothing waits for it or prints).
pub fn spawn_daily() {
    if !build::update_due() || std::env::var_os("PTXP_NO_UPDATE").is_some() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    if exe
        .ancestors()
        .any(|a| a.file_name().is_some_and(|n| n == "target"))
    {
        return;
    }
    use std::os::unix::process::CommandExt;
    let mut c = std::process::Command::new(exe);
    c.args(["update", "--auto"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // SAFETY: setsid only, between fork and exec.
    unsafe {
        c.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let _ = c.spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_order_by_number() {
        let mut v = vec!["0.2.999", "0.2.4320", "0.2.4310", "0.10.1"];
        v.sort_by_key(|x| version_key(x));
        assert_eq!(v, ["0.2.999", "0.2.4310", "0.2.4320", "0.10.1"]);
    }

    #[test]
    fn a_staged_build_that_is_dropped_leaves_nothing() {
        let d = tempfile::tempdir().unwrap();
        let dest = d.path().join("ptxp");
        std::fs::write(&dest, b"old").unwrap();
        let tmp = {
            let s = stage(&dest, b"new").unwrap();
            assert!(s.tmp.is_file());
            s.tmp.clone()
        };
        assert!(!tmp.exists(), "an uncommitted stage is removed");
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            b"old",
            "the installed binary is untouched"
        );
        let mut s = stage(&dest, b"new").unwrap();
        s.commit().unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new");
        assert_eq!(
            std::fs::read_dir(d.path()).unwrap().count(),
            1,
            "no temp file left"
        );
    }

    #[test]
    fn a_build_that_does_not_run_is_never_installed() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("ptxp");
        std::fs::write(&p, "#!/bin/sh\nexit 1\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(check_runs(&p, "9.9.9").is_err());
        std::fs::write(&p, "#!/bin/sh\necho 'ptxp 9.9.9 (abc)'\n").unwrap();
        check_runs(&p, "9.9.9").unwrap();
        std::fs::write(&p, "#!/bin/sh\necho 'ptxp 9.9.8 (abc)'\n").unwrap();
        assert!(check_runs(&p, "9.9.9").is_err(), "the wrong version");
    }

    #[test]
    fn the_manual_fix_checks_the_sum_and_runs_the_build_before_moving_it() {
        let m = manual(Some("0.2.1"));
        assert!(
            m.contains("gh release download ptxp-v0.2.1 -R kortix-ai/platinum"),
            "{m}"
        );
        let (sum, runs, mv) = (
            m.find("shasum -a 256 -c").unwrap(),
            m.find("./ptxp --version").unwrap(),
            m.find("&& mv ptxp").unwrap(),
        );
        assert!(sum < runs && runs < mv, "{m}");
        assert!(
            manual(None).contains("startswith(\"ptxp-v\")"),
            "{}",
            manual(None)
        );
    }
}
