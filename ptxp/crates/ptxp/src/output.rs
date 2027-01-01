//! stdout is data (tables, `-o json`); people's text goes to stderr through ptxp-ui.

use std::io::Write;

/// `-o table|json`. Data goes to stdout, people's text to stderr.
#[derive(clap::ValueEnum, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Output {
    #[default]
    Table,
    Json,
}

/// Pretty JSON and a newline on stdout.
pub fn json<T: serde::Serialize>(v: &T) -> std::io::Result<()> {
    let mut s = serde_json::to_string_pretty(v).map_err(std::io::Error::other)?;
    s.push('\n');
    out(&s)
}

/// `s` on stdout, flushed (a closed pipe is not an error).
pub fn out(s: &str) -> std::io::Result<()> {
    let mut o = std::io::stdout().lock();
    match o.write_all(s.as_bytes()).and_then(|_| o.flush()) {
        Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        r => r,
    }
}

/// A line on stderr for people (above a live screen when one runs).
pub fn say(s: &str) {
    let _ = ptxp_ui::eprintln_above(s);
}
