//! Box setup: the box's name, this binary at /usr/local/bin/ptxp, the
//! bootstrap (DESIGN.md "How the box gets the binary").
//!
//! One round trip when the box already has this build: the exec that reads
//! the arch and the binary's sha256 also runs the bootstrap when the sha
//! matches the build we would send. Otherwise the static binary goes up
//! through the sandbox files API, gzipped (7.2 MB → ~2.6 MB: on a home
//! uplink of ~5 MB/s that is a second of every new box), and a second exec
//! unpacks it beside the old one, checks its sha256, renames it into place
//! (a running `ptxp agent` makes an in-place write fail with ETXTBSY) and
//! runs the bootstrap.
//! A box just made ([`setup_new_box`]) gets the binary while the probe runs.
//! The upload does not depend on the files API alone
//! ([`sandbox::put_file_robust`]: when its upload spool refuses, the build
//! goes as parts through `exec`), and a box made for this terminal whose
//! setup fails anyway is removed, never left running ([`setup_or_remove`]).
//! What keeps running (dockerd, the link agent) starts last as a managed
//! process: the box reaps an exec's children when it answers.

use crate::image;
use anyhow::Context as _;
use ptxp_api::boxes::DevBox;
use ptxp_api::{exec, sandbox, spec, Bytes, CliError, Ctx};
use ptxp_ui::Sink;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Release archives: `<base>/ptxp-v<version>/ptxp-<target>.tar.gz` and
/// `.sha256` (DESIGN.md "Releases"). `PTXP_RELEASE_BASE` or
/// `PTXP_DOWNLOAD_BASE` (the installer's) point at a mirror.
pub const RELEASE_BASE: &str = "https://platinum.dev/ptxp/releases";
/// The files API takes a single PUT below this.
pub const MAX_BINARY: usize = 16 << 20;
/// Hosts are amd64 (docs "The box image"): the first guess, so a current
/// box needs one exec.
const LIKELY_TARGET: &str = "x86_64-unknown-linux-musl";

#[derive(Clone, Debug, serde::Serialize)]
pub struct SetupReport {
    /// The box already had this build: nothing uploaded.
    pub binary_current: bool,
    pub arch: String,
    pub ms: u64,
}

/// `x86_64` → `x86_64-unknown-linux-musl`, `aarch64` → `aarch64-unknown-linux-musl`.
pub fn target_for(uname_m: &str) -> Option<&'static str> {
    match uname_m.trim() {
        "x86_64" | "amd64" => Some("x86_64-unknown-linux-musl"),
        "aarch64" | "arm64" => Some("aarch64-unknown-linux-musl"),
        _ => None,
    }
}

fn sha_hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

/// The first exec: name, arch and the installed binary's sha256; the
/// bootstrap too when that sha is `expected`. `hold_home`: onboarding's home
/// upload is under way, so the agent this setup starts leaves the pointer
/// blocks for later ([`crate::skill_box::HOME_PENDING`]).
pub fn probe_script(box_name: &str, expected: Option<&str>, hold_home: bool) -> String {
    let mut s = crate::skill_box::hold_script(hold_home);
    s += &format!(
        "install -d -m 755 /etc/pt-experience && printf %s {name} > {file} && chmod 644 {file}\n\
         echo \"arch=$(uname -m)\"\n\
         s=$(sha256sum {bin} 2>/dev/null | cut -d' ' -f1)\n\
         echo \"sha=$s\"\n\
         command -v gzip >/dev/null 2>&1 && echo gz=yes\n",
        name = exec::sh_quote(box_name),
        file = spec::BOX_NAME_FILE,
        bin = spec::BOX_BIN,
    );
    if let Some(e) = expected {
        s.push_str(&format!("if [ \"$s\" = {} ]; then\n(\n{}\n)\nfi\n", exec::sh_quote(e), image::bootstrap_script()));
    }
    s
}

/// The home volume this box mounts, for `spec::home_volume()` on the box.
pub fn home_file_script(home: &str) -> String {
    format!("printf %s {h} > {f} && chmod 644 {f}\n", h = exec::sh_quote(home), f = spec::HOME_FILE)
}

fn field<'a>(out: &'a str, k: &str) -> &'a str {
    out.lines().find_map(|l| l.strip_prefix(k).and_then(|r| r.strip_prefix('='))).unwrap_or("").trim()
}

/// [`setup_box`] for a box just created or forked from the image, which is
/// known not to have this build: the binary goes up while the probe runs
/// (one round trip less on every spawn, fork and scale member).
pub async fn setup_new_box(ctx: &Ctx, b: &DevBox, sink: &dyn Sink, hold_home: bool) -> anyhow::Result<SetupReport> {
    let t0 = Instant::now();
    let Some((bytes, sha)) = tokio::task::spawn_blocking(|| local_binary(LIKELY_TARGET).ok().flatten().map(|(b, _)| { let s = sha_hex(&b); (b, s) })).await.ok().flatten() else {
        return setup_box_with(ctx, b, sink, hold_home).await;
    };
    sink.status(&format!("installing ptxp on {}", b.name));
    let up = async {
        let sum = sha.clone();
        let packed = tokio::task::spawn_blocking(move || gzipped(&bytes, &sum)).await?;
        sandbox::put_file_robust(ctx, b, BOX_BIN_GZ, Bytes::from(packed), 0o600).await?;
        anyhow::Ok(())
    };
    let script = format!("{}{}", probe_script(&b.name, Some(&sha), hold_home), home_file_script(&b.home_volume()));
    let probe = exec::exec(ctx, b, &script, Duration::from_secs(80));
    let (up, probe) = tokio::join!(up, probe);
    let probe = probe?;
    let arch = field(&probe.stdout, "arch").to_string();
    if probe.ok() && probe.stdout.lines().last().map(str::trim) == Some("ok") {
        // It had this build after all (an image that carries it): set up already.
        exec::spawn(ctx, b, &image::daemons_script(), Duration::from_secs(60)).await?;
        return Ok(SetupReport { binary_current: true, arch, ms: t0.elapsed().as_millis() as u64 });
    }
    // Another arch, no gzip or a failed upload: the general path.
    if up.is_err() || !probe.ok() || target_for(&arch) != Some(LIKELY_TARGET) || field(&probe.stdout, "gz") != "yes" {
        return setup_box_with(ctx, b, sink, hold_home).await;
    }
    sink.status("setting up the box");
    let r = exec::exec(ctx, b, &format!("{}\n{}", unpack_script(&sha), image::bootstrap_script()), Duration::from_secs(80)).await?;
    if !r.ok() || r.stdout.lines().last().map(str::trim) != Some("ok") {
        anyhow::bail!(CliError::new(format!("box setup failed on {}: {}", b.name, r.tail(400))).hint(format!("ptxp doctor {}", b.name)));
    }
    exec::spawn(ctx, b, &image::daemons_script(), Duration::from_secs(60)).await?;
    Ok(SetupReport { binary_current: false, arch, ms: t0.elapsed().as_millis() as u64 })
}

/// Name, binary, bootstrap. Idempotent; runs on create, fork, resize and up.
pub async fn setup_box(ctx: &Ctx, b: &DevBox, sink: &dyn Sink) -> anyhow::Result<SetupReport> {
    setup_box_with(ctx, b, sink, false).await
}

/// [`setup_box`]; `hold_home` as in [`probe_script`].
pub async fn setup_box_with(ctx: &Ctx, b: &DevBox, sink: &dyn Sink, hold_home: bool) -> anyhow::Result<SetupReport> {
    let t0 = Instant::now();
    let mut span = ptxp_metrics::span("box.setup");
    span.event().box_name = Some(b.name.clone());
    span.event().sandbox_id = Some(b.id.clone());
    let r = async {
        let span = &mut span;
        sink.status("setting up the box");
        // The build we would send, hashed first (~15 ms) so the probe can
        // bootstrap a box that already has it in the same round trip.
        let likely = tokio::task::spawn_blocking(|| local_binary(LIKELY_TARGET).ok().flatten().map(|(bytes, _)| (sha_hex(&bytes), bytes)));
        let likely = likely.await.ok().flatten();
        let probe = exec::exec(ctx, b, &format!("{}{}", probe_script(&b.name, likely.as_ref().map(|(s, _)| s.as_str()), hold_home), home_file_script(&b.home_volume())), Duration::from_secs(80)).await?;
        span.phase("probe");
        let arch = field(&probe.stdout, "arch").to_string();
        let have = field(&probe.stdout, "sha").to_string();
        let target = target_for(&arch).ok_or_else(|| CliError::new(format!("box {} runs on {arch:?}: no ptxp build for it", b.name)))?;
        let ran = probe.stdout.lines().last().map(str::trim) == Some("ok");
        if !probe.ok() {
            anyhow::bail!(CliError::new(format!("box setup failed on {}: {}", b.name, probe.tail(400))).hint(format!("ptxp doctor {}", b.name)));
        }
        if ran && target == LIKELY_TARGET {
            exec::spawn(ctx, b, &image::daemons_script(), Duration::from_secs(60)).await?;
            span.phase("daemons");
            return Ok(SetupReport { binary_current: true, arch, ms: t0.elapsed().as_millis() as u64 });
        }
        let (bytes, sha) = match likely.filter(|_| target == LIKELY_TARGET) {
            Some((sha, bytes)) => (bytes, sha),
            None => {
                sink.status(&format!("fetching ptxp for {arch}"));
                let bytes = linux_binary(target).await?;
                let sha = sha_hex(&bytes);
                (bytes, sha)
            }
        };
        let current = have == sha;
        let mut script = image::bootstrap_script();
        if !current {
            let gz = field(&probe.stdout, "gz") == "yes";
            span.event().attrs.insert("binary_bytes".into(), (bytes.len() as u64).into());
            if gz {
                let (packed, sum) = (bytes, sha.clone());
                let packed = tokio::task::spawn_blocking(move || gzipped(&packed, &sum)).await?;
                span.phase("gzip");
                span.event().attrs.insert("sent_bytes".into(), (packed.len() as u64).into());
                sink.status(&format!("installing ptxp on {} ({})", b.name, ptxp_ui::fmt_bytes(packed.len() as u64)));
                let via = sandbox::put_file_robust(ctx, b, BOX_BIN_GZ, Bytes::from(packed), 0o600).await?;
                span.event().attrs.insert("via".into(), serde_json::to_value(via).unwrap_or_default());
                script = format!("{}\n{script}", unpack_script(&sha));
            } else {
                sink.status(&format!("installing ptxp on {} ({})", b.name, ptxp_ui::fmt_bytes(bytes.len() as u64)));
                let via = sandbox::put_file_robust(ctx, b, spec::BOX_BIN, Bytes::from(bytes), 0o755).await?;
                span.event().attrs.insert("via".into(), serde_json::to_value(via).unwrap_or_default());
            }
            span.phase("upload");
        }
        sink.status("setting up the box");
        let r = exec::exec(ctx, b, &script, Duration::from_secs(80)).await?;
        if !r.ok() || r.stdout.lines().last().map(str::trim) != Some("ok") {
            anyhow::bail!(CliError::new(format!("box setup failed on {}: {}", b.name, r.tail(400))).hint(format!("ptxp doctor {}", b.name)));
        }
        span.phase("bootstrap");
        exec::spawn(ctx, b, &image::daemons_script(), Duration::from_secs(60)).await?;
        span.phase("daemons");
        Ok(SetupReport { binary_current: current, arch, ms: t0.elapsed().as_millis() as u64 })
    }
    .await;
    if let Ok(rep) = &r {
        span.event().attrs.insert("binary_current".into(), rep.binary_current.into());
    }
    span.result(r)
}

/// What became of a box made for this command whose setup failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Cleanup {
    /// Deleted, with its own disk.
    Removed,
    /// Could not be deleted: stopped, so no CPU or RAM is billed.
    Stopped,
    /// Neither worked: still there.
    Left,
}

/// The clause a failed setup's error ends with: what became of the box.
pub fn cleanup_note(name: &str, c: Cleanup) -> String {
    match c {
        Cleanup::Removed => format!("{name} was removed (a box that is not set up is never left running)"),
        Cleanup::Stopped => format!("{name} could not be removed, so it was stopped: `ptxp rm {name}` deletes it"),
        Cleanup::Left => format!("{name} could not be removed or stopped and may still be running: `ptxp rm {name}`"),
    }
}

/// `box setup failed on <box>: <why>; <what became of it>` (the cause may
/// already name the box and say setup failed: said once).
pub fn failed_line(name: &str, cause: &str, fate: Cleanup) -> String {
    let lead = format!("box setup failed on {name}: ");
    let why = cause.strip_prefix(&lead).unwrap_or(cause);
    format!("{lead}{why}; {}", cleanup_note(name, fate))
}

/// [`setup_box`] for a box this command has just made (a fork or the saved
/// machine: nothing on it but copies). When setup fails the box is removed
/// (else stopped) and the error says so: prod 2026-10-27, a new window's
/// box whose upload failed was left running, un-set-up and billing.
pub async fn setup_or_remove(ctx: &Ctx, b: &DevBox, sink: &dyn Sink) -> anyhow::Result<SetupReport> {
    let e = match setup_box(ctx, b, sink).await {
        Ok(r) => return Ok(r),
        Err(e) => e,
    };
    sink.status(&format!("setup failed: removing {}", b.name));
    let fate = match tokio::time::timeout(Duration::from_secs(90), crate::machine::remove_box(ctx, b)).await {
        Ok(Ok(_)) => Cleanup::Removed,
        _ => match tokio::time::timeout(Duration::from_secs(60), ptxp_api::boxes::stop(ctx, b)).await {
            Ok(Ok(())) => Cleanup::Stopped,
            _ => Cleanup::Left,
        },
    };
    ptxp_metrics::record(
        ptxp_metrics::Event::new("box.setup_cleanup", 0, fate != Cleanup::Left)
            .on_box(&b.name, &b.id, b.region.as_deref())
            .attr("fate", serde_json::to_value(fate).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default())
            .attr("cause", crate::ui::short(&e)),
    );
    Err(CliError::new(failed_line(&b.name, &crate::ui::short(&e), fate)).hint(match fate {
        Cleanup::Removed => "try again in a moment (ptxp new)".to_string(),
        _ => format!("ptxp rm {}", b.name),
    })
    .into())
}

/// Where the gzipped build lands before it is unpacked.
const BOX_BIN_GZ: &str = "/usr/local/bin/.ptxp.gz";

/// Unpacks [`BOX_BIN_GZ`] beside the binary, checks it is the build that was
/// sent, and renames it into place (never a write into a running binary).
pub fn unpack_script(sha: &str) -> String {
    format!(
        "z={gz}; n={bin}.new; gzip -dc $z > $n && [ \"$(sha256sum $n | cut -d' ' -f1)\" = {sha} ] && chmod 755 $n && mv -f $n {bin}; rc=$?; rm -f $z $n; \
         [ $rc = 0 ] || {{ echo 'the ptxp upload did not unpack' >&2; exit 1; }}",
        gz = BOX_BIN_GZ,
        bin = spec::BOX_BIN,
        sha = exec::sh_quote(sha),
    )
}

/// The build gzipped, kept in the cache by its sha (the box checks the
/// unpacked sha, so a cache file that is not what it says only fails setup).
fn gzipped(bytes: &[u8], sha: &str) -> Vec<u8> {
    let path = ptxp_api::paths::hash_cache().with_file_name(format!("ptxp-{sha}.gz"));
    if let Ok(b) = std::fs::read(&path) {
        if b.len() > 18 && b.starts_with(&[0x1f, 0x8b]) {
            return b;
        }
    }
    let gz = ptxp_api::util::gzip(bytes, 6);
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
        let _ = ptxp_api::config::write_atomic(&path, &gz, 0o644);
    }
    gz
}

/// Bring every box's home mount to the head after a write through the files
/// API (a private mount does not see new commits by itself, and a stale
/// one's commit once lost files: [`crate::fresh`]). Was a bare pull, which
/// the host refuses while a file is open under the home, silently.
/// The report says what it found; every repair is a `mount.fresh` event.
pub async fn pull_home(c: &Ctx, b: &DevBox) -> Option<crate::fresh::Report> {
    if !b.is_running() {
        return None;
    }
    crate::fresh::ensure_fresh(c, &b.home_volume(), std::slice::from_ref(b), &Default::default()).await.ok()
}

/// [`pull_home`] until the box's home mount is provably at the head, at most
/// `tries` rounds a moment apart: other API writes to the home (the box key,
/// the manifest, a repo's files) can land between a pull and its re-read,
/// which leaves the mount `still_stale` (live, e2e 2026-10-26: unseen 3).
/// True when it is current. Anything the box then writes into a file it has
/// not seen yet would win the merge over the uploaded one, so callers write
/// nothing into the home on false.
pub async fn pull_home_until_current(c: &Ctx, b: &DevBox, tries: u32) -> bool {
    for i in 0..tries.max(1) {
        if pull_home(c, b).await.is_some_and(|r| r.ok()) {
            return true;
        }
        if i + 1 < tries {
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
    }
    false
}

/// The linux binary for `target`: `PTXP_LINUX_BIN` (one file), else
/// `PTXP_LINUX_BIN_DIR/ptxp-<target>`, else a build beside this one (this
/// binary itself on a box of that arch; `ptxp/dist` in a checkout), else
/// this version's release archive (SHA256 checked). Must stay < 16 MiB.
pub async fn linux_binary(target: &str) -> anyhow::Result<Vec<u8>> {
    let t = target.to_string();
    if let Some((bytes, _)) = tokio::task::spawn_blocking(move || local_binary(&t)).await?? {
        return Ok(bytes);
    }
    let bytes = download(target).await?;
    check_size(&bytes, target)?;
    Ok(bytes)
}

fn check_size(b: &[u8], what: &str) -> anyhow::Result<()> {
    anyhow::ensure!(b.len() < MAX_BINARY, "the ptxp build for {what} is {} (box setup sends < 16 MiB)", ptxp_ui::fmt_bytes(b.len() as u64));
    anyhow::ensure!(b.starts_with(b"\x7fELF"), "the ptxp build for {what} is not a linux binary");
    Ok(())
}

/// A linux build on this computer, and where it came from.
pub fn local_binary(target: &str) -> anyhow::Result<Option<(Vec<u8>, PathBuf)>> {
    let read = |p: PathBuf| -> anyhow::Result<Option<(Vec<u8>, PathBuf)>> {
        let b = std::fs::read(&p).with_context(|| format!("reading {}", p.display()))?;
        check_size(&b, target)?;
        Ok(Some((b, p)))
    };
    if let Some(p) = std::env::var_os("PTXP_LINUX_BIN").filter(|v| !v.is_empty()) {
        return read(PathBuf::from(p));
    }
    let file = format!("ptxp-{target}");
    if let Some(d) = std::env::var_os("PTXP_LINUX_BIN_DIR").filter(|v| !v.is_empty()) {
        return read(Path::new(&d).join(&file));
    }
    let exe = std::env::current_exe().ok().and_then(|p| p.canonicalize().ok());
    if cfg!(target_os = "linux") && target.starts_with(std::env::consts::ARCH) {
        if let Some(e) = &exe {
            return read(e.clone());
        }
    }
    if let Some(dir) = exe.as_deref().and_then(Path::parent) {
        // dist/ptxp-<target> beside an installed build, or ptxp/dist in a
        // checkout (…/ptxp/target/{release,debug}/ptxp).
        let mut cands = vec![dir.join(&file)];
        // Where install.sh puts the box builds of a local or offline install.
        if let Some(h) = std::env::var_os("HOME") {
            cands.push(Path::new(&h).join(".local/share/ptxp").join(&file));
        }
        if let Some(root) = dir.ancestors().find(|a| a.file_name().is_some_and(|n| n == "target")).and_then(Path::parent) {
            cands.push(root.join("dist").join(&file));
        }
        if let Some(p) = cands.into_iter().find(|p| p.is_file()) {
            return read(p);
        }
    }
    Ok(None)
}

fn release_base() -> String {
    ["PTXP_RELEASE_BASE", "PTXP_DOWNLOAD_BASE"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
        .unwrap_or_else(|| RELEASE_BASE.to_string())
        .trim_end_matches('/')
        .to_string()
}

/// This version's archive for `target` (cached in ~/.cache/ptxp), its
/// `.sha256` checked, `ptxp` taken out with tar.
async fn download(target: &str) -> anyhow::Result<Vec<u8>> {
    let ver = env!("CARGO_PKG_VERSION");
    let cache = ptxp_api::paths::hash_cache().with_file_name(format!("ptxp-{ver}-{target}"));
    if let Ok(b) = std::fs::read(&cache) {
        if check_size(&b, target).is_ok() {
            return Ok(b);
        }
    }
    let base = release_base();
    let url = format!("{base}/ptxp-v{ver}/ptxp-{target}.tar.gz");
    let http = reqwest::Client::builder().timeout(Duration::from_secs(300)).build()?;
    let get = |u: String| {
        let http = http.clone();
        async move {
            let r = http.get(&u).send().await?.error_for_status()?;
            anyhow::Ok(r.bytes().await?)
        }
    };
    let (tgz, sum) = tokio::try_join!(get(url.clone()), get(format!("{url}.sha256"))).map_err(|e| {
        CliError::new(format!("no ptxp {ver} build for {target} at {base}: {e}"))
            .hint("set PTXP_LINUX_BIN_DIR to a folder with ptxp-<target> (ptxp/build.sh linux makes them)")
    })?;
    let want = String::from_utf8_lossy(&sum).split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    anyhow::ensure!(sha_hex(&tgz) == want, "the ptxp archive for {target} does not match its sha256");
    let bin = tokio::task::spawn_blocking(move || untar_ptxp(&tgz)).await??;
    if let Some(d) = cache.parent() {
        let _ = std::fs::create_dir_all(d);
        let _ = ptxp_api::config::write_atomic(&cache, &bin, 0o644);
    }
    Ok(bin)
}

fn untar_ptxp(tgz: &[u8]) -> anyhow::Result<Vec<u8>> {
    use std::io::Write;
    let mut child = std::process::Command::new("tar")
        .args(["-xzOf", "-", "ptxp"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .context("running tar")?;
    let mut stdin = child.stdin.take().context("tar stdin")?;
    let data = tgz.to_vec();
    let w = std::thread::spawn(move || stdin.write_all(&data));
    let out = child.wait_with_output()?;
    let _ = w.join();
    anyhow::ensure!(out.status.success() && !out.stdout.is_empty(), "the ptxp archive has no ptxp in it");
    Ok(out.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_setup_says_what_became_of_the_box() {
        assert!(cleanup_note("main2-1", Cleanup::Removed).starts_with("main2-1 was removed"));
        assert!(cleanup_note("main2-1", Cleanup::Stopped).contains("stopped: `ptxp rm main2-1`"));
        assert!(cleanup_note("main2-1", Cleanup::Left).contains("may still be running: `ptxp rm main2-1`"));
        assert_eq!(
            failed_line("x", "box setup failed on x: the ptxp upload did not unpack", Cleanup::Removed),
            "box setup failed on x: the ptxp upload did not unpack; x was removed (a box that is not set up is never left running)"
        );
        assert!(failed_line("x", "overloaded", Cleanup::Stopped).starts_with("box setup failed on x: overloaded; x could not be removed"));
    }

    #[test]
    fn targets() {
        assert_eq!(target_for("x86_64\n"), Some("x86_64-unknown-linux-musl"));
        assert_eq!(target_for("aarch64"), Some("aarch64-unknown-linux-musl"));
        assert_eq!(target_for("riscv64"), None);
    }

    #[test]
    fn the_probe_is_shell_and_quotes_the_name() {
        assert_eq!(home_file_script("home-e2e-x"), "printf %s 'home-e2e-x' > /etc/pt-experience/home && chmod 644 /etc/pt-experience/home\n");
        let s = probe_script("it's", Some("abc"), true);
        assert!(s.starts_with(&crate::skill_box::hold_script(true)), "the hold is set before anything starts the agent");
        assert!(probe_script("m", None, false).starts_with(&crate::skill_box::hold_script(false)));
        assert!(s.contains(r"printf %s 'it'\''s'"));
        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), &s).unwrap();
        for sh in ["bash", "sh"] {
            let o = std::process::Command::new(sh).arg("-n").arg(tmp.path()).output().unwrap();
            assert!(o.status.success(), "{sh} -n: {}", String::from_utf8_lossy(&o.stderr));
        }
        assert_eq!(field("arch=x86_64\nsha=\n", "arch"), "x86_64");
        assert_eq!(field("arch=x86_64\nsha=\n", "sha"), "");
        assert!(!probe_script("m", None, false).contains("echo ok"));
    }

    /// The gzipped build unpacks into place only with the sha it was sent as.
    #[test]
    fn the_unpack_renames_a_checked_build() {
        let have = |c: &str| std::process::Command::new("sh").arg("-c").arg(format!("command -v {c}")).output().is_ok_and(|o| o.status.success());
        if !have("sha256sum") || !have("gzip") {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("ptxp");
        let gz = d.path().join(".ptxp.gz");
        let data = b"\x7fELF a build".repeat(1000);
        let run = |sha: &str| {
            std::fs::write(&bin, b"old").unwrap();
            std::fs::write(&gz, ptxp_api::util::gzip(&data, 6)).unwrap();
            let sc = unpack_script(sha).replace(BOX_BIN_GZ, gz.to_str().unwrap()).replace(spec::BOX_BIN, bin.to_str().unwrap());
            std::process::Command::new("sh").arg("-c").arg(format!("{sc}\necho ok")).output().unwrap()
        };
        let o = run(&sha_hex(&data));
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read(&bin).unwrap(), data);
        assert!(!gz.exists());
        let o = run(&"0".repeat(64));
        assert!(!o.status.success());
        assert_eq!(std::fs::read(&bin).unwrap(), b"old");
        assert!(String::from_utf8_lossy(&o.stderr).contains("did not unpack"));
    }

    #[test]
    fn a_local_build_is_found_and_checked() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("ptxp-x86_64-unknown-linux-musl");
        std::fs::write(&p, b"\x7fELF....").unwrap();
        assert!(check_size(&std::fs::read(&p).unwrap(), "x").is_ok());
        assert!(check_size(b"#!/bin/sh", "x").is_err());
        let tar = std::process::Command::new("sh")
            .arg("-c")
            .arg("cd \"$0\" && cp ptxp-x86_64-unknown-linux-musl ptxp && tar -czf a.tgz ptxp && cat a.tgz")
            .arg(tmp.path())
            .output()
            .unwrap();
        assert_eq!(untar_ptxp(&tar.stdout).unwrap(), b"\x7fELF....");
    }
}
