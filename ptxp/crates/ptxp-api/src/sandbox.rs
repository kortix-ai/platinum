//! A box's files, previews, mounts and terminal URL, and the org's API keys.
use super::boxes::{rows, seg, DevBox};
use super::metrics::Span;
use super::{Bytes, Ctx, Result, Secret, Value};
use std::time::{Duration, Instant};

/// `PUT /v1/sandboxes/:id/files` (or `/files/atomic`: a temp file renamed
/// over `path`, which also replaces a running executable without ETXTBSY).
pub async fn put_file(ctx: &Ctx, b: &DevBox, path: &str, data: Bytes, mode: u32, atomic: bool) -> Result<()> {
    if !path.starts_with('/') || path.contains('\0') || path.split('/').any(|s| s == "..") {
        return Err(super::ApiError::Invalid(format!("not an absolute box path: {path:?}")));
    }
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
        .send_unit()
        .await;
    ctx.client.record(span.end(r.is_ok(), r.as_ref().err().and_then(|e: &super::ApiError| e.code())));
    r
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
