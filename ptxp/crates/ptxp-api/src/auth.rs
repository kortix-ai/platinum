//! Signing in, out, and who you are (packages/cli/src/commands/login.ts,
//! login-org.ts, whoami.ts). The default login is pt's loopback flow: open
//! the dashboard's `/cli-auth`, which mints a key for this computer and
//! redirects it to a localhost callback guarded by a `state` nonce. Without a
//! browser: paste a key made in the dashboard, or `--token -` from stdin.
//! Never a key in argv. This module reports through a [`Sink`] and asks for a
//! pasted key through a callback: it never draws.
use super::config::{self, Settings, TokenSource};
use super::metrics::Span;
use super::{util, CliError, Client, Ctx, Secret, Value};
use ptxp_ui::{Sink, Status, Step};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// How long the browser has to come back.
pub const LOGIN_TIMEOUT: Duration = Duration::from_secs(120);

/// The `/cli-auth` URL the browser login opens. `org` is optional and passed verbatim.
pub fn cli_auth_url(dash: &str, callback: &str, state: &str, host: &str, org: Option<&str>) -> String {
    let mut q = url::form_urlencoded::Serializer::new(String::new());
    q.append_pair("callback", callback).append_pair("state", state).append_pair("name", host);
    if let Some(o) = org.map(str::trim).filter(|o| !o.is_empty()) {
        q.append_pair("org", o);
    }
    format!("{}/cli-auth?{}", dash.trim_end_matches('/'), q.finish())
}

/// Whether the key's org (its `/v1/auth/me`) is the one asked for: exact id,
/// then exact slug, then case-insensitive name (the order the page resolves in).
pub fn org_matches(me: &Value, wanted: &str) -> bool {
    let q = wanted.trim();
    if q.is_empty() {
        return true;
    }
    let get = |p: &str| me.pointer(p).and_then(|v| v.as_str()).unwrap_or("");
    let id = Some(get("/activeOrg/id")).filter(|s| !s.is_empty()).unwrap_or(get("/orgId"));
    if !id.is_empty() && id == q {
        return true;
    }
    let slug = get("/activeOrg/slug");
    if !slug.is_empty() && slug == q {
        return true;
    }
    let name = get("/activeOrg/name");
    !name.is_empty() && name.to_lowercase() == q.to_lowercase()
}

/// How to name the key's org in messages.
pub fn org_label(me: &Value) -> String {
    let name = me.pointer("/activeOrg/name").and_then(|v| v.as_str());
    let id = me.pointer("/activeOrg/id").or_else(|| me.get("orgId")).and_then(|v| v.as_str());
    match (name, id) {
        (Some(n), Some(i)) => format!("{n} ({i})"),
        (Some(n), None) => n.to_string(),
        (None, Some(i)) => i.to_string(),
        (None, None) => "an unknown org".into(),
    }
}

/// Whether PTXP is on for the key's org: `/v1/auth/me` `features.ptxpEnabled`
/// (the control plane's flags.ptxp_enabled / the org's `ptxp` override).
/// Only `true` is a yes; a missing field is a no.
pub fn ptxp_enabled(me: &Value) -> bool {
    me.pointer("/features/ptxpEnabled").and_then(|v| v.as_bool()) == Some(true)
}

/// The refusal for an org without PTXP; `done` says what did not happen.
pub fn ptxp_unavailable(me: &Value, done: &str) -> CliError {
    CliError::new(format!("PTXP isn't available for {}; {done}", org_label(me))).hint("PTXP is invite-only: ask Platinum to enable it for your organization")
}

/// How long a yes is remembered on this computer, so an enabled user's
/// commands (and every new terminal) do not each wait on `/v1/auth/me`.
pub const PTXP_ACCESS_TTL: Duration = Duration::from_secs(24 * 3600);
const PTXP_ACCESS_FILE: &str = "ptxp-access";

/// The remembered yes's key: the API and the key, hashed (no key is stored).
fn access_key(ctx: &Ctx) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(ctx.client.api_url().as_bytes());
    h.update([0u8]);
    h.update(ctx.client.token().expose().as_bytes());
    h.finalize().iter().take(16).map(|b| format!("{b:02x}")).collect()
}

fn now_s() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// `<key> <until>` lines still valid, without `drop`.
fn access_lines(drop: &str) -> Vec<String> {
    let now = now_s();
    std::fs::read_to_string(super::paths::state_dir().join(PTXP_ACCESS_FILE))
        .unwrap_or_default()
        .lines()
        .filter(|l| {
            let mut it = l.split_whitespace();
            matches!((it.next(), it.next().and_then(|u| u.parse::<u64>().ok())), (Some(k), Some(u)) if k != drop && u > now)
        })
        .map(String::from)
        .collect()
}

fn write_access(lines: &[String]) {
    let dir = super::paths::state_dir();
    let _ = std::fs::create_dir_all(&dir);
    let body = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    let _ = super::config::write_atomic(&dir.join(PTXP_ACCESS_FILE), body.as_bytes(), 0o600);
}

/// PTXP is only for an org that has it: before a command reads or creates
/// anything, the key's org must have `features.ptxpEnabled`. A yes is
/// remembered for [`PTXP_ACCESS_TTL`]; a no is never remembered and is the
/// [`ptxp_unavailable`] refusal (exit 1).
pub async fn require_ptxp(ctx: &Ctx) -> anyhow::Result<()> {
    let key = access_key(ctx);
    let now = now_s();
    if access_lines("").iter().any(|l| l.split_whitespace().next() == Some(key.as_str())) {
        return Ok(());
    }
    // Refused (429/503) is sent again for 8 s, not the default minute: the
    // first call of every command says "busy" while there is time to read it.
    let me: Value = ctx
        .client
        .get("/v1/auth/me")
        .retry_refused(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| match e.status() {
            Some(401) => anyhow::Error::from(
                CliError::new("your Platinum key was rejected").hint("ptxp login"),
            ),
            _ => e.into(),
        })?;
    let mut lines = access_lines(&key);
    if !ptxp_enabled(&me) {
        write_access(&lines);
        return Err(ptxp_unavailable(&me, "nothing was created").into());
    }
    lines.push(format!("{key} {}", now + PTXP_ACCESS_TTL.as_secs()));
    write_access(&lines);
    Ok(())
}

/// Open `url` in this computer's browser. Best effort, detached, no output.
pub fn open_browser(url: &str) -> bool {
    let (cmd, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") { ("open", vec![url]) } else { ("xdg-open", vec![url]) };
    std::process::Command::new(cmd)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .is_ok()
}

/// One line from stdin (`--token -`), trimmed. Empty is an error.
pub fn read_token_stdin() -> std::io::Result<Secret> {
    let mut s = String::new();
    std::io::stdin().read_line(&mut s)?;
    let t = s.trim().to_string();
    if t.is_empty() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "no key on stdin"));
    }
    Ok(Secret::new(t))
}

/// What `ptxp login` was asked.
#[derive(Clone, Default)]
pub struct LoginOpts {
    /// `--org <id|slug|name>`: preselected on the authorize page; a key for
    /// another org is refused before it is stored.
    pub org: Option<String>,
    /// `--no-browser`: paste a key made in the dashboard.
    pub no_browser: bool,
    /// `--token -`: a key already in hand (read from stdin by the caller).
    pub token: Option<Secret>,
    /// `--no-input`: never ask (then a token is required).
    pub no_input: bool,
    /// Store `settings.api_url` (and its web URL) in the profile: the user
    /// chose them with `--api-url` or `--lane`.
    pub remember_urls: bool,
    /// Do not launch a browser (tests; the URL is still reported).
    pub dont_open: bool,
    /// Where the `login` event goes.
    pub recorder: Option<std::sync::Arc<dyn super::metrics::Recorder>>,
}

impl std::fmt::Debug for LoginOpts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoginOpts")
            .field("org", &self.org)
            .field("no_browser", &self.no_browser)
            .field("token", &self.token)
            .field("no_input", &self.no_input)
            .field("remember_urls", &self.remember_urls)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct LoginResult {
    pub user: String,
    pub org: String,
    pub org_id: String,
    pub profile: String,
    pub api_url: String,
    #[serde(skip)]
    pub credentials: std::path::PathBuf,
    #[serde(skip)]
    pub me: Value,
}

/// Sign in: browser loopback, paste, or a given token; verify it with
/// `/v1/auth/me` (and `--org`) BEFORE storing it; store it 0600.
/// `paste(prompt)` reads a pasted key (the caller hides the input).
pub async fn login(settings: &Settings, o: &LoginOpts, sink: &dyn Sink, paste: &(dyn Fn(&str) -> std::io::Result<String> + Send + Sync)) -> anyhow::Result<LoginResult> {
    let mut span = Span::start("login");
    span.attr("flow", if o.token.is_some() { "token" } else if o.no_browser || o.no_input { "paste" } else { "browser" });
    let r = login_inner(settings, o, sink, paste).await;
    if let Some(rec) = &o.recorder {
        let mut ev = span.end_with(&r);
        ev.api_url = Some(settings.api_url.clone());
        rec.record(&ev);
    }
    r
}

async fn login_inner(settings: &Settings, o: &LoginOpts, sink: &dyn Sink, paste: &(dyn Fn(&str) -> std::io::Result<String> + Send + Sync)) -> anyhow::Result<LoginResult> {
    let dash = settings.web_url.trim_end_matches('/');
    let wanted = o.org.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let token = match &o.token {
        Some(t) if !t.expose().trim().is_empty() => Secret::new(t.expose().trim()),
        _ => {
            let can_browser = !o.no_input && !o.no_browser && std::env::var_os("SSH_CONNECTION").is_none();
            if can_browser {
                loopback(dash, wanted, LOGIN_TIMEOUT, sink, !o.dont_open).await?
            } else {
                if o.no_input {
                    return Err(CliError::new("no key to sign in with").hint("ptxp login --token -   (reads the key from stdin)").into());
                }
                let keys = format!("{dash}/dashboard#apikeys");
                sink.step(Step::new(Status::Info, format!("create an API key at {keys}, then paste it below")));
                if let Some(w) = wanted {
                    sink.step(Step::new(Status::Info, format!("the key must belong to org \"{w}\": switch to it in the dashboard sidebar first")));
                }
                if !o.dont_open {
                    open_browser(&keys);
                }
                let t = paste("paste your pt_live_ key")?;
                Secret::new(t.trim())
            }
        }
    };
    if token.expose().is_empty() {
        return Err(CliError::new("an API key is required").into());
    }
    sink.status("checking the key");
    let client = Client::new(&settings.api_url, token.clone())?;
    let me: Value = client
        .get("/v1/auth/me")
        .send()
        .await
        .map_err(|e| match e.status() {
            Some(401 | 403) => CliError::new("that key was rejected").hint("copy it whole; check it is not revoked or expired"),
            _ => CliError::new(format!("could not check the key with {}: {e}", settings.api_url)).hint("check the API URL: ptxp config get api-url"),
        })?;
    // Checked BEFORE the key is stored: a key for another org is refused,
    // not silently used.
    if let Some(w) = wanted {
        if !org_matches(&me, w) {
            return Err(CliError::new(format!("that key belongs to {}, not \"{w}\"; nothing was saved", org_label(&me)))
                .hint("pick the org on the authorize page (or switch to it in the dashboard), then run ptxp login --org again")
                .into());
        }
    }
    // PTXP is only for an org that has it: any other org's key is refused,
    // and nothing is stored.
    if !ptxp_enabled(&me) {
        return Err(ptxp_unavailable(&me, "nothing was saved").into());
    }
    let credentials = config::store_token(&settings.profile, &token)?;
    if o.remember_urls {
        let web = (settings.web_url != config::default_web_url(&settings.api_url)).then_some(settings.web_url.as_str());
        config::set_profile(&settings.profile, &[("api_url", Some(&settings.api_url)), ("web_url", web)], false)?;
    } else if config::profiles().1.is_none() {
        // pt makes the first profile written the default one.
        config::set_profile(&settings.profile, &[], false)?;
    }
    Ok(LoginResult {
        user: me.pointer("/user/email").or_else(|| me.get("userId")).and_then(|v| v.as_str()).unwrap_or("-").to_string(),
        org: me.pointer("/activeOrg/name").or_else(|| me.get("orgId")).and_then(|v| v.as_str()).unwrap_or("-").to_string(),
        org_id: me.pointer("/activeOrg/id").or_else(|| me.get("orgId")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
        profile: settings.profile.clone(),
        api_url: settings.api_url.clone(),
        credentials,
        me,
    })
}

/// The loopback flow: a localhost server on a free port, `/cli-auth` in the
/// browser, the token back on `/callback?token=…&state=…`.
///
/// A callback with the wrong state is answered 400 and ignored (pt gave up
/// on it, so a stale tab from an earlier attempt ended the login).
pub async fn loopback(dash: &str, org: Option<&str>, timeout: Duration, sink: &dyn Sink, open: bool) -> anyhow::Result<Secret> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|e| CliError::new(format!("could not start the local login server: {e}")))?;
    let port = listener.local_addr()?.port();
    let state = util::rand_hex(16);
    let callback = format!("http://127.0.0.1:{port}/callback");
    let url = cli_auth_url(dash, &callback, &state, &util::hostname(), org);
    sink.status("waiting for you to authorize in the browser");
    // The fallback for no browser, SSH and headless use: the whole link.
    sink.link("if your browser did not open, open this link:", &url);
    if open {
        open_browser(&url);
    }
    let wait = async {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { continue };
            let req = match tokio::time::timeout(Duration::from_secs(10), read_head(&mut sock)).await {
                Ok(Ok(r)) => r,
                _ => continue,
            };
            match callback_token(&req, &state) {
                Callback::Other => {
                    let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
                }
                Callback::Mismatch => {
                    let _ = respond(&mut sock, false).await;
                    sink.status("ignored a callback with the wrong state (an old login tab?)");
                }
                Callback::Token(t) => {
                    let _ = respond(&mut sock, true).await;
                    return t;
                }
            }
        }
    };
    match tokio::time::timeout(timeout, wait).await {
        Ok(t) => Ok(t),
        Err(_) => Err(CliError::new(format!("login timed out after {} min", timeout.as_secs().div_ceil(60))).hint("ptxp login --no-browser   (paste a key)").into()),
    }
}

#[derive(Debug, PartialEq)]
enum Callback {
    Token(Secret),
    Mismatch,
    Other,
}

/// The request line's target: `GET /callback?… HTTP/1.1`.
fn callback_token(head: &str, state: &str) -> Callback {
    let target = head.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/callback" {
        return Callback::Other;
    }
    let mut token = None;
    let mut st = None;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match &*k {
            "token" => token = Some(v.into_owned()),
            "state" => st = Some(v.into_owned()),
            _ => {}
        }
    }
    // Constant-time compare: the state is the only thing a page can guess at.
    let ok = st.as_deref().is_some_and(|s| s.len() == state.len() && s.bytes().zip(state.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0);
    match token.filter(|t| !t.trim().is_empty()) {
        Some(t) if ok => Callback::Token(Secret::new(t.trim())),
        _ => Callback::Mismatch,
    }
}

async fn read_head(sock: &mut tokio::net::TcpStream) -> std::io::Result<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 16 * 1024 {
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn respond(sock: &mut tokio::net::TcpStream, ok: bool) -> std::io::Result<()> {
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>ptxp</title><body style=\"font-family:ui-monospace,monospace;background:#0a0a0c;color:#e8e8ec;text-align:center;padding-top:5rem\">{}</body>",
        if ok {
            "<h2 style=\"color:#6ebeff\">&#10003; ptxp is signed in</h2><p style=\"color:#a1a1aa\">You can close this window and return to your terminal.</p><script>setTimeout(()=>window.close(),1200)</script>"
        } else {
            "<h2 style=\"color:#f87171\">Login failed</h2><p style=\"color:#a1a1aa\">This page is from another login attempt. Run <code>ptxp login</code> again.</p>"
        }
    );
    let head = format!(
        "HTTP/1.1 {}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\ncache-control: no-store\r\nreferrer-policy: no-referrer\r\nconnection: close\r\n\r\n",
        if ok { "200 OK" } else { "400 Bad Request" },
        body.len()
    );
    sock.write_all(head.as_bytes()).await?;
    sock.write_all(body.as_bytes()).await?;
    sock.shutdown().await
}

/// `ptxp whoami`.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Whoami {
    pub user: String,
    pub org: String,
    pub org_id: String,
    pub role: String,
    pub profile: String,
    pub api_url: String,
    pub web_url: String,
    /// `dev`, `staging`, `prod`, or `custom`.
    pub lane: String,
    /// `env (PLATINUM_API_KEY)` or `stored`.
    pub auth: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    /// The key's scopes (`*` is everything); empty when they could not be read.
    pub scopes: Vec<String>,
}

/// Who the token is (`/v1/auth/me`) and what its key may do (its row in
/// `/v1/auth/api-keys`, read at the same time).
pub async fn whoami(ctx: &Ctx) -> anyhow::Result<Whoami> {
    let (me, keys) = tokio::join!(ctx.client.get("/v1/auth/me").send::<Value>(), ctx.client.get("/v1/auth/api-keys").no_retry().send::<Value>());
    let me = me.map_err(|e| match e.status() {
        Some(401) => anyhow::Error::from(CliError::new("your Platinum key was rejected").hint("ptxp login")),
        _ => e.into(),
    })?;
    let key_id = me.get("apiKeyId").and_then(|v| v.as_str()).map(String::from);
    let scopes = match (&key_id, keys) {
        (Some(id), Ok(k)) => super::boxes::rows(&k)
            .iter()
            .find(|r| r.get("id").and_then(|v| v.as_str()) == Some(id))
            .and_then(|r| r.get("scopes"))
            .and_then(|s| s.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect::<Vec<_>>())
            .map(|v| if v.is_empty() { vec!["*".to_string()] } else { v })
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    let src = config::token_with_source(&ctx.settings.profile).map(|(_, s)| s);
    let txt = |p: &str| me.pointer(p).and_then(|v| v.as_str()).map(String::from);
    Ok(Whoami {
        user: txt("/user/email").or_else(|| txt("/userId")).unwrap_or_else(|| "-".into()),
        org: txt("/activeOrg/name").or_else(|| txt("/orgId")).unwrap_or_else(|| "-".into()),
        org_id: txt("/activeOrg/id").or_else(|| txt("/orgId")).unwrap_or_default(),
        role: txt("/orgRole").or_else(|| txt("/role")).unwrap_or_else(|| "-".into()),
        profile: ctx.settings.profile.clone(),
        api_url: ctx.settings.api_url.clone(),
        web_url: ctx.settings.web_url.clone(),
        lane: config::get(&ctx.settings, config::Key::Lane),
        auth: match src {
            Some(TokenSource::Env(k)) => format!("env ({k})"),
            _ => "stored".into(),
        },
        key_id,
        scopes,
    })
}

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct LogoutResult {
    pub profile: String,
    /// A stored key was removed.
    pub removed: bool,
    /// The key's id, when it was revoked on the server.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked: Option<String>,
    /// Why it could not be revoked (it is removed here regardless).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoke_error: Option<String>,
    /// `PLATINUM_API_KEY`/`PT_TOKEN` is set: still signed in through it.
    pub env_key: bool,
}

/// `ptxp logout`: revoke the profile's stored key on the server (when
/// `revoke`), then remove it here. The removal never waits on the network
/// succeeding: a key that cannot be revoked now is still forgotten.
pub async fn logout(settings: &Settings, revoke: bool) -> anyhow::Result<LogoutResult> {
    let mut out = LogoutResult { profile: settings.profile.clone(), env_key: config::token_with_source(&settings.profile).is_some_and(|(_, s)| s != TokenSource::Stored), ..Default::default() };
    let Some(tok) = config::stored_token(&settings.profile) else { return Ok(out) };
    if revoke {
        match revoke_token(&Client::new(&settings.api_url, tok.clone())?, &tok).await {
            Ok(id) => out.revoked = id,
            Err(e) => out.revoke_error = Some(e.to_string()),
        }
    }
    out.removed = config::delete_token(&settings.profile)?;
    Ok(out)
}

/// Revoke the key `token` is, through `client` (any key of the same org;
/// the key itself works). Its id comes from `/v1/auth/me` as that key.
/// None: the token is not an API key (a session) or was already gone.
pub async fn revoke_token(client: &Client, token: &Secret) -> anyhow::Result<Option<String>> {
    let as_it = Client::new(client.configured_url(), token.clone())?;
    let me: Value = match as_it.get("/v1/auth/me").send().await {
        Ok(m) => m,
        // Already revoked or expired: nothing left to do.
        Err(e) if e.status() == Some(401) => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let Some(id) = me.get("apiKeyId").and_then(|v| v.as_str()).map(String::from) else { return Ok(None) };
    match client.delete(format!("/v1/auth/api-keys/{id}")).send_unit().await {
        Ok(()) => Ok(Some(id)),
        Err(e) if e.is_not_found() => Ok(None),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_authorize_url() {
        let u = cli_auth_url("https://platinum.dev/", "http://127.0.0.1:5000/callback", "abc", "mac book", None);
        assert_eq!(u, "https://platinum.dev/cli-auth?callback=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback&state=abc&name=mac+book");
        let u = cli_auth_url("https://dev.platinum.dev", "cb", "s", "h", Some(" Kortix AI "));
        assert!(u.ends_with("&org=Kortix+AI"), "{u}");
        assert!(!cli_auth_url("d", "cb", "s", "h", Some("  ")).contains("org="));
    }

    #[test]
    fn orgs() {
        let me = json!({"orgId":"org_1","activeOrg":{"id":"org_1","slug":"kortix","name":"Kortix AI"}});
        assert!(org_matches(&me, "org_1"));
        assert!(org_matches(&me, "kortix"));
        assert!(org_matches(&me, "kortix ai"));
        assert!(org_matches(&me, ""));
        assert!(!org_matches(&me, "other"));
        assert!(org_matches(&json!({"orgId":"org_2"}), "org_2"));
        assert_eq!(org_label(&me), "Kortix AI (org_1)");
        assert_eq!(org_label(&json!({"orgId":"org_2"})), "org_2");
        assert_eq!(org_label(&json!({})), "an unknown org");
    }

    #[test]
    fn callbacks() {
        let s = "0123456789abcdef0123456789abcdef";
        let req = |t: &str| format!("GET {t} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert_eq!(callback_token(&req(&format!("/callback?token=pt_live_a_b&state={s}")), s), Callback::Token(Secret::new("pt_live_a_b")));
        assert_eq!(callback_token(&req(&format!("/callback?state={s}&token=pt%5Flive%20")), s), Callback::Token(Secret::new("pt_live")));
        assert_eq!(callback_token(&req("/callback?token=x&state=wrong"), s), Callback::Mismatch);
        assert_eq!(callback_token(&req(&format!("/callback?state={s}")), s), Callback::Mismatch);
        assert_eq!(callback_token(&req("/favicon.ico"), s), Callback::Other);
        assert_eq!(callback_token("", s), Callback::Other);
    }

    #[tokio::test]
    async fn the_loopback_flow() {
        struct Spy(std::sync::Mutex<Vec<String>>);
        impl Sink for Spy {
            fn status(&self, m: &str) {
                self.0.lock().unwrap().push(m.to_string());
            }
            fn step(&self, s: Step) {
                self.0.lock().unwrap().push(s.label);
            }
            fn link(&self, _: &str, url: &str) {
                self.0.lock().unwrap().push(format!("visit {url}"));
            }
        }
        let spy = Spy(Default::default());
        let flow = loopback("https://platinum.dev", Some("kortix"), Duration::from_secs(10), &spy, false);
        let browser = async {
            // Play the browser: find the URL the flow reported, hit the callback.
            let url = loop {
                tokio::time::sleep(Duration::from_millis(20)).await;
                if let Some(l) = spy.0.lock().unwrap().iter().find(|l| l.contains("cli-auth?")) {
                    break l.split_whitespace().last().unwrap().to_string();
                }
            };
            let u = url::Url::parse(&url).unwrap();
            let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
            assert_eq!(q["org"], "kortix");
            let cb = url::Url::parse(&q["callback"]).unwrap();
            let get = |path: String| {
                let addr = format!("127.0.0.1:{}", cb.port().unwrap());
                async move {
                    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
                    s.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
                    let mut r = String::new();
                    s.read_to_string(&mut r).await.unwrap();
                    r
                }
            };
            assert!(get("/favicon.ico".into()).await.starts_with("HTTP/1.1 404"));
            // A stale tab's callback is refused and the flow keeps waiting.
            assert!(get("/callback?token=old&state=nope".into()).await.starts_with("HTTP/1.1 400"));
            let ok = get(format!("/callback?token=pt_live_new&state={}", q["state"])).await;
            assert!(ok.starts_with("HTTP/1.1 200") && ok.contains("no-store"), "{ok}");
        };
        let (tok, ()) = tokio::join!(flow, browser);
        assert_eq!(tok.unwrap().expose(), "pt_live_new");
    }

    #[tokio::test]
    async fn the_loopback_times_out() {
        let e = loopback("https://platinum.dev", None, Duration::from_millis(100), &ptxp_ui::Quiet, false).await.unwrap_err();
        let c = e.downcast_ref::<CliError>().unwrap();
        assert!(c.message.contains("timed out") && c.hint.as_deref().unwrap().contains("--no-browser"));
    }
}
