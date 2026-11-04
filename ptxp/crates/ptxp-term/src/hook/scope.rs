//! Where the shell hook fires: the folders a new window opens on your
//! computer on Platinum from. Everywhere else a new shell stays local, with
//! no output and no process started.
//!
//! The source of truth is `[hook] paths` in `~/.config/platinum/ptxp.toml`,
//! as the user gave them (`~` kept). The hook itself never parses TOML: each
//! change also writes `hook-paths` next to it, one compiled entry per line,
//! that the block in the rc file reads with a `while read` loop (no fork):
//!
//! ```text
//! p /Users/me/work/app        # a folder: it and everything under it
//! g /Users/me/code/*          # a glob: what it matches, and everything under that
//! ```
//!
//! Matching (the same here and in the shell):
//! - an entry without `*`, `?` or `[` is a folder: it matches that folder and
//!   every folder under it, nothing else (`~/work/app` is not `~/work/apple`);
//! - an entry with one is a glob in shell `[[ == ]]` syntax: `*` is any run
//!   of characters, `/` included, `?` one character, `[abc]`/`[a-z]`/`[!a]` a
//!   set; whatever it matches, and everything under that, matches;
//! - `~` and `~/` are the home, a relative path is from where the command
//!   runs, trailing slashes and `.`/`..` are dropped;
//! - a folder reached through a symlink matches both ways: the entry is
//!   compiled with its real path too, and zsh also tries the window's real
//!   folder (`${PWD:A}`);
//! - case-sensitive, like the shell.
//!
//! No `[hook]` table is "never configured" (an install from before scoping,
//! which [`super::migrate_at`] turns into a scoped one); an empty `paths`
//! is configured and fires nowhere: nothing is global by default.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

/// The compiled file the block reads, in the config dir.
pub const FILE: &str = "hook-paths";

/// `[hook] paths` of ptxp.toml.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scope {
    /// A `[hook]` table exists (an empty one too).
    pub configured: bool,
    pub paths: Vec<String>,
}

pub fn is_glob(s: &str) -> bool {
    s.contains(['*', '?', '['])
}

/// `input` as stored: absolute, `~/…` under the home, no trailing slash, no
/// `.`/`..` (lexically; a glob keeps its pattern). Why not, otherwise.
pub fn normalize(input: &str, home: &Path, cwd: &Path) -> Result<String, String> {
    let s = input.trim();
    if s.is_empty() {
        return Err("an empty path".into());
    }
    if s.contains(['\n', '\r', '\0']) {
        return Err("a path on one line".into());
    }
    let abs = if s == "~" {
        home.to_path_buf()
    } else if let Some(r) = s.strip_prefix("~/") {
        home.join(r)
    } else if s.starts_with('~') {
        return Err(format!("{s}: only ~ (your home) is expanded, not ~user"));
    } else if s.starts_with('/') {
        PathBuf::from(s)
    } else {
        cwd.join(s)
    };
    let clean = lexical(&abs);
    Ok(tilde(&clean, home))
}

/// `.` and `..` resolved without touching the disk; no trailing slash.
fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::from("/");
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(n) => out.push(n),
            _ => {}
        }
    }
    out
}

/// `/Users/me/x` → `~/x`; the home itself → `~`.
pub fn tilde(p: &Path, home: &Path) -> String {
    if home != Path::new("/") {
        if p == home {
            return "~".into();
        }
        if let Ok(r) = p.strip_prefix(home) {
            return format!("~/{}", r.display());
        }
    }
    p.display().to_string()
}

/// A stored entry as an absolute path (`~` expanded).
pub fn expand(stored: &str, home: &Path) -> String {
    let h = home.to_string_lossy();
    let h = h.trim_end_matches('/');
    if stored == "~" {
        if h.is_empty() { "/".into() } else { h.to_string() }
    } else if let Some(r) = stored.strip_prefix("~/") {
        format!("{h}/{r}")
    } else {
        stored.to_string()
    }
}

/// The real path of `abs`'s literal head (all of it for a folder; the
/// folders before the first glob character for a glob), with the rest
/// kept; None when it is the same or does not exist.
fn real_form(abs: &str) -> Option<String> {
    let cut = abs.find(['*', '?', '[']).map(|i| abs[..i].rfind('/').unwrap_or(0)).unwrap_or(abs.len());
    let (head, rest) = abs.split_at(cut);
    let head = if head.is_empty() { "/" } else { head };
    let real = fs::canonicalize(head).ok()?;
    let real = real.to_string_lossy();
    let out = if real == "/" && rest.starts_with('/') { rest.to_string() } else { format!("{real}{rest}") };
    (out != abs).then_some(out)
}

/// The `hook-paths` text for `paths`: a header, then `p <abs>` / `g <abs>`
/// per entry, and the same again under its real path when that differs.
pub fn compile(paths: &[String], home: &Path) -> String {
    let mut out = String::from("# Written by ptxp from [hook] paths in ptxp.toml: change it with ptxp hook add|rm.\n");
    let mut seen = std::collections::BTreeSet::new();
    for p in paths {
        let abs = expand(p, home);
        let kind = if is_glob(&abs) { 'g' } else { 'p' };
        for form in std::iter::once(abs.clone()).chain(real_form(&abs)) {
            if seen.insert((kind, form.clone())) {
                out.push_str(&format!("{kind} {form}\n"));
            }
        }
    }
    out
}

/// `[hook]` of ptxp.toml text (a file that does not parse: not configured).
pub fn parse(text: &str) -> Scope {
    let Ok(t) = text.parse::<toml::Table>() else { return Scope::default() };
    let Some(h) = t.get("hook").and_then(|h| h.as_table()) else { return Scope::default() };
    let paths = h.get("paths").and_then(|p| p.as_array()).map(|a| a.iter().filter_map(|v| v.as_str()).filter(|s| !s.trim().is_empty()).map(String::from).collect()).unwrap_or_default();
    Scope { configured: true, paths }
}

pub fn read_at(toml_path: &Path) -> Scope {
    fs::read_to_string(toml_path).map(|t| parse(&t)).unwrap_or_default()
}

/// `[hook] paths = …` in ptxp.toml (the rest kept; a file that does not
/// parse is never overwritten), then `hook-paths` rewritten from it.
pub fn write_at(toml_path: &Path, compiled: &Path, home: &Path, paths: &[String]) -> io::Result<()> {
    let text = match fs::read_to_string(toml_path) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e),
    };
    let mut t: toml::Table = text.parse().map_err(|e: toml::de::Error| io::Error::other(format!("{} does not parse ({}): fix it first", toml_path.display(), e.message())))?;
    let h = t.entry("hook").or_insert_with(|| toml::Value::Table(Default::default()));
    let h = h.as_table_mut().ok_or_else(|| io::Error::other(format!("[hook] in {} is not a table", toml_path.display())))?;
    h.insert("paths".into(), toml::Value::Array(paths.iter().map(|p| toml::Value::String(p.clone())).collect()));
    let body = toml::to_string(&t).map_err(io::Error::other)?;
    if let Some(d) = toml_path.parent() {
        fs::create_dir_all(d)?;
    }
    ptxp_api::config::write_atomic(toml_path, body.as_bytes(), 0o644)?;
    sync_at(toml_path, compiled, home)
}

/// `hook-paths` brought to what ptxp.toml says (a hand edit of ptxp.toml
/// takes effect at the next ptxp command). No paths: no file.
pub fn sync_at(toml_path: &Path, compiled: &Path, home: &Path) -> io::Result<()> {
    let s = read_at(toml_path);
    if s.paths.is_empty() {
        return match fs::remove_file(compiled) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
    }
    let want = compile(&s.paths, home);
    if fs::read_to_string(compiled).ok().as_deref() == Some(want.as_str()) {
        return Ok(());
    }
    if let Some(d) = compiled.parent() {
        fs::create_dir_all(d)?;
    }
    ptxp_api::config::write_atomic(compiled, want.as_bytes(), 0o644)
}

/// What [`add_at`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Added {
    New(String),
    Already(String),
}

/// Add `input` (normalized); an entry already there is kept once.
pub fn add_at(toml_path: &Path, compiled: &Path, home: &Path, cwd: &Path, input: &str) -> Result<Added, String> {
    let n = normalize(input, home, cwd)?;
    let mut s = read_at(toml_path);
    if s.paths.contains(&n) {
        // Configured, so the compiled file is current too.
        write_at(toml_path, compiled, home, &s.paths).map_err(|e| e.to_string())?;
        return Ok(Added::Already(n));
    }
    s.paths.push(n.clone());
    write_at(toml_path, compiled, home, &s.paths).map_err(|e| e.to_string())?;
    Ok(Added::New(n))
}

/// Remove `input`: the entry it normalizes to, or exactly as listed.
/// The entry removed, or None when there was none.
pub fn rm_at(toml_path: &Path, compiled: &Path, home: &Path, cwd: &Path, input: &str) -> Result<Option<String>, String> {
    let mut s = read_at(toml_path);
    let n = normalize(input, home, cwd).ok();
    let Some(i) = s.paths.iter().position(|p| p == input.trim() || Some(p) == n.as_ref()) else { return Ok(None) };
    let gone = s.paths.remove(i);
    write_at(toml_path, compiled, home, &s.paths).map_err(|e| e.to_string())?;
    Ok(Some(gone))
}

/// The entry `dir` falls under, as the hook decides it (`dir` and its real
/// path, against each entry and its real form).
pub fn matching(paths: &[String], home: &Path, dir: &Path) -> Option<String> {
    let mut dirs = vec![dir.to_string_lossy().into_owned()];
    if let Ok(r) = fs::canonicalize(dir) {
        dirs.push(r.to_string_lossy().into_owned());
    }
    paths
        .iter()
        .find(|p| {
            let abs = expand(p, home);
            let forms: Vec<String> = std::iter::once(abs.clone()).chain(real_form(&abs)).collect();
            forms.iter().any(|f| dirs.iter().any(|d| entry_matches(f, d)))
        })
        .cloned()
}

/// One compiled entry against one folder: the shell's
/// `[[ $d == "$v" || $d == "${v%/}"/* ]]` (folder) or
/// `[[ $d == $v || $d == $v/* ]]` (glob).
pub fn entry_matches(entry: &str, dir: &str) -> bool {
    if is_glob(entry) {
        glob(entry.as_bytes(), dir.as_bytes()) || {
            let mut p = entry.as_bytes().to_vec();
            p.extend_from_slice(b"/*");
            glob(&p, dir.as_bytes())
        }
    } else {
        dir == entry || dir.strip_prefix(entry.trim_end_matches('/')).is_some_and(|r| r.starts_with('/'))
    }
}

/// Shell pattern matching: `*` (any run, `/` too), `?`, `[…]` with `!`/`^`
/// and ranges; a `[` without its `]` is literal.
fn glob(p: &[u8], s: &[u8]) -> bool {
    let (mut pi, mut si) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while si < s.len() {
        if pi < p.len() {
            match p[pi] {
                b'*' => {
                    star = Some(pi);
                    mark = si;
                    pi += 1;
                    continue;
                }
                b'?' => {
                    pi += 1;
                    si += 1;
                    continue;
                }
                b'[' => {
                    if let Some((ok, len)) = class(&p[pi..], s[si]) {
                        if ok {
                            pi += len;
                            si += 1;
                            continue;
                        }
                    } else if s[si] == b'[' {
                        pi += 1;
                        si += 1;
                        continue;
                    }
                }
                c if c == s[si] => {
                    pi += 1;
                    si += 1;
                    continue;
                }
                _ => {}
            }
        }
        match star {
            Some(st) => {
                pi = st + 1;
                mark += 1;
                si = mark;
            }
            None => return false,
        }
    }
    p[pi..].iter().all(|&c| c == b'*')
}

/// `[…]` at the start of `p` against `c`: (matched, its length), or None
/// when it has no closing `]`.
fn class(p: &[u8], c: u8) -> Option<(bool, usize)> {
    let mut i = 1;
    let neg = matches!(p.get(i), Some(b'!' | b'^'));
    if neg {
        i += 1;
    }
    let start = i;
    let mut hit = false;
    while i < p.len() {
        if p[i] == b']' && i > start {
            return Some((hit != neg, i + 1));
        }
        if i + 2 < p.len() && p[i + 1] == b'-' && p[i + 2] != b']' {
            hit |= (p[i]..=p[i + 2]).contains(&c);
            i += 3;
        } else {
            hit |= p[i] == c;
            i += 1;
        }
    }
    None
}
