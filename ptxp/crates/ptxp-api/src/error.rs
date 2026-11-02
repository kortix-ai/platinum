//! Typed API failures (so retry logic can tell refused from broken) and the
//! one-line error a person reads. Ports packages/sdk-ts/src/errors.ts and the
//! retry rules of packages/sdk-ts/src/volumes.ts.
use std::time::Duration;

/// The longest any server hint or backoff makes a caller wait.
pub const RETRY_WAIT_CAP: Duration = Duration::from_secs(30);

/// A failed API call, typed so retry logic can tell refused from broken.
#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("{method} {path}: {status} {message}")]
    Http {
        method: String,
        path: String,
        status: u16,
        /// The body's `code` (`not_found`, `commit_failed`, …).
        code: Option<String>,
        message: String,
        body: serde_json::Value,
        /// `Retry-After`, or the body's `retry_after`/`retryAfterSeconds`.
        retry_after: Option<Duration>,
    },
    #[error("{0}: timed out")]
    Timeout(String),
    /// Refused, reset or cut before an answer (the API restarting, the network).
    #[error("{0}: {1}")]
    Connection(String, String),
    #[error("{0}: unexpected answer: {1}")]
    Decode(String, String),
    #[error("{0}")]
    Invalid(String),
}

impl ApiError {
    pub fn status(&self) -> Option<u16> {
        match self {
            ApiError::Http { status, .. } => Some(*status),
            _ => None,
        }
    }
    pub fn code(&self) -> Option<&str> {
        match self {
            ApiError::Http { code, .. } => code.as_deref(),
            _ => None,
        }
    }
    pub fn body(&self) -> Option<&serde_json::Value> {
        match self {
            ApiError::Http { body, .. } => Some(body),
            _ => None,
        }
    }
    pub fn is_not_found(&self) -> bool {
        self.status() == Some(404)
    }
    /// The server refused without doing it (429, or a 503 that is not
    /// `commit_failed`): safe to send again after [`ApiError::retry_wait`].
    pub fn is_refused(&self) -> bool {
        match self.status() {
            Some(429) => true,
            Some(503) => self.code() != Some("commit_failed"),
            _ => false,
        }
    }
    /// May succeed if sent again: refused, timed out, cut, or a 5xx from
    /// the API or the edge (500 502 503 504 520-524).
    pub fn is_transient(&self) -> bool {
        match self {
            ApiError::Timeout(_) | ApiError::Connection(..) => true,
            ApiError::Http { status, .. } => {
                self.is_refused() || matches!(status, 500 | 502 | 503 | 504 | 520..=524)
            }
            _ => false,
        }
    }
    /// `commit_failed` the server says is worth sending again (its body's
    /// `retryable`, true when absent).
    pub fn is_commit_failed(&self) -> bool {
        self.code() == Some("commit_failed")
            && self.body().and_then(|b| b.get("retryable")).and_then(|v| v.as_bool()) != Some(false)
    }
    /// What a person reads: the server's own message for an HTTP failure,
    /// never the method, the path or an id in it.
    pub fn human(&self) -> String {
        match self {
            ApiError::Http { message, status, .. } if !message.trim().is_empty() => {
                let m = message.trim();
                if *status >= 500 { format!("Platinum had a problem ({status}): {m}") } else { m.to_string() }
            }
            ApiError::Http { status, .. } => format!("Platinum answered {status}"),
            ApiError::Timeout(_) => "Platinum did not answer in time".into(),
            ApiError::Connection(_, why) => format!("cannot reach Platinum: {why}"),
            other => other.to_string(),
        }
    }
    /// The server's hint, if it gave one.
    pub fn hinted_wait(&self) -> Option<Duration> {
        match self {
            ApiError::Http { retry_after, .. } => retry_after.filter(|d| !d.is_zero()),
            _ => None,
        }
    }
    /// The server's hint, else exponential backoff with jitter (cap 30 s).
    pub fn retry_wait(&self, attempt: u32) -> Duration {
        if let Some(h) = self.hinted_wait() {
            return h.min(RETRY_WAIT_CAP);
        }
        backoff(attempt)
    }
}

/// `min(30 s, 500 ms · 2^attempt)` scaled by a random factor in [0.5, 1).
pub fn backoff(attempt: u32) -> Duration {
    let base = 500u64.saturating_mul(1u64 << attempt.min(16)).min(RETRY_WAIT_CAP.as_millis() as u64);
    let mut b = [0u8; 2];
    let _ = getrandom::fill(&mut b);
    let jitter = 0.5 + (u16::from_le_bytes(b) as f64 / 65536.0) / 2.0;
    Duration::from_millis((base as f64 * jitter) as u64)
}

/// The wait a server named: the `Retry-After` header (seconds), else the
/// body's `retryAfterSeconds`, `retry_after` or `retry_after_s`.
pub(crate) fn retry_after(header: Option<&str>, body: &serde_json::Value) -> Option<Duration> {
    let secs = header
        .and_then(|h| h.trim().parse::<f64>().ok())
        .or_else(|| ["retryAfterSeconds", "retry_after", "retry_after_s"].iter().find_map(|k| body.get(*k).and_then(num)));
    secs.filter(|s| s.is_finite() && *s > 0.0).map(|s| Duration::from_millis((s * 1000.0) as u64))
}

fn num(v: &serde_json::Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

/// A failure the user reads: one line, and the command that fixes it.
/// Libraries return it inside `anyhow::Error`; the binary downcasts to
/// print the hint and pick the exit code.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct CliError {
    pub message: String,
    pub hint: Option<String>,
    /// Process exit code (1 by default; 2 for usage).
    pub code: i32,
}

/// An error already shown to the user (a step's ✗ line): the binary
/// prints nothing more and exits with its code.
#[derive(Debug, thiserror::Error)]
#[error("reported")]
pub struct Reported(pub i32);

impl CliError {
    pub fn new(message: impl Into<String>) -> CliError {
        CliError { message: message.into(), hint: None, code: 1 }
    }
    pub fn hint(mut self, hint: impl Into<String>) -> CliError {
        self.hint = Some(hint.into());
        self
    }
    pub fn code(mut self, code: i32) -> CliError {
        self.code = code;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn http(status: u16, code: Option<&str>, body: serde_json::Value, ra: Option<u64>) -> ApiError {
        ApiError::Http {
            method: "GET".into(),
            path: "/x".into(),
            status,
            code: code.map(Into::into),
            message: "m".into(),
            body,
            retry_after: ra.map(Duration::from_secs),
        }
    }

    #[test]
    fn refused_and_transient() {
        assert!(http(429, None, json!({}), None).is_refused());
        assert!(http(503, Some("capacity"), json!({}), None).is_refused());
        assert!(!http(503, Some("commit_failed"), json!({}), None).is_refused());
        assert!(http(503, Some("commit_failed"), json!({}), None).is_transient());
        assert!(http(522, None, json!({}), None).is_transient());
        assert!(!http(404, None, json!({}), None).is_transient());
        assert!(!http(409, None, json!({}), None).is_transient());
        assert!(ApiError::Timeout("x".into()).is_transient());
        assert!(ApiError::Connection("x".into(), "reset".into()).is_transient());
        assert!(!ApiError::Invalid("x".into()).is_transient());
    }

    #[test]
    fn commit_failed_retryable() {
        assert!(http(503, Some("commit_failed"), json!({}), None).is_commit_failed());
        assert!(!http(503, Some("commit_failed"), json!({"retryable": false}), None).is_commit_failed());
    }

    #[test]
    fn waits() {
        assert_eq!(http(429, None, json!({}), Some(7)).retry_wait(0), Duration::from_secs(7));
        assert_eq!(http(429, None, json!({}), Some(90)).retry_wait(0), RETRY_WAIT_CAP);
        for a in 0..20 {
            let w = backoff(a);
            assert!(w <= RETRY_WAIT_CAP, "{a}: {w:?}");
            assert!(w >= Duration::from_millis(250).min(RETRY_WAIT_CAP / 2));
        }
        assert!(backoff(0) < Duration::from_millis(500));
    }

    #[test]
    fn retry_after_sources() {
        assert_eq!(retry_after(Some("3"), &json!({})), Some(Duration::from_secs(3)));
        assert_eq!(retry_after(None, &json!({"retry_after": 5})), Some(Duration::from_secs(5)));
        assert_eq!(retry_after(None, &json!({"retryAfterSeconds": 1.5})), Some(Duration::from_millis(1500)));
        assert_eq!(retry_after(None, &json!({"retry_after_s": "2"})), Some(Duration::from_secs(2)));
        assert_eq!(retry_after(Some("0"), &json!({})), None);
        assert_eq!(retry_after(Some("Wed, 21 Oct 2015 07:28:00 GMT"), &json!({})), None);
    }
}
