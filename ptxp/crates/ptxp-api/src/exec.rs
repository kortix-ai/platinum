//! Commands on a box: one-shot `exec`, and long commands as managed processes
//! whose output streams over SSE (apps/api/src/api/sandboxes.ts
//! `/processes/:handle/stream`). Both go to the box's own origin.
use super::boxes::{seg, DevBox};
use super::metrics::Span;
use super::{ApiError, CliError, Ctx, Result, Value};
use futures_util::StreamExt;
use std::time::{Duration, Instant};

/// The edge holds one request for ~100 s: an exec asks for at most this.
pub const EXEC_MAX: Duration = Duration::from_secs(80);
/// Output kept per stream of a long command.
pub const TAIL_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct ExecResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl ExecResult {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    /// The last `n` chars of stderr, else stdout, trimmed: for error messages.
    pub fn tail(&self, n: usize) -> String {
        let t = if self.stderr.trim().is_empty() { self.stdout.trim() } else { self.stderr.trim() };
        let count = t.chars().count();
        t.chars().skip(count.saturating_sub(n)).collect::<String>().trim().to_string()
    }
}

/// The `/exec` answer: `{result: {exit_code, stdout, stderr, ok, error}, error}`.
pub(crate) fn exec_result(v: &Value) -> ExecResult {
    let r = v.get("result").filter(|r| r.is_object()).unwrap_or(v);
    let text = |k: &str| r.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    let code = match r.get("exit_code").or_else(|| r.get("exitCode")).and_then(|x| x.as_i64()) {
        Some(c) => c as i32,
        None if r.get("ok").and_then(|x| x.as_bool()) == Some(false) || v.get("error").is_some_and(|e| !e.is_null()) => 1,
        None => 0,
    };
    let mut stderr = text("stderr");
    if code != 0 && stderr.is_empty() {
        // A guest that could not run it says why here, not on stderr.
        stderr = [r.get("error"), v.get("error")].into_iter().flatten().find_map(|e| e.as_str()).unwrap_or("").to_string();
    }
    ExecResult { code, stdout: text("stdout"), stderr }
}

/// A short command as root: `POST /v1/sandboxes/:id/exec` `sh -c script`
/// (the edge caps one request near 100 s; keep `timeout` ≤ 80 s).
pub async fn exec(ctx: &Ctx, b: &DevBox, script: &str, timeout: Duration) -> Result<ExecResult> {
    let timeout = timeout.clamp(Duration::from_millis(100), EXEC_MAX);
    let mut span = Span::start("exec");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    let r = ctx
        .client
        .for_origin(b.api_url.as_deref())
        .post(format!("/v1/sandboxes/{}/exec", seg(&b.id)?))
        .json(&serde_json::json!({ "cmd": ["sh", "-c", script], "timeout_ms": timeout.as_millis() as u64 }))
        .timeout(timeout + Duration::from_secs(15))
        // The per-box exec bucket answers 429: the command did not run.
        .retry_refused(Duration::from_secs(30))
        .send::<Value>()
        .await
        .map(|v| exec_result(&v));
    if let Ok(x) = &r {
        span.attr("exit", x.code);
    }
    ctx.client.record(span.end(r.is_ok(), r.as_ref().err().map(super::metrics::api_error_code).as_deref()));
    r
}

/// One SSE event: its name and `data` (multi-line data joined by `\n`).
#[derive(Debug, Default, PartialEq)]
pub(crate) struct SseEvent {
    pub event: String,
    pub data: String,
}

/// Incremental SSE parser: feed bytes, take complete events. Comment lines
/// (`:` keepalives) and `id:`/`retry:` are skipped.
#[derive(Default)]
pub(crate) struct Sse {
    buf: Vec<u8>,
    cur: SseEvent,
    has_data: bool,
}

impl Sse {
    pub fn feed(&mut self, chunk: &[u8], out: &mut Vec<SseEvent>) {
        self.buf.extend_from_slice(chunk);
        while let Some(i) = self.buf.iter().position(|&c| c == b'\n') {
            let mut line: Vec<u8> = self.buf.drain(..=i).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line);
            if line.is_empty() {
                if self.has_data || !self.cur.event.is_empty() {
                    out.push(std::mem::take(&mut self.cur));
                }
                self.has_data = false;
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            let (field, value) = match line.split_once(':') {
                Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
                None => (&*line, ""),
            };
            match field {
                "event" => self.cur.event = value.to_string(),
                "data" => {
                    if self.has_data {
                        self.cur.data.push('\n');
                    }
                    self.cur.data.push_str(value);
                    self.has_data = true;
                }
                _ => {}
            }
        }
    }
}

/// Output kept to its last [`TAIL_BYTES`], with whole lines handed on.
#[derive(Default)]
pub(crate) struct Tail {
    pub text: String,
    partial: String,
}

impl Tail {
    pub fn push(&mut self, s: &str, on_line: &(dyn Fn(&str) + Send + Sync)) {
        self.text.push_str(s);
        if self.text.len() > TAIL_BYTES {
            let mut cut = self.text.len() - TAIL_BYTES;
            while !self.text.is_char_boundary(cut) {
                cut += 1;
            }
            self.text.drain(..cut);
        }
        self.partial.push_str(s);
        while let Some(i) = self.partial.find('\n') {
            let line: String = self.partial.drain(..=i).collect();
            // Blank lines too: `ptxp exec -- cat f` prints the file as it is.
            on_line(line.trim_end_matches(['\n', '\r']));
        }
        // A line with no end yet is held, not split (the TS version handed
        // each chunk's pieces on as lines).
        if self.partial.len() > TAIL_BYTES {
            on_line(&std::mem::take(&mut self.partial));
        }
    }
    pub fn flush(&mut self, on_line: &(dyn Fn(&str) + Send + Sync)) {
        let rest = std::mem::take(&mut self.partial);
        if !rest.trim().is_empty() {
            on_line(rest.trim_end_matches(['\n', '\r']));
        }
    }
}

/// A long command as a managed process: start, stream its SSE output
/// (each line to `on_line`), wait for the exit. Output tail capped at 64 KB.
///
/// The stream is resumed from its byte offsets when it ends early (the
/// server's 30 min cap, a dropped connection, a lost guest agent), so no
/// output is lost or repeated; past `timeout` the process is killed.
pub async fn run_long(ctx: &Ctx, b: &DevBox, script: &str, on_line: &(dyn Fn(&str) + Send + Sync), timeout: Duration) -> anyhow::Result<ExecResult> {
    let mut span = Span::start("exec.long");
    span.on_box(&b.name, &b.id, b.region.as_deref());
    let r = run_long_inner(ctx, b, script, on_line, timeout, &mut span).await;
    if let Ok(x) = &r {
        span.attr("exit", x.code);
    }
    ctx.client.record(span.end_with(&r));
    r
}

async fn run_long_inner(ctx: &Ctx, b: &DevBox, script: &str, on_line: &(dyn Fn(&str) + Send + Sync), timeout: Duration, span: &mut Span) -> anyhow::Result<ExecResult> {
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let id = seg(&b.id)?;
    let started: Value = c
        .post(format!("/v1/sandboxes/{id}/processes"))
        .json(&serde_json::json!({ "cmd": ["sh", "-c", script], "timeout_ms": timeout.as_millis() as u64 }))
        .retry_refused(Duration::from_secs(60))
        .send()
        .await?;
    span.phase("start");
    let handle = started.get("handle").and_then(|h| h.as_str()).ok_or_else(|| anyhow::anyhow!("the box did not name the process it started"))?.to_string();
    let t0 = Instant::now();
    let (mut out, mut err) = (Tail::default(), Tail::default());
    let (mut out_off, mut err_off) = (0u64, 0u64);
    let mut failures = 0u32;
    let code = 'stream: loop {
        if t0.elapsed() > timeout {
            let _ = c.delete(format!("/v1/sandboxes/{id}/processes/{handle}")).send_unit().await;
            return Err(CliError::new(format!("the command on {} ran past {}s and was stopped", b.name, timeout.as_secs())).into());
        }
        let res = c
            .get(format!("/v1/sandboxes/{id}/processes/{handle}/stream"))
            .query("stdout_offset", out_off)
            .query("stderr_offset", err_off)
            .header("accept", "text/event-stream")
            .send_raw()
            .await;
        let res = match res {
            Ok(r) => r,
            Err(e) if e.is_transient() && failures < 8 => {
                failures += 1;
                tokio::time::sleep(e.retry_wait(failures)).await;
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        let mut body = res.bytes_stream();
        let mut sse = Sse::default();
        let mut events = Vec::new();
        loop {
            // The server sends a keepalive comment every few seconds.
            let next = match tokio::time::timeout(Duration::from_secs(60), body.next()).await {
                Ok(n) => n,
                Err(_) => break,
            };
            let chunk = match next {
                Some(Ok(c)) => c,
                Some(Err(_)) | None => break,
            };
            sse.feed(&chunk, &mut events);
            for ev in events.drain(..) {
                let d: Value = serde_json::from_str(&ev.data).unwrap_or(Value::Null);
                let off = d.get("offset").and_then(|x| x.as_u64());
                match ev.event.as_str() {
                    "stdout" | "stderr" => {
                        failures = 0;
                        let text = d.get("data").and_then(|x| x.as_str()).unwrap_or("");
                        let (tail, cursor) = if ev.event == "stdout" { (&mut out, &mut out_off) } else { (&mut err, &mut err_off) };
                        tail.push(text, on_line);
                        if let Some(o) = off {
                            *cursor = o;
                        }
                    }
                    "exit" => {
                        let code = d.get("exit_code").and_then(|x| x.as_i64()).unwrap_or(if d.get("signal").is_some() { 128 + 9 } else { 1 });
                        break 'stream code as i32;
                    }
                    "end" => {
                        // max_duration: carry on from where it stopped.
                        if let Some(o) = d.get("stdout_offset").and_then(|x| x.as_u64()) {
                            out_off = o;
                        }
                        if let Some(o) = d.get("stderr_offset").and_then(|x| x.as_u64()) {
                            err_off = o;
                        }
                    }
                    "error" => {
                        failures += 1;
                        if failures >= 8 {
                            let why = d.get("error").and_then(|x| x.as_str()).unwrap_or("the stream failed");
                            return Err(anyhow::anyhow!("the command on {}: {why}", b.name));
                        }
                    }
                    _ => {}
                }
            }
        }
        // Ended without an exit (cut, the 30 min cap, a lost agent): stream
        // again from the offsets; the first read drains what is left and
        // carries the exit. Only after many misses is the record asked.
        failures += 1;
        if failures >= 8 {
            let p: Value = c.get(format!("/v1/sandboxes/{id}/processes/{handle}")).send().await?;
            if p.get("running").and_then(|x| x.as_bool()) == Some(false) {
                break 'stream p.get("exit_code").and_then(|x| x.as_i64()).unwrap_or(1) as i32;
            }
            if failures >= 30 {
                return Err(anyhow::anyhow!("lost the output of the command on {}", b.name));
            }
        }
        tokio::time::sleep(Duration::from_millis(300 * u64::from(failures.min(10)))).await;
    };
    out.flush(on_line);
    err.flush(on_line);
    span.phase("run");
    Ok(ExecResult { code, stdout: out.text, stderr: err.text })
}

/// Start `script` as a managed process and return at once (its handle).
/// What it leaves running with `setsid … &` outlives it: everything an
/// [`exec`] started is reaped when the exec answers, `setsid` or not
/// (measured live: a daemon started from an exec never survives it).
pub async fn spawn(ctx: &Ctx, b: &DevBox, script: &str, timeout: Duration) -> Result<String> {
    let c = ctx.client.for_origin(b.api_url.as_deref());
    let started: Value = c
        .post(format!("/v1/sandboxes/{}/processes", seg(&b.id)?))
        .json(&serde_json::json!({ "cmd": ["sh", "-c", script], "timeout_ms": timeout.as_millis() as u64 }))
        .retry_refused(Duration::from_secs(60))
        .send()
        .await?;
    Ok(started.get("handle").and_then(|h| h.as_str()).unwrap_or("").to_string())
}

/// POSIX single-quoted: `it's` → `'it'\''s'`.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// `script` as dev with a login shell: `su - dev -s /bin/bash -c '<script>'`.
pub fn as_dev(script: &str) -> String {
    format!("su - dev -s /bin/bash -c {}", sh_quote(script))
}

/// Exec failures that are worth one more try after the box woke up.
pub fn not_running(e: &ApiError) -> bool {
    e.status() == Some(409) && e.code() == Some("sandbox_not_running")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    #[test]
    fn exec_answers() {
        assert_eq!(exec_result(&json!({"result":{"exit_code":0,"stdout":"hi\n","stderr":""}})), ExecResult { code: 0, stdout: "hi\n".into(), stderr: "".into() });
        assert_eq!(exec_result(&json!({"result":{"exit_code":2,"stdout":"","stderr":"bad"}})).code, 2);
        let e = exec_result(&json!({"result":{"ok":false,"error":"no such file"},"error":"no such file"}));
        assert_eq!((e.code, e.stderr.as_str()), (1, "no such file"));
        assert_eq!(exec_result(&json!({"exit_code":3})).code, 3);
    }

    #[test]
    fn tails() {
        let r = ExecResult { code: 1, stdout: "out".into(), stderr: "  a long error message\n".into() };
        assert_eq!(r.tail(7), "message");
        assert_eq!(r.tail(100), "a long error message");
        let r = ExecResult { code: 1, stdout: "only stdout ✓\n".into(), stderr: " \n".into() };
        assert_eq!(r.tail(1), "✓");
    }

    #[test]
    fn sse_parsing() {
        let mut p = Sse::default();
        let mut out = Vec::new();
        p.feed(b": keepalive\n\nevent: stdout\nid: 1\ndata: {\"data\":\"a\"}\n", &mut out);
        assert!(out.is_empty());
        p.feed(b"\r\nevent: exit\ndata: {\"exit_code\":0}\n\ndata: x\ndata: y\n\n", &mut out);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0], SseEvent { event: "stdout".into(), data: "{\"data\":\"a\"}".into() });
        assert_eq!(out[1].event, "exit");
        assert_eq!(out[2].data, "x\ny");
    }

    #[test]
    fn lines_across_chunks() {
        let got = Mutex::new(Vec::<String>::new());
        let on = |l: &str| got.lock().unwrap().push(l.to_string());
        let mut t = Tail::default();
        t.push("hel", &on);
        t.push("lo\nwor", &on);
        t.push("ld\r\n\n  \nlast", &on);
        assert_eq!(*got.lock().unwrap(), ["hello", "world", "", "  "]);
        t.flush(&on);
        assert_eq!(got.lock().unwrap().last().unwrap(), "last");
        assert_eq!(t.text, "hello\nworld\r\n\n  \nlast");
        let mut big = Tail::default();
        big.push(&"é".repeat(TAIL_BYTES), &|_| {});
        assert!(big.text.len() <= TAIL_BYTES && big.text.chars().all(|c| c == 'é'));
    }

    #[test]
    fn quoting() {
        assert_eq!(sh_quote("a b"), "'a b'");
        assert_eq!(as_dev("echo 'x'"), r"su - dev -s /bin/bash -c 'echo '\''x'\'''");
    }
}
