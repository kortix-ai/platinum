//! A coding agent's conversation, carried with the repository it is about
//! (`ptxp move --sessions`): the Claude Code and Codex session files of
//! that repo go to the home volume under the repo's path on the box, so
//! `claude --resume <id>` or `codex resume <id>` in `/work/…` picks the
//! conversation up where it was. Onboarding already carries every session
//! (the Claude and Codex kinds); this is the one conversation in progress,
//! for a repo moved later.
//!
//! What moves is small and named: per agent the session in progress (Claude
//! Code's `$CLAUDE_CODE_SESSION_ID` when ptxp runs inside it, else the
//! repo's most recently written session), never the agent's login or
//! settings. The path of the repo on this computer is rewritten to its box
//! path inside the files, so the resumed agent works in `/work/…`. A copy on
//! the home that is as long or longer (the conversation went on there) is
//! never replaced.

use crate::repos::claude_project_key;
use ptxp_api::volumes::{Uploader, Volume};
use ptxp_api::Bytes;
use std::path::{Path, PathBuf};

/// One session file to carry.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct SessionFile {
    #[serde(skip)]
    pub src: PathBuf,
    /// Its path on the home volume (`/.claude/projects/<key>/<id>.jsonl`).
    pub dst: String,
}

/// One conversation: an agent's session and its files.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Session {
    /// `claude` or `codex`.
    pub agent: &'static str,
    pub id: String,
    /// The directory it ran in on this computer, and on the box.
    #[serde(skip)]
    pub cwd: String,
    pub box_cwd: String,
    /// The command that resumes it on the box.
    pub resume: String,
    #[serde(skip)]
    pub files: Vec<SessionFile>,
}

/// One repository moved: every local spelling of its path (as given and
/// resolved: Claude keys `/tmp` as `/private/tmp`), and its box path.
#[derive(Clone, Debug)]
pub struct Moved {
    pub local: Vec<String>,
    pub dest: String,
}

impl Moved {
    pub fn new(from: &Path, dest: &str) -> Moved {
        let given = from.to_string_lossy().trim_end_matches('/').to_string();
        let mut local = vec![given.clone()];
        if let Ok(real) = std::fs::canonicalize(from) {
            let real = real.to_string_lossy().into_owned();
            if real != given {
                local.push(real);
            }
        }
        Moved { local, dest: dest.trim_end_matches('/').to_string() }
    }

    /// `cwd`'s box path when it is this repo or inside it.
    pub fn map(&self, cwd: &str) -> Option<String> {
        let cwd = cwd.trim_end_matches('/');
        self.local.iter().find_map(|l| {
            let rest = cwd.strip_prefix(l.as_str())?;
            (rest.is_empty() || rest.starts_with('/')).then(|| format!("{}{rest}", self.dest))
        })
    }
}

/// Largest session file carried (a long conversation is tens of MB).
const MAX_FILE: u64 = 256 << 20;
/// Codex session files older than this are not searched.
const CODEX_DAYS: u64 = 14;

/// A Claude Code session id or a Codex rollout id: a UUID-like word.
/// A path for a command shown to the user: quoted only when it must be.
fn q(p: &str) -> String {
    if !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./=:,@%+".contains(&b)) {
        p.to_string()
    } else {
        ptxp_api::exec::sh_quote(p)
    }
}

fn id_ok(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn mtime_ms(p: &Path) -> u64 {
    p.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The `"cwd"` a session file records (Claude: any line's; Codex: the
/// first line's `payload.cwd`), read from at most its first 256 KiB.
fn recorded_cwd(path: &Path) -> Option<String> {
    use std::io::Read;
    let mut buf = Vec::new();
    std::fs::File::open(path).ok()?.take(256 << 10).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        if let Some(c) = v.get("cwd").and_then(|c| c.as_str()).or_else(|| v.pointer("/payload/cwd").and_then(|c| c.as_str())) {
            return Some(c.to_string());
        }
    }
    None
}

/// Every file of a Claude session: `<id>.jsonl` and its `<id>/` folder
/// (subagents, tool results).
fn claude_files(dir: &Path, id: &str, dst_dir: &str) -> Vec<SessionFile> {
    let mut out = vec![SessionFile { src: dir.join(format!("{id}.jsonl")), dst: format!("{dst_dir}/{id}.jsonl") }];
    let sub = dir.join(id);
    let mut stack = vec![sub.clone()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(p);
            } else if ft.is_file() {
                if let Ok(rel) = p.strip_prefix(&sub) {
                    out.push(SessionFile { dst: format!("{dst_dir}/{id}/{}", rel.to_string_lossy()), src: p });
                }
            }
        }
    }
    out.sort_by(|a, b| a.dst.cmp(&b.dst));
    out
}

/// The Claude Code session to carry for `moves`: `want` (an id, from
/// `$CLAUDE_CODE_SESSION_ID`) when it ran in one of the repos, else the
/// newest session in a repo's own project folder.
pub fn claude(home: &Path, moves: &[Moved], want: Option<&str>) -> Option<Session> {
    let projects = home.join(".claude/projects");
    let make = |dir: &Path, id: &str| -> Option<Session> {
        let jsonl = dir.join(format!("{id}.jsonl"));
        let cwd = recorded_cwd(&jsonl)?;
        let box_cwd = moves.iter().find_map(|m| m.map(&cwd))?;
        let dst_dir = format!("/.claude/projects/{}", claude_project_key(&box_cwd));
        Some(Session { agent: "claude", id: id.to_string(), resume: format!("cd {} && claude --resume {id}", q(&box_cwd)), files: claude_files(dir, id, &dst_dir), cwd, box_cwd })
    };
    if let Some(id) = want.filter(|i| id_ok(i)) {
        // Wherever it ran (the repo or a folder inside it): its own project folder.
        let rd = std::fs::read_dir(&projects).ok()?;
        for e in rd.flatten() {
            if e.path().join(format!("{id}.jsonl")).is_file() {
                if let Some(s) = make(&e.path(), id) {
                    return Some(s);
                }
            }
        }
    }
    let mut newest: Option<(u64, PathBuf, String)> = None;
    for m in moves {
        for l in &m.local {
            let dir = projects.join(claude_project_key(l));
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let p = e.path();
                let Some(id) = p.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".jsonl")).filter(|i| id_ok(i)) else { continue };
                let t = mtime_ms(&p);
                if newest.as_ref().is_none_or(|(n, _, _)| t > *n) {
                    newest = Some((t, dir.clone(), id.to_string()));
                }
            }
        }
    }
    let (_, dir, id) = newest?;
    make(&dir, &id)
}

/// The Codex session to carry: the newest rollout of the last
/// [`CODEX_DAYS`] whose recorded `cwd` is one of the repos (or inside one).
pub fn codex(home: &Path, moves: &[Moved], now_ms: u64) -> Option<Session> {
    let root = home.join(".codex/sessions");
    let since = now_ms.saturating_sub(CODEX_DAYS * 86_400_000);
    let mut found: Vec<(u64, PathBuf)> = Vec::new();
    let mut stack = vec![(root.clone(), 0u8)];
    while let Some((d, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() && depth < 3 {
                stack.push((p, depth + 1));
            } else if ft.is_file() && p.extension().is_some_and(|x| x == "jsonl") {
                let t = mtime_ms(&p);
                if t >= since {
                    found.push((t, p));
                }
            }
        }
    }
    found.sort_by_key(|f| std::cmp::Reverse(f.0));
    for (_, p) in found {
        let Some(cwd) = recorded_cwd(&p) else { continue };
        let Some(box_cwd) = moves.iter().find_map(|m| m.map(&cwd)) else { continue };
        let name = p.file_name()?.to_string_lossy().into_owned();
        // rollout-<date>T<time>-<uuid>.jsonl: the id is the last 36 characters.
        let stem = name.strip_suffix(".jsonl")?;
        let id = stem.get(stem.len().saturating_sub(36)..).filter(|i| id_ok(i))?.to_string();
        let rel = p.strip_prefix(home).ok()?.to_string_lossy().into_owned();
        return Some(Session {
            agent: "codex",
            resume: format!("cd {} && codex resume {id}", q(&box_cwd)),
            files: vec![SessionFile { src: p.clone(), dst: format!("/{rel}") }],
            id,
            cwd,
            box_cwd,
        });
    }
    None
}

/// `text` with each repo's local path made its box path, wherever it is a
/// whole path: not inside a longer name (`/x/app2`, `/y/x/app`), so
/// followed by `/`, a quote, a space, the end, or anything a file name
/// does not continue with.
pub fn rewrite(text: &str, moves: &[Moved]) -> String {
    let name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '~' | '+' | '@');
    let mut out = text.to_string();
    for m in moves {
        // Longest first: `/private/tmp/x` before `/tmp/x`.
        let mut locals = m.local.clone();
        locals.sort_by_key(|l| std::cmp::Reverse(l.len()));
        for l in locals.iter().filter(|l| l.len() >= 2) {
            let mut s = String::with_capacity(out.len());
            let mut rest = out.as_str();
            while let Some(i) = rest.find(l.as_str()) {
                let before = if i > 0 { rest[..i].chars().last() } else { s.chars().last() };
                let after = rest[i + l.len()..].chars().next();
                s.push_str(&rest[..i]);
                if before.is_some_and(|c| name(c) || c == '/') || after.is_some_and(name) {
                    s.push_str(l);
                } else {
                    s.push_str(&m.dest);
                }
                rest = &rest[i + l.len()..];
            }
            s.push_str(rest);
            out = s;
        }
    }
    out
}

/// A file as it goes up: the repo paths rewritten in text, and a session
/// being written right now cut at its last complete line.
pub fn prepare(src: &Path, moves: &[Moved]) -> std::io::Result<Vec<u8>> {
    let mut data = std::fs::read(src)?;
    if src.extension().is_some_and(|x| x == "jsonl") {
        if let Some(i) = data.iter().rposition(|&b| b == b'\n') {
            data.truncate(i + 1);
        }
    }
    Ok(match String::from_utf8(data) {
        Ok(t) => rewrite(&t, moves).into_bytes(),
        Err(e) => e.into_bytes(),
    })
}

/// What [`send`] did with each file.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Sent {
    pub uploaded: Vec<String>,
    /// Already on the home as long or longer: the conversation went on there.
    pub kept: Vec<String>,
    pub bytes: u64,
}

/// Uploads the sessions' files to the home volume (0600), leaving any copy
/// there that is as long or longer.
pub async fn send(vol: &Volume, sessions: &[Session], moves: &[Moved]) -> anyhow::Result<Sent> {
    let mut sent = Sent::default();
    let mut up = Uploader::new();
    let mut listed: std::collections::HashMap<String, std::collections::HashMap<String, u64>> = Default::default();
    for s in sessions {
        for f in &s.files {
            let Ok(m) = f.src.metadata() else { continue };
            if !m.is_file() || m.len() > MAX_FILE {
                continue;
            }
            let src = f.src.clone();
            let mv = moves.to_vec();
            let data = tokio::task::spawn_blocking(move || prepare(&src, &mv)).await??;
            let (dir, _) = f.dst.rsplit_once('/').unwrap_or(("/", &f.dst));
            if !listed.contains_key(dir) {
                let have = vol.list(if dir.is_empty() { "/" } else { dir }, false).await.unwrap_or_default();
                // Entry paths are the whole path, with or without the leading `/`.
                listed.insert(dir.to_string(), have.into_iter().map(|e| (format!("/{}", e.path.trim_matches('/')), e.size)).collect());
            }
            let there = listed.get(dir).and_then(|h| h.get(&f.dst).copied());
            if there.is_some_and(|n| n >= data.len() as u64) {
                sent.kept.push(f.dst.clone());
                continue;
            }
            sent.bytes += data.len() as u64;
            up.bytes(Bytes::from(data), &f.dst, 0o600);
            sent.uploaded.push(f.dst.clone());
        }
    }
    if !sent.uploaded.is_empty() {
        vol.upload(up, Default::default(), &ptxp_ui::Quiet).await?;
    }
    Ok(sent)
}

/// Shell: every folder from `$f`'s up to the home that is root's becomes
/// dev's. The files API creates missing parents as root, and a CLI that
/// cannot write its own `~/.supabase` or `~/.codex/sessions/2026/10` fails
/// on the box (e2e 2026-10-30: `~/.supabase` root:root after move-file).
pub const CHOWN_UP: &str = r#"d=$(dirname "$f"); while [ "${d#/home/dev/}" != "$d" ]; do [ "$(stat -c %U "$d" 2>/dev/null)" = root ] && chown dev:dev "$d"; d=$(dirname "$d"); done"#;

/// The box script that gives the carried files, and the folders made for
/// them, to `dev` (the files API writes them as root).
pub fn chown_script(sessions: &[Session]) -> String {
    let mut dirs: Vec<String> = sessions.iter().flat_map(|s| s.files.iter()).filter_map(|f| f.dst.rsplit_once('/').map(|(d, _)| format!("/home/dev{d}"))).collect();
    dirs.sort();
    dirs.dedup();
    let list = dirs.iter().map(|d| ptxp_api::exec::sh_quote(d)).collect::<Vec<_>>().join(" ");
    format!("for d in {list}; do [ -d \"$d\" ] && chown -R dev:dev \"$d\"; f=\"$d/x\"; {CHOWN_UP}; done; true")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn put(p: &Path, body: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    }

    const A: &str = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
    const B: &str = "11111111-2222-3333-4444-555555555555";

    #[test]
    fn moved_maps_the_repo_and_folders_inside_it_only() {
        let m = Moved { local: vec!["/Users/u/code/app".into(), "/private/var/u/code/app".into()], dest: "/work/code/app".into() };
        assert_eq!(m.map("/Users/u/code/app").as_deref(), Some("/work/code/app"));
        assert_eq!(m.map("/Users/u/code/app/web/").as_deref(), Some("/work/code/app/web"));
        assert_eq!(m.map("/private/var/u/code/app/x").as_deref(), Some("/work/code/app/x"));
        assert_eq!(m.map("/Users/u/code/app2"), None);
        assert_eq!(m.map("/Users/u/code"), None);
    }

    #[test]
    fn rewrite_changes_whole_paths_only() {
        let m = [Moved { local: vec!["/tmp/x/app".into(), "/private/tmp/x/app".into()], dest: "/work/app".into() }];
        let t = r#"{"cwd":"/private/tmp/x/app","f":"/tmp/x/app/src/a.ts","o":"/tmp/x/app2/b","e":"C:\\no"}"#;
        assert_eq!(rewrite(t, &m), r#"{"cwd":"/work/app","f":"/work/app/src/a.ts","o":"/tmp/x/app2/b","e":"C:\\no"}"#);
        // A command line: the path ends at a space, a colon or a newline escape.
        assert_eq!(rewrite(r#"cd /tmp/x/app && ls /tmp/x/app:/tmp/x/app\n /y/tmp/x/app /tmp/x/app.bak"#, &m), r#"cd /work/app && ls /work/app:/work/app\n /y/tmp/x/app /tmp/x/app.bak"#);
    }

    #[test]
    fn claude_takes_the_named_session_else_the_newest_in_the_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let repo = home.join("code/app");
        fs::create_dir_all(&repo).unwrap();
        let r = repo.to_string_lossy().into_owned();
        let m = [Moved::new(&repo, "/work/code/app")];
        let dir = home.join(".claude/projects").join(claude_project_key(&r));
        put(&dir.join(format!("{A}.jsonl")), &format!("{{\"type\":\"user\",\"cwd\":\"{r}\"}}\n"));
        put(&dir.join(A).join("subagents/agent-1.jsonl"), "{}\n");
        // A newer one, started in a folder inside the repo (its own project folder).
        let sub = home.join(".claude/projects").join(claude_project_key(&format!("{r}/web")));
        put(&sub.join(format!("{B}.jsonl")), &format!("{{\"cwd\":\"{r}/web\"}}\n"));
        // Unrelated: another repo's session.
        put(&home.join(".claude/projects/-x/22222222-2222-3333-4444-555555555555.jsonl"), "{\"cwd\":\"/x\"}\n");

        let s = claude(home, &m, None).unwrap();
        assert_eq!((s.id.as_str(), s.box_cwd.as_str()), (A, "/work/code/app"));
        assert_eq!(s.resume, format!("cd /work/code/app && claude --resume {A}"));
        let dsts: Vec<&str> = s.files.iter().map(|f| f.dst.as_str()).collect();
        assert_eq!(dsts, [format!("/.claude/projects/-work-code-app/{A}.jsonl"), format!("/.claude/projects/-work-code-app/{A}/subagents/agent-1.jsonl")]);

        let s = claude(home, &m, Some(B)).unwrap();
        assert_eq!((s.id.as_str(), s.box_cwd.as_str()), (B, "/work/code/app/web"));
        assert_eq!(s.files[0].dst, format!("/.claude/projects/-work-code-app-web/{B}.jsonl"));
        // A named session from another repo is not this move's: the repo's newest instead.
        assert_eq!(claude(home, &m, Some("22222222-2222-3333-4444-555555555555")).unwrap().id, A);
        assert_eq!(claude(home, &m, Some("../../etc")).unwrap().id, A, "never a path");
        assert!(claude(home, &[Moved::new(&home.join("other"), "/work/other")], None).is_none());
    }

    #[test]
    fn codex_takes_the_newest_rollout_that_ran_in_the_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let repo = home.join("code/app");
        fs::create_dir_all(&repo).unwrap();
        let r = repo.to_string_lossy().into_owned();
        let day = home.join(".codex/sessions/2026/10/30");
        let mine = day.join(format!("rollout-2026-10-30T10-00-00-{A}.jsonl"));
        put(&mine, &format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{A}\",\"cwd\":\"{r}\"}}}}\n{{\"x\":1}}\n"));
        std::thread::sleep(std::time::Duration::from_millis(20));
        put(&day.join(format!("rollout-2026-10-30T11-00-00-{B}.jsonl")), "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/elsewhere\"}}\n");
        let now = mtime_ms(&mine) + 1000;
        let s = codex(home, &[Moved::new(&repo, "/work/code/app")], now).unwrap();
        assert_eq!((s.agent, s.id.as_str()), ("codex", A));
        assert_eq!(s.files[0].dst, format!("/.codex/sessions/2026/10/30/rollout-2026-10-30T10-00-00-{A}.jsonl"));
        assert_eq!(s.resume, format!("cd /work/code/app && codex resume {A}"));
        // Older than the window: not searched.
        assert!(codex(home, &[Moved::new(&repo, "/work/code/app")], now + (CODEX_DAYS + 1) * 86_400_000).is_none());
    }

    #[test]
    fn prepare_cuts_a_session_at_its_last_whole_line_and_rewrites_it() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("s.jsonl");
        fs::write(&f, "{\"cwd\":\"/Users/u/app\"}\n{\"half\":").unwrap();
        let m = [Moved { local: vec!["/Users/u/app".into()], dest: "/work/app".into() }];
        assert_eq!(String::from_utf8(prepare(&f, &m).unwrap()).unwrap(), "{\"cwd\":\"/work/app\"}\n");
    }

    #[test]
    fn chown_names_each_folder_once() {
        let s = Session {
            agent: "claude",
            id: A.into(),
            cwd: String::new(),
            box_cwd: "/work/app".into(),
            resume: String::new(),
            files: vec![SessionFile { src: PathBuf::new(), dst: format!("/.claude/projects/-work-app/{A}.jsonl") }, SessionFile { src: PathBuf::new(), dst: "/.claude/projects/-work-app/x.json".into() }],
        };
        let sc = chown_script(&[s]);
        assert_eq!(sc.matches("/home/dev/.claude/projects/-work-app").count(), 1, "{sc}");
        // The parents made for it go to dev too, up to the home and no further.
        let tmp = tempfile::tempdir().unwrap();
        let script = format!("f={}/home/dev/a/b/c; {}; echo \"$d\"", tmp.path().display(), CHOWN_UP.replace("/home/dev/", &format!("{}/home/dev/", tmp.path().display())));
        let out = std::process::Command::new("sh").args(["-c", &script]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), format!("{}/home/dev", tmp.path().display()));
    }
}
