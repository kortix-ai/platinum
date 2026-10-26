//! This computer's answers to a box, within [`LinkPolicy`].
//!
//! Test hooks (so tests never open a browser, touch the real clipboard or
//! pop a notification): `PT_LINK_OPEN_CMD` runs as `sh -c '<cmd> "$@"' sh URL`;
//! `PT_LINK_CLIPBOARD_CMD` as `<cmd> copy` (text on stdin) and `<cmd> paste`
//! (text on stdout); `PT_LINK_NOTIFY_CMD` as `<cmd> TITLE BODY`.
use super::policy::allowed_path;
use super::{LinkError, LinkPolicy, Op, Request};
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write as _;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

/// Box port → local port.
pub type PortMap = BTreeMap<u16, u16>;
/// `fs.read` refuses bigger files (put them on the home volume instead).
pub const MAX_READ: u64 = 100 * 1024 * 1024;
const EXEC_TIMEOUT: Duration = Duration::from_secs(14 * 60);

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

fn arg<'a>(a: &'a Value, k: &str) -> Option<&'a str> {
    a.get(k).and_then(Value::as_str)
}

fn denied(e: LinkError) -> String {
    match e {
        LinkError::Denied(m) => m,
        LinkError::Io(e) => e.to_string(),
    }
}

/// `path: message` without Rust's `(os error 2)`.
fn io_err(p: &str, e: std::io::Error) -> String {
    let m = match e.kind() {
        std::io::ErrorKind::NotFound => "no such file or directory".to_string(),
        std::io::ErrorKind::PermissionDenied => "permission denied".to_string(),
        _ => e.to_string(),
    };
    format!("{p}: {m}")
}

fn mtime_ms(md: &std::fs::Metadata) -> f64 {
    md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// The result of `req` under `policy`, or the error text sent back.
pub async fn answer(policy: &LinkPolicy, req: &Request, ports: &PortMap, home: &Path) -> Result<Value, String> {
    let a = &req.args;
    let path = || arg(a, "path").unwrap_or("~").to_string();
    match req.op {
        Op::Info => Ok(json!({
            "hostname": ptxp_hostname(),
            "user": std::env::var("USER").unwrap_or_default(),
            "home": home,
            "os": if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS },
            "policy": policy,
            "forwarded": ports,
        })),
        Op::Status => Ok(json!({ "connected": true, "forwarded": ports })),
        // The daemon answers it before this (it holds the login).
        Op::Share => Err("this computer cannot make share links here: run `ptxp share <port>` on it".into()),
        Op::FsList => {
            let p = path();
            let real = allowed_path(policy, &p, false, home).map_err(denied)?;
            blocking(move || {
                let mut out = Vec::new();
                for e in std::fs::read_dir(&real).map_err(|e| io_err(&p, e))? {
                    let Ok(e) = e else { continue };
                    // Followed, so a symlink to a folder lists as a folder.
                    let md = std::fs::metadata(e.path()).or_else(|_| std::fs::symlink_metadata(e.path()));
                    let (dir, size, mtime) = md.map(|m| (m.is_dir(), m.len(), mtime_ms(&m))).unwrap_or((false, 0, 0.0));
                    out.push(json!({ "name": e.file_name().to_string_lossy(), "dir": dir, "size": size, "mtime": mtime }));
                }
                Ok(Value::Array(out))
            })
            .await
        }
        Op::FsStat => {
            let p = path();
            let real = allowed_path(policy, &p, false, home).map_err(denied)?;
            let md = std::fs::metadata(&real).map_err(|e| io_err(&p, e))?;
            Ok(json!({ "size": md.len(), "dir": md.is_dir(), "mtime": mtime_ms(&md), "mode": md.mode() & 0o777, "path": real }))
        }
        Op::FsRead => {
            let p = path();
            let real = allowed_path(policy, &p, false, home).map_err(denied)?;
            blocking(move || {
                let md = std::fs::metadata(&real).map_err(|e| io_err(&p, e))?;
                if md.is_dir() {
                    return Err(format!("{p} is a directory"));
                }
                if md.len() > MAX_READ {
                    return Err(format!("{p} is over 100 MB: put it on your home volume instead"));
                }
                let data = std::fs::read(&real).map_err(|e| io_err(&p, e))?;
                Ok(json!({ "b64": B64.encode(&data), "mode": md.mode() & 0o777, "size": data.len() }))
            })
            .await
        }
        Op::FsWrite => {
            let p = path();
            let mut real = allowed_path(policy, &p, true, home).map_err(denied)?;
            let data = B64.decode(arg(a, "b64").unwrap_or("")).map_err(|_| "fs.write: b64 is not base64".to_string())?;
            let mode = a.get("mode").and_then(Value::as_u64).map(|m| write_mode(m as u32, policy));
            // `name`: the source's name, used when the destination is a folder.
            if real.is_dir() {
                let name = arg(a, "name").filter(|n| !n.is_empty() && !n.contains('/') && *n != "." && *n != "..");
                let Some(name) = name else { return Err(format!("{p} is a directory")) };
                real = allowed_path(policy, &real.join(name).to_string_lossy(), true, home).map_err(denied)?;
            }
            let shown = real.clone();
            let size = data.len();
            blocking(move || write_atomic(&real, &data, mode).map_err(|e| io_err(&p, e))).await?;
            // `~/…` for people; the real path for scripts.
            let tilde = shown.strip_prefix(home).map(|r| format!("~/{}", r.display())).unwrap_or_else(|_| shown.display().to_string());
            Ok(json!({ "path": shown, "shown": tilde, "size": size }))
        }
        Op::FsReadAt => {
            let p = path();
            let real = allowed_path(policy, &p, false, home).map_err(denied)?;
            let off = a.get("offset").and_then(Value::as_u64).unwrap_or(0);
            let len = a.get("len").and_then(Value::as_u64).unwrap_or(super::protocol::CHUNK as u64).min(2 * super::protocol::CHUNK as u64) as usize;
            blocking(move || {
                use std::os::unix::fs::FileExt;
                let f = std::fs::File::open(&real).map_err(|e| io_err(&p, e))?;
                let md = f.metadata().map_err(|e| io_err(&p, e))?;
                if md.is_dir() {
                    return Err(format!("{p} is a directory"));
                }
                if md.len() > super::protocol::MAX_CHUNKED {
                    return Err(format!("{p} is over 8 GB: put it on your home volume instead"));
                }
                let n = len.min(md.len().saturating_sub(off) as usize);
                let mut buf = vec![0u8; n];
                let mut got = 0;
                while got < n {
                    match f.read_at(&mut buf[got..], off + got as u64) {
                        Ok(0) => break,
                        Ok(k) => got += k,
                        Err(e) => return Err(io_err(&p, e)),
                    }
                }
                buf.truncate(got);
                Ok(json!({ "b64": B64.encode(&buf), "size": md.len(), "mode": md.mode() & 0o777 }))
            })
            .await
        }
        Op::FsWriteAt => {
            let p = path();
            let mut real = allowed_path(policy, &p, true, home).map_err(denied)?;
            if real.is_dir() {
                let name = arg(a, "name").filter(|n| !n.is_empty() && !n.contains('/') && *n != "." && *n != "..");
                let Some(name) = name else { return Err(format!("{p} is a directory")) };
                real = allowed_path(policy, &real.join(name).to_string_lossy(), true, home).map_err(denied)?;
            }
            let part = arg(a, "part").filter(|x| (8..=40).contains(&x.len()) && x.bytes().all(|c| c.is_ascii_alphanumeric())).ok_or("fs.write_at: a part id is 8-40 letters and digits")?.to_string();
            let off = a.get("offset").and_then(Value::as_u64).unwrap_or(0);
            let done = a.get("done").and_then(Value::as_bool).unwrap_or(false);
            let mode = a.get("mode").and_then(Value::as_u64).map(|m| write_mode(m as u32, policy));
            let data = B64.decode(arg(a, "b64").unwrap_or("")).map_err(|_| "fs.write_at: b64 is not base64".to_string())?;
            let shown = real.clone();
            let total = off + data.len() as u64;
            let home = home.to_path_buf();
            blocking(move || {
                use std::os::unix::fs::FileExt;
                let dir = real.parent().unwrap_or(Path::new("/")).to_path_buf();
                let base = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                let tmp = dir.join(format!(".{base}.ptxp-part-{part}"));
                let f = if off == 0 {
                    std::fs::create_dir_all(&dir).map_err(|e| io_err(&p, e))?;
                    std::fs::File::create(&tmp)
                } else {
                    std::fs::OpenOptions::new().write(true).open(&tmp)
                }
                .map_err(|e| io_err(&p, e))?;
                f.write_all_at(&data, off).map_err(|e| io_err(&p, e))?;
                if done {
                    let mode = mode.or_else(|| std::fs::metadata(&real).ok().map(|m| m.mode() & 0o777)).unwrap_or(0o644);
                    f.set_permissions(std::fs::Permissions::from_mode(mode)).map_err(|e| io_err(&p, e))?;
                    drop(f);
                    quarantine(&tmp);
                    std::fs::rename(&tmp, &real).map_err(|e| {
                        let _ = std::fs::remove_file(&tmp);
                        io_err(&p, e)
                    })?;
                }
                let tilde = shown.strip_prefix(&home).map(|r| format!("~/{}", r.display())).unwrap_or_else(|_| shown.display().to_string());
                Ok(json!({ "path": shown, "shown": tilde, "size": total }))
            })
            .await
        }
        Op::FsMkdir => {
            let p = path();
            let real = allowed_path(policy, &p, true, home).map_err(denied)?;
            std::fs::create_dir_all(&real).map_err(|e| io_err(&p, e))?;
            Ok(json!({ "path": real }))
        }
        Op::Open => {
            if !policy.open {
                return Err("opening links on this computer is not allowed".into());
            }
            let url = arg(a, "url").unwrap_or("").trim();
            let lower = url.to_ascii_lowercase();
            if !["http://", "https://", "mailto:"].iter().any(|s| lower.starts_with(s)) {
                return Err("only http(s) and mailto links open".into());
            }
            let url = rewrite_local_url(url, ports);
            launch_open(&url).await?;
            Ok(json!({ "url": url }))
        }
        Op::ClipboardCopy => {
            if !policy.clipboard {
                return Err("the clipboard is not shared".into());
            }
            clipboard_copy(arg(a, "text").unwrap_or("")).await?;
            Ok(json!({}))
        }
        Op::ClipboardPaste => {
            // Its own switch: this computer's clipboard often holds a
            // password or a one-time code, and any process on a box can ask.
            if !policy.paste {
                return Err("boxes may not read this computer's clipboard (ptxp link --allow-paste)".into());
            }
            let text = clipboard_paste().await?;
            notify("Platinum", &format!("a box read your clipboard ({} characters)", text.chars().count()));
            Ok(json!({ "text": text }))
        }
        Op::Notify => {
            notify(arg(a, "title").unwrap_or("Platinum"), arg(a, "body").unwrap_or(""));
            Ok(json!({}))
        }
        // The daemon answers it before this (the autopilot holds the budget).
        Op::Scale => Err("this computer cannot scale for a box here: update ptxp there".into()),
        Op::Exec => {
            if !policy.exec {
                return Err("running commands on this computer is not allowed (ptxp link --allow-exec)".into());
            }
            let cwd = match arg(a, "cwd") {
                // exec may run anywhere the files policy reaches, home when that is empty.
                Some(c) => {
                    let mut p = policy.clone();
                    if p.files.is_empty() {
                        p.files = vec!["~".into()];
                    }
                    allowed_path(&p, c, false, home).map_err(denied)?
                }
                None => home.to_path_buf(),
            };
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-lc").arg(arg(a, "cmd").unwrap_or("")).current_dir(cwd).stdin(Stdio::null()).kill_on_drop(true);
            let out = tokio::time::timeout(EXEC_TIMEOUT, cmd.output())
                .await
                .map_err(|_| "the command ran over 14 minutes and was stopped".to_string())?
                .map_err(|e| format!("exec: {e}"))?;
            Ok(json!({
                "code": exit_code(&out.status),
                "stdout": String::from_utf8_lossy(&out.stdout),
                "stderr": String::from_utf8_lossy(&out.stderr),
            }))
        }
    }
}

fn exit_code(s: &std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    s.code().or_else(|| s.signal().map(|n| 128 + n)).unwrap_or(1)
}

/// Temp file beside the target, then rename: a reader never sees half a file,
/// and the target's mode is kept unless one was asked for.
fn write_atomic(dst: &Path, data: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let dir = dst.parent().unwrap_or(Path::new("/"));
    std::fs::create_dir_all(dir)?;
    let mode = mode.or_else(|| std::fs::metadata(dst).ok().map(|m| m.mode() & 0o777)).unwrap_or(0o644);
    let name = dst.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp: PathBuf = dir.join(format!(".{name}.ptxp-{}-{}", std::process::id(), ptxp_nonce()));
    let res = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.set_permissions(std::fs::Permissions::from_mode(mode))?;
        drop(f);
        quarantine(&tmp);
        std::fs::rename(&tmp, dst)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

/// The mode a box may set on a file it writes here: never executable
/// unless boxes may run commands here anyway (`exec`), so a write to
/// Desktop or Downloads cannot leave a program to double-click.
pub fn write_mode(m: u32, policy: &LinkPolicy) -> u32 {
    if policy.exec {
        m & 0o777
    } else {
        m & 0o666
    }
}

/// macOS: the file came from elsewhere (`com.apple.quarantine`), so
/// Gatekeeper asks before anything opens it as a program. Best effort.
fn quarantine(p: &Path) {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(p.as_os_str().as_bytes()) else { return };
        let t = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let v = format!("0081;{t:x};ptxp;");
        // SAFETY: valid NUL-terminated strings and a buffer of the given length.
        unsafe {
            libc::setxattr(path.as_ptr(), c"com.apple.quarantine".as_ptr(), v.as_ptr().cast(), v.len(), 0, 0);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = p;
}

fn ptxp_nonce() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    N.fetch_add(1, Ordering::Relaxed)
}

fn ptxp_hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname writes at most buf.len() bytes into buf.
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
    if rc != 0 {
        return String::new();
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    let h = String::from_utf8_lossy(&buf[..end]).into_owned();
    h.strip_suffix(".local").map(str::to_string).unwrap_or(h)
}

/// A box's `http://localhost:N/…` (127.0.0.1, 0.0.0.0, [::1], [::]) → this
/// computer's forwarded port for N; other URLs unchanged.
pub fn rewrite_local_url(url: &str, ports: &PortMap) -> String {
    let lower = url.to_ascii_lowercase();
    let (scheme, default) = if lower.starts_with("http://") {
        (7, 80)
    } else if lower.starts_with("https://") {
        (8, 443)
    } else {
        return url.to_string();
    };
    let Some(host) = ["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]"].iter().find(|h| lower[scheme..].starts_with(*h)) else {
        return url.to_string();
    };
    let after = &url[scheme + host.len()..];
    let (port, explicit, tail) = match after.strip_prefix(':') {
        Some(p) => {
            let digits = p.bytes().take_while(u8::is_ascii_digit).count();
            let Ok(port) = p[..digits].parse::<u16>() else { return url.to_string() };
            (port, true, &p[digits..])
        }
        None => (default, false, after),
    };
    // `localhost.evil.com`, `localhost@x`: not this box's localhost.
    if !(tail.is_empty() || tail.starts_with(['/', '?', '#'])) {
        return url.to_string();
    }
    let s = &url[..scheme];
    match ports.get(&port) {
        Some(local) => format!("{s}localhost:{local}{tail}"),
        None if explicit => format!("{s}localhost:{port}{tail}"),
        None => format!("{s}localhost{tail}"),
    }
}

fn hook(var: &str) -> Option<String> {
    std::env::var(var).ok().filter(|v| !v.trim().is_empty())
}

async fn launch_open(url: &str) -> Result<(), String> {
    let mut cmd = match hook("PT_LINK_OPEN_CMD") {
        Some(h) => {
            let mut c = Command::new("/bin/sh");
            c.arg("-c").arg(format!("{h} \"$@\"")).arg("sh").arg(url);
            c
        }
        None if cfg!(target_os = "macos") => {
            let mut c = Command::new("open");
            c.arg(url);
            c
        }
        None => {
            let mut c = Command::new("xdg-open");
            c.arg(url);
            c
        }
    };
    let st = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().await.map_err(|e| format!("open: {e}"))?;
    if st.success() {
        Ok(())
    } else {
        Err(format!("open: exited {}", exit_code(&st)))
    }
}

/// The clipboard tool here: the hook, pbcopy/pbpaste, else wl-clipboard or xclip.
fn clipboard_cmd(copy: bool) -> Command {
    if let Some(h) = hook("PT_LINK_CLIPBOARD_CMD") {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(format!("{h} \"$@\"")).arg("sh").arg(if copy { "copy" } else { "paste" });
        return c;
    }
    let (prog, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
        (if copy { "pbcopy" } else { "pbpaste" }, &[])
    } else if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        (if copy { "wl-copy" } else { "wl-paste" }, if copy { &[] } else { &["--no-newline"] })
    } else {
        ("xclip", if copy { &["-selection", "clipboard"] } else { &["-selection", "clipboard", "-o"] })
    };
    let mut c = Command::new(prog);
    c.args(args);
    c
}

async fn clipboard_copy(text: &str) -> Result<(), String> {
    let mut child = clipboard_cmd(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("clipboard: {e}"))?;
    let mut stdin = child.stdin.take().expect("piped");
    stdin.write_all(text.as_bytes()).await.map_err(|e| format!("clipboard: {e}"))?;
    drop(stdin);
    let st = child.wait().await.map_err(|e| format!("clipboard: {e}"))?;
    if st.success() {
        Ok(())
    } else {
        Err(format!("clipboard: exited {}", exit_code(&st)))
    }
}

async fn clipboard_paste() -> Result<String, String> {
    let out = clipboard_cmd(false).stdin(Stdio::null()).output().await.map_err(|e| format!("clipboard: {e}"))?;
    if !out.status.success() {
        return Err(format!("clipboard: exited {}", exit_code(&out.status)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// A macOS notification (osascript, detached; the text passed as argv
/// items, never interpolated into the script).
pub fn notify(title: &str, body: &str) {
    notify_open(title, body, None)
}

/// [`notify`]; with `url`, clicking it opens the URL where that can be done:
/// `terminal-notifier` when it is installed (an osascript notification
/// cannot carry a click action). The hook gets the URL as a third argument.
pub fn notify_open(title: &str, body: &str, url: Option<&str>) {
    let tn = if cfg!(target_os = "macos") { super::holder::which("terminal-notifier") } else { None };
    let mut cmd = if let Some(h) = hook("PT_LINK_NOTIFY_CMD") {
        let mut c = std::process::Command::new("/bin/sh");
        c.arg("-c").arg(format!("{h} \"$@\"")).arg("sh").arg(title).arg(body);
        if let Some(u) = url {
            c.arg(u);
        }
        c
    } else if let Some(tn) = tn {
        let mut c = std::process::Command::new(tn);
        c.args(["-title", title, "-message", body, "-group", "ptxp-link"]);
        if let Some(u) = url {
            c.args(["-open", u]);
        }
        c
    } else if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("osascript");
        c.args(["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "--"]);
        c.arg(title).arg(body);
        c
    } else {
        let mut c = std::process::Command::new("notify-send");
        c.arg("--").arg(title).arg(body);
        c
    };
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Ok(mut child) = cmd.spawn() {
        // Reaped off-thread: a notification never blocks a bind or an answer.
        std::thread::spawn(move || child.wait());
    }
}
