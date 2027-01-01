//! The stale-mount guard (docs/internal/ptxp.md "Known issues", the
//! stale-mount data-loss row), until the platform fix ships.
//!
//! A private mount reads the commit it was attached (or last pulled) at. A
//! write to the volume through the files API moves the head past it and the
//! box never sees that write; on 2026-10-25 such a mount's later commit
//! merged as though the files it never saw were deleted (21,513 → 9,376).
//! So every ptxp operation that writes to a home through the API while a box
//! mounts it ends with [`ensure_fresh`], and `ptxp verify` runs the same
//! check ("Home mounts current") and repairs what it finds.
//!
//! **Stale** is read from the volume's commit graph, not from
//! `mounted_commit_id == head` alone: the platform leaves `mounted_commit_id`
//! on the attach commit while the mount's own fast commits move the head,
//! and after a merge it names the head the merge rebased on (live,
//! 2026-10-26). A mount is stale when the head holds a commit after its
//! `mounted_commit_id` that it did not write: not its own fast commit, not a
//! merge of its own side commits ([`unseen`]).
//!
//! **Repair**, mildest first, never detaching a home under open files:
//!
//! 1. **pull** (`…/volumes/:mount/pull`): the box's changes committed, the
//!    mount re-pointed at the head. The host refuses it with `volume_busy`
//!    while any process holds a file under the mount (a shell's cwd counts),
//!    which is how onboarding's pull failed silently in the incident.
//! 2. busy → **refresh**: a marker written on the box (`~/.pt/.fresh`) and a
//!    commit through the mount. A commit behind the head merges, and the
//!    merge brings the mount to the merged head in place, open files and all
//!    (live: the box saw the uploaded files after it).
//! 3. pull refused for another reason → **remount**: the box's pending
//!    changes committed through the mount first, then a detach with
//!    `commit=false` (nothing left to lose) and a fresh attach at the head.
//!
//! Afterwards the graph is read again (the mount must have nothing unseen)
//! and the paths the caller wrote ([`Expect`]) must still be at the head,
//! else they are reported lost. Every repair is a `mount.fresh` event.
use ptxp_api::boxes::DevBox;
use ptxp_api::sandbox::{self, MountReq};
use ptxp_api::volumes::{volume_segment, Volume};
use ptxp_api::{spec, ApiError, Ctx, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// One mount of a volume, as `GET /v1/volumes/:v/mounts` and
/// `GET /v1/sandboxes/:id/volumes` answer it (apps/api `serializeMount`).
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct MountRow {
    pub id: String,
    #[serde(default)]
    pub sandbox_id: String,
    #[serde(default)]
    pub volume_name: Option<String>,
    #[serde(default)]
    pub mount_path: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub share_effective: Option<String>,
    /// The share the mount asked for (`share`): a `node` request that runs
    /// private is remounted as a `node` request again.
    #[serde(default)]
    pub share: Option<String>,
    #[serde(default)]
    pub mounted_commit_id: Option<String>,
    #[serde(default)]
    pub base_commit_id: Option<String>,
    #[serde(default)]
    pub pinned_commit_id: Option<String>,
    #[serde(default)]
    pub dirty_bytes: u64,
    #[serde(default)]
    pub unflushed: bool,
}

/// The rows of a mounts answer (`{mounts: […]}`, `{rows: […]}` or a bare array).
pub fn parse_mounts(v: &Value) -> Vec<MountRow> {
    let rows = v.as_array().or_else(|| ["mounts", "rows", "data"].iter().find_map(|k| v.get(*k).and_then(|x| x.as_array())));
    rows.map(|a| a.iter().filter_map(|m| serde_json::from_value(m.clone()).ok()).collect()).unwrap_or_default()
}

/// One commit of `GET /v1/volumes/:v/commits?include_side=true`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CommitInfo {
    pub id: String,
    pub seq: Option<u64>,
    pub on_head: bool,
    /// `init`, `api`, `fast`, `merge`, …
    pub kind: String,
    /// The mount that wrote it (`author.mount_id`), None for the API.
    pub mount_id: Option<String>,
    pub merged_from: Vec<String>,
}

pub fn parse_commits(v: &Value) -> Vec<CommitInfo> {
    let rows = v.get("commits").and_then(|c| c.as_array()).or_else(|| v.as_array());
    rows.map(|a| {
        a.iter()
            .filter_map(|c| {
                Some(CommitInfo {
                    id: c.get("id")?.as_str()?.to_string(),
                    seq: c.get("seq").and_then(|s| s.as_u64()),
                    on_head: c.get("on_head").and_then(|s| s.as_bool()).unwrap_or(false),
                    kind: c.get("kind").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                    mount_id: c.pointer("/author/mount_id").and_then(|s| s.as_str()).map(String::from),
                    merged_from: c.get("merged_from").and_then(|m| m.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
                })
            })
            .collect()
    })
    .unwrap_or_default()
}

/// The head commits after `mounted` that mount `mount_id` did not write:
/// what it has not seen. None when `mounted` is not in `commits` (too old
/// for the page, or unknown): not provably current.
pub fn unseen(mount_id: &str, mounted: Option<&str>, commits: &[CommitInfo]) -> Option<Vec<String>> {
    let mounted = mounted.filter(|m| !m.is_empty())?;
    let at = commits.iter().find(|c| c.id == mounted && c.on_head)?.seq?;
    let by_id: HashMap<&str, &CommitInfo> = commits.iter().map(|c| (c.id.as_str(), c)).collect();
    let own = |id: &str| by_id.get(id).is_some_and(|c| c.mount_id.as_deref() == Some(mount_id));
    let mut out: Vec<(u64, String)> = commits
        .iter()
        .filter(|c| c.on_head && c.seq.is_some_and(|s| s > at))
        .filter(|c| {
            let mine = c.mount_id.as_deref() == Some(mount_id) || (c.kind == "merge" && !c.merged_from.is_empty() && c.merged_from.iter().all(|m| own(m)));
            !mine
        })
        .map(|c| (c.seq.unwrap_or(0), c.id.clone()))
        .collect();
    out.sort();
    Some(out.into_iter().map(|(_, id)| id).collect())
}

/// How a mount stands against the volume's head.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Freshness {
    /// Has seen every commit on the head.
    Current,
    /// The head has commits it never saw: a commit from it may merge badly.
    Stale,
    /// Node share: the mount shows the host's live replica, nothing to pull.
    Live,
    /// Read-only or pinned to a ref: it commits nothing, so it loses nothing.
    Inert,
    /// Not attached to a running box (parked, pending, pulling, unmounting).
    Detached,
}

pub fn freshness(m: &MountRow, head: &str, commits: &[CommitInfo]) -> Freshness {
    if m.state != "mounted" {
        return Freshness::Detached;
    }
    if m.share_effective.as_deref() == Some("node") {
        return Freshness::Live;
    }
    if m.read_only || m.pinned_commit_id.as_deref().is_some_and(|p| !p.is_empty()) {
        return Freshness::Inert;
    }
    if !head.is_empty() && m.mounted_commit_id.as_deref() == Some(head) {
        return Freshness::Current;
    }
    match unseen(&m.id, m.mounted_commit_id.as_deref(), commits) {
        Some(u) if u.is_empty() => Freshness::Current,
        _ => Freshness::Stale,
    }
}

/// What the guard did to one mount.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Repair {
    Nothing,
    Pull,
    /// Busy: a marker and a commit through the mount (merged to the head in place).
    Refresh,
    /// Commit through the mount, detach `commit=false`, attach fresh.
    Remount,
}

/// What follows a refused pull: busy → [`Repair::Refresh`] (never detach a
/// home under open files); anything else → [`Repair::Remount`].
pub fn after_refused_pull(code: Option<&str>) -> Repair {
    match code {
        Some("volume_busy") => Repair::Refresh,
        _ => Repair::Remount,
    }
}

/// One mount's outcome.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Fixed {
    pub sandbox_id: String,
    pub box_name: String,
    pub mount_id: String,
    pub before: Freshness,
    /// The repairs tried, in order.
    pub repairs: Vec<Repair>,
    /// Head commits it had not seen.
    pub unseen: usize,
    pub after: Freshness,
    pub head: String,
    pub ok: bool,
    pub ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// What the guard found and did on one volume.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct Report {
    pub volume: String,
    pub head: String,
    pub mounts: Vec<Fixed>,
    /// Paths the caller wrote that are not at the head afterwards.
    pub lost: Vec<String>,
}

impl Report {
    pub fn ok(&self) -> bool {
        self.lost.is_empty() && self.mounts.iter().all(|m| m.ok)
    }
    pub fn stale(&self) -> usize {
        self.mounts.iter().filter(|m| m.before == Freshness::Stale).count()
    }
    /// One line for a step or a verify row.
    pub fn line(&self) -> String {
        let stale = self.stale();
        let mut s = if self.mounts.is_empty() {
            "no box mounts it".to_string()
        } else if stale == 0 {
            format!("{} at head", plural(self.mounts.len(), "mount"))
        } else {
            let fixed = self.mounts.iter().filter(|m| m.before == Freshness::Stale && m.ok).count();
            format!("{fixed} of {stale} stale {} brought to head", if stale == 1 { "mount" } else { "mounts" })
        };
        if !self.lost.is_empty() {
            s.push_str(&format!(" · {} missing at head", plural(self.lost.len(), "written path")));
        }
        s
    }
}

fn plural(n: usize, w: &str) -> String {
    if n == 1 {
        format!("1 {w}")
    } else {
        format!("{n} {w}s")
    }
}

/// Paths a caller wrote that must survive the repair (checked at head).
#[derive(Clone, Debug, Default)]
pub struct Expect {
    pub paths: Vec<String>,
}

/// `GET /v1/volumes/:v/mounts`: every live mount of the volume.
pub async fn volume_mounts(ctx: &Ctx, volume: &str) -> anyhow::Result<Vec<MountRow>> {
    let v: Value = ctx.client.get(format!("/v1/volumes/{}/mounts", volume_segment(volume)?)).send().await?;
    Ok(parse_mounts(&v))
}

/// The newest 200 commits, side commits included.
pub async fn commits(ctx: &Ctx, volume: &str) -> anyhow::Result<Vec<CommitInfo>> {
    let v: Value = ctx.client.get(format!("/v1/volumes/{}/commits", volume_segment(volume)?)).query("limit", 200).query("include_side", "true").send().await?;
    Ok(parse_commits(&v))
}

/// The head, the graph and the mounts, read at once.
async fn state(ctx: &Ctx, vol: &str) -> anyhow::Result<(String, Vec<CommitInfo>, Vec<MountRow>)> {
    let (v, c, m) = tokio::join!(Volume::get(&ctx.client, vol), commits(ctx, vol), volume_mounts(ctx, vol));
    Ok((v?.data.head_commit_id, c?, m?))
}

/// Commit the box's own pending changes through the mount (waited for).
pub async fn commit_mount(ctx: &Ctx, b: &DevBox, mount_id: &str) -> Result<Value, ApiError> {
    ctx.client
        .for_origin(b.api_url.as_deref())
        .post(format!("/v1/sandboxes/{}/volumes/{}/commit", b.id, mount_id))
        .json(&serde_json::json!({ "wait": true }))
        .timeout(Duration::from_secs(150))
        .retry_refused(Duration::from_secs(60))
        .send()
        .await
}

/// `…/pull`: the mount re-pointed at the head (`volume_busy` under open files).
pub async fn pull_mount(ctx: &Ctx, b: &DevBox, mount_id: &str) -> Result<Value, ApiError> {
    ctx.client
        .for_origin(b.api_url.as_deref())
        .post(format!("/v1/sandboxes/{}/volumes/{}/pull", b.id, mount_id))
        .json(&serde_json::json!({}))
        .timeout(Duration::from_secs(150))
        .send()
        .await
}

/// The marker a refresh writes (dev's, so box setup's chown has nothing to do).
pub fn refresh_script(mount_path: &str) -> String {
    let d = ptxp_api::exec::sh_quote(&format!("{}/.pt", mount_path.trim_end_matches('/')));
    format!("mkdir -p {d} && date +%s%N > {d}/.fresh && chown -R 1000:1000 {d} 2>/dev/null; sync")
}

async fn refresh(ctx: &Ctx, b: &DevBox, m: &MountRow) -> anyhow::Result<()> {
    let r = ptxp_api::exec::exec(ctx, b, &refresh_script(&m.mount_path), Duration::from_secs(30)).await?;
    anyhow::ensure!(r.ok(), "the refresh marker: {}", r.tail(200));
    commit_mount(ctx, b, &m.id).await?;
    Ok(())
}

/// Commit, detach without a commit, attach again: a mount at the head.
pub async fn remount(ctx: &Ctx, b: &DevBox, m: &MountRow, volume: &str) -> anyhow::Result<()> {
    commit_mount(ctx, b, &m.id).await?;
    sandbox::detach_mount(ctx, b, &m.id, false).await?;
    // A detach can answer 202 while the host still unmounts: wait it out.
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(90) {
        let v: Value = c.get(format!("/v1/sandboxes/{}/volumes", b.id)).send().await?;
        if !parse_mounts(&v).iter().any(|x| x.id == m.id || x.mount_path == m.mount_path) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    sandbox::attach_mount(ctx, b, &remount_req(m, volume)).await?;
    Ok(())
}

/// The attach a remount sends: the share the mount asked for, so a `node`
/// request that ran private asks `node` again (falling back to private).
pub fn remount_req(m: &MountRow, volume: &str) -> MountReq {
    if m.share.as_deref() == Some("node") {
        MountReq::node(volume, m.mount_path.clone())
    } else {
        MountReq::private(volume, m.mount_path.clone())
    }
}

/// Every private read/write mount of `volume` on a running box, brought to
/// the head; then `expect`'s paths checked at the head. `boxes` names the
/// sandboxes it knows (others are looked up by id).
pub async fn ensure_fresh(ctx: &Ctx, volume: &str, boxes: &[DevBox], expect: &Expect) -> anyhow::Result<Report> {
    let vol = Volume::get(&ctx.client, volume).await?;
    let (head, graph, mounts) = state(ctx, vol.id()).await?;
    let mut rep = Report { volume: vol.name().to_string(), head: head.clone(), ..Default::default() };
    for m in mounts {
        let before = freshness(&m, &head, &graph);
        if before == Freshness::Detached {
            continue;
        }
        let n_unseen = unseen(&m.id, m.mounted_commit_id.as_deref(), &graph).map_or(usize::MAX, |u| u.len());
        let fixed = |box_name: String, repairs: Vec<Repair>, after: Freshness, head: String, ms: u64, error: Option<String>| Fixed {
            sandbox_id: m.sandbox_id.clone(),
            box_name,
            mount_id: m.id.clone(),
            before,
            repairs,
            unseen: if before == Freshness::Stale { n_unseen } else { 0 },
            after,
            head,
            ok: after != Freshness::Stale && error.is_none(),
            ms,
            error,
        };
        if before != Freshness::Stale {
            rep.mounts.push(fixed(boxes.iter().find(|b| b.id == m.sandbox_id).map_or_else(|| m.sandbox_id.clone(), |b| b.name.clone()), vec![], before, head.clone(), 0, None));
            continue;
        }
        let t0 = Instant::now();
        let b = match boxes.iter().find(|b| b.id == m.sandbox_id) {
            Some(b) => Ok(b.clone()),
            None => ptxp_api::boxes::get(ctx, &m.sandbox_id).await,
        };
        let b = match b {
            Ok(b) => b,
            Err(e) => {
                rep.mounts.push(fixed(m.sandbox_id.clone(), vec![], before, head.clone(), 0, Some(e.to_string())));
                continue;
            }
        };
        let mut repairs = vec![Repair::Pull];
        let mut err: Option<String> = None;
        if let Err(e) = pull_mount(ctx, &b, &m.id).await {
            let next = after_refused_pull(e.code());
            repairs.push(next);
            let r = match next {
                Repair::Refresh => refresh(ctx, &b, &m).await,
                _ => remount(ctx, &b, &m, vol.id()).await,
            };
            err = r.err().map(|e| format!("{e:#}"));
        }
        // Read again: the mount (a remount has a new id) must have nothing unseen.
        let (now_head, now_graph, now_mounts) = state(ctx, vol.id()).await.unwrap_or_else(|_| (head.clone(), graph.clone(), vec![]));
        let after = now_mounts
            .iter()
            .filter(|x| x.sandbox_id == m.sandbox_id && x.mount_path == m.mount_path)
            .map(|x| freshness(x, &now_head, &now_graph))
            .min_by_key(|f| (*f == Freshness::Stale) as u8 * 2 + (*f == Freshness::Detached) as u8)
            .unwrap_or(Freshness::Detached);
        if after == Freshness::Stale && err.is_none() {
            err = Some("still behind the head".into());
        }
        let fx = fixed(b.name.clone(), repairs, after, now_head.clone(), t0.elapsed().as_millis() as u64, err);
        record(&fx, vol.name());
        rep.head = now_head;
        rep.mounts.push(fx);
    }
    if !expect.paths.is_empty() {
        rep.lost = missing_at_head(&vol, &expect.paths).await;
    }
    Ok(rep)
}

/// The paths of `want` the head does not have. A read that failed says
/// nothing about the file, so only a clean "not found" counts as lost.
/// A few paths are read one by one; more, with one listing of the volume.
pub async fn missing_at_head(vol: &Volume, want: &[String]) -> Vec<String> {
    use futures_util::StreamExt;
    if want.len() > 24 {
        let Ok(all) = vol.list("/", true).await else { return Vec::new() };
        let have: std::collections::HashSet<&str> = all.iter().map(|e| e.path.trim_start_matches('/')).collect();
        return want.iter().filter(|p| !have.contains(p.trim_start_matches('/'))).cloned().collect();
    }
    futures_util::stream::iter(want.iter().cloned())
        .map(|p| async move { matches!(vol.read_opt(&p).await, Ok(None)).then_some(p) })
        .buffer_unordered(16)
        .filter_map(|x| async move { x })
        .collect()
        .await
}

fn record(f: &Fixed, volume: &str) {
    // `pull+refresh`: the metrics scrubber keeps words, never arrays.
    let repairs: Vec<String> = f.repairs.iter().filter_map(|r| serde_json::to_value(r).ok()).filter_map(|v| v.as_str().map(String::from)).collect();
    let mut e = ptxp_metrics::Event::new("mount.fresh", f.ms, f.ok)
        .on_box(&f.box_name, &f.sandbox_id, None)
        .attr("volume", volume)
        .attr("repairs", repairs.join("+"))
        .attr("unseen", f.unseen.min(1_000_000) as u64)
        .attr("after", serde_json::to_value(f.after).unwrap_or(Value::Null));
    if !f.ok {
        e = e.error_code(if f.after == Freshness::Stale { "still_stale" } else { "repair_failed" });
    }
    ptxp_metrics::record(e);
}

/// Every mount of `volume` as it stands, nothing repaired (`ptxp verify`'s check).
pub async fn inspect(ctx: &Ctx, volume: &str) -> anyhow::Result<Report> {
    let (head, graph, mounts) = state(ctx, volume).await?;
    let mut rep = Report { volume: volume.to_string(), head: head.clone(), ..Default::default() };
    for m in mounts {
        let f = freshness(&m, &head, &graph);
        if f == Freshness::Detached {
            continue;
        }
        let n = if f == Freshness::Stale { unseen(&m.id, m.mounted_commit_id.as_deref(), &graph).map_or(usize::MAX, |u| u.len()) } else { 0 };
        rep.mounts.push(Fixed { sandbox_id: m.sandbox_id.clone(), box_name: m.sandbox_id.clone(), mount_id: m.id.clone(), before: f, repairs: vec![], unseen: n, after: f, head: head.clone(), ok: f != Freshness::Stale, ms: 0, error: None });
    }
    Ok(rep)
}

/// The verify row: `Home mounts current`.
pub const ROW: &str = "Home mounts current";

pub async fn check_row(ctx: &Ctx, b: &DevBox) -> crate::doctor::CheckResult {
    let (ok, detail) = match inspect(ctx, &b.home_volume()).await {
        Ok(r) if r.stale() == 0 => (true, r.line()),
        Ok(r) => (false, format!("{} of {} behind the head: a commit from a stale mount can lose files", r.stale(), plural(r.mounts.len(), "mount"))),
        // Not read is not stale: the row says so and passes.
        Err(e) => (true, format!("not read: {}", crate::ui::short(&e))),
    };
    crate::doctor::CheckResult { check: ROW.into(), ok, detail, fix: "ptxp verify --fix (pulls, or refreshes in place)".into() }
}

/// The guard after an API write to the home `home`, over the boxes on it.
pub async fn after_home_write(ctx: &Ctx, home: &str, expect: &Expect) -> anyhow::Result<Report> {
    let boxes = ptxp_api::boxes::list(ctx).await.unwrap_or_default();
    ensure_fresh(ctx, home, &boxes, expect).await
}

/// `spec::HOME_MOUNT` rows only.
pub fn home_rows(rows: &[MountRow]) -> Vec<&MountRow> {
    rows.iter().filter(|m| m.mount_path == spec::HOME_MOUNT).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(state: &str, share: &str, commit: Option<&str>) -> MountRow {
        MountRow { id: "vm_1".into(), sandbox_id: "sbx_1".into(), mount_path: "/home/dev".into(), state: state.into(), share_effective: Some(share.into()), mounted_commit_id: commit.map(String::from), ..Default::default() }
    }

    #[test]
    fn remount_asks_the_share_the_mount_asked() {
        let mut m = row("mounted", "private", Some("vc_1"));
        let r = serde_json::to_value(remount_req(&m, "vol_1")).unwrap();
        assert_eq!(r, json!({"volume":"vol_1","mount_path":"/home/dev","read_only":false,"share":"private"}));
        m.share = Some("node".into());
        let r = serde_json::to_value(remount_req(&m, "vol_1")).unwrap();
        assert_eq!(r, json!({"volume":"vol_1","mount_path":"/home/dev","read_only":false,"share":"node","share_fallback":"private"}));
    }

    fn c(id: &str, seq: Option<u64>, kind: &str, mount: Option<&str>, merged: &[&str]) -> CommitInfo {
        CommitInfo { id: id.into(), seq, on_head: seq.is_some(), kind: kind.into(), mount_id: mount.map(String::from), merged_from: merged.iter().map(|s| s.to_string()).collect() }
    }

    /// The graph the live diagnostic printed (2026-10-26): attach at 2, the
    /// mount's own fast commits 3 and 4, an API upload 5, then the mount's
    /// stale commit merged (6).
    fn live_graph() -> Vec<CommitInfo> {
        vec![
            c("vc_1", Some(1), "init", None, &[]),
            c("vc_2", Some(2), "api", None, &[]),
            c("vc_3", Some(3), "fast", Some("vm_1"), &[]),
            c("vc_4", Some(4), "fast", Some("vm_1"), &[]),
            c("vc_5", Some(5), "api", None, &[]),
            c("vc_side", None, "side", Some("vm_1"), &[]),
            c("vc_6", Some(6), "merge", None, &["vc_side"]),
        ]
    }

    #[test]
    fn the_mounts_own_commits_are_seen_and_an_api_write_is_not() {
        let g = live_graph();
        // Before the upload: mounted_commit_id stayed on the attach commit while the head moved by its own commits.
        assert_eq!(unseen("vm_1", Some("vc_2"), &g[..4]), Some(vec![]));
        assert_eq!(freshness(&row("mounted", "private", Some("vc_2")), "vc_4", &g[..4]), Freshness::Current);
        // After the upload: one commit it never saw.
        assert_eq!(unseen("vm_1", Some("vc_2"), &g[..5]), Some(vec!["vc_5".to_string()]));
        assert_eq!(freshness(&row("mounted", "private", Some("vc_2")), "vc_5", &g[..5]), Freshness::Stale);
        // After its merge the platform names the merge's parent: its own merge on top is seen.
        assert_eq!(unseen("vm_1", Some("vc_5"), &g), Some(vec![]));
        assert_eq!(freshness(&row("mounted", "private", Some("vc_5")), "vc_6", &g), Freshness::Current);
        // Another mount's merge is not its own.
        let mut other = g.clone();
        other.push(c("vc_side2", None, "side", Some("vm_2"), &[]));
        other.push(c("vc_7", Some(7), "merge", None, &["vc_side2"]));
        assert_eq!(unseen("vm_1", Some("vc_5"), &other), Some(vec!["vc_7".to_string()]));
        // A merge whose side commit is not in the page is not provably its own.
        let lost_side = vec![c("vc_5", Some(5), "api", None, &[]), c("vc_6", Some(6), "merge", None, &["vc_gone"])];
        assert_eq!(unseen("vm_1", Some("vc_5"), &lost_side), Some(vec!["vc_6".to_string()]));
    }

    #[test]
    fn a_mount_not_provably_current_is_stale() {
        let g = live_graph();
        assert_eq!(unseen("vm_1", None, &g), None);
        assert_eq!(unseen("vm_1", Some("vc_older_than_the_page"), &g), None);
        assert_eq!(freshness(&row("mounted", "private", None), "vc_6", &g), Freshness::Stale);
        assert_eq!(freshness(&row("mounted", "private", Some("vc_6")), "vc_6", &[]), Freshness::Current, "at the head needs no graph");
    }

    #[test]
    fn node_shared_read_only_pinned_and_parked_mounts_need_nothing() {
        let g = live_graph();
        assert_eq!(freshness(&row("mounted", "node", Some("vc_1")), "vc_6", &g), Freshness::Live);
        assert_eq!(freshness(&row("parked", "private", Some("vc_1")), "vc_6", &g), Freshness::Detached);
        assert_eq!(freshness(&row("pulling", "private", Some("vc_1")), "vc_6", &g), Freshness::Detached);
        let mut ro = row("mounted", "private", Some("vc_1"));
        ro.read_only = true;
        assert_eq!(freshness(&ro, "vc_6", &g), Freshness::Inert);
        let mut pinned = row("mounted", "private", Some("vc_1"));
        pinned.pinned_commit_id = Some("vc_1".into());
        assert_eq!(freshness(&pinned, "vc_6", &g), Freshness::Inert);
    }

    #[test]
    fn a_busy_mount_is_refreshed_in_place_never_detached() {
        assert_eq!(after_refused_pull(Some("volume_busy")), Repair::Refresh);
        assert_eq!(after_refused_pull(Some("sandbox_not_running")), Repair::Remount);
        assert_eq!(after_refused_pull(None), Repair::Remount);
        let s = refresh_script("/home/dev");
        assert!(s.contains("'/home/dev/.pt'/.fresh") && s.contains("sync"), "{s}");
    }

    #[test]
    fn mounts_and_commits_parse_from_the_api_shapes() {
        let one = json!({"id":"vm_1","sandbox_id":"sbx_1","volume_name":"home","mount_path":"/home/dev","read_only":false,"state":"mounted","share_effective":"private","mounted_commit_id":"vc_1","base_commit_id":"vc_1","dirty_bytes":12,"unflushed":false,"generation":3});
        for v in [json!({"mounts":[one.clone()]}), json!({"rows":[one.clone()]}), json!([one.clone()])] {
            let rs = parse_mounts(&v);
            assert_eq!((rs.len(), rs[0].mounted_commit_id.as_deref(), rs[0].dirty_bytes), (1, Some("vc_1"), 12));
        }
        assert!(parse_mounts(&json!({"x":1})).is_empty());
        assert_eq!(home_rows(&parse_mounts(&json!([one, {"id":"vm_2","mount_path":"/work"}]))).len(), 1);
        let cs = parse_commits(&json!({"commits":[
            {"id":"vc_6","seq":6,"on_head":true,"kind":"merge","author":{"id":null,"kind":"system","mount_id":null},"merged_from":["vc_s"]},
            {"id":"vc_s","seq":null,"on_head":false,"kind":"side","author":{"id":"sbx_1","kind":"sandbox","mount_id":"vm_1"},"merged_from":[]}
        ]}));
        assert_eq!(cs, vec![c("vc_6", Some(6), "merge", None, &["vc_s"]), c("vc_s", None, "side", Some("vm_1"), &[])]);
    }

    #[test]
    fn the_report_line_says_what_was_stale_and_what_went_missing() {
        let mut r = Report { volume: "home".into(), head: "vc_2".into(), ..Default::default() };
        assert_eq!(r.line(), "no box mounts it");
        let f = |before, ok| Fixed { sandbox_id: "s".into(), box_name: "main".into(), mount_id: "vm".into(), before, repairs: vec![Repair::Pull], unseen: 1, after: Freshness::Current, head: "vc_2".into(), ok, ms: 1, error: None };
        r.mounts = vec![f(Freshness::Current, true), f(Freshness::Live, true)];
        assert_eq!(r.line(), "2 mounts at head");
        assert!(r.ok());
        r.mounts.push(f(Freshness::Stale, true));
        r.mounts.push(f(Freshness::Stale, false));
        assert_eq!(r.line(), "1 of 2 stale mounts brought to head");
        assert!(!r.ok());
        r.mounts.pop();
        r.lost = vec!["/a".into()];
        assert_eq!(r.line(), "1 of 1 stale mount brought to head · 1 written path missing at head");
        assert!(!r.ok());
    }
}

#[cfg(test)]
#[path = "fresh_live.rs"]
mod live;
