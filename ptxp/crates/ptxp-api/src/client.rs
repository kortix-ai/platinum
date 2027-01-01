//! The one HTTPS client (packages/cli/src/client.ts, the SDK's `request`):
//! rustls with compiled-in roots, HTTP/2 where the edge offers it, keep-alive,
//! TCP_NODELAY, one connection pool for the whole process. A call is typed on
//! failure ([`ApiError`]), retried when the server refused it, timed, and
//! reported to the client's [`Recorder`].
use super::metrics::{self, Event, Recorder};
use super::{config, ApiError, Bytes, CliError, Method, Result, Secret, Value};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a refused call (429, 503 capacity) is sent again by default.
pub const REFUSED_BUDGET: Duration = Duration::from_secs(60);
const USER_AGENT: &str = concat!("ptxp/", env!("PTXP_BUILD_VERSION"));

/// The process's control pool: every [`Client`], pinned or not, shares it.
/// Renewed after a wake ([`renew_pools`]).
fn http() -> reqwest::Client {
    lane(None)
}

/// Pools (each its own TCP connection under HTTP/2) for bulk block PUTs:
/// megabytes of block DATA never queue a control call behind them on one
/// TCP stream, and several congestion windows carry a lossy uplink.
pub const BULK_LANES: usize = 3;

fn bulk_http(lane_no: usize) -> reqwest::Client {
    lane(Some(lane_no % BULK_LANES))
}

/// The pools: index 0 control, 1.. bulk lanes.
fn pools() -> &'static std::sync::RwLock<Vec<Option<reqwest::Client>>> {
    static POOLS: OnceLock<std::sync::RwLock<Vec<Option<reqwest::Client>>>> = OnceLock::new();
    POOLS.get_or_init(|| std::sync::RwLock::new(vec![None; 1 + BULK_LANES]))
}

fn lane(bulk: Option<usize>) -> reqwest::Client {
    let i = bulk.map_or(0, |l| 1 + l);
    if let Some(c) = pools().read().unwrap_or_else(|e| e.into_inner())[i].clone() {
        return c;
    }
    let mut w = pools().write().unwrap_or_else(|e| e.into_inner());
    w[i].get_or_insert_with(build).clone()
}

/// Drop every pooled connection: the next call dials afresh. After this
/// computer slept, a pooled connection looks idle for only a moment (its
/// clock did not run) and a call on it hangs until its timeout
/// ([`crate::wake`]). Calls in flight keep the connection they have.
pub fn renew_pools() {
    let mut w = pools().write().unwrap_or_else(|e| e.into_inner());
    w.iter_mut().for_each(|c| *c = None);
}

fn build() -> reqwest::Client {
    {
        reqwest::Client::builder()
            .use_rustls_tls()
            .user_agent(USER_AGENT)
            .tcp_nodelay(true)
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(30))
            .http2_adaptive_window(true)
            // Redirects would carry the bearer to wherever they point.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("the TLS client builds with compiled-in roots")
    }
}

/// One pooled HTTPS client (rustls, HTTP/2, keep-alive) and a bearer token.
/// Cheap to clone. [`Client::for_origin`] gives the client for a sandbox's own
/// `api_url` (same token, same pool), accepted only under the configured
/// API's parent domain (packages/sdk-ts/src/origin.ts `pinnableOrigin`).
#[derive(Clone)]
pub struct Client {
    pub(crate) inner: Arc<ClientInner>,
}

pub(crate) struct ClientInner {
    /// The pool: None the control pool, Some(n) bulk lane n (fetched per
    /// call, so a renewed pool takes effect at once).
    lane: Option<usize>,
    api_url: String,
    /// The API the user configured: every pin is checked against it, so a
    /// pinned client cannot hop to a third origin.
    configured: String,
    token: Secret,
    recorder: Option<Arc<dyn Recorder>>,
}

impl ClientInner {
    fn http(&self) -> reqwest::Client {
        match self.lane {
            None => http(),
            Some(l) => bulk_http(l),
        }
    }
}

impl Client {
    pub fn new(api_url: &str, token: Secret) -> Result<Client> {
        let api_url = api_url.trim().trim_end_matches('/').to_string();
        match url::Url::parse(&api_url) {
            Ok(u) if matches!(u.scheme(), "https" | "http") && u.host_str().is_some() => {}
            _ => return Err(ApiError::Invalid(format!("not an API URL: {api_url}"))),
        }
        if !crate::util::bearer_url_ok(&api_url) {
            return Err(ApiError::Invalid(format!(
                "{api_url} is plain http: your Platinum key would travel in clear text (use https, or PTXP_ALLOW_HTTP=1 for a self-hosted Platinum without TLS)"
            )));
        }
        Ok(Client {
            inner: Arc::new(ClientInner { lane: None, configured: api_url.clone(), api_url, token, recorder: None }),
        })
    }
    /// This client, reporting every call to `r` (pinned clients made from it too).
    pub fn with_recorder(&self, r: Arc<dyn Recorder>) -> Client {
        let i = &self.inner;
        Client {
            inner: Arc::new(ClientInner {
                lane: i.lane,
                api_url: i.api_url.clone(),
                configured: i.configured.clone(),
                token: i.token.clone(),
                recorder: Some(r),
            }),
        }
    }
    /// This client on bulk pool `lane` (block uploads; same origin, token, recorder).
    pub fn bulk(&self, lane: usize) -> Client {
        let i = &self.inner;
        Client {
            inner: Arc::new(ClientInner {
                lane: Some(lane % BULK_LANES),
                api_url: i.api_url.clone(),
                configured: i.configured.clone(),
                token: i.token.clone(),
                recorder: i.recorder.clone(),
            }),
        }
    }
    pub fn api_url(&self) -> &str {
        &self.inner.api_url
    }
    /// The API the user configured (equal to [`Client::api_url`] unless pinned).
    pub fn configured_url(&self) -> &str {
        &self.inner.configured
    }
    pub fn token(&self) -> &Secret {
        &self.inner.token
    }
    /// The client for `origin` when it is pinnable, else this one.
    pub fn for_origin(&self, origin: Option<&str>) -> Client {
        let raw = origin.unwrap_or("").trim().trim_end_matches('/');
        if raw.is_empty() || raw == self.inner.api_url {
            return self.clone();
        }
        match pinnable_origin(&self.inner.configured, raw) {
            Some(o) if o != self.inner.api_url => {
                let i = &self.inner;
                Client {
                    inner: Arc::new(ClientInner {
                        lane: i.lane,
                        api_url: o,
                        configured: i.configured.clone(),
                        token: i.token.clone(),
                        recorder: i.recorder.clone(),
                    }),
                }
            }
            _ => self.clone(),
        }
    }
    /// Hand a finished event to the recorder, if there is one.
    pub fn record(&self, e: Event) {
        if let Some(r) = &self.inner.recorder {
            r.record(&e);
        }
    }
    pub fn recording(&self) -> bool {
        self.inner.recorder.is_some()
    }
    pub fn call(&self, method: Method, path: impl Into<String>) -> Call<'_> {
        let idempotent = matches!(method, Method::GET | Method::HEAD | Method::PUT | Method::DELETE);
        Call {
            client: self,
            method,
            path: path.into(),
            query: Vec::new(),
            body: Body::None,
            headers: Vec::new(),
            timeout: None,
            refused_budget: REFUSED_BUDGET,
            cuts: if idempotent { 2 } else { 0 },
        }
    }
    pub fn get(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::GET, path)
    }
    pub fn post(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::POST, path)
    }
    pub fn put(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::PUT, path)
    }
    pub fn patch(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::PATCH, path)
    }
    pub fn delete(&self, path: impl Into<String>) -> Call<'_> {
        self.call(Method::DELETE, path)
    }
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client").field("api_url", &self.inner.api_url).field("token", &self.inner.token).finish()
    }
}

fn is_loopback(host: &str) -> bool {
    host == "localhost" || host.ends_with(".localhost") || host == "[::1]" || (is_v4(host) && host.starts_with("127."))
}
fn is_v4(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4 && parts.iter().all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|c| c.is_ascii_digit()))
}
fn is_ip(host: &str) -> bool {
    host.starts_with('[') || is_v4(host)
}

/// `pinnableOrigin`: `candidate` when it may receive the token, else None.
///
/// The token goes only where the user's configuration already points: https
/// (http only to loopback, or when the configured API is itself http), no
/// userinfo, and the configured host or a name under its parent domain
/// (`api.platinum.dev` → `*.platinum.dev`). Anything else stays on the
/// configured origin, which proxies sandbox calls to their region anyway.
pub fn pinnable_origin(configured: &str, candidate: &str) -> Option<String> {
    let o = candidate.trim().trim_end_matches('/').to_string();
    let home = url::Url::parse(configured).ok()?;
    let target = url::Url::parse(&o).ok()?;
    if !target.username().is_empty() || target.password().is_some() {
        return None;
    }
    let host = target.host_str()?.to_ascii_lowercase();
    let home_host = home.host_str()?.to_ascii_lowercase();
    match target.scheme() {
        "http" => {
            if !is_loopback(&host) && home.scheme() != "http" {
                return None;
            }
        }
        "https" => {}
        _ => return None,
    }
    if host == home_host || (is_loopback(&host) && is_loopback(&home_host)) {
        return Some(o);
    }
    if is_ip(&host) || is_ip(&home_host) {
        return None;
    }
    let labels: Vec<&str> = home_host.split('.').collect();
    let parent = if labels.len() > 2 { labels[1..].join(".") } else { home_host.clone() };
    let Some(sub) = host.strip_suffix(&format!(".{parent}")) else {
        return (host == parent).then_some(o);
    };
    // Preview hosts (`<port>-<sbx>.sbx.platinum.dev`, `*.sbx-staging…`) are
    // served by boxes: a box must never learn this computer's bearer.
    (!sub.split('.').any(|l| l.starts_with("sbx") || l.contains("sbx_"))).then_some(o)
}

#[derive(Clone)]
enum Body {
    None,
    Json(Value),
    Bytes(Bytes),
}

/// One request. `client.post("/v1/sandboxes").json(&body).query("wait_for_state", "running").send::<Value>()`.
///
/// A call the server refused (429, a 503 that is not `commit_failed`) is sent
/// again after the server's `Retry-After` (else backoff) for up to 60 s; an
/// idempotent one (GET, PUT, DELETE) is also sent again twice after a
/// dropped connection. [`Call::no_retry`] turns both off.
pub struct Call<'a> {
    client: &'a Client,
    method: Method,
    path: String,
    query: Vec<(String, String)>,
    body: Body,
    headers: Vec<(String, String)>,
    timeout: Option<Duration>,
    refused_budget: Duration,
    cuts: u32,
}

/// A whole answer: status and body.
struct Answer {
    status: u16,
    body: Bytes,
}

impl<'a> Call<'a> {
    pub fn query(mut self, k: &str, v: impl ToString) -> Self {
        self.query.push((k.to_string(), v.to_string()));
        self
    }
    /// [`Call::query`] when `v` is Some.
    pub fn query_opt(self, k: &str, v: Option<impl ToString>) -> Self {
        match v {
            Some(v) => self.query(k, v),
            None => self,
        }
    }
    pub fn json<T: serde::Serialize>(mut self, body: &T) -> Self {
        self.body = Body::Json(serde_json::to_value(body).unwrap_or(Value::Null));
        self
    }
    pub fn bytes(mut self, body: Bytes) -> Self {
        self.body = Body::Bytes(body);
        self
    }
    pub fn header(mut self, k: &str, v: impl Into<String>) -> Self {
        self.headers.push((k.to_string(), v.into()));
        self
    }
    /// Default 30 s; long calls (uploads, waits) set their own. Covers the
    /// whole answer for [`Call::send`]; headers only for [`Call::send_raw`].
    pub fn timeout(mut self, d: Duration) -> Self {
        self.timeout = Some(d);
        self
    }
    /// How long a refused call keeps being sent again (default 60 s; zero = never).
    pub fn retry_refused(mut self, budget: Duration) -> Self {
        self.refused_budget = budget;
        self
    }
    /// Times a dropped connection is sent again (default 2 for GET/PUT/DELETE, else 0).
    pub fn retry_cut(mut self, n: u32) -> Self {
        self.cuts = n;
        self
    }
    /// One attempt: the caller has its own retry loop.
    pub fn no_retry(mut self) -> Self {
        self.refused_budget = Duration::ZERO;
        self.cuts = 0;
        self
    }

    /// The answer, decoded. A non-2xx is [`ApiError::Http`] with the body's code.
    pub async fn send<T: serde::de::DeserializeOwned>(self) -> Result<T> {
        let what = self.what();
        let a = self.run().await?;
        decode(&what, &a.body)
    }
    /// The answer discarded.
    pub async fn send_unit(self) -> Result<()> {
        self.run().await.map(|_| ())
    }
    /// The raw response (streams, SSE, ranges). Non-2xx is still an error.
    pub async fn send_raw(self) -> Result<reqwest::Response> {
        let started = Instant::now();
        let what = self.what();
        let mut attempts = 0u32;
        let mut waited = Duration::ZERO;
        let deadline = started + self.refused_budget;
        let mut cuts = self.cuts;
        let r = loop {
            attempts += 1;
            let r = async {
                let res = self.send_once().await?;
                if res.status().is_success() {
                    return Ok(res);
                }
                let status = res.status().as_u16();
                let headers = res.headers().clone();
                let body = tokio::time::timeout(self.deadline(), res.bytes()).await.ok().and_then(|b| b.ok()).unwrap_or_default();
                Err(self.http_error(status, &headers, &body))
            }
            .await;
            match r {
                Ok(res) => break Ok(res),
                Err(e) => match self.again(&e, attempts - 1, deadline, &mut cuts) {
                    Some(w) => {
                        waited += w;
                        tokio::time::sleep(w).await;
                    }
                    None => break Err(e),
                },
            }
        };
        let status = match &r {
            Ok(res) => res.status().as_u16(),
            Err(e) => e.status().unwrap_or(0),
        };
        self.report(started, &what, status, attempts, waited, None, 0, r.as_ref().err());
        r
    }

    fn deadline(&self) -> Duration {
        self.timeout.unwrap_or(DEFAULT_TIMEOUT)
    }

    /// `METHOD /path` (no query: it can name the user's files).
    fn what(&self) -> String {
        let p = self.path.split('?').next().unwrap_or("");
        let p = match p.find("://") {
            Some(i) => p[i + 3..].find('/').map(|j| &p[i + 3 + j..]).unwrap_or("/"),
            None => p,
        };
        format!("{} {}", self.method, p)
    }

    fn url(&self) -> Result<url::Url> {
        let base = &self.client.inner.api_url;
        let absolute = self.path.starts_with("https://") || self.path.starts_with("http://");
        let mut u = if absolute {
            url::Url::parse(&self.path).map_err(|e| ApiError::Invalid(format!("{}: {e}", self.what())))?
        } else {
            let sep = if self.path.starts_with('/') { "" } else { "/" };
            url::Url::parse(&format!("{base}{sep}{}", self.path)).map_err(|e| ApiError::Invalid(format!("{}: {e}", self.what())))?
        };
        if absolute {
            // client.ts: an absolute URL never gets the bearer for another origin.
            let home = url::Url::parse(base).map_err(|e| ApiError::Invalid(e.to_string()))?;
            if u.origin() != home.origin() {
                return Err(ApiError::Invalid(format!(
                    "refusing to send your Platinum credential to {}: the configured API is {}",
                    u.origin().ascii_serialization(),
                    home.origin().ascii_serialization()
                )));
            }
        }
        if !self.query.is_empty() {
            let mut q = u.query_pairs_mut();
            for (k, v) in &self.query {
                q.append_pair(k, v);
            }
        }
        Ok(u)
    }

    async fn send_once(&self) -> Result<reqwest::Response> {
        let url = self.url()?;
        let mut req = self
            .client
            .inner
            .http()
            .request(self.method.clone(), url)
            .bearer_auth(self.client.inner.token.expose());
        if !self.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("accept")) {
            req = req.header(reqwest::header::ACCEPT, "application/json");
        }
        for (k, v) in &self.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        req = match &self.body {
            Body::None => req,
            Body::Json(v) => req.header(reqwest::header::CONTENT_TYPE, "application/json").body(serde_json::to_vec(v).unwrap_or_default()),
            Body::Bytes(b) => req.header(reqwest::header::CONTENT_TYPE, "application/octet-stream").body(b.clone()),
        };
        match tokio::time::timeout(self.deadline(), req.send()).await {
            Err(_) => Err(ApiError::Timeout(self.what())),
            Ok(Err(e)) => Err(transport_error(&self.what(), e)),
            Ok(Ok(res)) => Ok(res),
        }
    }

    fn http_error(&self, status: u16, headers: &reqwest::header::HeaderMap, body: &[u8]) -> ApiError {
        let parsed: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        let message = ["error", "message"]
            .iter()
            .find_map(|k| parsed.get(*k).and_then(|v| v.as_str()).map(String::from))
            .unwrap_or_else(|| format!("HTTP {status}"));
        let code = parsed.get("code").and_then(|v| v.as_str()).map(String::from);
        let ra = headers.get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok());
        let (method, path) = self.what().split_once(' ').map(|(m, p)| (m.to_string(), p.to_string())).unwrap_or_default();
        ApiError::Http { method, path, status, code, retry_after: super::error::retry_after(ra, &parsed), message, body: parsed }
    }

    /// The wait before sending again, or None to give up.
    fn again(&self, e: &ApiError, attempt: u32, deadline: Instant, cuts: &mut u32) -> Option<Duration> {
        if e.is_refused() {
            let wait = e.retry_wait(attempt);
            return (Instant::now() + wait <= deadline).then_some(wait);
        }
        if matches!(e, ApiError::Connection(..)) && *cuts > 0 {
            *cuts -= 1;
            // A cut is the API restarting: back off briefly, not by the refusal clock.
            return Some(super::error::backoff(attempt).min(Duration::from_secs(5)));
        }
        None
    }

    async fn run(self) -> Result<Answer> {
        let started = Instant::now();
        let what = self.what();
        let mut attempts = 0u32;
        let mut waited = Duration::ZERO;
        let deadline = started + self.refused_budget;
        let mut cuts = self.cuts;
        let mut headers_at = Duration::ZERO;
        let r = loop {
            attempts += 1;
            let t0 = Instant::now();
            let r: Result<Answer> = async {
                let left = self.deadline();
                let res = self.send_once().await?;
                headers_at = t0.elapsed();
                let status = res.status().as_u16();
                let headers = res.headers().clone();
                let body = match tokio::time::timeout(left.saturating_sub(t0.elapsed()).max(Duration::from_secs(1)), res.bytes()).await {
                    Err(_) => return Err(ApiError::Timeout(what.clone())),
                    Ok(Err(e)) => return Err(transport_error(&what, e)),
                    Ok(Ok(b)) => b,
                };
                if (200..300).contains(&status) {
                    Ok(Answer { status, body })
                } else {
                    Err(self.http_error(status, &headers, &body))
                }
            }
            .await;
            match r {
                Ok(a) => break Ok(a),
                Err(e) => match self.again(&e, attempts - 1, deadline, &mut cuts) {
                    Some(w) => {
                        waited += w;
                        tokio::time::sleep(w).await;
                    }
                    None => break Err(e),
                },
            }
        };
        if self.client.recording() {
            let (status, n) = match &r {
                Ok(a) => (a.status, a.body.len() as u64),
                Err(e) => (e.status().unwrap_or(0), 0),
            };
            self.report(started, &what, status, attempts, waited, Some(headers_at), n, r.as_ref().err());
        }
        r
    }

    #[allow(clippy::too_many_arguments)]
    fn report(&self, started: Instant, what: &str, status: u16, attempts: u32, waited: Duration, headers: Option<Duration>, bytes: u64, err: Option<&ApiError>) {
        if !self.client.recording() {
            return;
        }
        let total = started.elapsed();
        let mut phases = Vec::new();
        if !waited.is_zero() {
            phases.push(("retry_wait".to_string(), metrics::ms(waited)));
        }
        if let Some(h) = headers {
            phases.push(("headers".to_string(), metrics::ms(h)));
            phases.push(("body".to_string(), metrics::ms(total.saturating_sub(h).saturating_sub(waited))));
        }
        let up = match &self.body {
            Body::Bytes(b) => b.len() as u64,
            _ => 0,
        };
        let mut attrs = std::collections::BTreeMap::new();
        attrs.insert("method".into(), Value::from(self.method.as_str()));
        attrs.insert("route".into(), Value::from(metrics::route_template(what.split_once(' ').map(|x| x.1).unwrap_or(""))));
        attrs.insert("status".into(), Value::from(status));
        attrs.insert("attempts".into(), Value::from(attempts));
        if up > 0 {
            attrs.insert("bytes_up".into(), Value::from(up));
        }
        self.client.record(Event {
            op: "api".into(),
            ms: metrics::ms(total),
            ok: err.is_none(),
            error_code: err.map(metrics::api_error_code),
            bytes: (bytes > 0).then_some(bytes),
            api_url: Some(self.client.inner.api_url.clone()),
            phases,
            attrs,
            ..Default::default()
        });
    }
}

fn decode<T: serde::de::DeserializeOwned>(what: &str, body: &[u8]) -> Result<T> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return serde_json::from_value(Value::Null).map_err(|e| ApiError::Decode(what.to_string(), e.to_string()));
    }
    serde_json::from_slice(body).map_err(|e| {
        // A Wi-Fi login page or a proxy answers plain HTTP with its own HTML.
        let head = body
            .iter()
            .skip_while(|b| b.is_ascii_whitespace())
            .take(1)
            .next();
        if head == Some(&b'<') {
            return ApiError::Decode(what.to_string(), super::error::NOT_PLATINUM.to_string());
        }
        ApiError::Decode(what.to_string(), e.to_string())
    })
}

/// A transport failure as a typed error, without the URL (its query can name
/// the user's files) and with the root cause ("connection refused").
pub(crate) fn transport_error(what: &str, e: reqwest::Error) -> ApiError {
    if e.is_timeout() {
        return ApiError::Timeout(what.to_string());
    }
    let e = e.without_url();
    let mut msg = e.to_string();
    let mut src = std::error::Error::source(&e);
    while let Some(s) = src {
        let m = s.to_string();
        if !m.is_empty() && !msg.contains(&m) {
            msg = m;
        }
        src = s.source();
    }
    ApiError::Connection(what.to_string(), msg)
}

/// What every command gets: a client and the settings it came from.
#[derive(Clone)]
pub struct Ctx {
    pub client: Client,
    pub settings: config::Settings,
}

impl Ctx {
    /// Settings and token from the environment. No token: a [`CliError`]
    /// with the hint `ptxp login` (or set PLATINUM_API_KEY).
    pub fn from_env(o: &config::Overrides) -> anyhow::Result<Ctx> {
        let settings = config::resolve(o);
        let Some(token) = config::token(&settings.profile) else {
            let who = if settings.profile == config::DEFAULT_PROFILE { String::new() } else { format!(" (profile {})", settings.profile) };
            // The login is there but not this user's to read: say so, and the fix.
            if let Some(why) = config::login_problem() {
                let here = if super::spec::on_machine() { "this box is" } else { "this computer is" };
                return Err(CliError::new(format!("{here} not signed in to Platinum{who} ({why})")).hint(config::login_fix()).into());
            }
            return Err(CliError::new(format!("not signed in to Platinum{who}")).hint("ptxp login   (or set PLATINUM_API_KEY)").into());
        };
        Ctx::new(settings, token)
    }
    pub fn new(settings: config::Settings, token: Secret) -> anyhow::Result<Ctx> {
        let client = Client::new(&settings.api_url, token)?;
        Ok(Ctx { client, settings })
    }
    pub fn region(&self) -> Option<&str> {
        self.settings.region.as_deref()
    }
    /// This context, reporting every call and operation to `r`.
    pub fn with_recorder(mut self, r: Arc<dyn Recorder>) -> Ctx {
        self.client = self.client.with_recorder(r);
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinning() {
        let p = "https://api.platinum.dev";
        assert_eq!(pinnable_origin(p, "https://us-east.api.platinum.dev/").as_deref(), Some("https://us-east.api.platinum.dev"));
        assert_eq!(pinnable_origin(p, "https://api.platinum.dev").as_deref(), Some("https://api.platinum.dev"));
        assert_eq!(pinnable_origin(p, "https://platinum.dev").as_deref(), Some("https://platinum.dev"));
        assert_eq!(pinnable_origin(p, "https://eu.platinum.dev").as_deref(), Some("https://eu.platinum.dev"));
        // Cleartext, another domain, a lookalike, userinfo, other schemes: refused.
        assert_eq!(pinnable_origin(p, "http://us-east.api.platinum.dev"), None);
        assert_eq!(pinnable_origin(p, "https://evil.dev"), None);
        assert_eq!(pinnable_origin(p, "https://evilplatinum.dev"), None);
        assert_eq!(pinnable_origin(p, "https://platinum.dev.evil.com"), None);
        assert_eq!(pinnable_origin(p, "https://3000-sbx_01abc.sbx.platinum.dev"), None);
        assert_eq!(pinnable_origin(p, "https://x.sbx-staging.platinum.dev"), None);
        assert_eq!(pinnable_origin(p, "https://u:p@api.platinum.dev"), None);
        assert_eq!(pinnable_origin(p, "ftp://api.platinum.dev"), None);
        assert_eq!(pinnable_origin(p, "https://1.2.3.4"), None);
        assert_eq!(pinnable_origin(p, "not a url"), None);
        // Loopback: http is fine, and loopback pins to loopback.
        assert_eq!(pinnable_origin("http://localhost:8080", "http://127.0.0.1:9000").as_deref(), Some("http://127.0.0.1:9000"));
        assert_eq!(pinnable_origin(p, "http://localhost:3000"), None);
        assert_eq!(pinnable_origin("http://127.0.0.1:1", "http://10.0.0.1:2"), None);
        // An http API the user chose may pin http under its parent.
        assert_eq!(pinnable_origin("http://api.lan.test", "http://eu.lan.test").as_deref(), Some("http://eu.lan.test"));
        // A two-label host is its own parent.
        assert_eq!(pinnable_origin("https://example.com", "https://eu.example.com").as_deref(), Some("https://eu.example.com"));
    }

    #[test]
    fn for_origin_keeps_the_configured_bound() {
        let c = Client::new("https://api.platinum.dev/", Secret::new("t")).unwrap();
        assert_eq!(c.api_url(), "https://api.platinum.dev");
        let eu = c.for_origin(Some("https://eu.api.platinum.dev"));
        assert_eq!(eu.api_url(), "https://eu.api.platinum.dev");
        assert_eq!(eu.configured_url(), "https://api.platinum.dev");
        assert_eq!(c.for_origin(Some("https://evil.dev")).api_url(), "https://api.platinum.dev");
        assert_eq!(c.for_origin(None).api_url(), "https://api.platinum.dev");
        // A pinned client cannot pin onward to an origin the configuration refuses.
        assert_eq!(eu.for_origin(Some("https://evil.dev")).api_url(), "https://eu.api.platinum.dev");
        assert!(Client::new("ftp://x", Secret::new("t")).is_err());
        assert!(format!("{c:?}").contains("Secret(***)"));
    }

    #[test]
    fn absolute_urls_stay_home() {
        let c = Client::new("https://api.platinum.dev", Secret::new("t")).unwrap();
        assert!(c.get("https://evil.dev/v1/x").url().is_err());
        assert_eq!(c.get("https://api.platinum.dev/v1/x").url().unwrap().as_str(), "https://api.platinum.dev/v1/x");
        let u = c.get("/v1/volumes/home/files").query("path", "/a b&c").query("recursive", true).url().unwrap();
        assert_eq!(u.as_str(), "https://api.platinum.dev/v1/volumes/home/files?path=%2Fa+b%26c&recursive=true");
        assert_eq!(c.get("/v1/x?path=/secret").what(), "GET /v1/x");
        assert_eq!(c.get("https://api.platinum.dev/v1/y?q=1").what(), "GET /v1/y");
    }
}
