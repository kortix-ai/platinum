//! What an event may carry. Events leave this computer (the shared
//! `ptxp-metrics` volume), so every field is allowlisted rather than
//! blocklisted: a value that is not a short identifier of the expected shape
//! is replaced with `redacted` (or dropped), and anything that looks like a
//! token, a path or content never survives — whoever built the event.

use crate::event::Event;
use serde_json::Value;
use std::collections::BTreeMap;

pub const REDACTED: &str = "redacted";
const MAX_PHASES: usize = 24;
const MAX_ATTRS: usize = 24;

/// Every field of `ev`, scrubbed.
pub fn event(mut ev: Event) -> Event {
    ev.op = op(&ev.op);
    if crate::time::parse_iso(&ev.ts).is_none() {
        ev.ts = String::new();
    }
    ev.error_code = ev.error_code.map(|c| error_code(&c));
    ev.box_name = ev.box_name.and_then(|b| name(&b));
    ev.sandbox_id = ev.sandbox_id.and_then(|s| id(&s));
    ev.host_id = ev.host_id.and_then(|s| id(&s));
    ev.region = ev.region.and_then(|r| region(&r));
    ev.lane = ev.lane.and_then(|l| lane(&l));
    ev.api_url = ev.api_url.and_then(|u| origin(&u));
    ev.ptxp_version = ev.ptxp_version.and_then(|v| version(&v));
    ev.phases = ev.phases.into_iter().filter(|(k, _)| is_key(k)).take(MAX_PHASES).collect();
    ev.attrs = attrs(ev.attrs);
    ev
}

/// `box.create`, `bench.echo`: lowercase dotted words, else `invalid`.
pub fn op(s: &str) -> String {
    let ok = (1..=48).contains(&s.len())
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'));
    if ok { s.to_string() } else { "invalid".into() }
}

/// `not_found`, `http_502`, `io_notfound`: a code, else `redacted`.
pub fn error_code(s: &str) -> String {
    let c = s.trim().to_ascii_lowercase();
    let ok = (1..=48).contains(&c.len())
        && c.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b':' | b'-'))
        && !looks_secret(&c);
    if ok { c } else { REDACTED.into() }
}

/// A box name the user chose (`main`, `api-2`): an identifier, else `redacted`.
pub fn name(s: &str) -> Option<String> {
    if s.is_empty() {
        return None;
    }
    let ok = s.len() <= 63
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !looks_secret(s);
    Some(if ok { s.to_string() } else { REDACTED.into() })
}

/// A platform id (`sbx_…`, a uuid): its charset, and never an API key.
pub fn id(s: &str) -> Option<String> {
    let ok = (1..=64).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && !has_secret_prefix(s);
    ok.then(|| s.to_string())
}

pub fn region(s: &str) -> Option<String> {
    let ok = (1..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    ok.then(|| s.to_string())
}

/// `dev`, `staging`, `prod`, `local`, `custom`.
pub fn lane(s: &str) -> Option<String> {
    matches!(s, "dev" | "staging" | "prod" | "local" | "custom").then(|| s.to_string())
}

pub fn version(s: &str) -> Option<String> {
    let ok = (1..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'));
    ok.then(|| s.to_string())
}

/// `https://user:pw@api.platinum.dev/v1/x?k=t` → `https://api.platinum.dev`.
pub fn origin(s: &str) -> Option<String> {
    let u = url::Url::parse(s).ok()?;
    if !matches!(u.scheme(), "https" | "http") {
        return None;
    }
    let host = u.host_str()?;
    if looks_secret(host) {
        return None;
    }
    Some(match u.port() {
        Some(p) => format!("{}://{host}:{p}", u.scheme()),
        None => format!("{}://{host}", u.scheme()),
    })
}

/// A phase or attr key: `snake_case`, ≤ 32.
pub fn is_key(k: &str) -> bool {
    (1..=32).contains(&k.len())
        && k.as_bytes()[0].is_ascii_lowercase()
        && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Numbers and booleans as they are; strings only when short identifiers;
/// arrays, objects and null dropped.
pub fn attrs(a: BTreeMap<String, Value>) -> BTreeMap<String, Value> {
    a.into_iter()
        .filter(|(k, _)| is_key(k))
        .filter_map(|(k, v)| {
            let v = match v {
                Value::Bool(_) => v,
                Value::Number(ref n) if n.as_f64().is_some_and(f64::is_finite) => v,
                Value::String(s) if k == "route" => Value::String(if is_route(&s) { s } else { REDACTED.into() }),
                Value::String(s) => Value::String(if is_safe_word(&s) { s } else { REDACTED.into() }),
                _ => return None,
            };
            Some((k, v))
        })
        .take(MAX_ATTRS)
        .collect()
}

/// A short word that names a thing (`quick`, `4c/8g` is not one: no `/`).
pub fn is_safe_word(s: &str) -> bool {
    (1..=48).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'+'))
        && !looks_path(s)
        && !looks_secret(s)
}

/// An API route template (`/v1/sandboxes/:id/exec`, from ptxp-api's
/// `route_template`): fixed lowercase segments and `:placeholders` only.
pub fn is_route(s: &str) -> bool {
    s.len() <= 96
        && s.starts_with("/v1/")
        && s[1..].split('/').all(|seg| {
            (1..=40).contains(&seg.len())
                && seg.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.' | b':'))
                && !looks_secret(seg)
        })
}

/// Starts like a path (`~`, `.`, a drive) or carries a separator.
pub fn looks_path(s: &str) -> bool {
    s.contains('/') || s.contains('\\') || s.starts_with('~') || (s.starts_with('.') && s.len() > 1)
        || (s.as_bytes().get(1) == Some(&b':') && s.as_bytes()[0].is_ascii_alphabetic())
}

/// Known credential prefixes, a JWT, a long hex run, or a long mixed-case
/// alphanumeric token (the shape of most API keys).
pub fn looks_secret(s: &str) -> bool {
    if has_secret_prefix(s) {
        return true;
    }
    for run in s.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-')) {
        let n = run.len();
        if n >= 32 && run.bytes().all(|b| b.is_ascii_hexdigit()) {
            return true;
        }
        if n >= 20 {
            let up = run.bytes().any(|b| b.is_ascii_uppercase());
            let lo = run.bytes().any(|b| b.is_ascii_lowercase());
            let dig = run.bytes().filter(|b| b.is_ascii_digit()).count();
            if up && lo && dig >= 2 {
                return true;
            }
        }
    }
    false
}

fn has_secret_prefix(s: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "pt_live_", "pt_test_", "pt_", "sk-", "sk_", "rk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xoxb-", "xoxp-", "xoxa-", "xoxr-", "xoxs-",
        "AKIA", "ASIA", "AIza", "npm_", "eyJ", "Bearer", "bearer", "-----BEGIN",
    ];
    let t = s.trim_start();
    PREFIXES.iter().any(|p| t.starts_with(p)) || s.contains("pt_live_") || s.contains("-----BEGIN")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dirty() -> Event {
        let mut ev = Event::new("box.create", 10, false)
            .error_code("pt_live_ab12cd34_0123456789abcdef0123456789abcdef")
            .on_box("/Users/marko/Projects/x", "sbx_01HXYZ", Some("eu-west"))
            .host("host-7");
        ev.ts = "2026-10-24T03:24:30.421Z".into();
        ev.lane = Some("prod".into());
        ev.api_url = Some("https://me:hunter2@api.platinum.dev/v1/sandboxes?token=abc".into());
        ev.ptxp_version = Some("0.1.0".into());
        ev.phases.insert("accept".into(), 5);
        ev.phases.insert("Bad Key".into(), 1);
        ev.attrs.insert("suite".into(), "quick".into());
        ev.attrs.insert("n".into(), 3.into());
        ev.attrs.insert("live".into(), true.into());
        ev.attrs.insert("file".into(), "/Users/marko/.aws/credentials".into());
        ev.attrs.insert("home".into(), "~/.claude".into());
        ev.attrs.insert("token".into(), "ghp_0123456789abcdefABCDEF".into());
        ev.attrs.insert("key".into(), "Zx9kQ2mPl7Vb3nRt8sWy4u".into());
        ev.attrs.insert("content".into(), "line one\nline two of a file".into());
        ev.attrs.insert("list".into(), serde_json::json!(["a"]));
        ev.attrs.insert("obj".into(), serde_json::json!({"a": 1}));
        ev
    }

    #[test]
    fn nothing_secret_or_personal_survives() {
        let ev = event(dirty());
        let line = serde_json::to_string(&ev).unwrap();
        for bad in ["pt_live", "hunter2", "token=", "/Users", "marko", ".aws", "~/", "ghp_", "Zx9kQ2", "line one", "/v1/"] {
            assert!(!line.contains(bad), "{bad} leaked: {line}");
        }
        assert_eq!(ev.error_code.as_deref(), Some(REDACTED));
        assert_eq!(ev.box_name.as_deref(), Some(REDACTED));
        assert_eq!(ev.api_url.as_deref(), Some("https://api.platinum.dev"));
        assert_eq!(ev.sandbox_id.as_deref(), Some("sbx_01HXYZ"));
        assert_eq!(ev.region.as_deref(), Some("eu-west"));
        assert_eq!(ev.phases.len(), 1);
        assert_eq!(ev.attrs["suite"], "quick");
        assert_eq!(ev.attrs["n"], 3);
        assert_eq!(ev.attrs["live"], true);
        for k in ["file", "home", "token", "key", "content"] {
            assert_eq!(ev.attrs[k], REDACTED, "{k}");
        }
        assert!(!ev.attrs.contains_key("list") && !ev.attrs.contains_key("obj"));
    }

    #[test]
    fn ordinary_values_pass() {
        assert_eq!(op("bench.spawn"), "bench.spawn");
        assert_eq!(op("Bench Spawn"), "invalid");
        assert_eq!(op(""), "invalid");
        assert_eq!(error_code("Sandbox_Not_Resizable"), "sandbox_not_resizable");
        assert_eq!(error_code("http_502"), "http_502");
        assert_eq!(error_code("box main is failed-start: inject boot env"), REDACTED);
        assert_eq!(name("main").as_deref(), Some("main"));
        assert_eq!(name("bench-a1b2-s3").as_deref(), Some("bench-a1b2-s3"));
        assert_eq!(name(""), None);
        assert_eq!(id("pt_live_x"), None);
        assert!(id("3f2b8c1e-6c1a-4bd5-9a3e-0f3d6a1b2c3d").is_some());
        assert_eq!(region("eu-west").as_deref(), Some("eu-west"));
        assert_eq!(region("EU West"), None);
        assert_eq!(lane("staging").as_deref(), Some("staging"));
        assert_eq!(lane("qa"), None);
        assert_eq!(origin("http://localhost:8787/x").as_deref(), Some("http://localhost:8787"));
        assert_eq!(origin("file:///etc/passwd"), None);
        assert_eq!(version("0.1.0+abc").as_deref(), Some("0.1.0+abc"));
        assert_eq!(version("0.1.0 (x)"), None);
    }

    #[test]
    fn secret_shapes() {
        for s in [
            "pt_live_ab12cd34_0123456789abcdef0123456789abcdef",
            "sk-ant-api03-abcdefghijklmnop",
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "github_pat_11ABCDEFG",
            "AKIAIOSFODNN7EXAMPLE",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
            "xoxb-123-456",
            "deadbeefdeadbeefdeadbeefdeadbeef",
            "Zx9kQ2mPl7Vb3nRt8sWy4u",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
        ] {
            assert!(looks_secret(s), "{s}");
        }
        for s in ["main", "box.create", "eu-west", "sandbox_not_resizable", "a1b2c3d4e5f6", "bench-a1b2-s3", "cd911ea52c73", "quick"] {
            assert!(!looks_secret(s), "{s}");
        }
    }

    #[test]
    fn routes_are_templates_only() {
        for r in ["/v1/sandboxes", "/v1/sandboxes/:id/exec", "/v1/volumes/:id/files/upload/:id/blocks/:sha", "/v1/auth/me"] {
            assert!(is_route(r), "{r}");
        }
        for r in ["/v1/volumes/:id/files/content?path=/.ssh/id", "/Users/me/x", "/v1/volumes/Home/x", "/v1//x", "v1/x", "/v1/deadbeefdeadbeefdeadbeefdeadbeef00"] {
            assert!(!is_route(r), "{r}");
        }
        let mut a = BTreeMap::new();
        a.insert("route".to_string(), Value::from("/v1/sandboxes/:id/exec"));
        a.insert("path".to_string(), Value::from("/v1/sandboxes/:id/exec"));
        let a = attrs(a);
        assert_eq!(a["route"], "/v1/sandboxes/:id/exec");
        assert_eq!(a["path"], REDACTED);
    }

    #[test]
    fn paths_are_not_words() {
        for s in ["/etc/x", "~/.ssh", "./a", "..", "C:x", "a\\b", ".claude"] {
            assert!(!is_safe_word(s), "{s}");
        }
        for s in ["quick", "8c-16g", "v1.2", "ok:fast"] {
            assert!(is_safe_word(s), "{s}");
        }
    }

    #[test]
    fn a_bad_timestamp_is_cleared() {
        let mut ev = Event::new("x", 1, true);
        ev.ts = "Thu Oct 24 /Users/me".into();
        assert_eq!(event(ev).ts, "");
    }
}
