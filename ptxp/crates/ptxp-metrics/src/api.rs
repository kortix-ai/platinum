//! The seam ptxp-api times through: it builds a `ptxp_api::metrics::Event`
//! for every API call (`op = "api"`, attrs `method`/`route`/`status`) and box
//! operation, and hands it to the client's recorder. The binary installs
//! ours with `ctx.with_recorder(r)` when [`api_recorder`] gives one.

use crate::event::Event;
use ptxp_api::metrics::{Event as ApiEvent, Recorder as ApiRecorder};
use std::sync::Arc;

/// Queues ptxp-api's events on the process's recorder.
pub struct ToLog;

impl ApiRecorder for ToLog {
    fn record(&self, e: &ApiEvent) {
        crate::record(from_api(e));
    }
}

/// The recorder for `Ctx::with_recorder`; None when telemetry is off, so
/// the API crate builds no events at all.
pub fn api_recorder() -> Option<Arc<dyn ApiRecorder>> {
    crate::recorder::enabled().then(|| Arc::new(ToLog) as Arc<dyn ApiRecorder>)
}

/// Their event as ours (phases keep their values; order is restored on display).
pub fn from_api(e: &ApiEvent) -> Event {
    let mut ev = Event::new(e.op.clone(), e.ms, e.ok);
    ev.error_code = e.error_code.clone();
    ev.bytes = e.bytes;
    ev.box_name = e.box_name.clone();
    ev.sandbox_id = e.sandbox_id.clone();
    ev.region = e.region.clone();
    ev.api_url = e.api_url.clone();
    for (k, v) in &e.phases {
        *ev.phases.entry(k.clone()).or_default() += v;
    }
    ev.attrs = e.attrs.clone();
    ev
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_events_convert_and_scrub() {
        let mut s = ptxp_api::metrics::Span::start("api");
        s.phase_took("headers", std::time::Duration::from_millis(40))
            .phase_took("body", std::time::Duration::from_millis(5))
            .attr("method", "PUT")
            .attr("route", "/v1/volumes/:id/files/content")
            .attr("status", 201);
        let mut a = s.end(true, None);
        a.api_url = Some("https://api.platinum.dev".into());
        let ev = crate::scrub::event(from_api(&a));
        assert_eq!(ev.op, "api");
        assert_eq!((ev.phases["headers"], ev.phases["body"]), (40, 5));
        assert_eq!(ev.attrs["route"], "/v1/volumes/:id/files/content");
        assert_eq!(ev.attrs["method"], "PUT");
        assert_eq!(ev.attrs["status"], 201);
        assert_eq!(ev.api_url.as_deref(), Some("https://api.platinum.dev"));
    }
}
