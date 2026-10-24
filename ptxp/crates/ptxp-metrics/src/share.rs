//! The shared store: with the user's consent, the local log is also
//! appended to the org's `ptxp-metrics` volume at
//! `/events/<yyyy-mm-dd>/<client-id>.jsonl`, so the web app's Metrics view
//! and the hill-climb loop read every client's numbers.
//!
//! The files API has no append, so a batch is read-modify-write of this
//! client's own day file, guarded by `If-Match` (the read's ETag) or
//! `overwrite=false` for a new file: two ptxp processes on one computer can
//! never lose each other's lines. A cursor (`shipped`) remembers how far the
//! local log has gone up; every line is scrubbed again on the way out.

use crate::event::Event;
use crate::recorder::{create_private_dir, state_dir};
use crate::{scrub, time};
use ptxp_api::{ApiError, Bytes, Client};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const VOLUME: &str = "ptxp-metrics";
/// One shipment reads at most this much of the local log.
pub const BATCH_BYTES: u64 = 2 << 20;
/// A day file is continued in `<client>-2.jsonl` … past this (the files
/// API's single PUT is capped at 8 MiB).
pub const DAY_FILE_MAX: usize = 6 << 20;
/// Orgs whose members share by default (the author's org); everyone else is asked.
pub const DEFAULT_ON_ORGS: &[&str] = &["kortix"];

/// `consent.json` in the state dir.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Consent {
    /// The user's answer; None = never asked.
    #[serde(default)]
    pub share: Option<bool>,
    /// This computer, as the shared store names it: random, not the hostname.
    #[serde(default)]
    pub client_id: String,
}

impl Consent {
    /// The stored consent; a fresh client id is made (and kept) on first use.
    pub fn load(dir: &Path) -> Consent {
        let p = dir.join("consent.json");
        let mut c: Consent = std::fs::read(&p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        if !valid_client_id(&c.client_id) {
            c.client_id = new_client_id();
            let _ = c.save(dir);
        }
        c
    }

    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        create_private_dir(dir)?;
        write_atomic(&dir.join("consent.json"), &serde_json::to_vec_pretty(self).unwrap_or_default())
    }

    /// Whether to share: `PTXP_METRICS_SHARE=0|1` wins, then the user's
    /// answer, then the org default; never with telemetry off.
    pub fn sharing(&self, org: Option<&str>) -> bool {
        if !crate::recorder::enabled() {
            return false;
        }
        match std::env::var("PTXP_METRICS_SHARE").as_deref() {
            Ok("0" | "false" | "off" | "no") => return false,
            Ok("1" | "true" | "on" | "yes") => return true,
            _ => {}
        }
        self.share.unwrap_or_else(|| org.is_some_and(default_on))
    }

    /// Onboarding asks when this is true (no answer yet, and not default-on).
    pub fn needs_asking(&self, org: Option<&str>) -> bool {
        self.share.is_none() && !org.is_some_and(default_on)
    }
}

/// The org (slug or name) shares unless the user said no.
pub fn default_on(org: &str) -> bool {
    DEFAULT_ON_ORGS.iter().any(|o| o.eq_ignore_ascii_case(org.trim()))
}

fn new_client_id() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn valid_client_id(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// `/events/2026-10-24/<client>.jsonl`, or `<client>-<n>.jsonl` for n ≥ 2.
pub fn day_path(day: &str, client_id: &str, part: u32) -> String {
    if part <= 1 {
        format!("/events/{day}/{client_id}.jsonl")
    } else {
        format!("/events/{day}/{client_id}-{part}.jsonl")
    }
}

/// How far the local log has been shipped. `len` guards against a log that
/// was rotated or truncated since: then shipping restarts at 0.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cursor {
    pub offset: u64,
}

impl Cursor {
    pub fn load(dir: &Path) -> Cursor {
        std::fs::read(dir.join("shipped")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        write_atomic(&dir.join("shipped"), &serde_json::to_vec(self).unwrap_or_default())
    }
}

/// A batch read from the log: scrubbed lines grouped by day, and where the
/// cursor goes once they are shipped.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Batch {
    pub days: BTreeMap<String, Vec<u8>>,
    pub lines: usize,
    pub next: Cursor,
}

/// Complete lines of `log` from `cur` (at most [`BATCH_BYTES`]), scrubbed
/// again and grouped by day. A partial last line waits for the next batch.
pub fn read_batch(log: &Path, cur: Cursor) -> std::io::Result<Batch> {
    let mut f = match std::fs::File::open(log) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Batch { next: Cursor::default(), ..Batch::default() }),
        Err(e) => return Err(e),
    };
    let len = f.metadata()?.len();
    let start = if cur.offset > len { 0 } else { cur.offset };
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    f.take(BATCH_BYTES).read_to_end(&mut buf)?;
    let complete = match buf.iter().rposition(|&b| b == b'\n') {
        Some(i) => i + 1,
        // One line longer than a batch can never ship: skip it.
        None if buf.len() as u64 >= BATCH_BYTES => buf.len(),
        None => 0,
    };
    let mut b = Batch { next: Cursor { offset: start + complete as u64 }, ..Batch::default() };
    for line in buf[..complete].split(|&c| c == b'\n') {
        let Ok(ev) = serde_json::from_slice::<Event>(line) else { continue };
        let ev = scrub::event(ev);
        let at = ev.at_ms();
        if at == 0 {
            continue;
        }
        let Ok(mut out) = serde_json::to_vec(&ev) else { continue };
        out.push(b'\n');
        b.days.entry(time::day(at)).or_default().extend_from_slice(&out);
        b.lines += 1;
    }
    Ok(b)
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ShipResult {
    pub lines: usize,
    pub files: usize,
    /// More is waiting (the batch cap was hit).
    pub more: bool,
}

/// Ship what the local log has gained since the last shipment. Call it off
/// the hot path (the end of a networked command, `ptxp metrics --push`, the
/// bench) with a timeout of your choosing; it never ships without consent.
pub async fn ship(client: &Client, org: Option<&str>) -> anyhow::Result<ShipResult> {
    ship_from(client, &state_dir(), org).await
}

pub async fn ship_from(client: &Client, dir: &Path, org: Option<&str>) -> anyhow::Result<ShipResult> {
    let consent = Consent::load(dir);
    if !consent.sharing(org) {
        return Ok(ShipResult::default());
    }
    let Some(_lock) = Lock::take(dir) else { return Ok(ShipResult { more: true, ..ShipResult::default() }) };
    let log = dir.join("metrics.jsonl");
    let mut total = ShipResult::default();
    let mut vol_id: Option<String> = None;
    loop {
        let cur = Cursor::load(dir);
        let batch = read_batch(&log, cur)?;
        if batch.next == cur {
            break;
        }
        if !batch.days.is_empty() {
            let id = match &vol_id {
                Some(id) => id.clone(),
                None => {
                    let v = ptxp_api::volumes::Volume::open(client, VOLUME).await?;
                    vol_id = Some(v.id().to_string());
                    v.id().to_string()
                }
            };
            for (day, lines) in &batch.days {
                append_day(client, &id, day, &consent.client_id, lines).await?;
                total.files += 1;
            }
        }
        total.lines += batch.lines;
        batch.next.save(dir)?;
        if batch.next.offset - cur.offset.min(batch.next.offset) < BATCH_BYTES / 2 {
            break;
        }
        if total.lines > 200_000 {
            total.more = true;
            break;
        }
    }
    Ok(total)
}

/// Append `lines` to this client's file for `day`, continuing in the next
/// part once a file is full; retried on a concurrent write (412/409).
async fn append_day(client: &Client, vol: &str, day: &str, client_id: &str, lines: &[u8]) -> anyhow::Result<()> {
    let mut part = 1;
    let mut attempt = 0;
    loop {
        let path = day_path(day, client_id, part);
        let (current, etag) = read_file(client, vol, &path).await?;
        if !current.is_empty() && current.len() + lines.len() > DAY_FILE_MAX {
            part += 1;
            anyhow::ensure!(part <= 64, "metrics day file has too many parts");
            continue;
        }
        let mut body = current.to_vec();
        if !body.is_empty() && body.last() != Some(&b'\n') {
            body.push(b'\n');
        }
        body.extend_from_slice(lines);
        let mut call = client
            .put(format!("/v1/volumes/{vol}/files/content"))
            .query("path", &path)
            .query("mode", "644")
            .timeout(Duration::from_secs(60))
            .bytes(Bytes::from(body));
        call = match &etag {
            Some(t) => call.header("if-match", t.clone()),
            None => call.query("overwrite", "false"),
        };
        match call.send_unit().await {
            Ok(()) => return Ok(()),
            Err(e) if conflict(&e) && attempt < 4 => attempt += 1,
            Err(e) if e.is_transient() && attempt < 4 => {
                tokio::time::sleep(e.retry_wait(attempt)).await;
                attempt += 1;
            }
            Err(e) => return Err(e.into()),
        }
    }
}

fn conflict(e: &ApiError) -> bool {
    matches!(e.status(), Some(409 | 412)) || e.code() == Some("path_exists")
}

/// The file's bytes and ETag; a missing file is empty with no ETag.
async fn read_file(client: &Client, vol: &str, path: &str) -> anyhow::Result<(Bytes, Option<String>)> {
    let r = client.get(format!("/v1/volumes/{vol}/files/content")).query("path", path).timeout(Duration::from_secs(60)).send_raw().await;
    match r {
        Ok(resp) => {
            let etag = resp.headers().get("etag").and_then(|v| v.to_str().ok()).map(str::to_string);
            let body = resp.bytes().await?;
            Ok((body, etag))
        }
        Err(e) if e.is_not_found() => Ok((Bytes::new(), None)),
        Err(e) => Err(e.into()),
    }
}

/// One shipper at a time per computer: `ship.lock`, taken with O_EXCL,
/// broken when older than two minutes (a shipper that died).
struct Lock(PathBuf);

impl Lock {
    fn take(dir: &Path) -> Option<Lock> {
        let p = dir.join("ship.lock");
        for _ in 0..2 {
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
                Ok(_) => return Some(Lock(p)),
                Err(_) => {
                    let stale = std::fs::metadata(&p)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|age| age > Duration::from_secs(120));
                    if !stale {
                        return None;
                    }
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
        None
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub(crate) fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        use std::io::Write;
        o.open(&tmp)?.write_all(data)?;
    }
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(op: &str, ts: &str) -> String {
        let mut e = Event::new(op, 1, true).attr("file", "/Users/me/.aws/credentials");
        e.ts = ts.into();
        serde_json::to_string(&e).unwrap() + "\n"
    }

    #[test]
    fn consent_keeps_one_client_id() {
        let dir = tempfile::tempdir().unwrap();
        let a = Consent::load(dir.path());
        assert!(valid_client_id(&a.client_id), "{}", a.client_id);
        assert_eq!(Consent::load(dir.path()).client_id, a.client_id);
        let c = Consent { share: Some(false), ..a.clone() };
        c.save(dir.path()).unwrap();
        assert_eq!(Consent::load(dir.path()), c);
        // A hand-edited id that is not ours is replaced.
        std::fs::write(dir.path().join("consent.json"), r#"{"share":true,"client_id":"../../etc"}"#).unwrap();
        let d = Consent::load(dir.path());
        assert_eq!(d.share, Some(true));
        assert!(valid_client_id(&d.client_id));
    }

    #[test]
    fn who_shares() {
        // The env override is process-global; only its absence is tested here.
        if std::env::var_os("PTXP_METRICS_SHARE").is_some() || !crate::recorder::enabled() {
            return;
        }
        let none = Consent { share: None, client_id: "0123456789abcdef".into() };
        assert!(none.sharing(Some("kortix")));
        assert!(none.sharing(Some("Kortix")));
        assert!(!none.sharing(Some("acme")));
        assert!(!none.sharing(None));
        assert!(none.needs_asking(Some("acme")));
        assert!(!none.needs_asking(Some("kortix")));
        let no = Consent { share: Some(false), ..none.clone() };
        assert!(!no.sharing(Some("kortix")));
        assert!(!no.needs_asking(Some("acme")));
        let yes = Consent { share: Some(true), ..none };
        assert!(yes.sharing(Some("acme")));
    }

    #[test]
    fn day_paths() {
        assert_eq!(day_path("2026-10-24", "0123456789abcdef", 1), "/events/2026-10-24/0123456789abcdef.jsonl");
        assert_eq!(day_path("2026-10-24", "0123456789abcdef", 3), "/events/2026-10-24/0123456789abcdef-3.jsonl");
    }

    #[test]
    fn batches_group_by_day_scrub_and_wait_for_whole_lines() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("metrics.jsonl");
        let a = line("box.create", "2026-10-23T23:59:59.000Z");
        let b = line("scan", "2026-10-24T00:00:00.000Z");
        let partial = r#"{"op":"exec","ms":1,"ok":tr"#;
        std::fs::write(&log, format!("{a}garbage\n{b}{partial}")).unwrap();

        let batch = read_batch(&log, Cursor::default()).unwrap();
        assert_eq!(batch.lines, 2);
        assert_eq!(batch.days.keys().collect::<Vec<_>>(), ["2026-10-23", "2026-10-24"]);
        let day = String::from_utf8(batch.days["2026-10-24"].clone()).unwrap();
        assert!(day.contains("\"scan\"") && !day.contains("/Users"), "{day}");
        assert_eq!(batch.next.offset as usize, a.len() + "garbage\n".len() + b.len());

        // Nothing new: the cursor stays.
        let again = read_batch(&log, batch.next).unwrap();
        assert_eq!((again.lines, again.next), (0, batch.next));

        // The partial line completes: only it ships next.
        std::fs::write(&log, format!("{a}garbage\n{b}{partial}ue,\"ts\":\"2026-10-24T01:00:00Z\"}}\n")).unwrap();
        let next = read_batch(&log, batch.next).unwrap();
        assert_eq!(next.lines, 1);

        // A rotated (shorter) log restarts at 0.
        std::fs::write(&log, &b).unwrap();
        let fresh = read_batch(&log, Cursor { offset: 10_000 }).unwrap();
        assert_eq!((fresh.lines, fresh.next.offset as usize), (1, b.len()));

        // Cursor persistence.
        fresh.next.save(dir.path()).unwrap();
        assert_eq!(Cursor::load(dir.path()), fresh.next);
        assert_eq!(read_batch(&dir.path().join("none"), Cursor { offset: 5 }).unwrap().next, Cursor::default());
    }

    #[test]
    fn one_shipper_at_a_time() {
        let dir = tempfile::tempdir().unwrap();
        let l = Lock::take(dir.path()).unwrap();
        assert!(Lock::take(dir.path()).is_none());
        drop(l);
        assert!(Lock::take(dir.path()).is_some());
    }
}
