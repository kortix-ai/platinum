//! `xclip`, `wl-paste` and `wl-copy` on a box, answered from the user's
//! computer's clipboard over the link (box setup writes the three scripts
//! as `exec ptxp local xclip "$@"` …). Coding agents on Linux read a pasted
//! image this way; Claude Code runs exactly
//!   xclip -selection clipboard -t TARGETS -o | grep -E "image/(png|…)"
//!   xclip -selection clipboard -t image/png -o > <file>
//! and `wl-paste -l` / `wl-paste --type image/png` when xclip fails.
//! Images come back as PNG; text only when the user allowed paste.
use super::protocol::Op;
use base64::Engine as _;
use serde_json::{json, Value};

/// What a shim prints and how it exits.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Out {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub code: i32,
}

impl Out {
    fn ok(stdout: Vec<u8>) -> Out {
        Out { stdout, ..Out::default() }
    }
    fn fail(stderr: impl Into<String>) -> Out {
        Out { stderr: stderr.into(), code: 1, ..Out::default() }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Xclip {
    pub out: bool,
    pub target: Option<String>,
    pub selection: String,
    pub files: Vec<String>,
    pub rmlastnl: bool,
    pub version: bool,
    pub help: bool,
}

/// xclip's options: one dash, any unambiguous prefix (`-sel c`, `-o`, `-t`).
pub fn parse_xclip(args: &[String]) -> Result<Xclip, String> {
    let mut x = Xclip { selection: "clipboard".into(), ..Xclip::default() };
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let Some(name) = a.strip_prefix('-').map(|n| n.trim_start_matches('-')).filter(|n| !n.is_empty()) else {
            x.files.push(a.clone());
            continue;
        };
        let is = |full: &str, min: usize| name.len() >= min && full.starts_with(name);
        let mut value = || it.next().cloned().ok_or_else(|| format!("xclip: option -{name} needs a value"));
        if is("out", 1) {
            x.out = true;
        } else if is("in", 1) {
            x.out = false;
        } else if is("target", 1) {
            x.target = Some(value()?);
        } else if is("selection", 2) || name == "s" {
            let v = value()?;
            x.selection = match v.chars().next() {
                Some('p') => "primary",
                Some('s') => "secondary",
                Some('c') => "clipboard",
                _ => return Err(format!("xclip: unknown selection {v}")),
            }
            .into();
        } else if is("display", 1) || is("loops", 1) {
            value()?;
        } else if is("rmlastnl", 1) {
            x.rmlastnl = true;
        } else if is("version", 1) {
            x.version = true;
        } else if is("help", 1) {
            x.help = true;
        } else if is("silent", 3) || is("quiet", 1) || is("verbose", 1) || is("noutf8", 1) || is("filter", 1) || is("sensitive", 3) {
        } else {
            return Err(format!("xclip: unknown option -{name}"));
        }
    }
    Ok(x)
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct WlPaste {
    pub list: bool,
    pub kind: Option<String>,
    pub no_newline: bool,
    pub watch: bool,
    pub help: bool,
    pub version: bool,
}

pub fn parse_wl_paste(args: &[String]) -> Result<WlPaste, String> {
    let mut w = WlPaste::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let (flag, inline) = match a.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (a.as_str(), None),
        };
        match flag {
            "-l" | "--list-types" => w.list = true,
            "-n" | "--no-newline" => w.no_newline = true,
            "-p" | "--primary" => {}
            "-w" | "--watch" => w.watch = true,
            "-h" | "--help" => w.help = true,
            "-v" | "--version" => w.version = true,
            "-t" | "--type" => w.kind = Some(match inline {
                Some(v) => v,
                None => it.next().cloned().ok_or("wl-paste: --type needs a value")?,
            }),
            "-s" | "--seat" => {
                if inline.is_none() {
                    it.next();
                }
            }
            _ => return Err(format!("wl-paste: unknown option {a}")),
        }
    }
    Ok(w)
}

/// A MIME type that names text (xclip's and wl-paste's text targets).
pub fn is_text(t: &str) -> bool {
    let t = t.to_ascii_lowercase();
    t.starts_with("text/") || matches!(t.as_str(), "utf8_string" | "string" | "text" | "compound_text")
}

async fn targets() -> Vec<String> {
    match super::local::call(Op::ClipboardRead, json!({ "target": "TARGETS" })).await {
        Ok(v) => v.get("targets").and_then(Value::as_array).map(|a| a.iter().filter_map(|t| t.as_str().map(String::from)).collect()).unwrap_or_default(),
        // A computer whose ptxp predates images: text only, if it lets a box paste.
        Err(_) => Vec::new(),
    }
}

async fn image() -> Result<Vec<u8>, String> {
    let v = super::local::call(Op::ClipboardRead, json!({ "target": "image/png" })).await.map_err(|e| e.to_string())?;
    base64::engine::general_purpose::STANDARD.decode(v.get("b64").and_then(Value::as_str).unwrap_or("")).map_err(|_| "the image did not decode".into())
}

async fn text() -> Result<String, String> {
    super::local::paste().await.map_err(|e| e.to_string())
}

async fn copy_in(files: &[String]) -> Out {
    let mut buf = Vec::new();
    if files.is_empty() {
        use std::io::Read;
        if let Err(e) = std::io::stdin().read_to_end(&mut buf) {
            return Out::fail(format!("{e}\n"));
        }
    } else {
        for f in files {
            match std::fs::read(f) {
                Ok(b) => buf.extend_from_slice(&b),
                Err(e) => return Out::fail(format!("{f}: {e}\n")),
            }
        }
    }
    match super::local::copy(&String::from_utf8_lossy(&buf)).await {
        Ok(()) => Out::default(),
        Err(e) => Out::fail(format!("{e}\n")),
    }
}

pub async fn xclip(args: &[String]) -> Out {
    let x = match parse_xclip(args) {
        Ok(x) => x,
        Err(e) => return Out::fail(format!("{e}\n")),
    };
    if x.help || x.version {
        return Out::ok(b"xclip (ptxp): the clipboard of the computer this box is linked to\n".to_vec());
    }
    if !x.out {
        if x.target.as_deref().is_some_and(|t| !is_text(t)) {
            return Out::fail("xclip: only text goes to your computer's clipboard from a box\n");
        }
        return copy_in(&x.files).await;
    }
    match x.target.as_deref() {
        Some("TARGETS") => {
            let mut s = String::from("TARGETS\n");
            for t in targets().await {
                s.push_str(&t);
                s.push('\n');
            }
            Out::ok(s.into_bytes())
        }
        Some(t) if t.eq_ignore_ascii_case("image/png") => match image().await {
            Ok(b) => Out::ok(b),
            Err(_) => Out::fail("Error: target image/png not available\n"),
        },
        Some(t) if !is_text(t) => Out::fail(format!("Error: target {t} not available\n")),
        _ => match text().await {
            Ok(mut s) => {
                if x.rmlastnl && s.ends_with('\n') {
                    s.pop();
                }
                Out::ok(s.into_bytes())
            }
            Err(e) => Out::fail(format!("Error: target STRING not available ({e})\n")),
        },
    }
}

pub async fn wl_paste(args: &[String]) -> Out {
    let w = match parse_wl_paste(args) {
        Ok(w) => w,
        Err(e) => return Out::fail(format!("{e}\n")),
    };
    if w.help || w.version {
        return Out::ok(b"wl-paste (ptxp): the clipboard of the computer this box is linked to\n".to_vec());
    }
    if w.watch {
        return Out::fail("wl-paste: --watch is not supported on a box\n");
    }
    if w.list {
        let t = targets().await;
        if t.is_empty() {
            return Out::fail("Nothing is copied\n");
        }
        return Out::ok(t.iter().map(|x| format!("{x}\n")).collect::<String>().into_bytes());
    }
    match w.kind.as_deref() {
        Some(t) if t.to_ascii_lowercase().starts_with("image/") => {
            if !t.eq_ignore_ascii_case("image/png") && !t.eq_ignore_ascii_case("image") {
                return Out::fail("No suitable type of content copied\n");
            }
            match image().await {
                Ok(b) => Out::ok(b),
                Err(_) => Out::fail("No suitable type of content copied\n"),
            }
        }
        Some(t) if !is_text(t) => Out::fail("No suitable type of content copied\n"),
        _ => match text().await {
            Ok(mut s) => {
                if !w.no_newline && !s.ends_with('\n') {
                    s.push('\n');
                }
                Out::ok(s.into_bytes())
            }
            Err(e) => Out::fail(format!("Nothing is copied ({e})\n")),
        },
    }
}

/// `wl-copy [text…]`: text to the computer's clipboard (stdin when no words).
pub async fn wl_copy(args: &[String]) -> Out {
    let mut words = Vec::new();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "-t" | "--type" | "-s" | "--seat" => {
                it.next();
            }
            "-c" | "--clear" => return Out::default(),
            "-o" | "--paste-once" | "-f" | "--foreground" | "-n" | "--trim-newline" | "-p" | "--primary" | "-r" | "--regular" => {}
            "-h" | "--help" | "-v" | "--version" => return Out::ok(b"wl-copy (ptxp): text to the computer this box is linked to\n".to_vec()),
            s if s.starts_with("--type=") || s.starts_with("--seat=") => {}
            s => words.push(s.to_string()),
        }
    }
    if words.is_empty() {
        return copy_in(&[]).await;
    }
    match super::local::copy(&words.join(" ")).await {
        Ok(()) => Out::default(),
        Err(e) => Out::fail(format!("{e}\n")),
    }
}

/// `notify-send [options] SUMMARY [BODY]` (libnotify's): a notification on
/// the computer this box is linked to, so a tool or agent that announces a
/// finished job reaches the user. Options are accepted and ignored.
pub fn parse_notify_send(args: &[String]) -> Result<(String, String), Out> {
    const VALUED: &[&str] = &["-u", "--urgency", "-t", "--expire-time", "-a", "--app-name", "-i", "--icon", "-c", "--category", "-h", "--hint", "-r", "--replace-id", "-A", "--action"];
    let mut words = Vec::new();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "-?" | "--help" | "-v" | "--version" => return Err(Out::ok(b"notify-send (ptxp): a notification on the computer this box is linked to\n".to_vec())),
            s if VALUED.contains(&s) => {
                it.next();
            }
            "--" => words.extend(it.by_ref().cloned()),
            s if s.starts_with('-') && s.len() > 1 => {}
            s => words.push(s.to_string()),
        }
    }
    let mut w = words.into_iter();
    match w.next() {
        Some(summary) => Ok((summary, w.collect::<Vec<_>>().join(" "))),
        None => Err(Out::fail("notify-send: no summary\n")),
    }
}

pub async fn notify_send(args: &[String]) -> Out {
    let (summary, body) = match parse_notify_send(args) {
        Ok(x) => x,
        Err(o) => return o,
    };
    let (title, msg) = if body.is_empty() { (None, summary) } else { (Some(summary), body) };
    match super::local::notify(&msg, title.as_deref()).await {
        Ok(()) => Out::default(),
        Err(e) => Out::fail(format!("{e}\n")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notify_send_takes_the_summary_and_body_and_skips_options() {
        let a = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_notify_send(&a(&["-u", "critical", "-t", "5000", "Build done", "all green"])).unwrap(), ("Build done".into(), "all green".into()));
        assert_eq!(parse_notify_send(&a(&["--app-name=claude", "-e", "Done"])).unwrap(), ("Done".into(), String::new()));
        assert_eq!(parse_notify_send(&a(&["--", "-x", "y"])).unwrap(), ("-x".into(), "y".into()));
        assert_eq!(parse_notify_send(&a(&["-i", "dialog-information"])).unwrap_err().code, 1);
        assert_eq!(parse_notify_send(&a(&["--help"])).unwrap_err().code, 0);
    }

    fn v(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn claude_codes_xclip_commands_parse() {
        let t = parse_xclip(&v("-selection clipboard -t TARGETS -o")).unwrap();
        assert_eq!((t.out, t.target.as_deref(), t.selection.as_str()), (true, Some("TARGETS"), "clipboard"));
        let i = parse_xclip(&v("-selection clipboard -t image/png -o")).unwrap();
        assert_eq!((i.out, i.target.as_deref()), (true, Some("image/png")));
        let txt = parse_xclip(&v("-selection clipboard -t text/plain -o")).unwrap();
        assert!(txt.out && is_text(txt.target.as_deref().unwrap()));
    }

    #[test]
    fn xclip_abbreviations_and_copy_mode() {
        let a = parse_xclip(&v("-sel c -out")).unwrap();
        assert!(a.out && a.selection == "clipboard" && a.target.is_none());
        let b = parse_xclip(&v("-se p -o -rmlastnl")).unwrap();
        assert!(b.out && b.selection == "primary" && b.rmlastnl);
        let c = parse_xclip(&v("-selection clipboard")).unwrap();
        assert!(!c.out, "copy is the default");
        let d = parse_xclip(&v("-i -selection clipboard notes.txt -silent -d :0 -l 1")).unwrap();
        assert!(!d.out && d.files == vec!["notes.txt"]);
        assert!(parse_xclip(&v("-t")).is_err());
        assert!(parse_xclip(&v("-bogus")).is_err());
        assert!(parse_xclip(&v("-sel x")).is_err());
    }

    #[test]
    fn wl_paste_forms() {
        assert!(parse_wl_paste(&v("-l")).unwrap().list);
        assert_eq!(parse_wl_paste(&v("--type image/png")).unwrap().kind.as_deref(), Some("image/png"));
        assert_eq!(parse_wl_paste(&v("--type=image/png -n")).unwrap(), WlPaste { kind: Some("image/png".into()), no_newline: true, ..WlPaste::default() });
        assert_eq!(parse_wl_paste(&v("-t text/plain --seat seat0")).unwrap().kind.as_deref(), Some("text/plain"));
        assert!(parse_wl_paste(&v("-w")).unwrap().watch);
        assert!(parse_wl_paste(&v("--bogus")).is_err());
        assert!(parse_wl_paste(&v("-t")).is_err());
    }

    #[test]
    fn text_targets() {
        for t in ["text/plain", "TEXT", "UTF8_STRING", "STRING", "text/plain;charset=utf-8"] {
            assert!(is_text(t), "{t}");
        }
        for t in ["image/png", "TARGETS", "image/bmp"] {
            assert!(!is_text(t), "{t}");
        }
    }
}
