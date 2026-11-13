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
//!
//! Never a downgrade (DESIGN.md "Releases"): the probe reads the box's
//! `ptxp --version` too, and a box that runs a newer build than this one
//! keeps it ([`decide`]). Each build lands in its own folder,
//! `/usr/local/lib/ptxp/<sha256>/ptxp`, and /usr/local/bin/ptxp links to it:
//! the link agent runs from that folder, so an older computer's setup
//! (which renames its build over /usr/local/bin/ptxp) never pulls the
//! running agent's file away, and the agent puts its own build back
//! (ptxp-link agent.rs, the binary guard). The build sent is this one, by
//! commit: a Linux build found on this computer must carry this build's
//! stamp, else this version's release archive is fetched and checked.

use crate::image;
use anyhow::Context as _;
use ptxp_api::boxes::DevBox;
use ptxp_api::build::Build;
use ptxp_api::{exec, sandbox, spec, Bytes, CliError, Ctx};
use ptxp_ui::Sink;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Release archives: `<base>/ptxp-v<version>/ptxp-<target>.tar.gz` and
/// `.sha256` (DESIGN.md "Releases"). `PTXP_RELEASE_BASE` or
/// `PTXP_DOWNLOAD_BASE` (the installer's) point at a mirror. The www host:
/// the apex redirects there, and a redirect to another host drops the key
/// ([`get_keyed`] keeps it between platinum.dev hosts either way).
pub const RELEASE_BASE: &str = "https://www.platinum.dev/ptxp/releases";
/// The files API takes a single PUT below this.
pub const MAX_BINARY: usize = 16 << 20;
/// Hosts are amd64 (docs "The box image"): the first guess, so a current
/// box needs one exec.
const LIKELY_TARGET: &str = "x86_64-unknown-linux-musl";

#[derive(Clone, Debug, serde::Serialize)]
pub struct SetupReport {
    /// The box already had this build (or a newer one): nothing uploaded.
    pub binary_current: bool,
    /// The box runs a newer build than this computer's, which it kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newer_on_box: Option<String>,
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

/// What box setup does about the ptxp on a box.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BoxBinary {
    /// It is this build, byte for byte.
    Current,
    /// None, an older build, or another build of this version: this one goes up.
    Install,
    /// A newer build than this one: kept. Box setup never replaces a newer
    /// build with an older one (two computers, or an old and a new ptxp,
    /// set up one box: the newest stays).
    Newer(Build),
}

/// `PTXP_BOX_DOWNGRADE=1`: send this build even over a newer one.
fn downgrade_allowed() -> bool {
    std::env::var("PTXP_BOX_DOWNGRADE").is_ok_and(|v| v == "1")
}

/// [`BoxBinary`] for a box whose binary hashes to `have_sha256` and says
/// `have_version` (`ptxp --version`, "" when it has none); `ours` is this
/// build, `our_sha256` the Linux build that would go up (None: not fetched yet).
pub fn decide(ours: &Build, our_sha256: Option<&str>, have_sha256: &str, have_version: &str) -> BoxBinary {
    if our_sha256.is_some_and(|s| !have_sha256.is_empty() && s == have_sha256) {
        return BoxBinary::Current;
    }
    match Build::parse_version_line(have_version) {
        Some(b) if b.newer_than(ours) && !downgrade_allowed() => BoxBinary::Newer(b),
        _ => BoxBinary::Install,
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
         echo \"ver=$({bin} --version 2>/dev/null </dev/null | head -n1)\"\n\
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
        return Ok(SetupReport { binary_current: true, newer_on_box: None, arch, ms: t0.elapsed().as_millis() as u64 });
    }
    // Another arch, no gzip, a failed upload or a newer build there: the general path.
    let newer = matches!(decide(&Build::this(), Some(&sha), field(&probe.stdout, "sha"), field(&probe.stdout, "ver")), BoxBinary::Newer(_));
    if newer || up.is_err() || !probe.ok() || target_for(&arch) != Some(LIKELY_TARGET) || field(&probe.stdout, "gz") != "yes" {
        return setup_box_with(ctx, b, sink, hold_home).await;
    }
    sink.status("setting up the box");
    let r = exec::exec(ctx, b, &format!("{}\n{}", install_script(&sha, true), image::bootstrap_script()), Duration::from_secs(80)).await?;
    if !r.ok() || r.stdout.lines().last().map(str::trim) != Some("ok") {
        anyhow::bail!(CliError::new(format!("box setup failed on {}: {}", b.name, r.tail(400))).hint(format!("ptxp doctor {}", b.name)));
    }
    exec::spawn(ctx, b, &image::daemons_script(), Duration::from_secs(60)).await?;
    Ok(SetupReport { binary_current: false, newer_on_box: None, arch, ms: t0.elapsed().as_millis() as u64 })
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
        let have_ver = field(&probe.stdout, "ver").to_string();
        let target = target_for(&arch).ok_or_else(|| CliError::new(format!("box {} runs on {arch:?}: no ptxp build for it", b.name)))?;
        let ran = probe.stdout.lines().last().map(str::trim) == Some("ok");
        if !probe.ok() {
            anyhow::bail!(CliError::new(format!("box setup failed on {}: {}", b.name, probe.tail(400))).hint(format!("ptxp doctor {}", b.name)));
        }
        if ran && target == LIKELY_TARGET {
            exec::spawn(ctx, b, &image::daemons_script(), Duration::from_secs(60)).await?;
            span.phase("daemons");
            return Ok(SetupReport { binary_current: true, newer_on_box: None, arch, ms: t0.elapsed().as_millis() as u64 });
        }
        let ours = Build::this();
        // A newer build on the box is kept: nothing is fetched or sent.
        if let BoxBinary::Newer(theirs) = decide(&ours, None, &have, &have_ver) {
            sink.status(&format!("{} runs ptxp {}, newer than this computer's {}: kept", b.name, theirs.label(), ours.label()));
            span.event().attrs.insert("kept_newer".into(), theirs.label().into());
            let r = exec::exec(ctx, b, &image::bootstrap_script(), Duration::from_secs(80)).await?;
            if !r.ok() || r.stdout.lines().last().map(str::trim) != Some("ok") {
                anyhow::bail!(CliError::new(format!("box setup failed on {}: {}", b.name, r.tail(400))).hint(format!("ptxp doctor {}", b.name)));
            }
            span.phase("bootstrap");
            exec::spawn(ctx, b, &image::daemons_script(), Duration::from_secs(60)).await?;
            span.phase("daemons");
            return Ok(SetupReport { binary_current: true, newer_on_box: Some(theirs.label()), arch, ms: t0.elapsed().as_millis() as u64 });
        }
        let (bytes, sha) = match likely.filter(|_| target == LIKELY_TARGET) {
            Some((sha, bytes)) => (bytes, sha),
            None => {
                sink.status(&format!("fetching ptxp {} for {arch}", ours.label()));
                let bytes = linux_binary(target, Some(ctx.client.token())).await?;
                let sha = sha_hex(&bytes);
                (bytes, sha)
            }
        };
        let current = decide(&ours, Some(&sha), &have, &have_ver) == BoxBinary::Current;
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
            } else {
                sink.status(&format!("installing ptxp on {} ({})", b.name, ptxp_ui::fmt_bytes(bytes.len() as u64)));
                let via = sandbox::put_file_robust(ctx, b, BOX_BIN_UP, Bytes::from(bytes), 0o600).await?;
                span.event().attrs.insert("via".into(), serde_json::to_value(via).unwrap_or_default());
            }
            script = format!("{}\n{script}", install_script(&sha, gz));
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
        Ok(SetupReport { binary_current: current, newer_on_box: None, arch, ms: t0.elapsed().as_millis() as u64 })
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
/// Where the build lands on a box without gzip.
const BOX_BIN_UP: &str = "/usr/local/bin/.ptxp.up";
/// Each build in its own folder (`<sha256 prefix>/ptxp`); /usr/local/bin/ptxp links to one.
pub const BOX_BUILDS: &str = "/usr/local/lib/ptxp";

/// Puts the uploaded build in its own folder under [`BOX_BUILDS`], checks
/// it is the build that was sent, and points /usr/local/bin/ptxp at it
/// (a rename: never a write into a running binary). The three newest
/// builds stay, and always the one linked and the one the agent runs.
pub fn install_script(sha: &str, gz: bool) -> String {
    install_script_at(sha, gz, spec::BOX_BIN, BOX_BUILDS, if gz { BOX_BIN_GZ } else { BOX_BIN_UP })
}

fn install_script_at(sha: &str, gz: bool, bin: &str, lib: &str, src: &str) -> String {
    let d = format!("{lib}/{}", &sha[..sha.len().min(16)]);
    let unpack = if gz { "gzip -dc \"$z\" > \"$n\"" } else { "cp \"$z\" \"$n\"" };
    format!(
        r#"z={src}; d={d}; n="$d/.ptxp.new"; l={bin}.lnk
install -d -m 755 "$d" && {unpack} && [ "$(sha256sum "$n" | cut -d' ' -f1)" = {sha} ] && chmod 755 "$n" && mv -f "$n" "$d/ptxp" && ln -sfn "$d/ptxp" "$l" && mv -f "$l" {bin}; rc=$?; rm -f "$z" "$n" "$l"
[ $rc = 0 ] || {{ echo 'the ptxp upload did not unpack' >&2; exit 1; }}
cur=$(readlink -f {bin} 2>/dev/null || true); p=$(cat {pidf} 2>/dev/null || true); ag=$( [ -n "$p" ] && readlink /proc/$p/exe 2>/dev/null || true)
ls -1t {lib} 2>/dev/null | tail -n +4 | while read -r x; do case " $cur $ag " in *" {lib}/$x/ptxp "*) ;; *) rm -rf "{lib}/$x" ;; esac; done"#,
        src = exec::sh_quote(src),
        d = exec::sh_quote(&d),
        bin = bin,
        sha = exec::sh_quote(sha),
        lib = lib,
        pidf = ptxp_link::protocol::AGENT_PIDFILE,
    )
}

/// What [`ensure_current`] found or did about the ptxp on a box.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BoxUpdate {
    /// It runs this build (or a newer one, kept: never downgraded).
    Current(String),
    /// It ran `from`; `to` is linked in its place now.
    Installed { from: String, to: String },
}

/// The probe [`ensure_current`] runs: arch, the binary's sha and version, gzip.
fn build_probe_script() -> String {
    format!(
        "echo \"arch=$(uname -m)\"\necho \"sha=$(sha256sum {bin} 2>/dev/null | cut -d' ' -f1)\"\necho \"ver=$({bin} --version 2>/dev/null </dev/null | head -n1)\"\ncommand -v gzip >/dev/null 2>&1 && echo gz=yes\n",
        bin = spec::BOX_BIN
    )
}

/// The build to put on a box that runs `have` (its `ptxp --version`), when
/// `cand` is newer: never the same version again, never an older one.
pub fn wants_update(cand: &Build, have: Option<&Build>) -> bool {
    match have {
        None => true,
        Some(h) => cand.newer_than(h),
    }
}

/// The box's own ptxp brought current, without touching what runs: the
/// newest of this computer's box build and the newest release goes up, is
/// checked, and is renamed over /usr/local/bin/ptxp ([`install_script`]).
/// Running holders and shells keep the binary they started with; every new
/// window, holder and command gets the new one. A box with a newer build
/// keeps it. main2 ran the 2026-10-27 build for a week, through stop/starts:
/// box setup was the only thing that ever sent a build, and it runs only
/// when a box is made or resized.
pub async fn ensure_current(ctx: &Ctx, b: &DevBox) -> anyhow::Result<BoxUpdate> {
    let probe = exec::exec(ctx, b, &build_probe_script(), Duration::from_secs(60)).await?;
    anyhow::ensure!(probe.ok(), "probing the box's ptxp: {}", probe.tail(300));
    let arch = field(&probe.stdout, "arch").to_string();
    let have_ver = field(&probe.stdout, "ver").to_string();
    let have_sha = field(&probe.stdout, "sha").to_string();
    let have = Build::parse_version_line(&have_ver);
    let have_label = have.as_ref().map_or_else(|| if have_ver.is_empty() { "none".to_string() } else { have_ver.clone() }, Build::label);
    let target = target_for(&arch).ok_or_else(|| anyhow::anyhow!("no ptxp build for {arch:?}"))?;
    // This computer's box build, and the newest release when it is newer.
    let mut best: Option<(Build, Vec<u8>)> = None;
    let t = target.to_string();
    if let Ok(Ok(Some((bytes, _)))) = tokio::task::spawn_blocking(move || local_binary(&t)).await {
        // Only a build that says what it is: one without a stamp could be
        // anything, older than the box's included.
        if let Some(bld) = Build::of_binary(&bytes) {
            best = Some((bld, bytes));
        }
    }
    if let Ok(Ok(v)) = tokio::time::timeout(Duration::from_secs(20), crate::update::latest(ctx.client.token())).await {
        if let Some(rel) = Build::parse_version_line(&format!("ptxp {v}")) {
            if best.as_ref().is_none_or(|(b, _)| rel.newer_than(b)) && wants_update(&rel, have.as_ref()) {
                if let Ok(bytes) = fetch_release(&v, target, Some(ctx.client.token())).await {
                    if let Some(bld) = Build::of_binary(&bytes).filter(|b| b.version == rel.version) {
                        best = Some((bld, bytes));
                    }
                }
            }
        }
    }
    let Some((cand, bytes)) = best else { anyhow::bail!("no ptxp build for {target} on this computer (ptxp update fetches it)") };
    let sha = sha_hex(&bytes);
    if sha == have_sha || !wants_update(&cand, have.as_ref()) {
        return Ok(BoxUpdate::Current(have_label));
    }
    let gz = field(&probe.stdout, "gz") == "yes";
    if gz {
        let s2 = sha.clone();
        let packed = tokio::task::spawn_blocking(move || gzipped(&bytes, &s2)).await?;
        sandbox::put_file_robust(ctx, b, BOX_BIN_GZ, Bytes::from(packed), 0o600).await?;
    } else {
        sandbox::put_file_robust(ctx, b, BOX_BIN_UP, Bytes::from(bytes), 0o600).await?;
    }
    let r = exec::exec(ctx, b, &format!("set -e\n{}\n{} --version </dev/null", install_script(&sha, gz), spec::BOX_BIN), Duration::from_secs(60)).await?;
    let now = Build::parse_version_line(&r.stdout);
    anyhow::ensure!(r.ok() && now.as_ref().is_some_and(|n| n.version == cand.version), "installing ptxp {} on {}: {}", cand.label(), b.name, r.tail(300));
    Ok(BoxUpdate::Installed { from: have_label, to: cand.label() })
}

/// Where the box's build is recorded for `ptxp status` (this computer's).
pub fn box_build_file(name: &str) -> PathBuf {
    ptxp_api::paths::config_dir().join(format!("box-build-{name}"))
}

/// The build `name` was last seen running, and when (`ptxp status`).
pub fn recorded_box_build(name: &str) -> Option<Build> {
    let s = std::fs::read_to_string(box_build_file(name)).ok()?;
    Build::parse_version_line(&format!("ptxp {}", s.lines().next()?.trim()))
}

/// Run by the link daemon each time it prepares the link on `b` (its start,
/// a box start or restart, this computer's ptxp updated: the daemon re-execs)
/// and, from [`keep_box_current`], when a newer release appears.
pub async fn ensure_and_record(ctx: &Ctx, b: &DevBox) {
    let mut ev = ptxp_metrics::Event::new("box.build_current", 0, true);
    match ensure_current(ctx, b).await {
        Ok(BoxUpdate::Current(v)) => {
            let _ = std::fs::write(box_build_file(&b.name), format!("{v}\n"));
            ev = ev.attr("box", v);
        }
        Ok(BoxUpdate::Installed { from, to }) => {
            ptxp_link::daemon::log(&format!("{}: ptxp {from} → {to} (running sessions keep theirs; new windows get it)", b.name));
            let _ = std::fs::write(box_build_file(&b.name), format!("{to}\n"));
            // Its link agent too (right after this daemon started; else when it is idle).
            ptxp_link::daemon::box_build_installed();
            ev = ev.attr("from", from).attr("to", to);
        }
        Err(e) => {
            ptxp_link::daemon::log(&format!("{}: could not bring its ptxp current: {e:#}", b.name));
            ev.ok = false;
        }
    }
    ptxp_metrics::record(ev);
}

/// While the link runs: a newer release than the box's (the newest is
/// looked at every 15 minutes, nothing is sent to the box for it) goes up
/// within minutes. The box is never woken for it.
pub async fn keep_box_current(ctx: Ctx, name: String) {
    let mut seen: Option<String> = None;
    loop {
        tokio::time::sleep(Duration::from_secs(15 * 60)).await;
        let Ok(Ok(v)) = tokio::time::timeout(Duration::from_secs(20), crate::update::latest(ctx.client.token())).await else { continue };
        if seen.as_deref() == Some(v.as_str()) {
            continue;
        }
        let rel = Build::parse_version_line(&format!("ptxp {v}"));
        if rel.as_ref().is_some_and(|r| !wants_update(r, recorded_box_build(&name).as_ref())) {
            seen = Some(v);
            continue;
        }
        if let Ok(Some(b)) = ptxp_api::boxes::find(&ctx, Some(&name)).await {
            if b.is_running() {
                ensure_and_record(&ctx, &b).await;
                seen = Some(v);
            }
        }
    }
}

/// The link agent on a box, running from its build's own folder under
/// [`BOX_BUILDS`]: when /usr/local/bin/ptxp comes to point at an older build
/// (an older ptxp on some computer set the box up: it renames its build
/// over the link), this build is linked back, so the box keeps the newest
/// build and its link agent never restarts for an older one.
pub async fn guard_box_binary() {
    let Ok(me) = std::env::current_exe().and_then(|p| p.canonicalize()) else { return };
    if !me.starts_with(BOX_BUILDS) {
        return;
    }
    let mine = Build::this();
    let mut last: Option<PathBuf> = None;
    loop {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let now = std::fs::canonicalize(spec::BOX_BIN).ok();
        if now.as_deref() == Some(me.as_path()) || now == last {
            continue;
        }
        last = now.clone();
        let theirs = tokio::process::Command::new(spec::BOX_BIN).arg("--version").stdin(std::process::Stdio::null()).output();
        let theirs = match tokio::time::timeout(Duration::from_secs(10), theirs).await {
            Ok(Ok(o)) => Build::parse_version_line(&String::from_utf8_lossy(&o.stdout)),
            _ => None,
        };
        let Some(theirs) = theirs else { continue };
        if !mine.newer_than(&theirs) {
            continue;
        }
        let script = relink_script(&me.to_string_lossy());
        let mut c = if unsafe { libc::geteuid() } == 0 { tokio::process::Command::new("sh") } else {
            let mut c = tokio::process::Command::new("sudo");
            c.args(["-n", "sh"]);
            c
        };
        let ok = c.args(["-c", &script]).stdin(std::process::Stdio::null()).status().await.is_ok_and(|s| s.success());
        eprintln!("ptxp: {} pointed at ptxp {}, older than this agent's {}: {}", spec::BOX_BIN, theirs.label(), mine.label(), if ok { "linked back" } else { "could not link it back" });
        ptxp_metrics::record(ptxp_metrics::Event::new("box.binary_relinked", 0, ok).attr("theirs", theirs.label()).attr("ours", mine.label()));
        if ok {
            last = None;
        }
    }
}

/// Root: /usr/local/bin/ptxp → `target`, by a rename.
pub fn relink_script(target: &str) -> String {
    let l = format!("{}.lnk", spec::BOX_BIN);
    format!("ln -sfn {t} {l} && mv -f {l} {b}", t = exec::sh_quote(target), l = l, b = spec::BOX_BIN)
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
/// `PTXP_LINUX_BIN_DIR/ptxp-<target>`, else a build of this commit beside
/// this one (this binary itself on a box of that arch; `ptxp/dist` in a
/// checkout; install.sh's ~/.local/share/ptxp), else this build's release
/// archive (SHA256 and the build's stamp checked). Must stay < 16 MiB.
pub async fn linux_binary(target: &str, auth: Option<&ptxp_api::Secret>) -> anyhow::Result<Vec<u8>> {
    let t = target.to_string();
    if let Some((bytes, _)) = tokio::task::spawn_blocking(move || local_binary(&t)).await?? {
        return Ok(bytes);
    }
    let bytes = download(target, auth).await?;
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
    // Named outright: used as it is (a developer's own build).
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
        // Found, not named: only a build of this commit (an older one left
        // in ~/.local/share/ptxp would put an old agent on every box).
        for p in cands.into_iter().filter(|p| p.is_file()) {
            if let Ok(Some((b, p))) = read(p) {
                if is_this_build(&b) {
                    return Ok(Some((b, p)));
                }
            }
        }
    }
    Ok(None)
}

/// `bytes` is a build of this commit and version (any build, when this one
/// has no commit: a build outside git).
pub fn is_this_build(bytes: &[u8]) -> bool {
    let me = Build::this();
    if me.sha.is_none() {
        return true;
    }
    Build::of_binary(bytes).is_some_and(|b| b.same_commit(&me) && b.version == me.version)
}

fn release_base() -> String {
    ["PTXP_RELEASE_BASE", "PTXP_DOWNLOAD_BASE"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
        .unwrap_or_else(|| RELEASE_BASE.to_string())
        .trim_end_matches('/')
        .to_string()
}

/// This build's release archive for `target` (cached in ~/.cache/ptxp by
/// commit), refused unless the binary in it is this build.
async fn download(target: &str, auth: Option<&ptxp_api::Secret>) -> anyhow::Result<Vec<u8>> {
    let me = Build::this();
    let ver = me.version.clone();
    let Some(sha) = me.sha.clone() else {
        anyhow::bail!(CliError::new(format!("this ptxp ({ver}) was built outside git: no release has its box build"))
            .hint("set PTXP_LINUX_BIN_DIR to a folder with ptxp-<target> (ptxp/build.sh linux makes them)"));
    };
    let cache = ptxp_api::paths::hash_cache().with_file_name(format!("ptxp-{}-{target}", &sha[..sha.len().min(16)]));
    if let Ok(b) = std::fs::read(&cache) {
        if check_size(&b, target).is_ok() && is_this_build(&b) {
            return Ok(b);
        }
    }
    // platinum.dev cannot serve it (a deployment without its GitHub token
    // answers 503): GitHub through a signed-in gh, as `ptxp update` does.
    let bin = match fetch_release(&ver, target, auth).await {
        Ok(b) => b,
        Err(e) => {
            let (v, t) = (ver.clone(), target.to_string());
            match tokio::task::spawn_blocking(move || crate::update::fetch_gh(&v, &t)).await? {
                Ok(b) => b,
                Err(g) => anyhow::bail!(CliError::new(format!(
                    "no ptxp {ver} build for {target}: platinum.dev did not serve it ({}), and GitHub did not either ({})",
                    first_line(&e),
                    first_line(&g)
                ))
                .hint("sign in to gh (gh auth login) to fetch it from GitHub, or set PTXP_LINUX_BIN_DIR to a folder with ptxp-<target> (ptxp/build.sh linux makes them)")),
            }
        }
    };
    if !is_this_build(&bin) {
        let got = Build::of_binary(&bin).map(|b| b.label()).unwrap_or_else(|| "a build without a stamp".into());
        anyhow::bail!(CliError::new(format!("the release ptxp-v{ver} for {target} is {got}, not this build {}", me.label()))
            .hint("set PTXP_LINUX_BIN_DIR to a folder with this build's ptxp-<target> (ptxp/build.sh linux), or `ptxp update`"));
    }
    if let Some(d) = cache.parent() {
        let _ = std::fs::create_dir_all(d);
        let _ = ptxp_api::config::write_atomic(&cache, &bin, 0o644);
    }
    Ok(bin)
}

/// The release base: `PTXP_RELEASE_BASE`, else the installer's `PTXP_DOWNLOAD_BASE`, else platinum.dev.
pub fn releases() -> String {
    release_base()
}

/// Release `ver`'s binary for `target`: its archive, the `.sha256` beside
/// it checked, `ptxp` taken out with tar. Releases are not public (PTXP is
/// a per-org feature): the request carries the user's Platinum key.
pub async fn fetch_release(ver: &str, target: &str, auth: Option<&ptxp_api::Secret>) -> anyhow::Result<Vec<u8>> {
    let base = release_base();
    let url = format!("{base}/ptxp-v{ver}/ptxp-{target}.tar.gz");
    let http = keyed_client(Duration::from_secs(300))?;
    let bearer = auth.map(|s| format!("Bearer {}", s.expose()));
    let get = |u: String| {
        let http = http.clone();
        let bearer = bearer.clone();
        async move {
            let r = get_keyed(&http, &u, bearer.as_deref()).await?;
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
    Ok(bin)
}

/// A client for keyed release requests: it follows no redirect itself, so
/// [`get_keyed`] decides where the key goes.
pub(crate) fn keyed_client(timeout: Duration) -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(15))
        .user_agent(concat!("ptxp/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

/// GET `url` with `bearer`, following up to five redirects. reqwest drops the
/// key on a redirect to another host, and platinum.dev sends every path to
/// www.platinum.dev, so a keyed release request came back as the 404 of a
/// signed-out caller (2026-11-11). The key stays on a redirect within one
/// origin or between platinum.dev hosts over https; any other redirect is
/// followed without it, and none leaves https.
pub(crate) async fn get_keyed(http: &reqwest::Client, url: &str, bearer: Option<&str>) -> anyhow::Result<reqwest::Response> {
    let mut u = reqwest::Url::parse(url).with_context(|| format!("not a URL: {url}"))?;
    let mut keyed = bearer.is_some();
    for _ in 0..=5 {
        let mut rq = http.get(u.clone());
        if let (true, Some(b)) = (keyed, bearer) {
            rq = rq.header(reqwest::header::AUTHORIZATION, b);
        }
        let r = rq.send().await?;
        if !r.status().is_redirection() {
            return Ok(r.error_for_status()?);
        }
        let next = r
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|l| l.to_str().ok())
            .and_then(|l| u.join(l).ok())
            .with_context(|| format!("{u} answered {} without a usable Location", r.status()))?;
        anyhow::ensure!(!(u.scheme() == "https" && next.scheme() != "https"), "{u} redirects off https, to {next}");
        keyed = keyed && keeps_key(&u, &next);
        u = next;
    }
    anyhow::bail!("{url}: more than five redirects")
}

/// Whether a redirect from `from` to `to` may carry the key: the same
/// origin, or two platinum.dev hosts over https.
fn keeps_key(from: &reqwest::Url, to: &reqwest::Url) -> bool {
    let platinum = |u: &reqwest::Url| u.scheme() == "https" && u.host_str().is_some_and(|h| h == "platinum.dev" || h.ends_with(".platinum.dev"));
    from.origin() == to.origin() || (platinum(from) && platinum(to))
}

/// The first line of an error, for a one-line summary of two.
fn first_line(e: &anyhow::Error) -> String {
    crate::diagnose(e).map(|d| d.0).unwrap_or_else(|| format!("{e:#}").lines().next().unwrap_or("").to_string())
}

/// `ptxp` out of a release archive (tar, bounded: a broken archive never
/// holds the command).
pub fn untar_ptxp(tgz: &[u8]) -> anyhow::Result<Vec<u8>> {
    let dir = ptxp_api::util::ScratchDir::new("ptxp-untar")
        .context("a temporary folder for the archive")?;
    let f = dir.path().join("ptxp.tar.gz");
    std::fs::write(&f, tgz).with_context(|| format!("writing {}", f.display()))?;
    let out = ptxp_api::util::output_within(
        std::process::Command::new("tar")
            .arg("-xzOf")
            .arg(&f)
            .arg("ptxp")
            .stdin(std::process::Stdio::null()),
        Duration::from_secs(60),
        true,
    )
    .context("running tar")?;
    anyhow::ensure!(
        out.status.success() && !out.stdout.is_empty(),
        "the ptxp archive has no ptxp in it"
    );
    Ok(out.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The key follows the apex-to-www redirect and nothing that leaves
    /// platinum.dev or https.
    #[test]
    fn a_redirect_keeps_the_key_only_between_platinum_hosts() {
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        assert!(keeps_key(&u("https://platinum.dev/ptxp/releases/latest"), &u("https://www.platinum.dev/ptxp/releases/latest")));
        assert!(keeps_key(&u("https://www.platinum.dev/a"), &u("https://platinum.dev/b")));
        assert!(keeps_key(&u("http://127.0.0.1:9/a"), &u("http://127.0.0.1:9/b")), "one origin");
        assert!(!keeps_key(&u("http://127.0.0.1:9/a"), &u("http://127.0.0.1:10/b")), "another port is another origin");
        assert!(!keeps_key(&u("https://platinum.dev/a"), &u("https://objects.githubusercontent.com/x")));
        assert!(!keeps_key(&u("https://platinum.dev/a"), &u("https://evilplatinum.dev/a")));
        assert!(!keeps_key(&u("https://platinum.dev/a"), &u("http://www.platinum.dev/a")), "never off https");
    }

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

    /// Box setup never replaces a newer build with an older one.
    #[test]
    fn setup_refuses_a_downgrade() {
        let ours = Build { version: "0.2.3790".into(), sha: Some("808b1984b6c3aa00bb11cc22dd33ee44ff556677".into()) };
        let sha = "ab".repeat(32);
        // The same bytes: nothing to do.
        assert_eq!(decide(&ours, Some(&sha), &sha, "ptxp 0.2.3790 (808b1984b6c3, x86_64-linux)"), BoxBinary::Current);
        // A newer build on the box stays, whatever the bytes.
        let newer = decide(&ours, Some(&sha), &"cd".repeat(32), "ptxp 0.2.3801 (aaaaaaaaaaaa, x86_64-linux)");
        assert_eq!(newer, BoxBinary::Newer(Build { version: "0.2.3801".into(), sha: Some("aaaaaaaaaaaa".into()) }));
        assert!(matches!(decide(&ours, None, &"cd".repeat(32), "ptxp 1.0.0 (aaaaaaaaaaaa, x86_64-linux)"), BoxBinary::Newer(_)));
        // Older, the pre-stamp 0.1.1, another build of this version, none, or garbage: this one goes up.
        for have in ["ptxp 0.2.3789 (bbbbbbbbbbbb, x86_64-linux)", "ptxp 0.1.1 (x86_64-linux)", "ptxp 0.2.3790 (cccccccccccc, x86_64-linux)", "", "Segmentation fault"] {
            assert_eq!(decide(&ours, Some(&sha), &"cd".repeat(32), have), BoxBinary::Install, "{have}");
        }
        assert_eq!(decide(&ours, Some(&sha), "", ""), BoxBinary::Install, "no binary on the box");
    }

    /// The box's `ptxp_keep`: a newer agent build than $B's stays, an older one is stopped.
    #[test]
    fn the_box_keeps_the_newer_agent() {
        let d = tempfile::tempdir().unwrap();
        let fake = |name: &str, line: &str| {
            let p = d.path().join(name).join("ptxp");
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, format!("#!/bin/sh\necho '{line}'\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        let new = fake("new", "ptxp 0.2.3801 (aaaaaaaaaaaa, x86_64-linux)");
        let old = fake("old", "ptxp 0.1.1 (x86_64-linux)");
        let mid = fake("mid", "ptxp 0.2.10 (bbbbbbbbbbbb, x86_64-linux)");
        let newer = |a: &Path, b: &Path| {
            let sc = format!("{}\nptxp_newer {} {}", ptxp_link::protocol::AGENT_KEEP_SH, a.display(), b.display());
            std::process::Command::new("sh").arg("-c").arg(sc).status().unwrap().success()
        };
        assert!(newer(&new, &old) && newer(&new, &mid) && newer(&mid, &old));
        assert!(!newer(&old, &new) && !newer(&new, &new) && !newer(&mid, &new));
        assert!(!newer(&new, &d.path().join("missing")), "no version: not newer");
        for sh in ["sh", "bash"] {
            let o = std::process::Command::new(sh).arg("-n").arg("-c").arg(crate::image::daemons_script()).output().unwrap();
            assert!(o.status.success(), "{sh}: {}", String::from_utf8_lossy(&o.stderr));
        }
    }

    #[test]
    fn a_box_gets_a_newer_build_never_the_same_or_an_older_one() {
        let b = |v: &str| Build::parse_version_line(&format!("ptxp {v} (abcdef123456, x86_64-linux)")).unwrap();
        // main2: the 2026-10-27 build says `ptxp 0.1.0`.
        let old = Build::parse_version_line("ptxp 0.1.0").unwrap();
        assert!(wants_update(&b("0.2.4179"), Some(&old)));
        assert!(wants_update(&b("0.2.4179"), None), "no ptxp, or one that does not say its version");
        assert!(!wants_update(&b("0.2.4179"), Some(&b("0.2.4179"))), "the same build: left alone");
        assert!(!wants_update(&b("0.2.4108"), Some(&b("0.2.4179"))), "never a downgrade");
        assert!(build_probe_script().contains("--version") && build_probe_script().contains("sha256sum"));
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

    /// The uploaded build lands in its own folder and /usr/local/bin/ptxp
    /// links to it, only with the sha it was sent as; old folders are pruned.
    #[test]
    fn the_install_links_a_checked_build_in_its_own_folder() {
        let have = |c: &str| std::process::Command::new("sh").arg("-c").arg(format!("command -v {c}")).output().is_ok_and(|o| o.status.success());
        if !have("sha256sum") || !have("gzip") {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let (bin, lib, up) = (d.path().join("bin/ptxp"), d.path().join("lib"), d.path().join("bin/.ptxp.gz"));
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, b"old").unwrap();
        let run = |data: &[u8], sha: &str, gz: bool| {
            if gz {
                std::fs::write(&up, ptxp_api::util::gzip(data, 6)).unwrap();
            } else {
                std::fs::write(&up, data).unwrap();
            }
            let sc = install_script_at(sha, gz, bin.to_str().unwrap(), lib.to_str().unwrap(), up.to_str().unwrap());
            std::process::Command::new("sh").arg("-c").arg(format!("{sc}\necho ok")).output().unwrap()
        };
        let data = b"\x7fELF a build".repeat(1000);
        let o = run(&data, &sha_hex(&data), true);
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read(&bin).unwrap(), data);
        let target = std::fs::read_link(&bin).unwrap();
        assert_eq!(target, lib.join(&sha_hex(&data)[..16]).join("ptxp"), "a link into the build's own folder");
        assert!(!up.exists());
        // A wrong sha changes nothing.
        let o = run(b"\x7fELF other", &"0".repeat(64), true);
        assert!(!o.status.success());
        assert_eq!(std::fs::read(&bin).unwrap(), data);
        assert!(String::from_utf8_lossy(&o.stderr).contains("did not unpack"));
        // Without gzip; then more builds: the three newest folders stay.
        for n in 0..4u8 {
            let b = [b"\x7fELF build ".as_slice(), &[n]].concat();
            let o = run(&b, &sha_hex(&b), false);
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            assert_eq!(std::fs::read(&bin).unwrap(), b);
            std::thread::sleep(Duration::from_millis(1100));
        }
        let left = std::fs::read_dir(&lib).unwrap().count();
        assert!(left <= 3, "{left} build folders left");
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
