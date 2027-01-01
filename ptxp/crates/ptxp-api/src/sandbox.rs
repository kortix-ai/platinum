//! A box's files, previews, mounts and terminal URL, and the org's API keys.
use super::boxes::{rows, seg, DevBox};
use super::metrics::Span;
use super::{Bytes, Ctx, Result, Secret, Value};
use sha2::Digest as _;
use std::time::{Duration, Instant};

/// `PUT /v1/sandboxes/:id/files` (or `/files/atomic`: a temp file renamed
/// over `path`, which also replaces a running executable without ETXTBSY).
pub async fn put_file(ctx: &Ctx, b: &DevBox, path: &str, data: Bytes, mode: u32, atomic: bool) -> Result<()> {
    put_file_within(ctx, b, path, data, mode, atomic, Duration::from_secs(60)).await
}

fn check_box_path(path: &str) -> Result<()> {
    if !path.starts_with('/') || path.contains('\0') || path.split('/').any(|s| s == "..") {
        return Err(super::ApiError::Invalid(format!("not an absolute box path: {path:?}")));
    }
    Ok(())
}

/// [`put_file`], refusals (429/503) sent again for at most `refused`.
async fn put_file_within(ctx: &Ctx, b: &DevBox, path: &str, data: Bytes, mode: u32, atomic: bool, refused: Duration) -> Result<()> {
    check_box_path(path)?;
    let mut span = Span::start("box.put_file");
    span.on_box(&b.name, &b.id, b.region.as_deref()).bytes(data.len() as u64);
    // At least 100 KB/s before it counts as stuck; the host write itself is 120 s.
    let timeout = Duration::from_secs(60).max(Duration::from_millis(data.len() as u64 / 100)).min(Duration::from_secs(300));
    let r = ctx
        .client
        .for_origin(b.api_url.as_deref())
        .put(format!("/v1/sandboxes/{}/files{}", seg(&b.id)?, if atomic { "/atomic" } else { "" }))
        .query("path", path)
        .query("mode", format!("{:o}", mode & 0o7777))
        .bytes(data)
        .timeout(timeout)
        .retry_refused(refused)
        .send_unit()
        .await;
    if let Some(why) = r.as_ref().err().and_then(spool_refusal) {
        span.attr("reason", why);
    }
    ctx.client.record(span.end(r.is_ok(), r.as_ref().err().and_then(|e: &super::ApiError| e.code())));
    r
}

/// Why the API's upload spool refused a file (`503 overloaded`, "file
/// upload spool is busy (disk-short), retry shortly" — apps/api
/// fileUploadSpool.ts): `busy`, `org-cap`, `disk-short`, `unavailable`, ….
pub fn spool_refusal(e: &super::ApiError) -> Option<String> {
    if e.code() != Some("overloaded") {
        return None;
    }
    let m = match e {
        super::ApiError::Http { message, .. } => message.as_str(),
        _ => return None,
    };
    let (_, rest) = m.split_once('(')?;
    let (why, _) = rest.split_once(')')?;
    Some(why.trim().to_string()).filter(|w| !w.is_empty() && w.len() <= 40)
}

/// How [`put_file_robust`] got the bytes onto the box.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Sent {
    /// One `PUT /files/atomic`.
    Files,
    /// Base64 parts through `exec`, joined on the box: the files API was refusing.
    Exec,
}

/// The first PUT's refusals are retried this long before the exec path.
const PUT_FIRST: Duration = Duration::from_secs(6);
/// The last resort: the PUT again, backing off, this long.
const PUT_LAST: Duration = Duration::from_secs(60);
/// Base64 bytes per exec: one `sh -c` argument stays under Linux's 128 KiB
/// per-argument limit (MAX_ARG_STRLEN).
pub const EXEC_PART: usize = 96 * 1024;
/// Parts in flight at once (the per-box exec bucket is 50/s, burst 100).
const EXEC_PARALLEL: usize = 6;

/// A file onto the box, atomically (a temp file renamed over `path`), that
/// does not depend on one API path being healthy. One `PUT /files/atomic`
/// first (its refusals retried for a few seconds); when the files API
/// refuses (`503 overloaded`: its upload spool, see [`spool_refusal`]),
/// fails with a 5xx or times out, the bytes go as base64 parts through
/// `exec` (a request that never touches the upload spool), are joined on
/// the box, checked (size and sha256) and renamed into place; if that fails
/// too, the PUT again with growing backoff. A box that is not running ends
/// it at once. Prod 2026-10-27: the PUT of a 5 MB build answered 503
/// `overloaded` 17 times in 60 s and the new box was never set up.
/// `PTXP_PUT_VIA=exec` skips the PUT (a files API known to be refusing; the
/// live E2E uses it to run the exec path on a real box).
pub async fn put_file_robust(ctx: &Ctx, b: &DevBox, path: &str, data: Bytes, mode: u32) -> Result<Sent> {
    check_box_path(path)?;
    if std::env::var("PTXP_PUT_VIA").as_deref() == Ok("exec") {
        return put_by_exec(ctx, b, path, &data, mode).await.map(|()| Sent::Exec);
    }
    let first = match put_file_within(ctx, b, path, data.clone(), mode, true, PUT_FIRST).await {
        Ok(()) => return Ok(Sent::Files),
        Err(e) if worth_another_path(&e) => e,
        Err(e) => return Err(e),
    };
    match put_by_exec(ctx, b, path, &data, mode).await {
        Ok(()) => return Ok(Sent::Exec),
        Err(e) if super::exec::not_running(&e) => return Err(e),
        Err(_) => {}
    }
    // Both paths failed: the PUT again, backing off (never faster than the
    // server's hint, never slower than 30 s between tries).
    let t0 = Instant::now();
    let mut last = first;
    for attempt in 1u32.. {
        let wait = last.retry_wait(attempt).max(super::error::backoff(attempt));
        if t0.elapsed() + wait > PUT_LAST {
            break;
        }
        tokio::time::sleep(wait).await;
        match put_file_within(ctx, b, path, data.clone(), mode, true, Duration::ZERO).await {
            Ok(()) => return Ok(Sent::Files),
            Err(e) if worth_another_path(&e) => last = e,
            Err(e) => return Err(e),
        }
    }
    Err(last)
}

/// A refusal, a 5xx, a timeout or a cut: another path (or later) may work.
fn worth_another_path(e: &super::ApiError) -> bool {
    !super::exec::not_running(e) && e.is_transient()
}

/// The exec path of [`put_file_robust`]: parts into a fresh folder, then
/// one exec joins, checks and renames them.
async fn put_by_exec(ctx: &Ctx, b: &DevBox, path: &str, data: &[u8], mode: u32) -> Result<()> {
    use base64::Engine as _;
    let mut span = Span::start("box.put_file_exec");
    span.on_box(&b.name, &b.id, b.region.as_deref()).bytes(data.len() as u64);
    let r = async {
        let dir = format!("/var/tmp/.ptxp-put-{}", super::util::rand_hex(6));
        let b64 = base64::engine::general_purpose::STANDARD.encode(data);
        let parts = exec_parts(&dir, &b64);
        span.attr("parts", parts.len() as u64);
        // A few at a time, each its own future over owned text (a stream of
        // borrowing closures is not `Send` for the callers' spawned tasks).
        let mut results: Vec<Result<super::exec::ExecResult>> = Vec::with_capacity(parts.len());
        for group in parts.chunks(EXEC_PARALLEL) {
            let futs: Vec<_> = group.iter().cloned().map(|s| Box::pin(async move { super::exec::exec(ctx, b, &s, Duration::from_secs(30)).await })).collect();
            results.extend(futures_util::future::join_all(futs).await);
        }
        let mut failed = None;
        for r in results {
            match r {
                Ok(x) if x.ok() => {}
                Ok(x) => failed = failed.or(Some(super::ApiError::Invalid(format!("writing a part on {}: {}", b.name, x.tail(200))))),
                Err(e) => failed = failed.or(Some(e)),
            }
        }
        if let Some(e) = failed {
            let _ = super::exec::exec(ctx, b, &format!("rm -rf {}", super::exec::sh_quote(&dir)), Duration::from_secs(10)).await;
            return Err(e);
        }
        span.phase("parts");
        let sha: String = sha2::Sha256::digest(data).iter().map(|x| format!("{x:02x}")).collect();
        let j = super::exec::exec(ctx, b, &join_script(&dir, path, data.len(), &sha, mode), Duration::from_secs(60)).await?;
        if !j.ok() || j.stdout.lines().last().map(str::trim) != Some("ok") {
            return Err(super::ApiError::Invalid(format!("joining the parts on {}: {}", b.name, j.tail(200))));
        }
        span.phase("join");
        Ok(())
    }
    .await;
    ctx.client.record(span.end(r.is_ok(), r.as_ref().err().and_then(|e: &super::ApiError| e.code())));
    r
}

/// One script per part: `printf` of at most [`EXEC_PART`] base64 bytes into
/// `<dir>/<index>` (zero-padded, so a glob joins them in order).
pub fn exec_parts(dir: &str, b64: &str) -> Vec<String> {
    let d = super::exec::sh_quote(dir);
    b64.as_bytes()
        .chunks(EXEC_PART)
        .enumerate()
        // Base64 is ASCII: every chunk is valid UTF-8 and needs no quoting beyond '…'.
        .map(|(i, c)| format!("mkdir -p {d} && printf %s '{}' > {d}/{i:06}", std::str::from_utf8(c).unwrap_or_default()))
        .collect()
}

/// Joins the parts, checks the size and the sha256, sets the mode and renames
/// the result over `path` (the same inode swap as `/files/atomic`); the parts
/// are removed whatever happens. Prints `ok` last on success.
pub fn join_script(dir: &str, path: &str, len: usize, sha: &str, mode: u32) -> String {
    format!(
        "d={d}; f={p}; t=\"$f.ptxp-put-$$\"; mkdir -p \"$(dirname \"$f\")\" && cat \"$d\"/* | base64 -d > \"$t\" \
         && [ \"$(wc -c < \"$t\" | tr -d ' ')\" = {len} ] \
         && [ \"$( (sha256sum \"$t\" 2>/dev/null || shasum -a 256 \"$t\") | cut -d' ' -f1)\" = {sha} ] \
         && chmod {mode:o} \"$t\" && mv -f \"$t\" \"$f\"; rc=$?; rm -rf \"$d\" \"$t\"; \
         [ $rc = 0 ] || {{ echo 'the parts did not join' >&2; exit 1; }}; echo ok",
        d = super::exec::sh_quote(dir),
        p = super::exec::sh_quote(path),
        sha = super::exec::sh_quote(sha),
        mode = mode & 0o7777,
    )
}

#[derive(Clone, Debug)]
pub struct Preview {
    /// `https://<port>-<sbx>.sbx.platinum.dev/…`, query stripped.
    pub url: String,
    pub token: Secret,
}

/// A private preview of `port` (`POST /v1/sandboxes/:id/expose`).
pub async fn expose(ctx: &Ctx, b: &DevBox, port: u16, ttl: Duration) -> Result<Preview> {
    let v: Value = ctx
        .client
        .for_origin(b.api_url.as_deref())
        .post(format!("/v1/sandboxes/{}/expose", seg(&b.id)?))
        .json(&serde_json::json!({ "port": port, "ttl_seconds": ttl.as_secs().clamp(1, 31_536_000) }))
        .send()
        .await?;
    preview(&v).ok_or_else(|| super::ApiError::Decode(format!("POST /v1/sandboxes/{}/expose", b.id), "no url or token".into()))
}

pub(crate) fn preview(v: &Value) -> Option<Preview> {
    let url = v.get("url").and_then(|x| x.as_str())?;
    let token = v.get("token").and_then(|x| x.as_str()).filter(|t| !t.is_empty())?;
    let url = url.split(['?', '#']).next().unwrap_or(url).trim_end_matches('/').to_string();
    Some(Preview { url, token: Secret::new(token) })
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Mount {
    pub id: String,
    #[serde(default)]
    pub volume_name: Option<String>,
    pub mount_path: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub share_effective: Option<String>,
    /// Why a `share: "node"` request runs private (`flag_off`, `replica_elsewhere`, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_fallback_reason: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct MountReq {
    pub volume: String,
    pub mount_path: String,
    pub read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub share: Option<String>,
    /// What a `share: "node"` mount does when it cannot be node-shared:
    /// [`SHARE_FALLBACK`] mounts a private copy. Without it an API that knows
    /// the field refuses (409 `share_unavailable`) a volume node-shared on
    /// another host; one that does not know it ignores it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub share_fallback: Option<String>,
}

/// The `share_fallback` every PTXP `share: "node"` mount sends: run private
/// when node share is unavailable (what a node mount always did before the
/// API could refuse). An API without the field ignores the unknown key.
pub const SHARE_FALLBACK: &str = "private";

impl MountReq {
    /// A read/write `share: "node"` mount that falls back to a private copy.
    pub fn node(volume: impl Into<String>, mount_path: impl Into<String>) -> Self {
        MountReq { volume: volume.into(), mount_path: mount_path.into(), read_only: false, share: Some("node".into()), share_fallback: Some(SHARE_FALLBACK.into()) }
    }

    /// A read/write private mount.
    pub fn private(volume: impl Into<String>, mount_path: impl Into<String>) -> Self {
        MountReq { volume: volume.into(), mount_path: mount_path.into(), read_only: false, share: Some("private".into()), share_fallback: None }
    }
}

/// A sandbox-create `volumes` entry for a `share: "node"` mount, with the same fallback.
pub fn node_mount_spec(volume: &str) -> Value {
    serde_json::json!({ "volume": volume, "share": "node", "share_fallback": SHARE_FALLBACK })
}

pub async fn mounts(ctx: &Ctx, b: &DevBox) -> Result<Vec<Mount>> {
    let v: Value = ctx.client.for_origin(b.api_url.as_deref()).get(format!("/v1/sandboxes/{}/volumes", seg(&b.id)?)).send().await?;
    Ok(rows(&v).iter().filter_map(|m| serde_json::from_value(m.clone()).ok()).collect())
}

/// `POST /v1/sandboxes/:id/volumes/_`, then polls until it leaves `pending` (60 s).
///
/// Safe to send again: the API answers an identical attach with the mount it
/// already made, so a refusal or a dropped answer is retried (90 s).
pub async fn attach_mount(ctx: &Ctx, b: &DevBox, req: &MountReq) -> Result<Mount> {
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let id = seg(&b.id)?;
    let mut span = Span::start("box.attach_mount");
    span.on_box(&b.name, &b.id, b.region.as_deref()).attr("read_only", req.read_only);
    let r = async {
        // The path travels in the body: scoped keys are refused `%` in a URL.
        let mut m: Mount = c.post(format!("/v1/sandboxes/{id}/volumes/_")).json(req).timeout(Duration::from_secs(60)).retry_refused(Duration::from_secs(90)).retry_cut(3).send().await?;
        span.phase("accept");
        let t0 = Instant::now();
        while matches!(m.state.as_str(), "pending" | "mounting") && t0.elapsed() < Duration::from_secs(60) {
            tokio::time::sleep(Duration::from_millis(500)).await;
            m = c.get(format!("/v1/sandboxes/{id}/volumes/{}", seg(&m.id)?)).send().await?;
        }
        span.phase("mounted");
        Ok(m)
    }
    .await;
    if let Ok(m) = &r {
        span.attr("state", m.state.as_str());
        if let Some(s) = &m.share_effective {
            span.attr("share", s.as_str());
        }
    }
    ctx.client.record(span.end(r.is_ok(), r.as_ref().err().and_then(|e: &super::ApiError| e.code())));
    r
}

/// `commit: false` drops the mount's writes (a read-only transfer mount).
/// A gone mount is not an error; `commit_failed` (unflushed) is sent again.
pub async fn detach_mount(ctx: &Ctx, b: &DevBox, mount_id: &str, commit: bool) -> Result<()> {
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let path = format!("/v1/sandboxes/{}/volumes/{}", seg(&b.id)?, seg(mount_id)?);
    for attempt in 0.. {
        match c.delete(&path).query("commit", commit).timeout(Duration::from_secs(180)).send_unit().await {
            Ok(()) => return Ok(()),
            Err(e) if e.is_not_found() => return Ok(()),
            Err(e) if attempt < 3 && (e.is_commit_failed() || e.body().and_then(|b| b.get("retryable")).and_then(|r| r.as_bool()) == Some(true)) => {
                tokio::time::sleep(e.retry_wait(attempt)).await;
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

/// `wss://<box origin>/v1/sandboxes/:id/terminal` (packages/cli/src/commands/sandbox.ts `terminalWsUrl`).
pub fn terminal_ws_url(ctx: &Ctx, b: &DevBox) -> String {
    let origin = ctx.client.for_origin(b.api_url.as_deref()).api_url().to_string();
    let ws = match origin.strip_prefix("http") {
        Some(rest) => format!("ws{rest}"),
        None => origin,
    };
    format!("{}/v1/sandboxes/{}/terminal", ws.trim_end_matches('/'), b.id)
}

/// A minted key: shown once.
#[derive(Clone, Debug)]
pub struct ApiKey {
    pub id: String,
    pub token: Secret,
    pub scopes: Vec<String>,
}

/// A new API key for the box's own `ptxp` (`POST /v1/auth/api-keys`).
pub async fn create_api_key(ctx: &Ctx, name: &str, scopes: &[&str]) -> Result<Secret> {
    mint_api_key(ctx, name, scopes).await.map(|k| k.token)
}

/// [`create_api_key`] with the key's id (to revoke it later).
pub async fn mint_api_key(ctx: &Ctx, name: &str, scopes: &[&str]) -> Result<ApiKey> {
    mint_api_key_until(ctx, name, scopes, None).await
}

/// [`mint_api_key`] that lapses at `expires_at` (ISO 8601).
pub async fn mint_api_key_until(ctx: &Ctx, name: &str, scopes: &[&str], expires_at: Option<&str>) -> Result<ApiKey> {
    let v: Value = ctx.client.post("/v1/auth/api-keys").json(&serde_json::json!({ "name": name, "scopes": scopes, "expires_at": expires_at })).send().await?;
    let token = v.get("token").and_then(|t| t.as_str()).filter(|t| !t.is_empty()).ok_or_else(|| super::ApiError::Decode("POST /v1/auth/api-keys".into(), "no token".into()))?;
    Ok(ApiKey {
        id: v.get("id").and_then(|t| t.as_str()).unwrap_or("").to_string(),
        token: Secret::new(token),
        scopes: v.get("scopes").and_then(|s| s.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
    })
}

/// Revoke a key by id (`DELETE /v1/auth/api-keys/:id`); an unknown id is not an error.
pub async fn revoke_api_key(ctx: &Ctx, id: &str) -> Result<()> {
    match ctx.client.delete(format!("/v1/auth/api-keys/{}", seg(id)?)).send_unit().await {
        Err(e) if e.is_not_found() => Ok(()),
        r => r,
    }
}

/// `GET /v1/auth/me`.
pub async fn whoami(ctx: &Ctx) -> Result<Value> {
    ctx.client.get("/v1/auth/me").send().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Settings;
    use serde_json::json;

    fn ctx(api: &str) -> Ctx {
        Ctx::new(Settings { profile: "default".into(), api_url: api.into(), web_url: "https://platinum.dev".into(), region: None }, Secret::new("t")).unwrap()
    }
    fn bx(api_url: Option<&str>) -> DevBox {
        let mut v = json!({"id":"sbx_1","name":"box-main","state":"running"});
        if let Some(u) = api_url {
            v["api_url"] = Value::from(u);
        }
        DevBox::from_sandbox(&v).unwrap()
    }

    #[test]
    fn terminal_urls() {
        let c = ctx("https://api.platinum.dev");
        assert_eq!(terminal_ws_url(&c, &bx(None)), "wss://api.platinum.dev/v1/sandboxes/sbx_1/terminal");
        assert_eq!(terminal_ws_url(&c, &bx(Some("https://us-east.api.platinum.dev/"))), "wss://us-east.api.platinum.dev/v1/sandboxes/sbx_1/terminal");
        // An origin the pin rule refuses keeps the configured one.
        assert_eq!(terminal_ws_url(&c, &bx(Some("https://evil.dev"))), "wss://api.platinum.dev/v1/sandboxes/sbx_1/terminal");
        assert_eq!(terminal_ws_url(&ctx("http://localhost:8080"), &bx(None)), "ws://localhost:8080/v1/sandboxes/sbx_1/terminal");
    }

    #[test]
    fn previews() {
        let p = preview(&json!({"url":"https://9000-sbx1.sbx.platinum.dev/?pt_token=abc","token":"abc"})).unwrap();
        assert_eq!(p.url, "https://9000-sbx1.sbx.platinum.dev");
        assert_eq!(p.token.expose(), "abc");
        assert!(preview(&json!({"url":"https://x"})).is_none());
    }

    #[test]
    fn mount_rows() {
        let m: Mount = serde_json::from_value(json!({"id":"vm_1","mount_path":"/home/dev","state":"mounted","share_effective":"private","generation":3})).unwrap();
        assert_eq!((m.mount_path.as_str(), m.read_only), ("/home/dev", false));
        let r = serde_json::to_value(MountReq { volume: "home".into(), mount_path: "/x".into(), read_only: true, share: None, share_fallback: None }).unwrap();
        assert_eq!(r, json!({"volume":"home","mount_path":"/x","read_only":true}));
        let n = serde_json::to_value(MountReq::node("home", "/home/dev")).unwrap();
        assert_eq!(n, json!({"volume":"home","mount_path":"/home/dev","read_only":false,"share":"node","share_fallback":"private"}));
        let p = serde_json::to_value(MountReq::private("home", "/home/dev")).unwrap();
        assert_eq!(p, json!({"volume":"home","mount_path":"/home/dev","read_only":false,"share":"private"}), "a private mount has nothing to fall back from");
        assert_eq!(node_mount_spec("w"), json!({"volume":"w","share":"node","share_fallback":"private"}));
    }
}
