//! What runs in a held session, read from /proc: its directory, the command
//! in the foreground, a few environment essentials and, for a coding agent
//! (Claude Code, Codex, opencode), the session it is in and the one command
//! that resumes it. All of it from files: a session is never asked anything.
//!
//! Where each agent's session id comes from:
//! - Claude Code: `--session-id`/`--resume` on its command line, else the
//!   newest transcript `<config>/projects/<cwd, every non-alphanumeric a
//!   dash>/<id>.jsonl` written since the process started (its process title
//!   replaces the command line), else `--continue` when that folder has one.
//! - Codex: the rollout file it holds open (`sessions/…/rollout-…-<id>.jsonl`),
//!   else `resume <id>` on its command line, else `resume --last`.
//! - opencode: `--session`/`-s` on its command line, else `--continue`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The environment a restored session gets back (never anything secret:
/// a name not on this list is never read, let alone written).
pub const ENV_KEEP: &[&str] = &["VIRTUAL_ENV", "CONDA_DEFAULT_ENV", "NODE_ENV", "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "KUBECONFIG", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Claude,
    Codex,
    Opencode,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Claude => "Claude Code",
            Kind::Codex => "Codex",
            Kind::Opencode => "opencode",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub kind: Kind,
    /// Its session id, when one could be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Where it runs.
    pub cwd: String,
    /// Typed at the new prompt, never run: the user presses Enter.
    pub resume: String,
}

/// One held session as /proc shows it now.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Seen {
    /// The shell's directory.
    pub cwd: Option<String>,
    /// The foreground command (None: the shell is at its prompt).
    pub cmd: Option<Vec<String>>,
    pub agent: Option<Agent>,
    pub env: BTreeMap<String, String>,
}

fn stat_fields(proc_: &Path, pid: u32) -> Option<Vec<String>> {
    let s = std::fs::read_to_string(proc_.join(pid.to_string()).join("stat")).ok()?;
    // `pid (comm) state ppid pgrp session tty_nr tpgid …`: comm may hold anything.
    let rest = &s[s.rfind(')')? + 1..];
    Some(rest.split_whitespace().map(str::to_string).collect())
}

/// (pgrp, tpgid, starttime ticks) of `pid`.
fn ids(proc_: &Path, pid: u32) -> Option<(u32, i64, u64)> {
    let f = stat_fields(proc_, pid)?;
    Some((f.get(2)?.parse().ok()?, f.get(5)?.parse().ok()?, f.get(19)?.parse().ok()?))
}

fn cmdline(proc_: &Path, pid: u32) -> Vec<String> {
    let b = std::fs::read(proc_.join(pid.to_string()).join("cmdline")).unwrap_or_default();
    let mut v: Vec<String> = b.split(|c| *c == 0).map(|s| String::from_utf8_lossy(s).into_owned()).collect();
    while v.last().is_some_and(String::is_empty) {
        v.pop();
    }
    v
}

fn cwd_of(proc_: &Path, pid: u32) -> Option<String> {
    std::fs::read_link(proc_.join(pid.to_string()).join("cwd")).ok().map(|p| p.to_string_lossy().into_owned())
}

fn environ(proc_: &Path, pid: u32) -> BTreeMap<String, String> {
    let b = std::fs::read(proc_.join(pid.to_string()).join("environ")).unwrap_or_default();
    b.split(|c| *c == 0)
        .filter_map(|kv| {
            let kv = String::from_utf8_lossy(kv);
            let (k, v) = kv.split_once('=')?;
            ENV_KEEP.contains(&k).then(|| (k.to_string(), v.to_string()))
        })
        .collect()
}

/// The foreground process group's members (the terminal's, from the shell's
/// `tpgid`), lowest pid first.
fn foreground(proc_: &Path, shell: u32) -> Vec<u32> {
    let Some((shell_pgrp, tpgid, _)) = ids(proc_, shell) else { return Vec::new() };
    if tpgid <= 0 || tpgid as u32 == shell_pgrp {
        return Vec::new();
    }
    let mut v: Vec<u32> = std::fs::read_dir(proc_)
        .map(|rd| rd.flatten().filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok()).filter(|p| ids(proc_, *p).is_some_and(|(g, _, _)| g as i64 == tpgid)).collect())
        .unwrap_or_default();
    v.sort_unstable();
    v
}

fn base(s: &str) -> &str {
    s.rsplit('/').next().unwrap_or(s)
}

/// Which agent a command line is (a node or bun wrapper's script counts).
pub fn kind_of(argv: &[String]) -> Option<Kind> {
    let first = argv.first()?;
    let prog = if matches!(base(first), "node" | "nodejs" | "bun" | "deno") { argv.get(1)? } else { first };
    let b = base(prog);
    if b == "claude" || prog.contains("/@anthropic-ai/claude-code/") {
        Some(Kind::Claude)
    } else if b == "codex" || b.starts_with("codex-") || prog.contains("/@openai/codex/") {
        Some(Kind::Codex)
    } else if b == "opencode" || prog.contains("/opencode-ai/") {
        Some(Kind::Opencode)
    } else {
        None
    }
}

/// `--name value` or `--name=value` among `args`.
fn flag(args: &[String], names: &[&str]) -> Option<String> {
    for (i, a) in args.iter().enumerate() {
        for n in names {
            if a == n {
                return args.get(i + 1).cloned();
            }
            if let Some(v) = a.strip_prefix(&format!("{n}=")) {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// A session id is a token: anything else is never typed at a prompt.
fn token(s: &str) -> Option<String> {
    (!s.is_empty() && s.len() <= 128 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')).then(|| s.to_string())
}

/// Quoted for a POSIX shell when it needs to be.
pub fn sh_word(s: &str) -> String {
    if !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_./=:@%+,".contains(&c)) {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// The flags worth carrying into the resumed agent (how it was allowed to
/// work, its model); everything else on its command line stays behind.
fn kept_flags(kind: Kind, args: &[String]) -> Vec<String> {
    let (switches, valued): (&[&str], &[&str]) = match kind {
        Kind::Claude => (&["--dangerously-skip-permissions"], &["--model", "--permission-mode"]),
        Kind::Codex => (&["--dangerously-bypass-approvals-and-sandbox", "--full-auto"], &["--model", "-m"]),
        Kind::Opencode => (&[], &["--model", "-m"]),
    };
    let mut out = Vec::new();
    for s in switches {
        if args.iter().any(|a| a == s) {
            out.push(s.to_string());
        }
    }
    for n in valued {
        if let Some(v) = flag(args, &[n]).filter(|v| !v.is_empty() && !v.starts_with('-')) {
            out.push(n.to_string());
            out.push(sh_word(&v));
            break;
        }
    }
    out
}

/// `/work/my.app` → `-work-my-app`: Claude Code's folder for a directory.
pub fn claude_folder(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// The newest `*.jsonl` in `dir` modified at or after `since` (unix s): its stem.
fn newest_transcript(dir: &Path, since: Option<u64>) -> Option<String> {
    let mut best: Option<(std::time::SystemTime, String)> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        let Some(stem) = n.strip_suffix(".jsonl") else { continue };
        let Some(m) = e.metadata().ok().and_then(|m| m.modified().ok()) else { continue };
        let secs = m.duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        if since.is_some_and(|s| secs + 2 < s) {
            continue;
        }
        if best.as_ref().is_none_or(|(t, _)| m > *t) {
            best = token(stem).map(|s| (m, s));
        }
    }
    best.map(|b| b.1)
}

/// The id at the end of a Codex rollout file (`rollout-<time>-<uuid>.jsonl`).
fn rollout_id(path: &str) -> Option<String> {
    let name = base(path);
    let stem = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    // A UUID is 36 characters: the last five dash-separated groups.
    let id = stem.get(stem.len().checked_sub(36)?..)?;
    (id.len() == 36 && id.bytes().filter(|b| *b == b'-').count() == 4).then(|| id.to_string()).and_then(|s| token(&s))
}

/// Unix seconds at which `pid` started (boot time + its start ticks).
fn started(proc_: &Path, pid: u32, hz: u64) -> Option<u64> {
    let (_, _, ticks) = ids(proc_, pid)?;
    let btime = std::fs::read_to_string(proc_.join("stat")).ok()?.lines().find_map(|l| l.strip_prefix("btime ")?.trim().parse::<u64>().ok())?;
    Some(btime + ticks / hz.max(1))
}

/// The agent `pid` is (its command line `argv`), with its session and how
/// to resume it; `group`: the foreground processes (a wrapper's native binary
/// is the one holding files open).
fn agent(proc_: &Path, pid: u32, argv: &[String], home: &Path, hz: u64, group: &[u32]) -> Option<Agent> {
    let kind = kind_of(argv)?;
    let cwd = cwd_of(proc_, pid).unwrap_or_default();
    let env = environ(proc_, pid);
    let args = &argv[1..];
    let flags = kept_flags(kind, args);
    let (id, resume): (Option<String>, Vec<String>) = match kind {
        Kind::Claude => {
            let named = flag(args, &["--session-id", "--resume", "-r"]).and_then(|s| token(&s));
            let cfg = env.get("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| home.join(".claude"));
            let folder = cfg.join("projects").join(claude_folder(&cwd));
            let id = named.or_else(|| newest_transcript(&folder, started(proc_, pid, hz)));
            match &id {
                Some(i) => (id.clone(), vec!["claude".into(), "--resume".into(), i.clone()]),
                None if newest_transcript(&folder, None).is_some() => (None, vec!["claude".into(), "--continue".into()]),
                None => (None, vec!["claude".into()]),
            }
        }
        Kind::Codex => {
            let held = group.iter().find_map(|g| {
                std::fs::read_dir(proc_.join(g.to_string()).join("fd")).ok()?.flatten().filter_map(|e| std::fs::read_link(e.path()).ok()).find_map(|p| rollout_id(&p.to_string_lossy()))
            });
            let named = (args.first().map(String::as_str) == Some("resume")).then(|| args.get(1).and_then(|s| token(s))).flatten();
            let id = held.or(named);
            match &id {
                Some(i) => (id.clone(), vec!["codex".into(), "resume".into(), i.clone()]),
                None => (None, vec!["codex".into(), "resume".into(), "--last".into()]),
            }
        }
        Kind::Opencode => {
            let id = flag(args, &["--session", "-s"]).and_then(|s| token(&s));
            match &id {
                Some(i) => (id.clone(), vec!["opencode".into(), "--session".into(), i.clone()]),
                None => (None, vec!["opencode".into(), "--continue".into()]),
            }
        }
    };
    let resume = resume.into_iter().chain(flags).collect::<Vec<_>>().join(" ");
    Some(Agent { kind, id, cwd, resume })
}

/// The session behind shell `shell` as /proc (at `proc_`) shows it.
/// `home`: where the agents keep their sessions (dev's home).
pub fn inspect(proc_: &Path, shell: u32, home: &Path, hz: u64) -> Seen {
    let fg = foreground(proc_, shell);
    let mut seen = Seen { cwd: cwd_of(proc_, shell), ..Seen::default() };
    // The agent among the foreground's processes (a wrapper and its native
    // binary share the group: the first that is one); else its leader.
    for pid in &fg {
        let argv = cmdline(proc_, *pid);
        if argv.is_empty() {
            continue;
        }
        if seen.cmd.is_none() {
            seen.cmd = Some(argv.clone());
            seen.env = environ(proc_, *pid);
        }
        if let Some(a) = agent(proc_, *pid, &argv, home, hz, &fg) {
            seen.cmd = Some(argv);
            seen.env = environ(proc_, *pid);
            seen.agent = Some(a);
            break;
        }
    }
    if seen.cmd.is_none() {
        seen.env = environ(proc_, shell);
    }
    seen
}

/// What is typed at a restored session's prompt: the agent's resume
/// command, in its own directory when that is not the shell's. Never a
/// control character (a newline would run it).
pub fn typed(a: &Agent, shell_cwd: &str) -> Option<String> {
    let line = if a.cwd.is_empty() || a.cwd == shell_cwd { a.resume.clone() } else { format!("cd {} && {}", sh_word(&a.cwd), a.resume) };
    (!line.is_empty() && !line.chars().any(char::is_control)).then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    /// A fake /proc entry: `stat` (pgrp, tpgid, start ticks), cmdline, cwd, environ.
    fn proc_entry(root: &Path, pid: u32, pgrp: u32, tpgid: i64, argv: &[&str], cwd: &str, env: &[&str]) {
        let d = root.join(pid.to_string());
        std::fs::create_dir_all(d.join("fd")).unwrap();
        std::fs::write(d.join("stat"), format!("{pid} (x y) S 1 {pgrp} {pgrp} 34816 {tpgid} 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0")).unwrap();
        std::fs::write(d.join("cmdline"), argv.iter().map(|a| format!("{a}\0")).collect::<String>()).unwrap();
        std::fs::write(d.join("environ"), env.iter().map(|a| format!("{a}\0")).collect::<String>()).unwrap();
        symlink(cwd, d.join("cwd")).unwrap();
    }

    fn fake(root: &Path) {
        std::fs::write(root.join("stat"), "cpu 1 2 3\nbtime 1000\n").unwrap();
    }

    #[test]
    fn a_shell_at_its_prompt_is_its_directory_and_nothing_else() {
        let p = tempfile::tempdir().unwrap();
        fake(p.path());
        proc_entry(p.path(), 41, 41, 41, &["-zsh"], "/work/app", &["SECRET_TOKEN=x", "VIRTUAL_ENV=/work/app/.venv"]);
        let s = inspect(p.path(), 41, Path::new("/home/dev"), 100);
        assert_eq!(s.cwd.as_deref(), Some("/work/app"));
        assert_eq!((s.cmd, s.agent), (None, None));
        assert_eq!(s.env.into_iter().collect::<Vec<_>>(), vec![("VIRTUAL_ENV".to_string(), "/work/app/.venv".to_string())], "only the listed names, never a secret");
    }

    #[test]
    fn the_foreground_command_is_recorded() {
        let p = tempfile::tempdir().unwrap();
        fake(p.path());
        proc_entry(p.path(), 41, 41, 77, &["-zsh"], "/work/app", &[]);
        proc_entry(p.path(), 77, 77, 77, &["pnpm", "dev"], "/work/app", &["NODE_ENV=development"]);
        // A background job of the shell is not the foreground.
        proc_entry(p.path(), 60, 60, 77, &["sleep", "9999"], "/work/app", &[]);
        let s = inspect(p.path(), 41, Path::new("/home/dev"), 100);
        assert_eq!(s.cmd, Some(vec!["pnpm".to_string(), "dev".to_string()]));
        assert_eq!(s.agent, None);
        assert_eq!(s.env.get("NODE_ENV").map(String::as_str), Some("development"));
    }

    #[test]
    fn claude_code_by_its_title_and_its_newest_transcript_since_it_started() {
        let p = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        fake(p.path());
        proc_entry(p.path(), 41, 41, 77, &["-zsh"], "/work/my.app", &[]);
        // Its process title replaced the command line: just "claude".
        proc_entry(p.path(), 77, 77, 77, &["claude"], "/work/my.app", &[]);
        let folder = home.path().join(".claude/projects/-work-my-app");
        std::fs::create_dir_all(&folder).unwrap();
        let id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        std::fs::write(folder.join(format!("{id}.jsonl")), "{}").unwrap();
        // Started at btime 1000 + 500/100 s: the transcript (now) is newer.
        let s = inspect(p.path(), 41, home.path(), 100);
        let a = s.agent.unwrap();
        assert_eq!((a.kind, a.id.as_deref(), a.resume.as_str()), (Kind::Claude, Some(id), "claude --resume 0f8fad5b-d9cb-469f-a165-70867728950e"));
        assert_eq!(typed(&a, "/work/my.app").as_deref(), Some("claude --resume 0f8fad5b-d9cb-469f-a165-70867728950e"));
        assert_eq!(typed(&a, "/work").as_deref(), Some("cd /work/my.app && claude --resume 0f8fad5b-d9cb-469f-a165-70867728950e"));
    }

    #[test]
    fn claude_code_named_on_its_command_line_keeps_how_it_was_allowed_to_work() {
        let p = tempfile::tempdir().unwrap();
        fake(p.path());
        proc_entry(p.path(), 41, 41, 77, &["-zsh"], "/work", &[]);
        proc_entry(p.path(), 77, 77, 77, &["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--session-id", "abc-123", "--dangerously-skip-permissions", "--model", "opus", "-p", "hi; rm -rf /"], "/work", &[]);
        let a = inspect(p.path(), 41, Path::new("/nonexistent"), 100).agent.unwrap();
        assert_eq!(a.resume, "claude --resume abc-123 --dangerously-skip-permissions --model opus");
    }

    #[test]
    fn claude_code_without_a_transcript_of_its_own_continues_or_starts() {
        let p = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        fake(p.path());
        proc_entry(p.path(), 41, 41, 77, &["-zsh"], "/work", &[]);
        proc_entry(p.path(), 77, 77, 77, &["claude"], "/work", &[]);
        assert_eq!(inspect(p.path(), 41, home.path(), 100).agent.unwrap().resume, "claude", "nothing to continue: a plain start");
        // A transcript older than the process (an earlier conversation here):
        // `--continue`, never an id that is not this process's.
        let folder = home.path().join(".claude/projects/-work");
        std::fs::create_dir_all(&folder).unwrap();
        let f = folder.join("old-one.jsonl");
        std::fs::write(&f, "{}").unwrap();
        let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(10);
        std::fs::File::options().write(true).open(&f).unwrap().set_modified(old).unwrap();
        let a = inspect(p.path(), 41, home.path(), 100).agent.unwrap();
        assert_eq!((a.id, a.resume.as_str()), (None, "claude --continue"));
    }

    #[test]
    fn codex_by_the_rollout_it_holds_open_through_its_node_wrapper() {
        let p = tempfile::tempdir().unwrap();
        fake(p.path());
        proc_entry(p.path(), 41, 41, 77, &["-zsh"], "/work", &[]);
        proc_entry(p.path(), 77, 77, 77, &["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js", "--full-auto"], "/work", &[]);
        proc_entry(p.path(), 78, 77, 77, &["/usr/lib/node_modules/@openai/codex/vendor/x86_64/codex/codex", "--full-auto"], "/work", &[]);
        let id = "5973b6c0-94b8-487b-a530-2aeb6098ae0e";
        symlink(format!("/home/dev/.codex/sessions/2026/10/28/rollout-2026-10-28T10-00-00-{id}.jsonl"), p.path().join("78/fd/7")).unwrap();
        let a = inspect(p.path(), 41, Path::new("/home/dev"), 100).agent.unwrap();
        assert_eq!((a.kind, a.id.as_deref()), (Kind::Codex, Some(id)));
        assert_eq!(a.resume, format!("codex resume {id} --full-auto"));
        // Nothing held open (yet): the last session.
        let q = tempfile::tempdir().unwrap();
        fake(q.path());
        proc_entry(q.path(), 41, 41, 77, &["-zsh"], "/work", &[]);
        proc_entry(q.path(), 77, 77, 77, &["codex"], "/work", &[]);
        assert_eq!(inspect(q.path(), 41, Path::new("/home/dev"), 100).agent.unwrap().resume, "codex resume --last");
    }

    #[test]
    fn opencode_by_its_session_flag_or_it_continues() {
        let p = tempfile::tempdir().unwrap();
        fake(p.path());
        proc_entry(p.path(), 41, 41, 77, &["-zsh"], "/work", &[]);
        proc_entry(p.path(), 77, 77, 77, &["opencode", "-s", "ses_9f2a", "-m", "anthropic/claude-sonnet"], "/work", &[]);
        assert_eq!(inspect(p.path(), 41, Path::new("/x"), 100).agent.unwrap().resume, "opencode --session ses_9f2a -m anthropic/claude-sonnet");
        let q = tempfile::tempdir().unwrap();
        fake(q.path());
        proc_entry(q.path(), 41, 41, 77, &["-zsh"], "/work", &[]);
        proc_entry(q.path(), 77, 77, 77, &["bun", "/home/dev/.bun/bin/opencode"], "/work", &[]);
        assert_eq!(inspect(q.path(), 41, Path::new("/x"), 100).agent.unwrap().resume, "opencode --continue");
    }

    #[test]
    fn nothing_that_could_run_itself_is_ever_typed() {
        let a = |id: &str| Agent { kind: Kind::Claude, id: None, cwd: "/w".into(), resume: format!("claude --resume {id}") };
        assert_eq!(typed(&a("x\ry"), "/w"), None);
        assert_eq!(typed(&a("x\ny"), "/w"), None);
        assert!(typed(&a("ok"), "/w").is_some());
        // A session id that is not a token is never read as one.
        assert_eq!(token("abc;rm -rf ~"), None);
        assert_eq!(token("abc\n"), None);
        assert_eq!(sh_word("/work/it's here"), "'/work/it'\\''s here'");
        assert_eq!(kind_of(&["vim".into()]), None);
        assert_eq!(kind_of(&["/usr/bin/python3".into(), "claude.py".into()]), None);
    }
}
