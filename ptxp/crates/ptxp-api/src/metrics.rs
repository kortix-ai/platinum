//! Timed events for the hill-climb loop (docs/internal/ptxp.md "Metrics").
//! This crate times every API call and every box operation and hands the
//! event to an optional [`Recorder`] on the [`super::Client`]; ptxp-metrics
//! implements it (the JSONL file, the shared volume). No recorder: nothing
//! is built beyond one `Instant`.
//!
//! Events never carry a secret, a query string (volume paths are the user's
//! files) or a body: an API call is its method, route template and status.
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// One timed operation: an API call (`op = "api"`) or a box operation
/// (`box.create`, `box.fork`, `upload`, `exec`, …).
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct Event {
    pub op: String,
    pub ms: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(rename = "box", skip_serializing_if = "Option::is_none")]
    pub box_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    /// The origin the call went to (the configured API or a box's region).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_url: Option<String>,
    /// The parts of `ms`, in order of when they ended (`accept`, `running`, …).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub phases: Vec<(String, u64)>,
    /// Small facts about the call: `method`, `route`, `status`, `attempts`.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: BTreeMap<String, serde_json::Value>,
}

impl Event {
    pub fn phase_ms(&self, name: &str) -> Option<u64> {
        self.phases.iter().find(|(n, _)| n == name).map(|(_, ms)| *ms)
    }
}

/// Where events go. Called inline on the caller's task: keep it cheap
/// (append to a buffer or a channel), never block on the network.
pub trait Recorder: Send + Sync {
    fn record(&self, e: &Event);
}

/// Times one operation: `let mut s = Span::start("box.create"); …;
/// s.phase("accept"); …; client.record(s.end(ok))`.
#[derive(Debug)]
pub struct Span {
    started: Instant,
    last: Instant,
    ev: Event,
}

impl Span {
    pub fn start(op: impl Into<String>) -> Span {
        let now = Instant::now();
        Span { started: now, last: now, ev: Event { op: op.into(), ..Default::default() } }
    }
    /// Ends the phase that ran since the last mark.
    pub fn phase(&mut self, name: &str) -> &mut Span {
        let now = Instant::now();
        self.ev.phases.push((name.to_string(), ms(now - self.last)));
        self.last = now;
        self
    }
    /// A phase measured elsewhere (not from the last mark).
    pub fn phase_took(&mut self, name: &str, took: Duration) -> &mut Span {
        self.ev.phases.push((name.to_string(), ms(took)));
        self
    }
    pub fn on_box(&mut self, name: &str, sandbox_id: &str, region: Option<&str>) -> &mut Span {
        self.ev.box_name = Some(name.to_string());
        self.ev.sandbox_id = Some(sandbox_id.to_string());
        self.ev.region = region.map(String::from);
        self
    }
    pub fn bytes(&mut self, n: u64) -> &mut Span {
        self.ev.bytes = Some(n);
        self
    }
    pub fn attr(&mut self, k: &str, v: impl Into<serde_json::Value>) -> &mut Span {
        self.ev.attrs.insert(k.to_string(), v.into());
        self
    }
    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }
    /// The finished event; `error_code` from the error when there is one.
    pub fn end(mut self, ok: bool, error_code: Option<&str>) -> Event {
        self.ev.ms = ms(self.started.elapsed());
        self.ev.ok = ok;
        self.ev.error_code = if ok { None } else { error_code.map(String::from) };
        self.ev
    }
    /// [`Span::end`] from a result: an [`super::ApiError`] gives its code (or
    /// `http_<status>`, `timeout`, `connection`), anything else `error`.
    pub fn end_with<T>(self, r: &anyhow::Result<T>) -> Event {
        match r {
            Ok(_) => self.end(true, None),
            Err(e) => {
                let code = error_code_of(e);
                self.end(false, Some(&code))
            }
        }
    }
}

/// A short, secret-free name for an error.
pub fn error_code_of(e: &anyhow::Error) -> String {
    match e.downcast_ref::<super::ApiError>() {
        Some(a) => api_error_code(a),
        None => "error".into(),
    }
}

pub(crate) fn api_error_code(e: &super::ApiError) -> String {
    use super::ApiError::*;
    match e {
        Http { code: Some(c), .. } => c.clone(),
        Http { status, .. } => format!("http_{status}"),
        Timeout(_) => "timeout".into(),
        Connection(..) => "connection".into(),
        Decode(..) => "decode".into(),
        Invalid(_) => "invalid".into(),
    }
}

pub(crate) fn ms(d: Duration) -> u64 {
    d.as_millis().min(u64::MAX as u128) as u64
}

/// `/v1/sandboxes/sbx_01JX…/files/upload/upl_…/blocks/<sha>` →
/// `/v1/sandboxes/:id/files/upload/:id/blocks/:sha`: one series per route.
pub fn route_template(path: &str) -> String {
    let path = path.split('?').next().unwrap_or("");
    let mut out = Vec::new();
    let mut prev = "";
    for seg in path.split('/') {
        let t = if seg.len() == 64 && seg.bytes().all(|c| c.is_ascii_hexdigit()) {
            ":sha"
        } else if is_id(seg)
            // A volume is addressed by name as often as by id.
            || (prev == "volumes" && !seg.is_empty() && !matches!(seg, "limits" | "_"))
            || (prev == "processes" && !seg.is_empty())
            || (prev == "expose" && !seg.is_empty() && seg.bytes().all(|c| c.is_ascii_digit()))
        {
            ":id"
        } else {
            seg
        };
        out.push(t);
        prev = seg;
    }
    out.join("/")
}

/// `sbx_…`, `vol_…`, `vm_…`, `key_…`: a lowercase prefix, `_`, then 10+ id chars.
fn is_id(seg: &str) -> bool {
    match seg.split_once('_') {
        Some((p, rest)) => {
            !p.is_empty()
                && p.len() <= 8
                && p.bytes().all(|c| c.is_ascii_lowercase())
                && rest.len() >= 10
                && rest.bytes().all(|c| c.is_ascii_alphanumeric())
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes() {
        assert_eq!(route_template("/v1/sandboxes"), "/v1/sandboxes");
        assert_eq!(route_template("/v1/sandboxes/sbx_01JXABCDEFGHJK/exec"), "/v1/sandboxes/:id/exec");
        let sha = "a".repeat(64);
        assert_eq!(
            route_template(&format!("/v1/volumes/home/files/upload/upl_01JXABCDEFGH/blocks/{sha}")),
            "/v1/volumes/:id/files/upload/:id/blocks/:sha"
        );
        assert_eq!(route_template("/v1/volumes/limits"), "/v1/volumes/limits");
        assert_eq!(route_template("/v1/sandboxes/sbx_01JXABCDEFGHJK/volumes/_"), "/v1/sandboxes/:id/volumes/_");
        assert_eq!(route_template("/v1/sandboxes/sbx_01JXABCDEFGHJK/processes/p-12/stream"), "/v1/sandboxes/:id/processes/:id/stream");
        assert_eq!(route_template("/v1/volumes/home/files/content?path=/.ssh/id"), "/v1/volumes/:id/files/content");
        assert_eq!(route_template("/v1/auth/api-keys/key_01JXABCDEFGHJK"), "/v1/auth/api-keys/:id");
        assert_eq!(route_template("/v1/auth/me"), "/v1/auth/me");
    }

    #[test]
    fn spans() {
        let mut s = Span::start("box.create");
        s.phase("accept").phase_took("running", Duration::from_millis(1500)).on_box("main", "sbx_1", Some("eu-west")).bytes(3).attr("cpu", 4);
        let e = s.end(false, Some("capacity"));
        assert_eq!(e.op, "box.create");
        assert_eq!(e.phase_ms("running"), Some(1500));
        assert_eq!(e.error_code.as_deref(), Some("capacity"));
        let j = serde_json::to_value(&e).unwrap();
        assert_eq!(j["box"], "main");
        assert_eq!(j["phases"][1], serde_json::json!(["running", 1500]));
        let ok = Span::start("x").end(true, Some("ignored"));
        assert!(ok.error_code.is_none());
        let r: anyhow::Result<()> = Err(crate::ApiError::Timeout("x".into()).into());
        assert_eq!(Span::start("x").end_with(&r).error_code.as_deref(), Some("timeout"));
    }
}
