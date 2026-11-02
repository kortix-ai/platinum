//! `ptxp share`: a box port at a URL other people (or other devices) can
//! open, on Platinum's preview URLs (`POST /v1/sandboxes/:id/expose`).
//! Private by default: the link carries its token (`?t=`), lives a day, and
//! is refused (404) without it. `--public` drops the token. `--stop`
//! unexposes the port, which kills every token minted for it.
//!
//! The links this computer made are kept in `~/.config/platinum/shares.json`
//! (0600: a private link is a credential) for `ptxp share --list` and the
//! share column of `ptxp ports`. From a box, `ptxp local share <port>` asks
//! this computer over the link, so the box's own key never mints a link
//! (and a box may only ask for a private one).
use ptxp_api::boxes::DevBox;
use ptxp_api::Ctx;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;

pub const DEFAULT_TTL: Duration = Duration::from_secs(86_400);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Share {
    #[serde(rename = "box")]
    pub box_name: String,
    pub port: u16,
    /// The URL to hand out (with `?t=` when private).
    pub url: String,
    pub public: bool,
    /// Unix seconds.
    pub expires: u64,
    pub created: u64,
}

impl Share {
    pub fn live(&self, now: u64) -> bool {
        self.public || self.expires > now
    }
}

pub fn path() -> PathBuf {
    ptxp_api::paths::config_dir().join("shares.json")
}

pub fn read() -> Vec<Share> {
    std::fs::read(path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write(v: &[Share]) -> std::io::Result<()> {
    ptxp_api::config::write_atomic(&path(), &serde_json::to_vec_pretty(v).map_err(std::io::Error::other)?, 0o600)
}

/// The live links for `box_name`'s ports, by port.
pub fn for_box(box_name: &str) -> std::collections::BTreeMap<u16, Share> {
    let now = super::table::now_secs();
    read().into_iter().filter(|s| s.box_name == box_name && s.live(now)).map(|s| (s.port, s)).collect()
}

/// `1h`, `1d`, `7d`, `30m`, `90s` → a duration (1 minute to 365 days).
pub fn parse_ttl(s: &str) -> Option<Duration> {
    let s = s.trim();
    let (n, unit) = s.split_at(s.find(|c: char| !c.is_ascii_digit())?);
    let n: u64 = n.parse().ok()?;
    let secs = match unit {
        "s" => n,
        "m" => n * 60,
        "h" => n * 3600,
        "d" => n * 86_400,
        "w" => n * 7 * 86_400,
        _ => return None,
    };
    (60..=365 * 86_400).contains(&secs).then(|| Duration::from_secs(secs))
}

/// `https://…/?t=TOKEN` from the expose answer.
pub fn link_of(v: &Value) -> Option<(String, bool)> {
    let url = v.get("url")?.as_str()?;
    let base = url.split(['?', '#']).next().unwrap_or(url);
    let base = if base.ends_with('/') { base.to_string() } else { format!("{base}/") };
    match v.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()) {
        Some(t) => Some((format!("{base}?t={t}"), false)),
        None => Some((base, true)),
    }
}

/// Expose `port` on `b` and remember the link.
pub async fn share(ctx: &Ctx, b: &DevBox, port: u16, public: bool, ttl: Duration) -> anyhow::Result<Share> {
    if port == super::protocol::AGENT_PORT || port == 0 {
        anyhow::bail!(ptxp_api::CliError::new(format!("port {port} is the link's own")).code(2));
    }
    let body = json!({ "port": port, "public": public, "ttl_seconds": ttl.as_secs() });
    let v: Value = ctx.client.for_origin(b.api_url.as_deref()).post(format!("/v1/sandboxes/{}/expose", b.id)).json(&body).send().await?;
    let (url, is_public) = link_of(&v).ok_or_else(|| anyhow::anyhow!("the expose answer has no url"))?;
    let now = super::table::now_secs();
    let s = Share { box_name: b.name.clone(), port, url, public: is_public, expires: if is_public { 0 } else { now + ttl.as_secs() }, created: now };
    let mut all: Vec<Share> = read().into_iter().filter(|x| !(x.box_name == b.name && x.port == port) && x.live(now)).collect();
    all.push(s.clone());
    write(&all)?;
    Ok(s)
}

/// Unexpose `port` (every link to it stops working) and forget it.
pub async fn stop(ctx: &Ctx, b: &DevBox, port: u16) -> anyhow::Result<()> {
    if port == super::protocol::AGENT_PORT {
        anyhow::bail!(ptxp_api::CliError::new("port 47000 is the link's own").code(2));
    }
    ctx.client.for_origin(b.api_url.as_deref()).delete(format!("/v1/sandboxes/{}/expose/{port}", b.id)).send_unit().await?;
    let now = super::table::now_secs();
    let all: Vec<Share> = read().into_iter().filter(|x| !(x.box_name == b.name && x.port == port) && x.live(now)).collect();
    write(&all)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ttls_and_links() {
        assert_eq!(parse_ttl("1h"), Some(Duration::from_secs(3600)));
        assert_eq!(parse_ttl("7d"), Some(Duration::from_secs(7 * 86_400)));
        assert_eq!(parse_ttl("30m"), Some(Duration::from_secs(1800)));
        assert_eq!(parse_ttl("5s"), None);
        assert_eq!(parse_ttl("400d"), None);
        assert_eq!(parse_ttl("1y"), None);
        assert_eq!(parse_ttl("d"), None);
        let v = json!({ "url": "https://3000-01k.sbx.platinum.dev?t=old", "token": "abc" });
        assert_eq!(link_of(&v), Some(("https://3000-01k.sbx.platinum.dev/?t=abc".into(), false)));
        let v = json!({ "url": "https://3000-01k.sbx.platinum.dev/", "public": true });
        assert_eq!(link_of(&v), Some(("https://3000-01k.sbx.platinum.dev/".into(), true)));
        let s = Share { box_name: "m".into(), port: 1, url: String::new(), public: false, expires: 10, created: 0 };
        assert!(s.live(9) && !s.live(10));
    }
}
