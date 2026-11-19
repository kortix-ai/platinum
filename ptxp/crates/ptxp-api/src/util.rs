//! Small things with no dependency worth pulling in.
use base64::Engine;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// `2026-10-24T03:24:30.421Z` (UTC, no dependency).
pub fn now_iso() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    iso_from_ms(d.as_millis() as i64)
}

/// Unix ms as ISO 8601 UTC with milliseconds.
pub fn iso_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let (days, sod) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z", sod / 3600, sod % 3600 / 60, sod % 60)
}

/// Days since 1970-01-01 → (year, month, day). Howard Hinnant's algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// Unix ms now.
pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn rand_bytes(n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    // The OS RNG does not fail on any platform ptxp runs on; a failure here
    // would mean no secret can be made at all.
    getrandom::fill(&mut b).expect("the OS random source failed");
    b
}

/// `n` random bytes as lowercase hex (getrandom).
pub fn rand_hex(n: usize) -> String {
    hex(&rand_bytes(n))
}

/// `n` random bytes, base64url without padding (link secrets).
pub fn rand_token(n: usize) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(rand_bytes(n))
}

/// Lowercase hex.
/// `data` as a gzip member (RFC 1952: deflate, CRC-32, size), for what the
/// box unpacks with `gzip -d`: box setup sends this binary at a third of its size.
pub fn gzip(data: &[u8], level: u8) -> Vec<u8> {
    let body = miniz_oxide::deflate::compress_to_vec(data, level);
    let mut out = Vec::with_capacity(body.len() + 18);
    // Magic, deflate, no flags, no mtime, no extra flags, OS unknown.
    out.extend_from_slice(&[0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
    out.extend_from_slice(&body);
    out.extend_from_slice(&crc32(data).to_le_bytes());
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out
}

/// CRC-32 (IEEE, reflected), as gzip checks it.
pub fn crc32(data: &[u8]) -> u32 {
    static TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let t = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for (i, e) in t.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            }
            *e = c;
        }
        t
    });
    !data.iter().fold(!0u32, |c, &b| t[((c ^ b as u32) & 0xff) as usize] ^ (c >> 8))
}

pub fn hex(b: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push(H[(x >> 4) as usize] as char);
        s.push(H[(x & 15) as usize] as char);
    }
    s
}

/// `~` and `~/x` against `home`; anything else as is (not canonicalized).
pub fn expand_tilde(p: &str, home: &Path) -> PathBuf {
    if p == "~" {
        home.to_path_buf()
    } else if let Some(rest) = p.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(p)
    }
}

/// The machine's short hostname.
pub fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: buf is valid for its length; gethostname NUL-terminates on success.
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    let full = if rc == 0 {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).into_owned()
    } else {
        String::new()
    };
    let short = full.split('.').next().unwrap_or("").trim().to_string();
    if short.is_empty() {
        "computer".into()
    } else {
        short
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gzip_is_what_gzip_reads() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let gz = gzip(&data, 6);
        assert!(gz.len() < data.len() / 10);
        let Ok(mut child) = std::process::Command::new("gzip").arg("-dc").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn() else { return };
        use std::io::Write;
        child.stdin.take().unwrap().write_all(&gz).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout, data);
    }

    #[test]
    fn iso() {
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_ms(1_761_276_270_421), "2025-10-24T03:24:30.421Z");
        assert_eq!(iso_from_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_from_ms(-1), "1969-12-31T23:59:59.999Z");
        assert_eq!(now_iso().len(), 24);
    }

    #[test]
    fn randomness() {
        let a = rand_hex(16);
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(a, rand_hex(16));
        let t = rand_token(24);
        assert_eq!(t.len(), 32);
        assert!(t.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
    }

    #[test]
    fn tilde() {
        let h = Path::new("/h");
        assert_eq!(expand_tilde("~", h), PathBuf::from("/h"));
        assert_eq!(expand_tilde("~/x/y", h), PathBuf::from("/h/x/y"));
        assert_eq!(expand_tilde("~x", h), PathBuf::from("~x"));
        assert_eq!(expand_tilde("/abs", h), PathBuf::from("/abs"));
    }

    #[test]
    fn host() {
        let h = hostname();
        assert!(!h.is_empty() && !h.contains('.'));
    }
}

/// A child process with a deadline: `cmd` runs to completion, or is killed
/// (its whole process group with `group`) once `limit` has passed. Stdout
/// and stderr are read in threads, so a chatty child never wedges on a full
/// pipe; stdin is /dev/null unless the caller set it. Every tool ptxp runs
/// for an answer (git, gh, tar, a login shell, `--version` of a binary it is
/// about to install) goes through here, so none can hold a command forever.
/// A timeout is `io::ErrorKind::TimedOut`, naming the program and the limit.
pub fn output_within(
    cmd: &mut std::process::Command,
    limit: std::time::Duration,
    group: bool,
) -> std::io::Result<std::process::Output> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    let prog = cmd
        .get_program()
        .to_string_lossy()
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string();
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if group {
        cmd.process_group(0);
    }
    let mut child = cmd.spawn()?;
    let drain = |r: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut v = Vec::new();
            if let Some(mut r) = r {
                let _ = r.read_to_end(&mut v);
            }
            v
        })
    };
    let out = drain(
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let err = drain(
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let t0 = std::time::Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break s;
        }
        if t0.elapsed() >= limit {
            let pid = child.id() as i32;
            // SAFETY: kill on our own child (its group when it has one).
            unsafe {
                if group {
                    libc::kill(-pid, libc::SIGKILL);
                }
                libc::kill(pid, libc::SIGKILL);
            }
            let _ = child.wait();
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("{prog} did not finish in {} s", limit.as_secs().max(1)),
            ));
        }
        std::thread::sleep(
            std::time::Duration::from_millis(20).min(
                limit
                    .saturating_sub(t0.elapsed())
                    .max(std::time::Duration::from_millis(1)),
            ),
        );
    };
    // A grandchild may still hold the pipes open: never wait on it.
    let take = |h: std::thread::JoinHandle<Vec<u8>>| {
        let until = std::time::Instant::now() + std::time::Duration::from_millis(500);
        while !h.is_finished() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        if h.is_finished() {
            h.join().unwrap_or_default()
        } else {
            Vec::new()
        }
    };
    Ok(std::process::Output {
        status,
        stdout: take(out),
        stderr: take(err),
    })
}

#[cfg(test)]
mod bounded_tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn a_child_that_hangs_is_killed_at_its_deadline() {
        let t = Instant::now();
        let e = output_within(
            std::process::Command::new("sh").args(["-c", "sleep 30"]),
            Duration::from_millis(300),
            true,
        )
        .unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::TimedOut);
        assert!(e.to_string().contains("sh did not finish"), "{e}");
        assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    }

    #[test]
    fn a_child_that_finishes_gives_its_output() {
        let o = output_within(
            std::process::Command::new("sh").args(["-c", "echo hi; echo err >&2; exit 3"]),
            Duration::from_secs(10),
            false,
        )
        .unwrap();
        assert_eq!(o.status.code(), Some(3));
        assert_eq!(o.stdout, b"hi\n");
        assert_eq!(o.stderr, b"err\n");
    }

    #[test]
    fn a_grandchild_holding_the_pipe_never_holds_the_caller() {
        let t = Instant::now();
        let o = output_within(
            std::process::Command::new("sh").args(["-c", "sleep 30 & echo started"]),
            Duration::from_secs(10),
            true,
        )
        .unwrap();
        assert!(o.status.success());
        assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    }
}

/// A folder under the system's temp dir, removed (with what is in it) when
/// dropped. For downloads and archives: never left behind by an error.
pub struct ScratchDir(pub PathBuf);

impl ScratchDir {
    pub fn new(prefix: &str) -> std::io::Result<ScratchDir> {
        use std::os::unix::fs::DirBuilderExt;
        let p = std::env::temp_dir().join(format!("{prefix}-{}", rand_hex(6)));
        std::fs::DirBuilder::new().mode(0o700).create(&p)?;
        Ok(ScratchDir(p))
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// `u` may carry a bearer: https, or plain http only to this machine
/// (loopback, `localhost`) or a name that never resolves on the internet
/// (`.localhost`, `.test`, `.invalid`, RFC 6761). `PTXP_ALLOW_HTTP=1` lifts
/// it for a self-hosted Platinum on a LAN without TLS. Anything else would
/// send the user's Platinum key in clear text (a project `.envrc` that sets
/// `PT_API_URL=http://…` is enough).
pub fn bearer_url_ok(u: &str) -> bool {
    let Ok(url) = url::Url::parse(u) else { return false };
    match url.scheme() {
        "https" | "wss" => true,
        "http" | "ws" => {
            if std::env::var("PTXP_ALLOW_HTTP").is_ok_and(|v| v == "1") {
                return true;
            }
            match url.host() {
                Some(url::Host::Ipv4(a)) => a.is_loopback(),
                Some(url::Host::Ipv6(a)) => a.is_loopback(),
                Some(url::Host::Domain(d)) => {
                    let d = d.trim_end_matches('.').to_ascii_lowercase();
                    d == "localhost" || [".localhost", ".test", ".invalid"].iter().any(|t| d.ends_with(t))
                }
                None => false,
            }
        }
        _ => false,
    }
}

#[cfg(test)]
mod bearer_url_tests {
    use super::bearer_url_ok;

    #[test]
    fn a_key_never_travels_in_clear_text_off_this_machine() {
        assert!(bearer_url_ok("https://api.platinum.dev"));
        assert!(bearer_url_ok("http://127.0.0.1:4010"));
        assert!(bearer_url_ok("http://[::1]:4010"));
        assert!(bearer_url_ok("http://localhost:3000"));
        assert!(bearer_url_ok("http://ptxp-chaos.invalid"));
        assert!(!bearer_url_ok("http://api.platinum.dev"));
        assert!(!bearer_url_ok("http://10.0.0.5:3000"));
        assert!(!bearer_url_ok("http://localhost.evil.com"));
        assert!(!bearer_url_ok("ftp://api.platinum.dev"));
        assert!(!bearer_url_ok("not a url"));
    }
}
