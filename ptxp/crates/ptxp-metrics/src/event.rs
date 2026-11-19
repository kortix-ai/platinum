//! One timed operation as the client saw it (docs/internal/ptxp.md "Metrics
//! and the hill-climb loop"). The JSON keys are the contract the web app's
//! Metrics view and the loop read.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// `{ts, op, ms, ok, error_code, bytes, box, sandbox_id, region, host_id,
/// lane, api_url, ptxp_version, phases, attrs}`. Unset fields are omitted.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Event {
    /// ISO UTC, filled at record time when empty.
    #[serde(default)]
    pub ts: String,
    pub op: String,
    pub ms: u64,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(rename = "box", default, skip_serializing_if = "Option::is_none")]
    pub box_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lane: Option<String>,
    /// The API origin only (scrubbed: no path, query or userinfo).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ptxp_version: Option<String>,
    /// The number split into its layers, in ms (`accept`, `provisioning`, …).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub phases: BTreeMap<String, u64>,
    /// Small facts about the run: numbers, booleans, short identifiers
    /// (`suite`, `n`, `p90`, `live`). Never free text.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: BTreeMap<String, Value>,
}

impl Event {
    pub fn new(op: impl Into<String>, ms: u64, ok: bool) -> Event {
        Event { op: op.into(), ms, ok, ..Event::default() }
    }
    pub fn error_code(mut self, code: impl Into<String>) -> Event {
        self.error_code = Some(code.into());
        self
    }
    pub fn bytes(mut self, n: u64) -> Event {
        self.bytes = Some(n);
        self
    }
    /// Box name, sandbox id, region and host of the box it ran on.
    pub fn on_box(mut self, name: &str, sandbox_id: &str, region: Option<&str>) -> Event {
        self.box_name = Some(name.to_string());
        self.sandbox_id = Some(sandbox_id.to_string());
        if region.is_some() {
            self.region = region.map(str::to_string);
        }
        self
    }
    pub fn host(mut self, host_id: impl Into<String>) -> Event {
        self.host_id = Some(host_id.into());
        self
    }
    pub fn phase(mut self, name: impl Into<String>, ms: u64) -> Event {
        self.phases.insert(name.into(), ms);
        self
    }
    pub fn attr(mut self, k: impl Into<String>, v: impl Into<Value>) -> Event {
        self.attrs.insert(k.into(), v.into());
        self
    }
    /// The event's instant in unix ms (0 when unparsable).
    pub fn at_ms(&self) -> u64 {
        crate::time::parse_iso(&self.ts).unwrap_or(0)
    }
}

/// A running timer for one op. Each [`Span::phase`] closes the phase that
/// ran since the previous mark, so `phase("accept"); …; phase("running")`
/// splits the total with nothing lost between phases. Finish with
/// [`Span::ok`] / [`Span::fail`]; a span dropped unfinished records nothing
/// (the operation was abandoned, not measured).
pub struct Span {
    ev: Event,
    start: Instant,
    mark: Instant,
}

impl Span {
    pub fn start(op: impl Into<String>) -> Span {
        let now = Instant::now();
        // ts is when the op started: a slow op lines up with the deploy it ran under.
        let ev = Event { ts: crate::time::iso(crate::time::now_ms()), ..Event::new(op, 0, false) };
        Span { ev, start: now, mark: now }
    }
    /// Closes the phase `name` (time since the previous mark); returns its length.
    pub fn phase(&mut self, name: &str) -> Duration {
        let now = Instant::now();
        let d = now - self.mark;
        *self.ev.phases.entry(name.to_string()).or_default() += d.as_millis() as u64;
        self.mark = now;
        d
    }
    /// Records `name` with an already known length (and moves the mark).
    pub fn phase_ms(&mut self, name: &str, ms: u64) {
        *self.ev.phases.entry(name.to_string()).or_default() += ms;
        self.mark = Instant::now();
    }
    pub fn elapsed(&self) -> Duration {
        self.start.elapsed()
    }
    /// Box, sandbox, bytes, attrs: edit the event in place.
    pub fn event(&mut self) -> &mut Event {
        &mut self.ev
    }
    /// The finished event, without recording it.
    pub fn finish(mut self, ok: bool, error_code: Option<String>) -> Event {
        self.ev.ms = self.start.elapsed().as_millis() as u64;
        self.ev.ok = ok;
        self.ev.error_code = if ok { None } else { error_code.or_else(|| Some("error".into())) };
        self.ev
    }
    /// Finish ok and record.
    pub fn ok(self) {
        crate::record(self.finish(true, None));
    }
    /// Finish failed with `e`'s code and record.
    pub fn fail(self, e: &anyhow::Error) {
        let code = error_code(e);
        crate::record(self.finish(false, Some(code)));
    }
    /// Finish with `r`'s outcome, record, pass `r` through.
    pub fn result<T>(self, r: anyhow::Result<T>) -> anyhow::Result<T> {
        match &r {
            Ok(_) => self.ok(),
            Err(e) => self.fail(e),
        }
        r
    }
}

/// A short machine code for a failure, never its message: the API's body
/// `code` (`not_found`, `sandbox_not_resizable`), else `http_<status>`,
/// `timeout`, `connection`, `decode`, `invalid`; a [`ptxp_api::CliError`]
/// is `cli`; anything else `error`.
pub fn error_code(e: &anyhow::Error) -> String {
    for cause in e.chain() {
        if let Some(a) = cause.downcast_ref::<ptxp_api::ApiError>() {
            return api_error_code(a);
        }
    }
    if e.downcast_ref::<ptxp_api::CliError>().is_some() {
        return "cli".into();
    }
    if let Some(io) = e.downcast_ref::<std::io::Error>() {
        return format!("io_{:?}", io.kind()).to_lowercase();
    }
    "error".into()
}

pub fn api_error_code(a: &ptxp_api::ApiError) -> String {
    use ptxp_api::ApiError::*;
    match a {
        Http { code: Some(c), .. } if !c.is_empty() => c.clone(),
        Http { status, .. } => format!("http_{status}"),
        Timeout(_) => "timeout".into(),
        Connection(..) => "connection".into(),
        Decode(..) => "decode".into(),
        Invalid(_) => "invalid".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_keys_are_the_contract() {
        let ev = Event::new("box.create", 1234, true)
            .on_box("main", "sbx_abc", Some("eu-west"))
            .host("host_1")
            .bytes(10)
            .phase("accept", 100)
            .attr("n", 3);
        let v: Value = serde_json::to_value(&ev).unwrap();
        for k in ["ts", "op", "ms", "ok", "bytes", "box", "sandbox_id", "region", "host_id", "phases", "attrs"] {
            assert!(v.get(k).is_some(), "{k} missing: {v}");
        }
        assert!(v.get("error_code").is_none() && v.get("box_name").is_none());
        let back: Event = serde_json::from_value(v).unwrap();
        assert_eq!(back, ev);
    }

    #[test]
    fn spans_split_into_phases() {
        let mut s = Span::start("box.start");
        std::thread::sleep(Duration::from_millis(15));
        s.phase("accept");
        s.phase_ms("setup", 7);
        std::thread::sleep(Duration::from_millis(5));
        let ev = s.finish(false, None);
        assert!(ev.phases["accept"] >= 15);
        assert_eq!(ev.phases["setup"], 7);
        assert!(ev.ms >= 20);
        assert_eq!(ev.error_code.as_deref(), Some("error"));
    }

    #[test]
    fn error_codes_never_carry_messages() {
        let http = ptxp_api::ApiError::Http {
            method: "POST".into(),
            path: "/v1/sandboxes".into(),
            status: 409,
            code: Some("sandbox_not_resizable".into()),
            message: "secret detail /Users/me".into(),
            body: Value::Null,
            retry_after: None,
        };
        assert_eq!(error_code(&anyhow::Error::new(http)), "sandbox_not_resizable");
        let bare = ptxp_api::ApiError::Http { method: "GET".into(), path: "/".into(), status: 502, code: None, message: String::new(), body: Value::Null, retry_after: None };
        assert_eq!(error_code(&anyhow::Error::new(bare).context("while starting")), "http_502");
        assert_eq!(error_code(&anyhow::Error::new(ptxp_api::ApiError::Timeout("x".into()))), "timeout");
        assert_eq!(error_code(&anyhow::Error::new(ptxp_api::CliError::new("no box named x"))), "cli");
        assert_eq!(error_code(&anyhow::anyhow!("whatever /Users/me/.aws")), "error");
        let io = std::io::Error::new(std::io::ErrorKind::NotFound, "/Users/me/x");
        assert_eq!(error_code(&anyhow::Error::new(io)), "io_notfound");
    }
}
