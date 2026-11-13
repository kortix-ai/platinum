//! Port of packages/sdk-ts/src/volumes.ts: the files API and the
//! missing-blocks upload (plan → PUT only the blocks the org lacks → commit).
//!
//! An upload hashes every file in 1 MiB blocks (on every core, with a hash
//! cache so a re-run reads only changed files), plans the batch, sends the
//! blocks the server names missing (16 in flight, fewer on a slow link, up
//! to 4× as many while they are small; each retried on its own, deflated when
//! the plan's gateway takes it and that saves 10 %), and commits. A lost plan (a gateway restart) is
//! planned again while it makes progress; blocks named missing at commit are
//! resent; a failed upload cancels its plan so it holds no slot.
use super::metrics::Span;
use super::{ApiError, Bytes, Client, Result, Value};
use futures_util::StreamExt;
use ptxp_ui::Sink;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Block size and upload chunk: 1 MiB.
pub const BLOCK_SIZE: usize = 1_048_576;
/// Largest body `write` sends as one request; bigger goes through `upload`.
/// One request has to finish inside the edge's ~100 s origin timeout, which
/// 8 MiB does down to ~100 KB/s.
pub const MAX_PUT_BYTES: usize = 8 * 1_048_576;
pub const PLAN_MAX_FILES: usize = 10_000;
pub const PLAN_MAX_BLOCKS: usize = 1_000_000;
pub const BLOCK_PUT_CONCURRENCY: usize = 16;
/// Attempts per block (and per refused plan or commit call) before an upload gives up.
pub const UPLOAD_RETRIES: u32 = 8;
pub const COMMIT_RETRIES: u32 = 3;
/// Tries of a block the API says has no volume (it had one at plan time).
const VANISHED_RETRIES: u32 = 4;
/// How long a plan waits, in all, for one of the org's upload slots.
pub const PLAN_WAIT_BUDGET: Duration = Duration::from_secs(600);
/// Blocks in flight before the link's speed is known.
pub const SLOW_START_BLOCKS: usize = 4;
/// Aim for each block to take about this long, so a slow link runs fewer at once.
pub const TARGET_BLOCK: Duration = Duration::from_secs(20);
pub const BLOCK_TIMEOUT_MIN: Duration = Duration::from_secs(60);
pub const BLOCK_TIMEOUT_MAX: Duration = Duration::from_secs(300);
const LONG_CALL: Duration = Duration::from_secs(180);
/// Files hashed at once when the machine does not say how many cores it has.
const HASH_THREADS: usize = 8;
/// Small blocks (a home's session logs and configs) are a round trip each,
/// not bytes: up to this many times the width while they average under 1 MiB.
pub const SMALL_BLOCK_WIDTH: usize = 4;
/// The block encoding a plan may name (`codecs`), as apps/web sends it.
pub const CODEC_DEFLATE_RAW: &str = "deflate-raw";
/// Blocks below this go raw: the round trip, not the bytes, is their cost.
const DEFLATE_MIN: usize = 4096;

#[derive(Clone, Debug, serde::Deserialize)]
pub struct VolumeData {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub head_commit_id: String,
    #[serde(default)]
    pub logical_bytes: u64,
    #[serde(default)]
    pub file_count: u64,
    #[serde(default)]
    pub sync_mode: Option<String>,
    #[serde(default)]
    pub live_mounts: u64,
    /// Where it lives: boxes that mount it are placed there.
    #[serde(default)]
    pub region: Option<String>,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct Limits {
    #[serde(default)]
    pub node_share: Option<bool>,
    #[serde(default)]
    pub max_bytes_per_volume: Option<u64>,
    #[serde(default)]
    pub max_mounts_per_sandbox: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct CommitResult {
    #[serde(default)]
    pub commit_id: String,
    /// `fast`, `merged`, `queued`, `noop`.
    #[serde(default)]
    pub outcome: String,
    #[serde(default)]
    pub head_commit_id: String,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Entry {
    pub path: String,
    /// `file`, `dir`, `symlink`, `other`.
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub size: u64,
    /// Unix ms.
    #[serde(default)]
    pub mtime: u64,
}

pub async fn limits(client: &Client) -> Result<Limits> {
    client.get("/v1/volumes/limits").send().await
}

/// A volume name or id, checked for use as one URL segment.
pub fn volume_segment(name_or_id: &str) -> Result<&str> {
    if is_volume_id(name_or_id) || is_volume_name(name_or_id) {
        return Ok(name_or_id);
    }
    Err(ApiError::Invalid(format!("invalid volume name {name_or_id:?}: names are 1-63 of [A-Za-z0-9._-], starting with a letter or digit")))
}

fn is_volume_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 63 && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(c))
}

/// `vol_` + 26 Crockford base32 characters.
fn is_volume_id(s: &str) -> bool {
    s.strip_prefix("vol_").is_some_and(|r| r.len() == 26 && r.bytes().all(|c| c.is_ascii_digit() || (c.is_ascii_uppercase() && !b"ILOU".contains(&c))))
}

fn abs_path<'a>(p: &'a str, label: &str) -> Result<&'a str> {
    if !p.starts_with('/') || p.contains('\0') {
        return Err(ApiError::Invalid(format!("{label} must be an absolute path, got {p:?}")));
    }
    Ok(p)
}

/// An id the server handed us, as one path segment.
fn id_segment(s: &str, label: &str) -> Result<String> {
    if s.is_empty() || !s.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)) {
        return Err(ApiError::Decode(label.into(), format!("not an id: {s:?}")));
    }
    Ok(s.to_string())
}

/// `commit_failed` (retryable) sent again with backoff, a few times.
async fn with_commit_retry<T, F, Fut>(mut f: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let mut attempt = 0;
    loop {
        match f().await {
            Err(e) if e.is_commit_failed() && attempt < COMMIT_RETRIES => {
                let hinted = e.hinted_wait().unwrap_or_default();
                tokio::time::sleep(hinted.max(Duration::from_millis(500 << attempt))).await;
                attempt += 1;
            }
            r => return r,
        }
    }
}

/// A volume handle; calls address it by id.
#[derive(Clone)]
pub struct Volume {
    client: Client,
    pub data: VolumeData,
}

impl std::fmt::Debug for Volume {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Volume").field("data", &self.data).finish()
    }
}

impl Volume {
    /// Get or create (`PUT /v1/volumes/:name`).
    pub async fn open(client: &Client, name: &str) -> Result<Volume> {
        // An id can only name an existing volume: a missing one is a 404, not a create.
        if is_volume_id(name) {
            return Volume::get(client, name).await;
        }
        let data = client.put(format!("/v1/volumes/{}", volume_segment(name)?)).json(&serde_json::json!({})).send().await?;
        Ok(Volume { client: client.clone(), data })
    }
    pub async fn get(client: &Client, name_or_id: &str) -> Result<Volume> {
        let data = client.get(format!("/v1/volumes/{}", volume_segment(name_or_id)?)).send().await?;
        Ok(Volume { client: client.clone(), data })
    }
    /// A handle from data already in hand (no request).
    pub fn from_data(client: &Client, data: VolumeData) -> Volume {
        Volume { client: client.clone(), data }
    }
    pub fn id(&self) -> &str {
        &self.data.id
    }
    pub fn name(&self) -> &str {
        &self.data.name
    }
    pub fn client(&self) -> &Client {
        &self.client
    }
    fn base(&self) -> Result<String> {
        Ok(format!("/v1/volumes/{}", volume_segment(&self.data.id)?))
    }

    /// A file's bytes at head; a broken body resumes with a range.
    ///
    /// The server sends the exact length in `X-Pt-Content-Length` and the
    /// commit it read in `X-Pt-Commit`: a cut or short body is resumed with
    /// a Range against that commit (packages/sdk-ts/src/download.ts), so all
    /// bytes come from one version and a truncated file never reads as whole.
    pub async fn read(&self, path: &str) -> Result<Bytes> {
        abs_path(path, "path")?;
        let route = format!("{}/files/content", self.base()?);
        let what = format!("GET {route}");
        let first = self.client.get(&route).query("path", path).header("accept", "*/*").timeout(Duration::from_secs(60)).send_raw().await?;
        let header = |r: &reqwest::Response, k: &str| r.headers().get(k).and_then(|v| v.to_str().ok()).map(String::from);
        let expected: Option<u64> = header(&first, "x-pt-content-length").and_then(|v| v.parse().ok());
        let commit = header(&first, "x-pt-commit");
        let mut buf = Vec::with_capacity(expected.unwrap_or(0).min(64 << 20) as usize);
        let mut res = first;
        // Resumes in a row with no bytes gained between them.
        let mut resumes = 0u32;
        loop {
            let before = buf.len();
            let mut why = match drain(res, &mut buf, expected).await {
                Ok(()) => match expected {
                    Some(n) if (buf.len() as u64) < n => format!("the body ended after {} of {n} bytes", buf.len()),
                    _ => return Ok(Bytes::from(buf)),
                },
                Err(e) => e,
            };
            if buf.len() > before {
                resumes = 0;
            }
            let (Some(n), Some(commit)) = (expected, commit.as_deref()) else {
                return Err(ApiError::Connection(what, why));
            };
            res = loop {
                if resumes >= 5 {
                    return Err(ApiError::Connection(what, format!("{why} (resumed {resumes} times)")));
                }
                if resumes > 0 {
                    tokio::time::sleep(Duration::from_secs(u64::from(resumes))).await;
                }
                resumes += 1;
                let got = buf.len() as u64;
                let r = self
                    .client
                    .get(&route)
                    .query("path", path)
                    .query("at", commit)
                    .header("accept", "*/*")
                    .header("range", format!("bytes={got}-{}", n - 1))
                    .timeout(Duration::from_secs(60))
                    .no_retry()
                    .send_raw()
                    .await;
                match r {
                    Ok(r) => {
                        let left: Option<u64> = header(&r, "x-pt-content-length").and_then(|v| v.parse().ok());
                        if r.status().as_u16() != 206 || left != Some(n - got) {
                            return Err(ApiError::Connection(what, format!("{why}, and resuming it answered {} with {left:?} bytes", r.status().as_u16())));
                        }
                        break r;
                    }
                    Err(e) if e.is_transient() => why = format!("{why}; resuming failed: {e}"),
                    Err(e) => return Err(e),
                }
            };
        }
    }

    /// [`Volume::read`], with a missing file as None.
    pub async fn read_opt(&self, path: &str) -> Result<Option<Bytes>> {
        match self.read(path).await {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.is_not_found() && e.code() != Some("volume_not_found") => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// One file as one commit; over [`MAX_PUT_BYTES`] it goes through [`Volume::upload`].
    pub async fn write(&self, path: &str, data: Bytes, mode: Option<u32>) -> Result<CommitResult> {
        abs_path(path, "path")?;
        if data.len() > MAX_PUT_BYTES {
            let mut up = Uploader::new();
            up.bytes(data, path, mode.unwrap_or(0o644));
            let r = self.upload(up, UploadOpts::default(), &ptxp_ui::Quiet).await.map_err(|e| match e.downcast::<ApiError>() {
                Ok(a) => a,
                Err(e) => ApiError::Invalid(e.to_string()),
            })?;
            return Ok(r.commits.last().cloned().unwrap_or_default());
        }
        let route = format!("{}/files/content", self.base()?);
        // Safe to send again: an overwrite of the same bytes.
        with_commit_retry(|| {
            self.client
                .put(&route)
                .query("path", path)
                .query("overwrite", "true")
                .query_opt("mode", mode.map(octal))
                .bytes(data.clone())
                .timeout(LONG_CALL)
                .send::<CommitResult>()
        })
        .await
    }

    /// Every entry under `path` (all pages, all read at the first page's commit).
    pub async fn list(&self, path: &str, recursive: bool) -> Result<Vec<Entry>> {
        abs_path(path, "path")?;
        let route = format!("{}/files", self.base()?);
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        let mut at: Option<String> = None;
        loop {
            let v: Value = self
                .client
                .get(&route)
                .query("path", path)
                .query_opt("recursive", recursive.then_some("true"))
                // The server's largest page: a home of 17k files in two.
                .query("limit", 10_000)
                .query_opt("at", at.as_deref())
                .query_opt("cursor", cursor.as_deref())
                .send()
                .await?;
            if let Some(es) = v.get("entries").and_then(|e| e.as_array()) {
                out.extend(es.iter().filter_map(|e| serde_json::from_value::<Entry>(e.clone()).ok()));
            }
            cursor = v.get("next_cursor").and_then(|c| c.as_str()).filter(|c| !c.is_empty()).map(String::from);
            if cursor.is_none() {
                return Ok(out);
            }
            if at.is_none() {
                at = v.get("commit_id").and_then(|c| c.as_str()).filter(|c| !c.is_empty()).map(String::from);
            }
        }
    }

    pub async fn remove(&self, path: &str, recursive: bool) -> Result<CommitResult> {
        abs_path(path, "path")?;
        let route = format!("{}/files", self.base()?);
        with_commit_retry(|| self.client.delete(&route).query("path", path).query_opt("recursive", recursive.then_some("true")).send::<CommitResult>()).await
    }

    /// Delete the volume (refused with `volume_busy` while it is mounted).
    pub async fn delete(&self) -> Result<()> {
        match self.client.delete(self.base()?).query("missing_ok", "true").send_unit().await {
            Err(e) if e.is_not_found() => Ok(()),
            r => r,
        }
    }

    /// Cancel an upload plan: frees its slot and its reserved bytes. Best
    /// effort, never retried for long.
    pub async fn cancel_upload(&self, upload_id: &str) {
        if let Ok(base) = self.base() {
            let _ = self.client.delete(format!("{base}/files/upload/{upload_id}")).timeout(Duration::from_secs(15)).no_retry().send_unit().await;
        }
    }

    /// Many files, one commit per ≤10k files, sending only the blocks the
    /// org lacks. Blocks are retried on their own (timeouts, cuts, 429,
    /// 5xx) and paced to the link ([`Pacer`]); a lost plan (404) is planned
    /// again; a failed upload cancels its plan. Progress: bytes sent of
    /// bytes missing.
    pub async fn upload(&self, up: Uploader, opts: UploadOpts, sink: &dyn Sink) -> anyhow::Result<UploadResult> {
        let mut span = Span::start("upload");
        span.attr("files", up.files.len() as u64);
        let r = self.upload_inner(up, opts, sink, &mut span).await;
        if let Ok(x) = &r {
            span.bytes(x.uploaded_bytes).attr("blocks", x.uploaded_blocks);
        }
        self.client.record(span.end_with(&r));
        r
    }

    async fn upload_inner(&self, mut up: Uploader, opts: UploadOpts, sink: &dyn Sink, span: &mut Span) -> anyhow::Result<UploadResult> {
        let base = self.base()?;
        let planned_files = up.files.len();
        let mut t_list = Duration::ZERO;
        if opts.skip_unchanged && !up.files.is_empty() {
            let tl = Instant::now();
            sink.status(&format!("comparing {} files with {}", up.files.len(), self.name()));
            // A listing that fails costs nothing: everything is planned.
            if let Ok(entries) = self.list("/", true).await {
                let have: HashMap<&str, (u64, u64)> = entries.iter().filter(|e| e.kind == "file").map(|e| (e.path.as_str(), (e.size, e.mtime))).collect();
                up.files.retain(|f| !matches!(f.source, Source::Path { .. }) || !unchanged(have.get(f.dst.as_str()), f.size, f.mtime_ms));
            }
            t_list = tl.elapsed();
            span.attr("skipped", (planned_files - up.files.len()) as u64);
            if up.files.is_empty() && up.dirs.is_empty() {
                span.phase_took("list", t_list);
                let head = Volume::get(&self.client, self.id()).await.map(|v| v.data.head_commit_id).unwrap_or_default();
                return Ok(UploadResult {
                    files: planned_files,
                    skipped: planned_files,
                    phases: UploadPhases { list_ms: t_list.as_millis() as u64, ..UploadPhases::default() },
                    head_commit_id: head,
                    ..UploadResult::default()
                });
            }
        }
        let mut seen = HashSet::with_capacity(up.files.len());
        for f in &up.files {
            abs_path(&f.dst, "dst")?;
            if !seen.insert(f.dst.as_str()) {
                return Err(ApiError::Invalid(format!("{} appears twice in one upload", f.dst)).into());
            }
        }
        for d in &up.dirs {
            abs_path(d, "dst")?;
        }
        let mut files = Arc::new(up.files);
        let concurrency = opts.concurrency.max(1);
        let pacer = Shared::new(concurrency);
        let cache = Arc::new(Mutex::new(opts.hash_cache.as_deref().map(HashCache::load).unwrap_or_default()));
        let sent_blocks = AtomicU64::new(0);
        let sent_bytes = AtomicU64::new(0);
        let wire = Wire::default();
        let mut missing_total = 0u64;
        let mut commits = Vec::new();
        let (mut t_hash, mut t_plan, mut t_blocks, mut t_commit) = (Duration::ZERO, Duration::ZERO, Duration::ZERO, Duration::ZERO);
        let ranges = batches(&files);
        let n_batches = ranges.len();
        let gone: Mutex<HashSet<usize>> = Mutex::new(HashSet::new());
        // Files whose bytes no longer match the hashes they were planned with,
        // and how often each was hashed again.
        let changed: Mutex<HashSet<usize>> = Mutex::new(HashSet::new());
        let mut rehashed: HashMap<usize, u32> = HashMap::new();

        for (i, range) in ranges.into_iter().enumerate() {
            let t0 = Instant::now();
            let n = range.len();
            if n > 0 {
                sink.status(&if n_batches > 1 { format!("hashing {n} files ({}/{n_batches})", i + 1) } else { format!("hashing {n} files") });
            }
            let mut hashes = {
                let files = files.clone();
                let cache = cache.clone();
                let range = range.clone();
                tokio::task::spawn_blocking(move || hash_all(&files[range], &cache)).await??
            };
            if let Some(p) = &opts.hash_cache {
                let c = cache.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let p = p.clone();
                let _ = tokio::task::spawn_blocking(move || c.save(&p)).await;
            }
            t_hash += t0.elapsed();
            for (k, h) in hashes.iter().enumerate() {
                if h.is_none() {
                    gone.lock().unwrap_or_else(|e| e.into_inner()).insert(range.start + k);
                }
            }

            // The plan without the files that vanished; where each block's
            // bytes live, so a missing sha can be read back.
            let build = |files: &[Planned], hashes: &[Option<Vec<String>>], gone: &HashSet<usize>| {
                let mut where_: HashMap<String, (usize, u64, usize)> = HashMap::new();
                let mut plan_files = Vec::with_capacity(n);
                for (k, blocks) in hashes.iter().enumerate() {
                    let idx = range.start + k;
                    let Some(blocks) = blocks.as_ref().filter(|_| !gone.contains(&idx)) else { continue };
                    let f = &files[idx];
                    for (b, sha) in blocks.iter().enumerate() {
                        let off = (b * BLOCK_SIZE) as u64;
                        where_.entry(sha.clone()).or_insert((idx, off, ((f.size - off) as usize).min(BLOCK_SIZE)));
                    }
                    plan_files.push(serde_json::json!({ "path": f.dst, "size": f.size, "mode": f.mode, "mtime": f.mtime_ms, "blocks": blocks }));
                }
                let body = serde_json::json!({
                    "overwrite": opts.overwrite,
                    "files": plan_files,
                    "dirs": if i == 0 { up.dirs.clone() } else { Vec::new() },
                });
                (body, Arc::new(where_))
            };
            let mut gone_at = gone.lock().unwrap_or_else(|e| e.into_inner()).len();
            let (mut plan_body, mut where_) = build(&files[..], &hashes[..], &gone.lock().unwrap_or_else(|e| e.into_inner()));
            let mut replans = 0u32;
            // Everything in this batch vanished: nothing to plan.
            if plan_body["files"].as_array().is_some_and(|f| f.is_empty()) && (i > 0 || up.dirs.is_empty()) {
                continue;
            }

            let mut left = usize::MAX;
            let mut stale = 0u32;
            let result: CommitResult = loop {
                let tp = Instant::now();
                let plan: Value = self
                    .client
                    .post(format!("{base}/files/upload"))
                    .json(&plan_body)
                    .timeout(LONG_CALL)
                    // The org's upload slots are all taken: wait for one.
                    .retry_refused(PLAN_WAIT_BUDGET)
                    .retry_cut(3)
                    .send()
                    .await?;
                t_plan += tp.elapsed();
                let upload_id = id_segment(plan.get("upload_id").and_then(|u| u.as_str()).unwrap_or(""), "upload_id")?;
                let missing: Vec<String> = plan.get("missing").and_then(|m| m.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
                // An older gateway names no codec: its blocks go raw.
                let deflate = plan.get("codecs").and_then(|c| c.as_array()).is_some_and(|a| a.iter().any(|c| c.as_str() == Some(CODEC_DEFLATE_RAW)));
                wire.deflate.store(deflate && !wire.refused.load(Ordering::Relaxed), Ordering::Relaxed);
                stale = if missing.len() < left { 0 } else { stale + 1 };
                left = missing.len();
                missing_total += missing.iter().filter_map(|s| where_.get(s)).map(|w| w.2 as u64).sum::<u64>();

                let attempt: Result<CommitResult> = async {
                    let tb = Instant::now();
                    self.put_blocks(&base, &upload_id, &missing, &files, &where_, &pacer, &sent_blocks, &sent_bytes, &wire, missing_total, &gone, &changed, sink).await?;
                    t_blocks += tb.elapsed();
                    let tc = Instant::now();
                    let mut resent = 0;
                    let r = loop {
                        let commit = with_commit_retry(|| {
                            self.client
                                .post(format!("{base}/files/upload/{upload_id}/commit"))
                                .json(&serde_json::json!({}))
                                .timeout(LONG_CALL)
                                .retry_refused(super::error::RETRY_WAIT_CAP * UPLOAD_RETRIES)
                                .send::<CommitResult>()
                        })
                        .await;
                        match commit {
                            Ok(c) => break Ok(c),
                            // A block that went missing between plan and commit
                            // (a GC race) is named in `missing`: send it, commit again.
                            Err(e) if matches!(e.status(), Some(400 | 422)) && resent < 2 => {
                                let again: Vec<String> = e.body().and_then(|b| b.get("missing")).and_then(|m| m.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
                                if again.is_empty() {
                                    break Err(e);
                                }
                                resent += 1;
                                self.put_blocks(&base, &upload_id, &again, &files, &where_, &pacer, &sent_blocks, &sent_bytes, &wire, missing_total, &gone, &changed, sink).await?;
                            }
                            Err(e) => break Err(e),
                        }
                    };
                    t_commit += tc.elapsed();
                    r
                }
                .await;
                match attempt {
                    Ok(c) => break c,
                    Err(e) => {
                        let lost = e.status() == Some(404) && e.code() == Some("not_found");
                        let released = e.body().and_then(|b| b.get("upload_released")).and_then(|r| r.as_bool()) == Some(true);
                        // A failed upload must not hold one of the org's upload
                        // slots, or its reserved bytes, until the plan lapses; a
                        // lost one is closed too, so it stops being listed.
                        if !released {
                            self.cancel_upload(&upload_id).await;
                        }
                        // A file changed between its hashing and its upload (a live
                        // home: session logs, databases and configs rewritten while
                        // they are read; 2026-11-11 every onboarding died on one):
                        // hash it again and plan it as it is now. One that keeps
                        // changing is left out like a vanished one.
                        let now_changed: Vec<usize> = changed.lock().unwrap_or_else(|e| e.into_inner()).drain().filter(|i| range.contains(i)).collect();
                        if !now_changed.is_empty() && replans < 8 {
                            replans += 1;
                            let mut fresh = (*files).clone();
                            for idx in now_changed {
                                let tries = rehashed.entry(idx).or_insert(0);
                                *tries += 1;
                                let again = if *tries > CHANGED_RETRIES {
                                    None
                                } else {
                                    let p = fresh[idx].clone();
                                    tokio::task::spawn_blocking(move || rehash(&p)).await.ok().flatten()
                                };
                                match again {
                                    Some((p, blocks)) => {
                                        fresh[idx] = p;
                                        hashes[idx - range.start] = Some(blocks);
                                    }
                                    None => {
                                        gone.lock().unwrap_or_else(|e| e.into_inner()).insert(idx);
                                    }
                                }
                            }
                            files = Arc::new(fresh);
                            gone_at = gone.lock().unwrap_or_else(|e| e.into_inner()).len();
                            (plan_body, where_) = build(&files[..], &hashes[..], &gone.lock().unwrap_or_else(|e| e.into_inner()));
                            left = usize::MAX;
                            continue;
                        }
                        // A file vanished while its blocks went up: plan again without it.
                        let now_gone = gone.lock().unwrap_or_else(|e| e.into_inner()).len();
                        if now_gone > gone_at && replans < 8 {
                            replans += 1;
                            gone_at = now_gone;
                            (plan_body, where_) = build(&files[..], &hashes[..], &gone.lock().unwrap_or_else(|e| e.into_inner()));
                            left = usize::MAX;
                            continue;
                        }
                        // A gateway restart loses the plan: plan again (stored
                        // blocks are not sent twice) while each plan has less
                        // left than the one before, and three times without.
                        if !lost || stale >= 3 {
                            return Err(e.into());
                        }
                    }
                }
            };
            commits.push(result);
        }
        span.phase_took("list", t_list).phase_took("hash", t_hash).phase_took("plan", t_plan).phase_took("blocks", t_blocks).phase_took("commit", t_commit);
        let wire_bytes = wire.bytes.load(Ordering::Relaxed);
        span.attr("wire_bytes", wire_bytes).attr("deflated", wire.deflated.load(Ordering::Relaxed));
        let head = commits.last().map(|c| c.head_commit_id.clone()).unwrap_or_default();
        let ms = |d: Duration| d.as_millis() as u64;
        let mut vanished: Vec<String> = gone.into_inner().unwrap_or_else(|e| e.into_inner()).into_iter().map(|i| files[i].dst.clone()).collect();
        vanished.sort();
        span.attr("vanished", vanished.len() as u64);
        Ok(UploadResult {
            vanished,
            files: planned_files,
            skipped: planned_files - files.len(),
            uploaded_blocks: sent_blocks.load(Ordering::Relaxed),
            uploaded_bytes: sent_bytes.load(Ordering::Relaxed),
            wire_bytes,
            deflated_blocks: wire.deflated.load(Ordering::Relaxed),
            phases: UploadPhases { list_ms: ms(t_list), hash_ms: ms(t_hash), plan_ms: ms(t_plan), blocks_ms: ms(t_blocks), commit_ms: ms(t_commit) },
            commits,
            head_commit_id: head,
        })
    }

    /// Every sha in `shas` once, at most `concurrency` at a time and fewer
    /// while the pacer says the link is slow. After a failure no new block
    /// starts; the ones in flight finish before the first error returns.
    #[allow(clippy::too_many_arguments)]
    async fn put_blocks(
        &self,
        base: &str,
        upload_id: &str,
        shas: &[String],
        files: &Arc<Vec<Planned>>,
        where_: &Arc<HashMap<String, (usize, u64, usize)>>,
        pacer: &Shared,
        sent_blocks: &AtomicU64,
        sent_bytes: &AtomicU64,
        wire: &Wire,
        total: u64,
        gone: &Mutex<HashSet<usize>>,
        changed: &Mutex<HashSet<usize>>,
        sink: &dyn Sink,
    ) -> Result<()> {
        let mut uniq = HashSet::new();
        let todo: Vec<&String> = shas.iter().filter(|s| uniq.insert(s.as_str())).collect();
        if todo.is_empty() {
            return Ok(());
        }
        let failed = AtomicBool::new(false);
        let first: Mutex<Option<ApiError>> = Mutex::new(None);
        futures_util::stream::iter(todo)
            .take_while(|_| std::future::ready(!failed.load(Ordering::Relaxed)))
            .for_each_concurrent(pacer.max * SMALL_BLOCK_WIDTH, |sha| {
                let failed = &failed;
                let first = &first;
                async move {
                    if let Err(e) = self.put_block(base, upload_id, sha, files, where_, pacer, sent_blocks, sent_bytes, wire, total, gone, changed, sink).await {
                        failed.store(true, Ordering::Relaxed);
                        first.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(e);
                    }
                }
            })
            .await;
        match first.into_inner().unwrap_or_else(|e| e.into_inner()) {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn put_block(
        &self,
        base: &str,
        upload_id: &str,
        sha: &str,
        files: &Arc<Vec<Planned>>,
        where_: &Arc<HashMap<String, (usize, u64, usize)>>,
        pacer: &Shared,
        sent_blocks: &AtomicU64,
        sent_bytes: &AtomicU64,
        wire: &Wire,
        total: u64,
        gone: &Mutex<HashSet<usize>>,
        changed: &Mutex<HashSet<usize>>,
        sink: &dyn Sink,
    ) -> Result<()> {
        let &(idx, off, len) = where_.get(sha).ok_or_else(|| ApiError::Invalid(format!("server asked for block {sha} that is not in this upload")))?;
        if sha.len() != 64 || !sha.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(ApiError::Invalid(format!("not a block sha: {sha:?}")));
        }
        let route = format!("{base}/files/upload/{upload_id}/blocks/{sha}");
        // Blocks spread over the bulk pools by their sha: the control pool stays free.
        let lane = usize::from_str_radix(&sha[..2], 16).unwrap_or(0);
        let bulk = self.client.bulk(lane);
        let mut attempt = 0u32;
        loop {
            pacer.acquire().await;
            let timeout = pacer.block_timeout(len);
            let deflate = wire.deflate.load(Ordering::Relaxed);
            let r: Result<bool> = async {
                let src = files[idx].source.clone();
                let is_path = matches!(src, Source::Path { .. });
                let want = sha.to_string();
                let (bytes, packed, same) = match tokio::task::spawn_blocking(move || {
                    use sha2::{Digest, Sha256};
                    let b = read_slice(&src, off, len)?;
                    // The bytes read now are what goes up: a file rewritten since
                    // it was hashed would be sent under a name its bytes do not
                    // have, and the gateway refuses that block (400).
                    let same = super::util::hex(&Sha256::digest(&b)) == want;
                    let p = if deflate && same { deflate_if_smaller(&b) } else { None };
                    Ok::<_, std::io::Error>((b, p, same))
                })
                .await
                .map_err(|e| ApiError::Invalid(e.to_string()))?
                {
                    Ok(x) => x,
                    Err(e) => {
                        if is_path && vanished(&e) {
                            gone.lock().unwrap_or_else(|e| e.into_inner()).insert(idx);
                        }
                        return Err(ApiError::Invalid(e.to_string()));
                    }
                };
                if !same {
                    changed.lock().unwrap_or_else(|e| e.into_inner()).insert(idx);
                    return Err(ApiError::Invalid(format!("{} changed while it was uploading", files[idx].dst)));
                }
                let Some(p) = packed else {
                    bulk.put(&route).bytes(bytes).timeout(timeout).no_retry().send_unit().await?;
                    wire.bytes.fetch_add(len as u64, Ordering::Relaxed);
                    return Ok(false);
                };
                let n = p.len() as u64;
                match bulk.put(&route).bytes(Bytes::from(p)).header("x-pt-block-codec", CODEC_DEFLATE_RAW).timeout(timeout).no_retry().send_unit().await {
                    Ok(()) => {
                        wire.bytes.fetch_add(n, Ordering::Relaxed);
                        Ok(true)
                    }
                    // A control plane mid-deploy may predate the codec: this
                    // upload goes raw from here on (as apps/web does).
                    Err(e) if e.status() == Some(400) => {
                        wire.refused.store(true, Ordering::Relaxed);
                        wire.deflate.store(false, Ordering::Relaxed);
                        bulk.put(&route).bytes(bytes).timeout(timeout).no_retry().send_unit().await?;
                        wire.bytes.fetch_add(len as u64, Ordering::Relaxed);
                        Ok(false)
                    }
                    Err(e) => Err(e),
                }
            }
            .await;
            pacer.release(r.is_ok().then_some(len));
            match r {
                Ok(packed) => {
                    if packed {
                        wire.deflated.fetch_add(1, Ordering::Relaxed);
                    }
                    sent_blocks.fetch_add(1, Ordering::Relaxed);
                    let done = sent_bytes.fetch_add(len as u64, Ordering::Relaxed) + len as u64;
                    sink.progress(done, total.max(done));
                    return Ok(());
                }
                Err(e) => {
                    attempt += 1;
                    // The plan found this volume; a block answered "volume not
                    // found" for it mid-upload (live 2026-10-24, 7 min into a
                    // 2 GB home: the upload died, the volume was there). Blocks
                    // are idempotent: a few more tries, then it stands.
                    let vanished = e.status() == Some(404) && e.code() == Some("volume_not_found") && attempt < VANISHED_RETRIES;
                    if !(e.is_transient() || vanished) || attempt >= UPLOAD_RETRIES {
                        return Err(e);
                    }
                    if matches!(e, ApiError::Timeout(_) | ApiError::Connection(..)) {
                        pacer.stalled();
                    }
                    tokio::time::sleep(e.retry_wait(attempt - 1)).await;
                }
            }
        }
    }
}

/// Read a response body into `buf`, failing on a cut, an idle minute, or more
/// bytes than declared.
async fn drain(res: reqwest::Response, buf: &mut Vec<u8>, expected: Option<u64>) -> std::result::Result<(), String> {
    let mut s = res.bytes_stream();
    loop {
        match tokio::time::timeout(Duration::from_secs(60), s.next()).await {
            Err(_) => return Err(format!("the body stalled after {} bytes", buf.len())),
            Ok(None) => return Ok(()),
            Ok(Some(Err(_))) => return Err(format!("the connection broke after {} bytes", buf.len())),
            Ok(Some(Ok(c))) => {
                buf.extend_from_slice(&c);
                if let Some(n) = expected {
                    if buf.len() as u64 > n {
                        return Err(format!("the server sent more than the {n} bytes it declared"));
                    }
                }
            }
        }
    }
}

/// `0644`.
fn octal(mode: u32) -> String {
    format!("0{:o}", mode & 0o7777)
}

// ── what an upload sends ─────────────────────────────────────────────────────

/// Where a planned file's bytes come from.
#[derive(Clone, Debug)]
pub enum Source {
    /// Read lazily. `nofollow`: found by a walk, opened with O_NOFOLLOW, so a
    /// symlink swapped in after the walk is refused, not read.
    Path { path: PathBuf, nofollow: bool },
    Bytes(Bytes),
}

#[derive(Clone, Debug)]
pub struct Planned {
    /// Absolute path on the volume.
    pub dst: String,
    pub size: u64,
    pub mode: u32,
    pub mtime_ms: u64,
    pub source: Source,
}

/// What one upload sends. Paths are statted when added, read when sent.
#[derive(Clone, Debug, Default)]
pub struct Uploader {
    pub files: Vec<Planned>,
    pub dirs: Vec<String>,
}

fn mtime_ms(m: &std::fs::Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Uploader {
    pub fn new() -> Uploader {
        Uploader::default()
    }
    /// A local file; `mode` defaults to its own.
    pub fn file(&mut self, src: PathBuf, dst: &str, mode: Option<u32>) -> std::io::Result<&mut Uploader> {
        use std::os::unix::fs::PermissionsExt;
        let m = std::fs::metadata(&src)?;
        if !m.is_file() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("{} is not a regular file", src.display())));
        }
        self.files.push(Planned {
            dst: dst.to_string(),
            size: m.len(),
            mode: mode.unwrap_or(m.permissions().mode() & 0o7777),
            mtime_ms: mtime_ms(&m),
            source: Source::Path { path: src, nofollow: false },
        });
        Ok(self)
    }
    /// Bytes produced in-process (credentials, rewritten configs).
    pub fn bytes(&mut self, data: Bytes, dst: &str, mode: u32) -> &mut Uploader {
        self.files.push(Planned { dst: dst.to_string(), size: data.len() as u64, mode, mtime_ms: super::util::now_ms(), source: Source::Bytes(data) });
        self
    }
    /// A file found by a walk: size, mode and mtime already known.
    pub fn walked(&mut self, src: PathBuf, dst: &str, size: u64, mode: u32, mtime_ms: u64) -> &mut Uploader {
        self.files.push(Planned { dst: dst.to_string(), size, mode: mode & 0o7777, mtime_ms, source: Source::Path { path: src, nofollow: true } });
        self
    }
    /// An empty directory (and parents).
    pub fn mkdir(&mut self, dst: &str) -> &mut Uploader {
        self.dirs.push(dst.to_string());
        self
    }
    pub fn total_bytes(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }
}

#[derive(Clone, Debug)]
pub struct UploadOpts {
    /// False: an existing path fails the batch with `path_exists`.
    pub overwrite: bool,
    pub concurrency: usize,
    /// Reuse block hashes of files whose (dev, ino, size, mtime) did not change.
    pub hash_cache: Option<PathBuf>,
    /// Leave out files from disk the volume already has at the same size and
    /// mtime (rsync's quick check): an unchanged home is one listing, not a
    /// commit of every file (17k files: 30 s → ~1 s, live 2026-10-24).
    pub skip_unchanged: bool,
}

impl Default for UploadOpts {
    fn default() -> UploadOpts {
        UploadOpts { overwrite: true, concurrency: BLOCK_PUT_CONCURRENCY, hash_cache: None, skip_unchanged: false }
    }
}

/// The volume's file at `dst` has this size and mtime. The volume may keep
/// whole seconds: a stored mtime on a second boundary matches within it.
pub fn unchanged(have: Option<&(u64, u64)>, size: u64, mtime_ms: u64) -> bool {
    have.is_some_and(|&(sz, mt)| sz == size && mtime_ms > 0 && (mt == mtime_ms || (mt % 1000 == 0 && mt / 1000 == mtime_ms / 1000)))
}

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct UploadResult {
    pub files: usize,
    /// Of those, left out as unchanged ([`UploadOpts::skip_unchanged`]).
    pub skipped: usize,
    /// Blocks and bytes the server did not have. Zero on a re-upload.
    pub uploaded_blocks: u64,
    pub uploaded_bytes: u64,
    /// What those blocks took on the wire (deflated ones smaller).
    pub wire_bytes: u64,
    pub deflated_blocks: u64,
    pub phases: UploadPhases,
    pub commits: Vec<CommitResult>,
    pub head_commit_id: String,
    /// Files that disappeared or shrank between the walk and their upload (a
    /// live home: Claude Code rotates its snapshots while it runs), or kept
    /// changing every time they were read. Left out, the rest uploaded. A
    /// file that changed once is hashed again and goes up as it is now.
    pub vanished: Vec<String>,
}

/// Where an upload's time went, summed over its plans.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct UploadPhases {
    pub list_ms: u64,
    pub hash_ms: u64,
    pub plan_ms: u64,
    pub blocks_ms: u64,
    pub commit_ms: u64,
}

/// One upload's codec state and wire bytes, shared by its block tasks.
#[derive(Default)]
struct Wire {
    /// The current plan's gateway takes deflate-raw.
    deflate: AtomicBool,
    /// A block was refused deflated (400): raw for the rest of the upload.
    refused: AtomicBool,
    bytes: AtomicU64,
    deflated: AtomicU64,
}

/// The block as a raw DEFLATE stream (RFC 1951) when that saves at least
/// 10 %, else None. A 64 KiB sample from the middle is tried first, so media,
/// archives and random bytes cost one small compression per block. Port of
/// apps/web/lib/volumes.ts deflateIfSmaller.
pub fn deflate_if_smaller(b: &[u8]) -> Option<Vec<u8>> {
    if b.len() < DEFLATE_MIN {
        return None;
    }
    const SAMPLE: usize = 64 << 10;
    if b.len() > 2 * SAMPLE {
        let at = b.len() / 2 - SAMPLE / 2;
        let s = &b[at..at + SAMPLE];
        if miniz_oxide::deflate::compress_to_vec(s, 1).len() * 10 > s.len() * 9 {
            return None;
        }
    }
    let p = miniz_oxide::deflate::compress_to_vec(b, 6);
    (p.len() * 10 <= b.len() * 9).then_some(p)
}

/// Consecutive index ranges of `files` that fit one plan (≤10k files, ≤1M blocks).
/// Always at least one (an upload of only directories is one empty plan).
pub fn batches(files: &[Planned]) -> Vec<std::ops::Range<usize>> {
    let mut out = Vec::new();
    let (mut start, mut blocks) = (0usize, 0usize);
    for (i, f) in files.iter().enumerate() {
        let b = f.size.div_ceil(BLOCK_SIZE as u64) as usize;
        if i > start && (i - start >= PLAN_MAX_FILES || blocks + b > PLAN_MAX_BLOCKS) {
            out.push(start..i);
            start = i;
            blocks = 0;
        }
        blocks += b;
    }
    if start < files.len() || out.is_empty() {
        out.push(start..files.len());
    }
    out
}

fn open_source(path: &Path, nofollow: bool) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    if nofollow {
        o.custom_flags(libc::O_NOFOLLOW);
    }
    o.open(path)
}

fn changed(path: &Path) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::UnexpectedEof, format!("{} changed size during upload", path.display()))
}

/// Fill `buf` from `off`; short means the file shrank.
fn read_full_at(f: &std::fs::File, buf: &mut [u8], off: u64, path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::FileExt;
    let mut got = 0;
    while got < buf.len() {
        match f.read_at(&mut buf[got..], off + got as u64) {
            Ok(0) => return Err(changed(path)),
            Ok(n) => got += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn read_slice(src: &Source, off: u64, len: usize) -> std::io::Result<Bytes> {
    match src {
        Source::Bytes(b) => {
            let end = (off as usize).saturating_add(len);
            if end > b.len() {
                return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "block past the end of the bytes"));
            }
            Ok(b.slice(off as usize..end))
        }
        Source::Path { path, nofollow } => {
            let f = open_source(path, *nofollow)?;
            let mut buf = vec![0u8; len];
            read_full_at(&f, &mut buf, off, path)?;
            Ok(Bytes::from(buf))
        }
    }
}

/// sha256 (hex) of each 1 MiB block of a source, streamed.
pub fn hash_blocks(src: &Source, size: u64) -> std::io::Result<Vec<String>> {
    use sha2::{Digest, Sha256};
    let mut out = Vec::with_capacity(size.div_ceil(BLOCK_SIZE as u64) as usize);
    match src {
        Source::Bytes(b) => {
            if b.len() as u64 != size {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "planned size differs from the bytes"));
            }
            for c in b.chunks(BLOCK_SIZE) {
                out.push(super::util::hex(&Sha256::digest(c)));
            }
        }
        Source::Path { path, nofollow } => {
            let f = open_source(path, *nofollow)?;
            let mut buf = vec![0u8; BLOCK_SIZE];
            let mut off = 0u64;
            while off < size {
                let want = (size - off).min(BLOCK_SIZE as u64) as usize;
                read_full_at(&f, &mut buf[..want], off, path)?;
                out.push(super::util::hex(&Sha256::digest(&buf[..want])));
                off += want as u64;
            }
        }
    }
    Ok(out)
}

/// A walked file that is gone, or shorter than planned, by the time it is read.
fn vanished(e: &std::io::Error) -> bool {
    matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::UnexpectedEof)
}

/// How often a file that changed mid-upload is hashed again before it is left
/// out (a log written every second never holds still long enough).
const CHANGED_RETRIES: u32 = 3;

/// A file that changed since it was planned, statted and hashed again: its
/// size, mtime and blocks as they are now. None when it is gone, no longer a
/// file, or not read from disk (bytes in memory do not change).
fn rehash(p: &Planned) -> Option<(Planned, Vec<String>)> {
    let Source::Path { path, nofollow } = &p.source else { return None };
    let m = if *nofollow { std::fs::symlink_metadata(path) } else { std::fs::metadata(path) }.ok()?;
    if !m.is_file() {
        return None;
    }
    let fresh = Planned { size: m.len(), mtime_ms: mtime_ms(&m), ..p.clone() };
    let blocks = hash_blocks(&fresh.source, fresh.size).ok()?;
    Some((fresh, blocks))
}

/// Hash every file on every core; cached hashes for unchanged paths. None
/// for a file that [`vanished`] since it was walked.
fn hash_all(files: &[Planned], cache: &Mutex<HashCache>) -> std::io::Result<Vec<Option<Vec<String>>>> {
    use std::sync::atomic::AtomicUsize;
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(HASH_THREADS).clamp(1, 32).min(files.len().max(1));
    let next = AtomicUsize::new(0);
    let failed: Mutex<Option<std::io::Error>> = Mutex::new(None);
    let out: Vec<Mutex<Option<Vec<String>>>> = (0..files.len()).map(|_| Mutex::new(None)).collect();
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= files.len() || failed.lock().map(|f| f.is_some()).unwrap_or(true) {
                    return;
                }
                let f = &files[i];
                match hash_cached(f, cache) {
                    Ok(h) => *out[i].lock().unwrap_or_else(|e| e.into_inner()) = Some(h),
                    Err(e) if matches!(f.source, Source::Path { .. }) && vanished(&e) => {}
                    Err(e) => {
                        failed.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(e);
                        return;
                    }
                }
            });
        }
    });
    if let Some(e) = failed.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return Err(e);
    }
    Ok(out.into_iter().map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner())).collect())
}

fn hash_cached(f: &Planned, cache: &Mutex<HashCache>) -> std::io::Result<Vec<String>> {
    let Source::Path { path, nofollow } = &f.source else {
        return hash_blocks(&f.source, f.size);
    };
    let Some(key) = FileKey::of(path, *nofollow) else {
        return hash_blocks(&f.source, f.size);
    };
    let k = path.to_string_lossy().into_owned();
    if key.size == f.size {
        if let Some(e) = cache.lock().unwrap_or_else(|e| e.into_inner()).files.get(&k) {
            if e.key == key {
                return Ok(e.blocks.clone());
            }
        }
    }
    let blocks = hash_blocks(&f.source, f.size)?;
    // Only a file that did not change while it was read is worth remembering.
    if FileKey::of(path, *nofollow) == Some(key) && key.size == f.size {
        cache.lock().unwrap_or_else(|e| e.into_inner()).files.insert(k, CachedFile { key, blocks: blocks.clone() });
    }
    Ok(blocks)
}

// ── the hash cache ───────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct FileKey {
    dev: u64,
    ino: u64,
    size: u64,
    mtime_ns: i64,
}

impl FileKey {
    fn of(path: &Path, nofollow: bool) -> Option<FileKey> {
        use std::os::unix::fs::MetadataExt;
        let m = if nofollow { std::fs::symlink_metadata(path) } else { std::fs::metadata(path) }.ok()?;
        m.is_file().then(|| FileKey { dev: m.dev(), ino: m.ino(), size: m.size(), mtime_ns: m.mtime() * 1_000_000_000 + m.mtime_nsec() })
    }
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct CachedFile {
    #[serde(flatten)]
    key: FileKey,
    blocks: Vec<String>,
}

/// Per-file block hashes from earlier uploads (`~/.cache/ptxp/hashes.json`).
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
struct HashCache {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    files: HashMap<String, CachedFile>,
}

impl HashCache {
    fn load(path: &Path) -> HashCache {
        std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<HashCache>(&b).ok()).filter(|c| c.version == 1).unwrap_or(HashCache { version: 1, files: HashMap::new() })
    }
    fn save(&self, path: &Path) {
        // Entries for files that are gone are dropped.
        let mut c = self.clone();
        c.version = 1;
        c.files.retain(|p, _| Path::new(p).exists());
        if let Ok(b) = serde_json::to_vec(&c) {
            let _ = super::config::write_atomic(path, &b, 0o600);
        }
    }
}

// ── pacing ───────────────────────────────────────────────────────────────────

/// Blocks in flight and per-block timeouts from the measured link speed:
/// starts at [`SLOW_START_BLOCKS`], grows one per landed block, aims each
/// block at [`TARGET_BLOCK`], halves on a stall.
pub struct Pacer {
    max: usize,
    cap: usize,
    bytes: u64,
    /// Blocks landed: the average block is `bytes / blocks`.
    blocks: u64,
    started: std::time::Instant,
    in_flight: usize,
    /// The clock starts with the first block, not at hashing.
    begun: bool,
}

impl Pacer {
    pub fn new(max: usize) -> Pacer {
        let max = max.max(1);
        Pacer { max, cap: max.min(SLOW_START_BLOCKS), bytes: 0, blocks: 0, started: std::time::Instant::now(), in_flight: 0, begun: false }
    }
    /// Bytes per ms landed so far.
    fn rate(&self) -> f64 {
        if self.bytes == 0 {
            return 0.0;
        }
        self.bytes as f64 / (self.started.elapsed().as_millis().max(1) as f64)
    }
    /// The average landed block (1 MiB until one lands).
    fn avg_block(&self) -> f64 {
        if self.blocks == 0 { BLOCK_SIZE as f64 } else { (self.bytes as f64 / self.blocks as f64).max(1.0) }
    }
    /// Most blocks in flight: `max` for 1 MiB blocks, up to
    /// [`SMALL_BLOCK_WIDTH`]× while they are small (each is then a round
    /// trip, not bytes on the link).
    fn ceiling(&self) -> usize {
        let small = (BLOCK_SIZE as f64 / self.avg_block()).floor() as usize;
        self.max * small.clamp(1, SMALL_BLOCK_WIDTH)
    }
    /// Blocks in flight now: as many as land in [`TARGET_BLOCK`] at the
    /// measured speed (in blocks of the size landing, not 1 MiB: 8 KiB
    /// session logs at 1 MB/s are 120 a second), capped by slow start.
    pub fn width(&self) -> usize {
        let r = self.rate();
        let by_speed = if r > 0.0 { ((r * TARGET_BLOCK.as_millis() as f64) / self.avg_block()).floor() as usize } else { self.cap };
        by_speed.max(1).min(self.ceiling()).min(self.cap).max(1)
    }
    pub fn block_timeout(&self, len: usize) -> Duration {
        let r = self.rate();
        let expect_ms = if r > 0.0 { self.width() as f64 * len as f64 / r } else { 0.0 };
        Duration::from_millis((4.0 * expect_ms).round() as u64).clamp(BLOCK_TIMEOUT_MIN, BLOCK_TIMEOUT_MAX)
    }
    pub fn landed(&mut self, len: usize) {
        self.bytes += len as u64;
        self.blocks += 1;
        if self.cap < self.ceiling() {
            self.cap += 1;
        }
    }
    pub fn stalled(&mut self) {
        self.cap = (self.cap / 2).max(1);
    }
    /// Room for one more block now.
    pub fn try_acquire(&mut self) -> bool {
        if !self.begun {
            self.begun = true;
            self.started = std::time::Instant::now();
        }
        if self.in_flight < self.width() {
            self.in_flight += 1;
            true
        } else {
            false
        }
    }
    pub fn release(&mut self) {
        self.in_flight = self.in_flight.saturating_sub(1);
    }
    pub fn in_flight(&self) -> usize {
        self.in_flight
    }
}

/// A [`Pacer`] shared by the block tasks of one upload.
struct Shared {
    max: usize,
    p: Mutex<Pacer>,
    wake: tokio::sync::Notify,
}

impl Shared {
    fn new(max: usize) -> Shared {
        Shared { max: max.max(1), p: Mutex::new(Pacer::new(max)), wake: tokio::sync::Notify::new() }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Pacer> {
        self.p.lock().unwrap_or_else(|e| e.into_inner())
    }
    async fn acquire(&self) {
        loop {
            let notified = self.wake.notified();
            if self.lock().try_acquire() {
                return;
            }
            notified.await;
        }
    }
    fn release(&self, landed: Option<usize>) {
        {
            let mut p = self.lock();
            p.release();
            if let Some(n) = landed {
                p.landed(n);
            }
        }
        self.wake.notify_waiters();
    }
    fn stalled(&self) {
        self.lock().stalled();
    }
    fn block_timeout(&self, len: usize) -> Duration {
        self.lock().block_timeout(len)
    }
}

#[cfg(test)]
mod vanish_tests {
    use super::*;

    /// A file gone, or shorter than walked, is left out; any other read error is not.
    #[test]
    fn hashing_skips_files_that_vanished_since_the_walk() {
        let d = tempfile::tempdir().unwrap();
        let p = |n: &str| d.path().join(n);
        std::fs::write(p("keep"), b"abc").unwrap();
        std::fs::write(p("shrinks"), b"abcdef").unwrap();
        let plan = |n: &str, size: u64| Planned { dst: format!("/{n}"), size, mode: 0o644, mtime_ms: 0, source: Source::Path { path: p(n), nofollow: false } };
        let files = vec![plan("keep", 3), plan("gone", 3), plan("shrinks", 60)];
        let h = hash_all(&files, &Mutex::new(HashCache::default())).unwrap();
        assert!(h[0].is_some() && h[1].is_none() && h[2].is_none(), "{h:?}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn planned(size: u64) -> Planned {
        Planned { dst: "/x".into(), size, mode: 0o644, mtime_ms: 0, source: Source::Bytes(Bytes::new()) }
    }

    #[test]
    fn names_and_ids() {
        assert!(volume_segment("home").is_ok());
        assert!(volume_segment("home-e2e-1.x_y").is_ok());
        assert!(volume_segment("vol_01JXABCDEFGHJKMNPQRSTVWXYZ").is_ok());
        assert!(volume_segment("-home").is_err());
        assert!(volume_segment("a/b").is_err());
        assert!(volume_segment("").is_err());
        assert!(volume_segment(&"a".repeat(64)).is_err());
        assert!(is_volume_id("vol_01JXABCDEFGHJKMNPQRSTVWXYZ"));
        assert!(!is_volume_id("vol_01JXABCDEFGHJKMNPQRSTVWXYI"));
        assert_eq!(octal(0o100755), "0755");
    }

    #[test]
    fn batching() {
        assert_eq!(batches(&[]), vec![0..0]);
        let files: Vec<Planned> = (0..PLAN_MAX_FILES + 5).map(|_| planned(10)).collect();
        assert_eq!(batches(&files), vec![0..PLAN_MAX_FILES, PLAN_MAX_FILES..PLAN_MAX_FILES + 5]);
        // A block budget split: 600k + 600k blocks do not fit one plan.
        let big = (600_000 * BLOCK_SIZE) as u64;
        assert_eq!(batches(&[planned(big), planned(big), planned(1)]), vec![0..1, 1..3]);
        // One file over the budget still goes, alone.
        let huge = (1_200_000 * BLOCK_SIZE) as u64;
        assert_eq!(batches(&[planned(1), planned(huge), planned(1)]), vec![0..1, 1..2, 2..3]);
    }

    #[test]
    fn hashing() {
        use sha2::{Digest, Sha256};
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("f");
        let data: Vec<u8> = (0..(2 * BLOCK_SIZE + 10)).map(|i| (i % 251) as u8).collect();
        std::fs::write(&p, &data).unwrap();
        let want: Vec<String> = data.chunks(BLOCK_SIZE).map(|c| crate::util::hex(&Sha256::digest(c))).collect();
        assert_eq!(hash_blocks(&Source::Path { path: p.clone(), nofollow: true }, data.len() as u64).unwrap(), want);
        assert_eq!(hash_blocks(&Source::Bytes(Bytes::from(data.clone())), data.len() as u64).unwrap(), want);
        assert!(hash_blocks(&Source::Bytes(Bytes::new()), 0).unwrap().is_empty());
        // The empty block's hash is the empty string's.
        assert_eq!(want.len(), 3);
        // A file that shrank since it was planned is refused.
        assert!(hash_blocks(&Source::Path { path: p.clone(), nofollow: false }, data.len() as u64 + 1).is_err());
        // A symlink is refused where the walk saw a file.
        let l = d.path().join("l");
        std::os::unix::fs::symlink(&p, &l).unwrap();
        assert!(hash_blocks(&Source::Path { path: l.clone(), nofollow: true }, data.len() as u64).is_err());
        assert!(hash_blocks(&Source::Path { path: l, nofollow: false }, data.len() as u64).is_ok());
        // Slices read back what was hashed.
        let s = read_slice(&Source::Path { path: p, nofollow: true }, BLOCK_SIZE as u64 * 2, 10).unwrap();
        assert_eq!(&s[..], &data[2 * BLOCK_SIZE..]);
        assert_eq!(&read_slice(&Source::Bytes(Bytes::from(data.clone())), 5, 3).unwrap()[..], &data[5..8]);
        assert!(read_slice(&Source::Bytes(Bytes::from_static(b"ab")), 1, 5).is_err());
    }

    #[test]
    fn the_hash_cache() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("f");
        std::fs::write(&p, b"hello").unwrap();
        let cache_path = d.path().join("cache/hashes.json");
        let f = Planned { dst: "/f".into(), size: 5, mode: 0o644, mtime_ms: 0, source: Source::Path { path: p.clone(), nofollow: true } };
        let cache = Mutex::new(HashCache::load(&cache_path));
        let first = hash_all(std::slice::from_ref(&f), &cache).unwrap();
        cache.lock().unwrap().save(&cache_path);
        let mut loaded = HashCache::load(&cache_path);
        assert_eq!(loaded.files.len(), 1);
        // A poisoned entry with the same key is used as is: the file was not read.
        loaded.files.values_mut().next().unwrap().blocks = vec!["cached".into()];
        let cache = Mutex::new(loaded);
        assert_eq!(hash_all(std::slice::from_ref(&f), &cache).unwrap(), vec![Some(vec!["cached".to_string()])]);
        // A changed file (size, mtime) is read again.
        std::fs::write(&p, b"hello!").unwrap();
        let f2 = Planned { size: 6, ..f.clone() };
        let again = hash_all(&[f2], &cache).unwrap();
        assert_ne!(again, first);
        assert_ne!(again[0].as_ref().unwrap()[0], "cached");
        // Many files, many threads, results in order.
        let many: Vec<Planned> = (0..50).map(|i| Planned { dst: format!("/{i}"), size: 1, mode: 0o644, mtime_ms: 0, source: Source::Bytes(Bytes::from(vec![i as u8])) }).collect();
        let hs = hash_all(&many, &Mutex::new(HashCache::default())).unwrap();
        for (i, h) in hs.iter().enumerate() {
            assert_eq!(h.as_ref().unwrap()[0], crate::util::hex(&<sha2::Sha256 as sha2::Digest>::digest([i as u8])));
        }
    }

    #[test]
    fn pacing() {
        let mut p = Pacer::new(16);
        assert_eq!(p.width(), SLOW_START_BLOCKS);
        assert_eq!(p.block_timeout(BLOCK_SIZE), BLOCK_TIMEOUT_MIN);
        for _ in 0..4 {
            assert!(p.try_acquire());
        }
        assert!(!p.try_acquire());
        p.release();
        p.stalled();
        assert_eq!(p.width(), 2);
        assert_eq!(p.in_flight(), 3);
        // A fast link (1 GiB landed at once) opens up to the max.
        for _ in 0..20 {
            p.landed(BLOCK_SIZE * 64);
        }
        assert_eq!(p.width(), 16);
        // A slow one (1 MiB over 9 s) runs one block at a time with a long timeout.
        let mut slow = Pacer::new(16);
        slow.started -= Duration::from_secs(9);
        slow.landed(BLOCK_SIZE);
        assert_eq!(slow.width(), 2);
        assert!(slow.block_timeout(BLOCK_SIZE) >= Duration::from_secs(60));
        let mut crawl = Pacer::new(16);
        crawl.started -= Duration::from_secs(100);
        crawl.landed(BLOCK_SIZE);
        assert_eq!(crawl.width(), 1);
        assert_eq!(crawl.block_timeout(BLOCK_SIZE), BLOCK_TIMEOUT_MAX);
        assert_eq!(Pacer::new(0).width(), 1);
    }

    /// 8 KiB session logs at ~1 MB/s: the width counts blocks of the size
    /// landing (not 1 MiB, which pinned it near 2), up to 4× the max.
    #[test]
    fn small_blocks_run_wider() {
        let mut p = Pacer::new(16);
        p.begun = true;
        p.started -= Duration::from_secs(1);
        for _ in 0..200 {
            p.landed(8 << 10);
        }
        assert_eq!(p.width(), 16 * SMALL_BLOCK_WIDTH);
        // Whole blocks again: back to the max.
        for _ in 0..2000 {
            p.landed(BLOCK_SIZE);
        }
        assert!(p.width() <= 16, "{}", p.width());
    }

    #[test]
    fn deflate_only_when_it_pays() {
        let line = b"{\"type\":\"assistant\",\"message\":\"w0042 w1337\"}\n";
        let text: Vec<u8> = (0..BLOCK_SIZE).map(|i| line[i % line.len()]).collect();
        let p = deflate_if_smaller(&text).expect("text deflates");
        assert!(p.len() * 10 < text.len());
        assert_eq!(miniz_oxide::inflate::decompress_to_vec(&p).unwrap(), text);
        // Random bytes, and blocks under 4 KiB, go raw.
        let mut noise = vec![0u8; BLOCK_SIZE];
        getrandom::fill(&mut noise).unwrap();
        assert!(deflate_if_smaller(&noise).is_none());
        assert!(deflate_if_smaller(&text[..4000]).is_none());
        assert!(deflate_if_smaller(&text[..5000]).is_some());
    }

    #[test]
    fn uploader() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("f");
        std::fs::write(&p, b"abc").unwrap();
        let mut u = Uploader::new();
        u.file(p.clone(), "/a", None).unwrap().bytes(Bytes::from_static(b"xy"), "/b", 0o600).walked(p, "/c", 3, 0o100644, 7).mkdir("/d");
        assert!(u.file(d.path().to_path_buf(), "/e", None).is_err());
        assert_eq!(u.total_bytes(), 8);
        assert_eq!(u.files[2].mode, 0o644);
        assert!(matches!(u.files[2].source, Source::Path { nofollow: true, .. }));
        assert_eq!(u.dirs, ["/d"]);
    }
}
