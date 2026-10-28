//! Your machine as a reference you own (R19; docs/internal/ptxp.md "Resize,
//! fork and the reference machine").
//!
//! The machine is a standalone volume (`ptxp-machine`), so its tags outlive
//! any box: a box's own root volume dies with the box. The first `ptxp save`
//! forks the box's root disk into it and moves the box onto it; every save
//! after that commits it and tags the commit `ref-v<N>` and `ref`. New boxes
//! and `scale` boot a fork of `ref`; `ptxp restore vK` moves `ref` back and
//! resets the machine's own box to it.

use ptxp_api::boxes::{self, DevBox};
use ptxp_api::volumes::volume_segment;
use ptxp_api::{spec, CliError, Ctx, Value};
use ptxp_ui::Sink;
use serde_json::json;
use std::time::Duration;

/// The tag every new box boots from.
pub const REF: &str = "ref";

/// `PTXP_MACHINE_VOLUME`, else `ptxp-machine` for the org's own home and
/// `<home>-machine` for any other (a test home never touches the real one).
pub fn machine_volume() -> String {
    if let Some(v) = std::env::var("PTXP_MACHINE_VOLUME").ok().filter(|s| !s.is_empty()) {
        return v;
    }
    let home = spec::home_volume();
    if home == "home" {
        "ptxp-machine".into()
    } else {
        format!("{home}-machine")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Version {
    /// `v3`.
    pub version: String,
    pub tag: String,
    pub commit_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// New boxes start from this one.
    pub current: bool,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Machine {
    pub volume: String,
    pub versions: Vec<Version>,
}

/// `ref-v12` → 12.
pub fn tag_number(tag: &str) -> Option<u32> {
    tag.strip_prefix("ref-v")?.parse().ok()
}

/// `v3`, `3`, `ref-v3` → `ref-v3`.
pub fn version_tag(v: &str) -> Option<String> {
    let n: u32 = v.trim().trim_start_matches("ref-").trim_start_matches('v').parse().ok()?;
    Some(format!("ref-v{n}"))
}

fn tags_of(v: &Value) -> Vec<(String, String, Option<String>)> {
    let rows = v.get("tags").and_then(|t| t.as_array()).cloned().or_else(|| v.as_array().cloned()).unwrap_or_default();
    rows.iter()
        .filter_map(|t| {
            let name = t.get("name").or_else(|| t.get("tag"))?.as_str()?.to_string();
            let commit = t.get("commit_id").or_else(|| t.get("commitId")).or_else(|| t.pointer("/commit/id")).and_then(|c| c.as_str()).unwrap_or("").to_string();
            let at = t.get("created_at").or_else(|| t.get("createdAt")).and_then(|c| c.as_str()).map(String::from);
            Some((name, commit, at))
        })
        .collect()
}

/// The saved versions, oldest first; None when nothing was saved yet.
pub async fn read(ctx: &Ctx) -> anyhow::Result<Option<Machine>> {
    let name = machine_volume();
    let seg = volume_segment(&name)?;
    match ctx.client.get(format!("/v1/volumes/{seg}")).send::<Value>().await {
        Ok(_) => {}
        Err(e) if e.is_not_found() => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let v: Value = ctx.client.get(format!("/v1/volumes/{seg}/tags")).send().await?;
    Ok(Some(parse_machine(&name, &v)))
}

pub fn parse_machine(name: &str, tags: &Value) -> Machine {
    let all = tags_of(tags);
    let cur = all.iter().find(|t| t.0 == REF).map(|t| t.1.clone());
    let mut versions: Vec<Version> = all
        .iter()
        .filter_map(|(tag, commit, at)| {
            let n = tag_number(tag)?;
            Some(Version { version: format!("v{n}"), tag: tag.clone(), commit_id: commit.clone(), at: at.clone(), current: cur.as_deref() == Some(commit.as_str()) && !commit.is_empty() })
        })
        .collect();
    versions.sort_by_key(|v| tag_number(&v.tag));
    // Two versions on one commit: the newest is the current one.
    if versions.iter().filter(|v| v.current).count() > 1 {
        let last = versions.iter().rposition(|v| v.current);
        for (i, v) in versions.iter_mut().enumerate() {
            v.current = Some(i) == last;
        }
    }
    Machine { volume: name.to_string(), versions }
}

/// The volume a box boots from (its mount at `/`), by name or id.
pub async fn root_volume(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Option<String>> {
    let v: Value = ctx.client.for_origin(b.api_url.as_deref()).get(format!("/v1/sandboxes/{}/volumes", b.id)).send().await?;
    let rows = v.get("mounts").or_else(|| v.get("rows")).or_else(|| v.get("data")).and_then(|r| r.as_array()).cloned().or_else(|| v.as_array().cloned()).unwrap_or_default();
    Ok(rows.iter().find(|m| m.get("mount_path").and_then(|p| p.as_str()) == Some("/")).and_then(|m| {
        ["volume_name", "volume", "volume_id"].iter().find_map(|k| m.get(*k).and_then(|x| x.as_str())).map(String::from)
    }))
}

/// How long a save waits for a stopped box's last writes to be saved.
const SETTLE_WAIT: Duration = Duration::from_secs(120);

/// Where a stopped box's root disk stands, from its mount row.
#[derive(Debug, PartialEq, Eq)]
enum RootSettle {
    /// Closed and saved (`parked`, or no root mount): the volume's head is
    /// everything the box wrote.
    Saved,
    /// The close has not reached the control plane yet.
    Closing,
    /// Closed with writes still being saved (`unflushed`).
    Unsaved { dirty_bytes: u64, error: Option<String> },
}

fn root_settle(mounts: &Value) -> RootSettle {
    let rows = mounts.get("mounts").or_else(|| mounts.get("rows")).or_else(|| mounts.get("data")).and_then(|r| r.as_array()).cloned().or_else(|| mounts.as_array().cloned()).unwrap_or_default();
    let Some(m) = rows.iter().find(|m| m.get("mount_path").and_then(|p| p.as_str()) == Some("/")) else { return RootSettle::Saved };
    let state = m.get("state").and_then(|s| s.as_str()).unwrap_or("");
    let dirty_bytes = m.get("dirty_bytes").and_then(|d| d.as_u64()).unwrap_or(0);
    let error = m.get("error").and_then(|e| e.as_str()).map(String::from);
    match state {
        "parked" | "unmounted" => RootSettle::Saved,
        "unflushed" => RootSettle::Unsaved { dirty_bytes, error },
        _ if m.get("unflushed").and_then(|u| u.as_bool()) == Some(true) => RootSettle::Unsaved { dirty_bytes, error },
        _ => RootSettle::Closing,
    }
}

/// Wait until a stopped box's root disk is closed with nothing unsaved: a
/// stop answers once the VM is down, and its last save reaches the control
/// plane with the close. A fork taken before it copied the save before the
/// last one (and the save then deleted the box whose writes were draining).
/// Refused while the writes are still being saved after [`SETTLE_WAIT`].
pub async fn await_root_saved(ctx: &Ctx, b: &DevBox) -> anyhow::Result<()> {
    let by = std::time::Instant::now() + SETTLE_WAIT;
    loop {
        let v: Value = ctx.client.for_origin(b.api_url.as_deref()).get(format!("/v1/sandboxes/{}/volumes", b.id)).send().await?;
        let st = root_settle(&v);
        if st == RootSettle::Saved {
            return Ok(());
        }
        if let RootSettle::Unsaved { dirty_bytes, error: Some(e) } = &st {
            if e.starts_with("tree_too_large") {
                return Err(CliError::new(format!("{}'s last {:.1} GB of changes cannot be saved yet: {e}", b.name, *dirty_bytes as f64 / 1e9)).hint("nothing was changed; ptxp save again once they are saved").into());
            }
        }
        if std::time::Instant::now() >= by {
            let what = match st {
                RootSettle::Unsaved { dirty_bytes, .. } => format!("{}'s last {:.1} GB of writes are still being saved", b.name, dirty_bytes as f64 / 1e9),
                _ => format!("{} is still closing its disk", b.name),
            };
            return Err(CliError::new(format!("{what}; saving now would lose them")).hint("nothing was changed: ptxp save again in a minute").into());
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Saved {
    pub version: String,
    pub tag: String,
    pub volume: String,
    pub commit_id: String,
    pub box_name: String,
    /// The first save: the box was moved onto the machine volume.
    pub first: bool,
    pub ms: u64,
}

/// `ptxp save`: the box's whole disk becomes the next version. Phases:
/// first save `stop` → `fork` → `boot` (tags beside it) → `delete` →
/// `rename` (the manifest beside it); later ones `commit` → `tag` (the
/// manifest beside it).
pub async fn save(ctx: &Ctx, b: &DevBox, sink: &dyn Sink) -> anyhow::Result<(Saved, DevBox)> {
    let t0 = std::time::Instant::now();
    let mut span = ptxp_metrics::span("save");
    span.event().box_name = Some(b.name.clone());
    let r = save_inner(ctx, b, sink, t0, &mut span).await;
    if let Ok((s, _)) = &r {
        span.event().attrs.insert("first".into(), s.first.into());
    }
    span.result(r)
}

/// `ref-v<n>` and `ref` on `commit`, at once.
async fn tag(ctx: &Ctx, seg: &str, tag: &str, commit: &str) -> anyhow::Result<()> {
    let put = |t: String| async move { ctx.client.put(format!("/v1/volumes/{seg}/tags/{t}")).json(&json!({ "commit": commit })).send_unit().await };
    tokio::try_join!(put(tag.to_string()), put(REF.to_string()))?;
    Ok(())
}

async fn save_inner(ctx: &Ctx, b: &DevBox, sink: &dyn Sink, t0: std::time::Instant, span: &mut ptxp_metrics::Span) -> anyhow::Result<(Saved, DevBox)> {
    let name = machine_volume();
    let seg = volume_segment(&name)?.to_string();
    let existing = read(ctx).await?;
    let root = root_volume(ctx, b).await?.ok_or_else(|| CliError::new(format!("box {} has no root volume to save", b.name)))?;
    let on_machine = root.eq_ignore_ascii_case(&name) || is_machine_id(ctx, &root, &name).await;
    // A machine volume with no version and no box is a first save that did
    // not finish: forked again from the box as it is now.
    let unfinished = existing.as_ref().is_some_and(|m| m.versions.is_empty()) && !on_machine && machine_box(ctx).await.ok().flatten().is_none();
    if unfinished {
        ctx.client.delete(format!("/v1/volumes/{seg}")).send_unit().await?;
    }
    let n = existing.as_ref().filter(|_| !unfinished).and_then(|m| m.versions.iter().filter_map(|v| tag_number(&v.tag)).max()).unwrap_or(0) + 1;
    let tag_name = format!("ref-v{n}");
    span.phase("read");
    let (first, nb, commit_id) = match existing.as_ref().filter(|_| !unfinished) {
        None => {
            // First save: the box's disk forked into the machine volume, and the
            // box moved onto it (no delete flag: the volume outlives the box).
            sink.status(&format!("saving {}'s disk (it restarts once)", b.name));
            let was_running = b.is_running();
            if was_running {
                boxes::stop(ctx, b).await?;
            }
            // The fork is the box's disk only once its last save has landed.
            if let Err(e) = await_root_saved(ctx, b).await {
                if was_running {
                    let _ = boxes::wake(ctx, b.clone()).await;
                }
                return Err(e);
            }
            span.phase("stop");
            sink.status("copying the disk into your saved setup");
            let fork: Value = ctx
                .client
                .post(format!("/v1/volumes/{}/fork", volume_segment(&root)?))
                .json(&json!({ "at": "head", "name": name }))
                .timeout(Duration::from_secs(120))
                .send()
                .await?;
            // The fork of a stopped disk IS the version: tagged now, beside the
            // boot (the box booting on it writes a few files that are not the
            // saved machine; committing after the boot cost 4.8 s, live).
            let head = match fork.get("head_commit_id").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                Some(h) => h.to_string(),
                None => volume_head(ctx, &seg).await?,
            };
            span.phase("fork");
            sink.status(&format!("starting {} from your saved setup", b.name));
            let size = spec::Size { cpu: b.cpu.max(1), ram_mb: b.ram_mb.max(1024), disk_gb: b.disk_gb.max(1) };
            // Sandbox names are unique: the new box boots under a temporary
            // one (it is `pt.box` = the name already) and takes the name once
            // the old box is gone.
            let tmp = format!("{}-m{}", spec::sandbox_name(&b.name), ptxp_api::util::rand_hex(2));
            let (root_spec, home) = (json!({ "volume": name }), b.home_volume());
            let kind = boxes::Kind::of(b);
            let (made, tagged) = tokio::join!(boot_on_as(ctx, &b.name, &tmp, size, &root_spec, &home, "machine", &kind), tag(ctx, &seg, &tag_name, &head));
            let nb = match (made, tagged) {
                (Ok(nb), Ok(_)) => nb,
                (made, tagged) => {
                    // A box that booted while the tag failed must not stay
                    // running (and billing) under its temporary name: the next
                    // save would find it. The machine volume stays (no
                    // delete_with_sandbox): it holds the save for the next try.
                    if let Ok(nb) = &made {
                        let _ = boxes::delete(ctx, nb).await;
                    }
                    // The old box is untouched: back as it was.
                    if was_running {
                        let _ = boxes::wake(ctx, b.clone()).await;
                    }
                    return Err(made.err().or(tagged.err()).unwrap_or_else(|| anyhow::anyhow!("the save did not finish")));
                }
            };
            span.phase("boot");
            if let Err(e) = boxes::delete(ctx, b).await {
                // Saved, and the box runs on the machine; only the old one is left over.
                ptxp_api::cache::remember(&nb);
                return Err(CliError::new(format!("saved, and {} runs from your saved setup as {}; the old box could not be removed: {}", b.name, nb.sandbox_name, e.human()))
                    .hint(format!("ptxp status, then remove the stopped {} in the dashboard", b.sandbox_name))
                    .into());
            }
            span.phase("delete");
            tokio::join!(rename(ctx, &nb), record(ctx, &name, &tag_name, &nb.name));
            span.phase("rename");
            ptxp_api::cache::remember(&nb);
            (true, nb, head)
        }
        Some(_) => {
            if !on_machine {
                let on = machine_box(ctx).await.ok().flatten().map(|m| ptxp_api::primary::cmd("save", &m.name)).unwrap_or_else(|| "ptxp save".into());
                return Err(CliError::new(format!("{} does not run from your saved setup; ptxp save keeps the machine it runs on", b.name))
                    .hint(format!("{on}   (or ptxp rm {} && ptxp up --box {})", b.name, b.name))
                    .into());
            }
            sink.status("committing the disk");
            let commit_id = commit_head(ctx, &seg, b).await?;
            span.phase("commit");
            let (tagged, _) = tokio::join!(tag(ctx, &seg, &tag_name, &commit_id), record(ctx, &name, &tag_name, &b.name));
            tagged?;
            span.phase("tag");
            (false, b.clone(), commit_id)
        }
    };
    Ok((Saved { version: format!("v{n}"), tag: tag_name, volume: name, commit_id, box_name: nb.name.clone(), first, ms: t0.elapsed().as_millis() as u64 }, nb))
}

/// A volume's head commit.
async fn volume_head(ctx: &Ctx, seg: &str) -> anyhow::Result<String> {
    let v: Value = ctx.client.get(format!("/v1/volumes/{seg}")).send().await?;
    v.get("head_commit_id")
        .or_else(|| v.get("headCommitId"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or_else(|| anyhow::anyhow!("the machine volume has no head commit"))
}

async fn is_machine_id(ctx: &Ctx, root: &str, name: &str) -> bool {
    match ctx.client.get(format!("/v1/volumes/{}", volume_segment(name).unwrap_or(name))).send::<Value>().await {
        Ok(v) => v.get("id").and_then(|i| i.as_str()) == Some(root),
        Err(_) => false,
    }
}

/// `b`'s root volume and a commit of it as it is now (running: flushed
/// first), for boxes copied from it: fork-at-now.
pub async fn now_of(ctx: &Ctx, b: &DevBox) -> anyhow::Result<(String, String)> {
    let root = root_volume(ctx, b).await?.ok_or_else(|| CliError::new(format!("{} has no root volume to copy", b.name)))?;
    let at = commit_head(ctx, volume_segment(&root)?, b).await?;
    Ok((root, at))
}

/// The machine volume's head with every live writer flushed: a commit when
/// its box runs, the head as it is when the box is stopped.
async fn commit_head(ctx: &Ctx, seg: &str, b: &DevBox) -> anyhow::Result<String> {
    let cur = boxes::get(ctx, &b.id).await.unwrap_or_else(|_| b.clone());
    if cur.is_running() {
        for attempt in 0..4 {
            match ctx.client.post(format!("/v1/volumes/{seg}/commit")).json(&json!({})).timeout(Duration::from_secs(150)).send::<Value>().await {
                Ok(v) => {
                    if let Some(id) = v.get("commit_id").or_else(|| v.get("head_commit_id")).and_then(|x| x.as_str()) {
                        return Ok(id.to_string());
                    }
                    break;
                }
                Err(e) if attempt < 3 && e.is_commit_failed() => tokio::time::sleep(e.retry_wait(attempt)).await,
                Err(e) => return Err(e.into()),
            }
        }
    }
    volume_head(ctx, seg).await
}

/// The manifest's `machine` entry: the volume, the current tag, its box.
async fn record(ctx: &Ctx, volume: &str, tag: &str, box_name: &str) {
    let Ok(home) = ptxp_api::volumes::Volume::open(&ctx.client, &spec::home_volume()).await else { return };
    let entry = json!({ "volume": volume, "tag": tag, "box": box_name, "at": ptxp_metrics::time::iso(ptxp_metrics::time::now_ms()) });
    let _ = ptxp_move::manifest::update(&home, move |m| {
        m.rest.insert("machine".into(), entry);
    })
    .await;
    let _ = crate::fresh::after_home_write(ctx, &spec::home_volume(), &Default::default()).await;
}

/// The box that runs on the machine volume, if any.
pub async fn machine_box(ctx: &Ctx) -> anyhow::Result<Option<DevBox>> {
    let name = machine_volume();
    let v: Value = match ctx.client.get(format!("/v1/volumes/{}/mounts", volume_segment(&name)?)).send().await {
        Ok(v) => v,
        Err(e) if e.is_not_found() => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let rows = v.get("mounts").or_else(|| v.get("rows")).and_then(|r| r.as_array()).cloned().or_else(|| v.as_array().cloned()).unwrap_or_default();
    let Some(id) = rows.iter().find(|m| m.get("mount_path").and_then(|p| p.as_str()) == Some("/")).and_then(|m| m.get("sandbox_id")).and_then(|s| s.as_str()) else {
        return Ok(None);
    };
    match boxes::get(ctx, id).await {
        Ok(mut b) => {
            if let Some(c) = ptxp_api::cache::all().into_iter().find(|c| c.id == b.id) {
                b.name = c.name;
            }
            Ok(Some(b))
        }
        Err(e) if e.is_not_found() => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// `ptxp restore vK`: new boxes start from vK, and the machine's own box
/// (or `b`) is reset to it (stop → restore → start).
pub async fn restore(ctx: &Ctx, version: &str, b: Option<DevBox>, sink: &dyn Sink) -> anyhow::Result<(Version, Option<DevBox>)> {
    let span = ptxp_metrics::span("restore.version");
    let r = async {
        let tag = version_tag(version).ok_or_else(|| CliError::new(format!("{version:?} is not a version")).hint("ptxp save --list"))?;
        let m = read(ctx).await?.ok_or_else(|| CliError::new("nothing saved yet").hint("ptxp save"))?;
        let v = m.versions.iter().find(|v| v.tag == tag).cloned().ok_or_else(|| CliError::new(format!("no saved version {version}")).hint("ptxp save --list"))?;
        let seg = volume_segment(&m.volume)?.to_string();
        ctx.client.put(format!("/v1/volumes/{seg}/tags/{REF}")).json(&json!({ "commit": v.commit_id })).send_unit().await?;
        let target = match b {
            Some(b) => Some(b),
            None => machine_box(ctx).await?,
        };
        let Some(target) = target else { return Ok((Version { current: true, ..v }, None)) };
        let root = root_volume(ctx, &target).await?.unwrap_or_default();
        if !root.eq_ignore_ascii_case(&m.volume) && !is_machine_id(ctx, &root, &m.volume).await {
            return Err(CliError::new(format!("{} does not run from your saved setup: new machines start from {} now, {} keeps its disk", target.name, v.version, target.name))
                .hint(format!("ptxp rm {} && ptxp up {}   (a fresh box from {})", target.name, target.name, v.version))
                .into());
        }
        sink.status(&format!("stopping {}", target.name));
        boxes::stop(ctx, &target).await?;
        await_root_saved(ctx, &target).await?;
        sink.status(&format!("restoring {} to {}", target.name, v.version));
        ctx.client.post(format!("/v1/volumes/{seg}/restore")).json(&json!({ "to": v.commit_id })).timeout(Duration::from_secs(120)).send::<Value>().await?;
        sink.status(&format!("starting {}", target.name));
        let nb = boxes::wake(ctx, boxes::get(ctx, &target.id).await?).await?;
        let nb = DevBox { name: target.name.clone(), ..nb };
        Ok((Version { current: true, ..v }, Some(nb)))
    }
    .await;
    span.result(r)
}

/// A new box that boots `root` (`{volume}` with or without the delete flag):
/// the box metadata and `home`, like [`boxes::create`].
pub async fn boot_on(ctx: &Ctx, name: &str, size: spec::Size, root: &Value, home: &str, from: &str, kind: &boxes::Kind) -> anyhow::Result<DevBox> {
    boot_on_as(ctx, name, &spec::sandbox_name(name), size, root, home, from, kind).await
}

/// `box-<name>` once the sandbox that held the name is gone (deleting is
/// asynchronous: retried for a minute).
async fn rename(ctx: &Ctx, b: &DevBox) {
    let want = spec::sandbox_name(&b.name);
    for _ in 0..30 {
        match ctx.client.for_origin(b.api_url.as_deref()).patch(format!("/v1/sandboxes/{}", b.id)).json(&json!({ "name": want })).send_unit().await {
            Ok(()) => return,
            Err(e) if e.status() == Some(409) => tokio::time::sleep(Duration::from_secs(2)).await,
            Err(_) => return,
        }
    }
}

/// [`boot_on`] under an explicit sandbox name.
#[allow(clippy::too_many_arguments)]
pub async fn boot_on_as(ctx: &Ctx, name: &str, sandbox_name: &str, size: spec::Size, root: &Value, home: &str, from: &str, kind: &boxes::Kind) -> anyhow::Result<DevBox> {
    let mut span = ptxp_metrics::span("box.create");
    span.event().box_name = Some(name.to_string());
    span.event().attrs.insert("from".into(), from.into());
    let r = async {
        let home = home.to_string();
        let mut body = boxes::create_body(name, size, &home, ctx.region(), kind);
        body["root_volume"] = root.clone();
        body["name"] = Value::from(sandbox_name);
        let work = boxes::work_for_create(ctx).await;
        boxes::with_work(&mut body, &work);
        let v: Value = ctx
            .client
            .post("/v1/sandboxes")
            .json(&body)
            .query("wait_for_state", "running")
            .query("wait_timeout_ms", boxes::BOOT_TIMEOUT.as_millis())
            .timeout(boxes::BOOT_TIMEOUT + Duration::from_secs(30))
            .retry_refused(Duration::from_secs(180))
            .send()
            .await?;
        span.phase("accept");
        let id = v.get("id").and_then(|x| x.as_str()).ok_or_else(|| anyhow::anyhow!("the API answered a create without an id"))?.to_string();
        span.event().sandbox_id = Some(id.clone());
        let mut b = boxes::wait_running(ctx, &id, boxes::BOOT_TIMEOUT).await?;
        span.phase("running");
        if work.volume().is_some() {
            let w = boxes::settle_work(ctx, &b).await;
            span.event().attrs.insert("work".into(), (if w == boxes::WorkMount::Node { "shared" } else { "fell_back" }).into());
        }
        if b.cpu == 0 {
            (b.cpu, b.ram_mb, b.disk_gb) = (size.cpu, size.ram_mb, size.disk_gb);
        }
        b.name = name.to_string();
        b.home = Some(home);
        (b.role, b.supersedes) = boxes::kind_fields(kind);
        ptxp_api::cache::remember(&b);
        Ok(b)
    }
    .await;
    span.result(r)
}

/// A box booted from a fork of `volume` at `at` (a tag or commit): the
/// volume fork is metadata only, then a cold boot. The fork is deleted again
/// when the create fails (it counts toward the volume quota until a box owns it).
#[allow(clippy::too_many_arguments)]
pub async fn boot_from(ctx: &Ctx, volume: &str, at: &str, name: &str, size: spec::Size, home: &str, from: &str, kind: &boxes::Kind) -> anyhow::Result<DevBox> {
    let fork_name = format!("root-box-{}-{}", name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(36).collect::<String>(), ptxp_api::util::rand_hex(3));
    let f: Value = ctx
        .client
        .post(format!("/v1/volumes/{}/fork", volume_segment(volume)?))
        .json(&json!({ "at": at, "name": fork_name }))
        .timeout(Duration::from_secs(120))
        .retry_refused(Duration::from_secs(120))
        .send()
        .await?;
    let id = f.get("id").and_then(|x| x.as_str()).unwrap_or(&fork_name).to_string();
    match boot_on(ctx, name, size, &json!({ "volume": id, "delete_with_sandbox": true }), home, from, kind).await {
        Ok(b) => Ok(b),
        Err(e) => {
            // Unowned until a create hands it to a box, so no reaper takes
            // it: retried while a half-made mount of it ends.
            let _ = delete_volume_patiently(ctx, &id, ROOT_DELETE_WAIT).await;
            Err(e)
        }
    }
}

/// A new box from the machine's `ref`, or None when nothing was saved.
pub async fn create_from_reference(ctx: &Ctx, name: &str, size: spec::Size) -> anyhow::Result<Option<DevBox>> {
    let Some(m) = read(ctx).await? else { return Ok(None) };
    if !m.versions.iter().any(|v| v.current) {
        return Ok(None);
    }
    Ok(Some(boot_from(ctx, &m.volume, REF, name, size, &spec::home_volume(), "reference", &boxes::Kind::Line).await?))
}

/// `ptxp fork`: the source's disk committed, forked at that commit, and a
/// box booted on the fork with the box metadata, its name and the source's
/// home in the one create. The API's own root-volume fork (`POST /:id/fork`)
/// drops the caller's metadata and name (Known issues): a fork without
/// `pt.home` would resolve to the org's default home.
pub async fn fork_box(ctx: &Ctx, src: &DevBox, name: &str, kind: &boxes::Kind) -> anyhow::Result<DevBox> {
    let mut span = ptxp_metrics::span("box.fork");
    span.event().box_name = Some(name.to_string());
    span.event().attrs.insert("from".into(), src.id.clone().into());
    let r = async {
        let root = root_volume(ctx, src).await?.ok_or_else(|| CliError::new(format!("{} has no root volume to fork", src.name)))?;
        let at = commit_head(ctx, volume_segment(&root)?, src).await?;
        span.phase("commit");
        let size = spec::Size { cpu: src.cpu.max(1), ram_mb: src.ram_mb.max(1024), disk_gb: src.disk_gb.max(1) };
        let b = boot_from(ctx, &root, &at, name, size, &src.home_volume(), "fork", kind).await?;
        span.phase("boot");
        span.event().sandbox_id = Some(b.id.clone());
        anyhow::Ok(b)
    }
    .await;
    span.result(r)
}

/// A root volume the box owns, by its name: one the API made
/// (`root_volume: true`, a sandbox fork: `root-` + 20 of `[a-z0-9]`) or one
/// [`boot_from`] forked (`root-box-…`, booted with `delete_with_sandbox`).
/// Never the machine volume or a home, whatever its name: those outlive boxes.
pub fn owned_root(name: &str, machine: &str, home: &str) -> bool {
    if name == machine || name == home {
        return false;
    }
    if name.starts_with("root-box-") {
        return true;
    }
    name.strip_prefix("root-").is_some_and(|r| r.len() == 20 && r.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
}

/// How long `ptxp rm` (and a failed boot) keeps deleting a root volume whose
/// mount is still ending, before leaving it to the platform's reaper.
pub const ROOT_DELETE_WAIT: Duration = Duration::from_secs(60);

/// `del` until the volume is gone (or was): retried every `step` for `wait`
/// while it is refused for a mount still ending (409), refused for load, or
/// cut. Ok(true) gone; Ok(false) still busy at the end; Err on any other answer.
pub async fn delete_patiently<F, Fut>(mut del: F, wait: Duration, step: Duration) -> Result<bool, ptxp_api::ApiError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), ptxp_api::ApiError>>,
{
    let t0 = std::time::Instant::now();
    loop {
        match del().await {
            Ok(()) => return Ok(true),
            Err(e) if e.is_not_found() => return Ok(true),
            Err(e) if e.status() == Some(409) || e.is_refused() || e.status().is_some_and(|s| s >= 500) || matches!(e, ptxp_api::ApiError::Timeout(_) | ptxp_api::ApiError::Connection(..)) => {
                if t0.elapsed() + step > wait {
                    return Ok(false);
                }
                tokio::time::sleep(step).await;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Delete a volume by name or id, [`delete_patiently`].
pub async fn delete_volume_patiently(ctx: &Ctx, vol: &str, wait: Duration) -> Result<bool, ptxp_api::ApiError> {
    let seg = volume_segment(vol)?.to_string();
    delete_patiently(|| ctx.client.delete(format!("/v1/volumes/{seg}")).query("missing_ok", "true").timeout(Duration::from_secs(30)).send_unit(), wait, Duration::from_secs(2)).await
}

/// What `ptxp rm` did with the box's root volume.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RootFate {
    /// Deleted with the box.
    Deleted,
    /// Its mount had not ended in [`ROOT_DELETE_WAIT`]: the platform deletes it once it has.
    Pending,
    /// Not the box's own (the machine volume, or none): kept.
    Kept,
}

/// `ptxp rm`: the box, then its own root volume. The API deletes an owned
/// root volume only when its reaper runs (a minute later, live, and never
/// when the delete of a failed boot was the only one), so a fork's volume
/// stayed in `pt vol ls`; this deletes it here, retrying while its mount ends.
pub async fn remove_box(ctx: &Ctx, b: &DevBox) -> anyhow::Result<(Option<String>, RootFate)> {
    let root = root_volume(ctx, b).await.ok().flatten();
    boxes::delete(ctx, b).await?;
    let Some(root) = root.filter(|r| owned_root(r, &machine_volume(), &b.home_volume())) else {
        return Ok((None, RootFate::Kept));
    };
    let fate = match delete_volume_patiently(ctx, &root, ROOT_DELETE_WAIT).await {
        Ok(true) => RootFate::Deleted,
        Ok(false) | Err(_) => RootFate::Pending,
    };
    Ok((Some(root), fate))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_root_disk_is_saved_only_once_parked() {
        let at = |state: &str, extra: Value| {
            let mut m = json!({ "mount_path": "/", "state": state, "dirty_bytes": 1_000_000_000u64 });
            if let (Some(o), Some(x)) = (m.as_object_mut(), extra.as_object()) {
                o.extend(x.clone());
            }
            root_settle(&json!({ "mounts": [{ "mount_path": "/home/dev", "state": "mounted" }, m] }))
        };
        assert_eq!(at("parked", json!({})), RootSettle::Saved);
        assert_eq!(at("mounted", json!({})), RootSettle::Closing, "a stop answered, the close has not landed");
        assert_eq!(at("unmounting", json!({})), RootSettle::Closing);
        assert_eq!(at("unflushed", json!({})), RootSettle::Unsaved { dirty_bytes: 1_000_000_000, error: None });
        assert_eq!(root_settle(&json!({ "mounts": [] })), RootSettle::Saved, "no root disk: nothing to wait for");
    }

    #[test]
    fn versions() {
        assert_eq!(version_tag("v3").as_deref(), Some("ref-v3"));
        assert_eq!(version_tag("3").as_deref(), Some("ref-v3"));
        assert_eq!(version_tag("ref-v12").as_deref(), Some("ref-v12"));
        assert_eq!(version_tag("latest"), None);
        assert_eq!(tag_number("ref-v7"), Some(7));
        assert_eq!(tag_number("ref"), None);
    }

    #[test]
    fn only_a_boxs_own_root_volume_is_deleted_with_it() {
        let (m, h) = ("ptxp-machine", "home");
        assert!(owned_root("root-box-main-2-a1b2c3", m, h));
        assert!(owned_root("root-mej0z6d4atsn8vd0sgst", m, h), "the API's root (create, sandbox fork)");
        for kept in ["ptxp-machine", "home", "root-mine", "root-MEJ0Z6D4ATSN8VD0SGST", "work", "root-mej0z6d4atsn8vd0sgs"] {
            assert!(!owned_root(kept, m, h), "{kept}");
        }
        assert!(!owned_root("root-box-x", "root-box-x", h), "never the machine volume, whatever its name");
    }

    fn http(status: u16, code: &str) -> ptxp_api::ApiError {
        ptxp_api::ApiError::Http { method: "DELETE".into(), path: "/v1/volumes/v".into(), status, code: Some(code.into()), message: code.into(), body: json!({}), retry_after: None }
    }

    #[tokio::test]
    async fn a_root_volume_is_deleted_once_its_mount_ends() {
        use std::sync::atomic::{AtomicU32, Ordering};
        let step = Duration::from_millis(1);
        // Busy twice (the mount still ending), then gone.
        let n = AtomicU32::new(0);
        let r = delete_patiently(|| async { if n.fetch_add(1, Ordering::SeqCst) < 2 { Err(http(409, "volume_busy")) } else { Ok(()) } }, Duration::from_secs(5), step).await;
        assert_eq!((r.unwrap(), n.load(Ordering::SeqCst)), (true, 3));
        // Already gone (the reaper won): done.
        assert!(delete_patiently(|| async { Err(http(404, "volume_not_found")) }, Duration::from_secs(5), step).await.unwrap());
        // Busy for longer than the wait: left to the platform, not an error.
        let r = delete_patiently(|| async { Err(http(409, "root_volume_in_use")) }, Duration::from_millis(20), step).await;
        assert!(!r.unwrap());
        // A refusal that will not change is not retried.
        let n = AtomicU32::new(0);
        let r = delete_patiently(|| async { n.fetch_add(1, Ordering::SeqCst); Err(http(403, "insufficient_scope")) }, Duration::from_secs(5), step).await;
        assert!(r.is_err() && n.load(Ordering::SeqCst) == 1);
    }

    #[test]
    fn machine_from_tags() {
        let v = json!({"tags":[
            {"name":"ref-v2","commit_id":"c2","created_at":"2026-10-24T10:00:00Z"},
            {"name":"ref","commit_id":"c2"},
            {"name":"ref-v1","commit_id":"c1"},
            {"name":"other","commit_id":"c9"}]});
        let m = parse_machine("ptxp-machine", &v);
        assert_eq!(m.versions.iter().map(|v| (v.version.as_str(), v.current)).collect::<Vec<_>>(), [("v1", false), ("v2", true)]);
        // After a restore to v1, two tags may share a commit: only one is current.
        let v = json!({"tags":[{"name":"ref-v1","commit_id":"c1"},{"name":"ref-v2","commit_id":"c1"},{"name":"ref","commit_id":"c1"}]});
        assert_eq!(parse_machine("m", &v).versions.iter().filter(|v| v.current).count(), 1);
    }

    #[test]
    fn test_homes_never_name_the_real_machine() {
        // SAFETY: tests in this binary that read these run in this one test.
        std::env::remove_var("PTXP_MACHINE_VOLUME");
        std::env::set_var("PT_HOME_VOLUME", "home-e2e-x");
        assert_eq!(machine_volume(), "home-e2e-x-machine");
        std::env::set_var("PTXP_MACHINE_VOLUME", "home-e2e-x-ref");
        assert_eq!(machine_volume(), "home-e2e-x-ref");
        std::env::remove_var("PTXP_MACHINE_VOLUME");
        std::env::remove_var("PT_HOME_VOLUME");
        assert_eq!(machine_volume(), "ptxp-machine");
    }
}
