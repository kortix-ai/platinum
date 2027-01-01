//! The link between this computer and each box. docs/internal/ptxp.md
//! "The link"; port of packages/cli/src/commands/box/link/*.
//!
//! One channel per box over what Platinum already has: a private preview of
//! the box's link agent (`ptxp agent`, dev, :47000). Three WebSocket routes:
//!   /tcp?port=N   raw TCP to 127.0.0.1:N (bytes untouched: Host stays localhost:N)
//!   /ports        the box's listening ports, pushed when they change
//!   /link         the box → computer request channel (the newest wins)
//!   /pty          a terminal on a second route beside the platform's (term.rs)
//!   /mux          every forwarded connection over one WebSocket (mux.rs)
//! and a unix socket on the box for `ptxp local …`, whose requests go out over
//! /link and come back with this computer's answer, within [`LinkPolicy`].
//!
//! Trust: the preview token gates the internet side; the per-link secret
//! (`/run/pt-link/secret`, root:dev 0640, written through the sandbox files
//! API, never in a command line) is required on every agent request; the
//! unix socket is 0600 dev.

pub use protocol::{LinkPolicy, Op, Request, Response};

pub mod agent;
pub mod agent_context;
pub mod answer;
pub mod cleanup;
pub mod daemon;
pub mod gate;
pub mod holder;
pub mod local;
pub mod macfs;
pub mod mux;
pub mod policy;
pub mod ports;
pub mod probe;
pub mod scale;
pub mod protocol;
mod pulse;
mod pty;
pub mod share;
pub mod shell;
pub mod stream;
pub mod takeover;
pub mod shims;
pub mod table;
pub mod term;
mod tunnel;

#[cfg(test)]
mod tests;

#[derive(Debug, thiserror::Error)]
pub enum LinkError {
    #[error("{0}")]
    Denied(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

/// `HH:MM:SS` UTC for log lines (no clock dependency, no API call).
pub(crate) fn clock() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) % 86_400;
    format!("{:02}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60)
}
