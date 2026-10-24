//! Client-perceived numbers, for hill-climbing Platinum (R16, docs/internal/
//! ptxp.md "Metrics and the hill-climb loop").
//!
//! - [`record`] / [`Span`]: every ptxp operation appends one timed [`Event`]
//!   to `~/.local/state/ptxp/metrics.jsonl` from a background thread; the
//!   hot path only queues. `PTXP_TELEMETRY=0` records nothing.
//! - [`scrub`]: what an event may carry (no secret, path or content).
//! - [`share`]: with consent, the log is appended to the org's
//!   `ptxp-metrics` volume, batched, off the hot path.
//! - [`query`]: `ptxp metrics`, p50/p90/p99 per op with filters.
//! - [`bench`]: `ptxp bench`, the standard suite; [`trend`]: the loop's
//!   `reports/experience/trend.md` and its regression flags.
//!
//! The binary wires it: [`set_context`] once settings are resolved,
//! `ctx.with_recorder` with [`api::api_recorder`] (ptxp-api then times
//! every call and box operation), a [`Span`] per command, [`flush`] before
//! exit, [`share::ship`] at the end of networked commands, and
//! `ptxp metrics` / `ptxp bench`.

pub mod api;
pub mod bench;
pub mod event;
pub mod lanes;
pub mod query;
pub mod recorder;
pub mod scrub;
pub mod share;
pub mod time;
pub mod trend;

pub use event::{error_code, Event, Span};
pub use recorder::{flush, metrics_file, record, set_context, state_dir, Context, Recorder};

/// This build's version, stamped on every event.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Starts a span: `let mut s = ptxp_metrics::span("box.create"); …; s.phase("accept"); … s.ok();`
pub fn span(op: &str) -> Span {
    Span::start(op)
}
