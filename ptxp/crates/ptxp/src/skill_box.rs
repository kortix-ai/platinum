//! The skill's box side (docs/internal/ptxp-skills.md "Per agent (on a
//! box)"): what puts `~/.pt/context.md` in front of every agent on a box,
//! and the checks `ptxp doctor` runs on it.
//!
//! | Agent | How | Written by |
//! |---|---|---|
//! | Claude Code | managed `SessionStart` hook printing the file ([`MANAGED_SETTINGS`]) | box setup (root disk) |
//! | opencode | system config `instructions` entry ([`OPENCODE_SYSTEM`]) | box setup (root disk) |
//! | Codex, pi | a marked pointer block in their global `AGENTS.md` ([`POINTER`]) | `ptxp agent`, or onboarding once the home has arrived ([`HOME_PENDING`]) (home volume) |
//!
//! The home volume is shared: only the pointer blocks, the skill copies and
//! the `~/.pt/context.md` link live there. The `/etc` files belong to the
//! box's root disk and go away with the box. Nothing here runs on the
//! user's computer, whose instruction files PTXP never edits.

use ptxp_link::agent_context;
use std::path::{Path, PathBuf};

/// Claude Code's managed drop-in: no edit to the user's (shared) `~/.claude/settings.json`.
pub const MANAGED_SETTINGS_PATH: &str = "/etc/claude-code/managed-settings.d/ptxp.json";
/// Byte-identical in ptxp/image/setup.sh (a test keeps them so). An
/// unparseable managed-settings file stops Claude Code from starting:
/// `ptxp doctor` parses it.
pub const MANAGED_SETTINGS: &str = r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"cat ~/.pt/context.md 2>/dev/null || true","timeout":5}]}]}}"#;
/// opencode's system config: `instructions` arrays of every config are combined.
pub const OPENCODE_SYSTEM_PATH: &str = "/etc/opencode/opencode.json";
pub const OPENCODE_SYSTEM: &str = r#"{"$schema":"https://opencode.ai/config.json","instructions":["~/.pt/context.md"]}"#;

pub const POINTER_BEGIN: &str = "<!-- >>> ptxp >>> -->";
pub const POINTER_END: &str = "<!-- <<< ptxp <<< -->";
pub const POINTER: &str = "When `$PT_BOX` is set, this session runs on a PTXP box (Platinum): one box of a distributed computer made of volumes. `~` is the home volume every box shares live (sessions, logins, memory); `/` is this box's own machine volume; `/work` is this box's disk; compute is disposable. `~/.pt/context.md` holds what is shared and what is local, this box's size and load, every box with its load, sessions and agents, the forwarded ports and the spend rate; read it before builds, test suites, installs or parallel agents. The `ptxp` skill has the commands (fork, scale, save, exec) and the patterns for work across boxes.";

/// The marked block, as it is written.
pub fn pointer_block() -> String {
    format!("{POINTER_BEGIN}\n{POINTER}\n{POINTER_END}\n")
}

/// `text` without any pointer block (and the blank line that led into it).
/// A block without its end marker is left alone: it is the user's to fix.
pub fn strip_pointer(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find(POINTER_BEGIN) {
        let Some(j) = rest[i..].find(POINTER_END) else { break };
        let head = &rest[..i];
        let head = head.strip_suffix('\n').map_or(head, |h| h.strip_suffix('\n').map_or(h, |h2| if h2.is_empty() || h2.ends_with('\n') { h2 } else { h }));
        out.push_str(head);
        let mut after = &rest[i + j + POINTER_END.len()..];
        after = after.strip_prefix('\n').unwrap_or(after);
        if !out.is_empty() && !out.ends_with('\n') && !after.is_empty() {
            out.push('\n');
        }
        rest = after;
    }
    out.push_str(rest);
    if !out.is_empty() && !out.ends_with('\n') && text.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// `text` with exactly one current pointer block, at the end; the user's text kept.
pub fn with_pointer(text: &str) -> String {
    let base = strip_pointer(text);
    let base = base.trim_end_matches('\n');
    if base.is_empty() {
        pointer_block()
    } else {
        format!("{base}\n\n{}", pointer_block())
    }
}

/// The instruction file each agent reads, under `home`, when that agent is
/// set up there: Codex reads `AGENTS.override.md` instead of `AGENTS.md`
/// when it exists; pi the first of `AGENTS.override.md`, `AGENTS.md`,
/// `CLAUDE.md`.
pub fn pointer_files(home: &Path) -> Vec<PathBuf> {
    pointer_files_for(home, &[], false)
}

/// The agents that read a pointer block (Claude Code and opencode get the
/// context injected by the box's `/etc` files instead).
const POINTER_AGENTS: [(crate::skill::Agent, &str, &[&str]); 2] = [(crate::skill::Agent::Codex, ".codex", &["AGENTS.override.md", "AGENTS.md"]), (crate::skill::Agent::Pi, ".pi/agent", &["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"])];

/// [`pointer_files`] for `agents` (empty: all); `create`: also for an agent
/// not set up yet (an explicit `ptxp skill install --agent codex`).
pub fn pointer_files_for(home: &Path, agents: &[crate::skill::Agent], create: bool) -> Vec<PathBuf> {
    let mut v = Vec::new();
    for (agent, dir, names) in POINTER_AGENTS {
        if !agents.is_empty() && !agents.contains(&agent) {
            continue;
        }
        let d = home.join(dir);
        if !d.is_dir() && !create {
            continue;
        }
        let pick = names.iter().map(|n| d.join(n)).find(|p| p.exists()).unwrap_or_else(|| d.join("AGENTS.md"));
        v.push(pick);
    }
    v
}

/// The pointer block in each agent's instruction file (idempotent: a file
/// already current is not rewritten). The files written.
pub fn write_pointers(home: &Path) -> std::io::Result<Vec<PathBuf>> {
    write_pointers_for(home, &[], false)
}

/// [`write_pointers`] for some agents ([`pointer_files_for`]).
pub fn write_pointers_for(home: &Path, agents: &[crate::skill::Agent], create: bool) -> std::io::Result<Vec<PathBuf>> {
    let mut done = Vec::new();
    for p in pointer_files_for(home, agents, create) {
        let cur = read_opt(&p)?.unwrap_or_default();
        let next = with_pointer(&cur);
        if next != cur {
            write_through(&p, &next)?;
            done.push(p);
        }
    }
    Ok(done)
}

/// The pointer blocks out of every file that may hold one; the files changed.
pub fn remove_pointers(home: &Path) -> Vec<PathBuf> {
    let mut done = Vec::new();
    for rel in [".codex/AGENTS.override.md", ".codex/AGENTS.md", ".pi/agent/AGENTS.override.md", ".pi/agent/AGENTS.md", ".pi/agent/CLAUDE.md"] {
        let p = home.join(rel);
        let Ok(Some(cur)) = read_opt(&p) else { continue };
        let next = strip_pointer(&cur);
        if next != cur && write_through(&p, &next).is_ok() {
            done.push(p);
        }
    }
    done
}

fn read_opt(p: &Path) -> std::io::Result<Option<String>> {
    match std::fs::read(p) {
        Ok(b) => Ok(Some(String::from_utf8_lossy(&b).into_owned())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Atomic, through a dotfiles symlink to its target, keeping the mode.
fn write_through(path: &Path, text: &str) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mode = std::fs::metadata(&target).map_or(0o644, |m| m.permissions().mode() & 0o7777);
    if let Some(d) = target.parent() {
        std::fs::create_dir_all(d)?;
    }
    ptxp_api::config::write_atomic(&target, text.as_bytes(), mode)
}

/// `~/.pt/context.md` → `/run/pt/context.md` (`target`): made when missing,
/// re-pointed when it is a link to anything else (an older build's path).
/// A real file there is the user's and stays. True when it changed.
pub fn link_context(home: &Path, target: &Path) -> std::io::Result<bool> {
    let p = home.join(agent_context::HOME_LINK);
    match std::fs::symlink_metadata(&p) {
        Ok(m) if m.file_type().is_symlink() => {
            if std::fs::read_link(&p)? == target {
                return Ok(false);
            }
            std::fs::remove_file(&p)?;
        }
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::os::unix::fs::symlink(target, &p)?;
    Ok(true)
}

/// What [`refresh_home`] did, for the agent's log.
#[derive(Debug, Default)]
pub struct Refreshed {
    pub skill: crate::skill::Installed,
    pub pointers: Vec<PathBuf>,
    pub linked: bool,
}

/// Box-local (tmpfs, root disk): onboarding's home upload is still on its
/// way to this box. A box's write to a file the upload also sends wins when
/// its private mount commits, so a pointer block written into a Codex or pi
/// file that has not arrived yet would replace the user's own file with the
/// pointer alone. Box setup sets it during onboarding ([`hold_script`]);
/// onboarding clears it once the home is pulled ([`release_script`]), and
/// any other setup clears it too.
pub const HOME_PENDING: &str = "/run/pt-experience/home-pending";

/// The upload is still under way ([`HOME_PENDING`]).
pub fn home_pending() -> bool {
    Path::new(HOME_PENDING).exists()
}

/// For the setup probe (as root, before the agent starts): [`HOME_PENDING`]
/// set when `hold`, cleared otherwise.
pub fn hold_script(hold: bool) -> String {
    if hold {
        format!("install -d -m 755 {d} && : > {HOME_PENDING}\n", d = parent(HOME_PENDING))
    } else {
        format!("rm -f {HOME_PENDING}\n")
    }
}

/// After the home is pulled and handed to dev (as root): [`HOME_PENDING`]
/// cleared and the home refreshed as dev now (`ptxp skill install` on a box
/// writes the pointer blocks into the user's arrived files).
pub fn release_script() -> String {
    format!(
        "rm -f {HOME_PENDING}\nrunuser -u dev -- env HOME={home} {bin} skill install >/dev/null 2>&1 || true\n",
        home = ptxp_api::spec::HOME_MOUNT,
        bin = ptxp_api::spec::BOX_BIN,
    )
}

/// On a box, at `ptxp agent`'s start (as dev, `home` = /home/dev): the
/// skill copies this binary carries (the newest started binary wins), the
/// old copies gone, the pointer blocks current (not while `pending`: the
/// user's files have not all arrived, see [`HOME_PENDING`]), the context
/// link right.
pub fn refresh_home(home: &Path, pending: bool) -> Refreshed {
    Refreshed {
        skill: crate::skill::install_report(home).unwrap_or_default(),
        pointers: if pending { Vec::new() } else { write_pointers(home).unwrap_or_default() },
        linked: link_context(home, Path::new(agent_context::FILE)).unwrap_or(false),
    }
}

/// How often `ptxp agent` re-checks the home's skill copies and pointer
/// blocks: an agent first started after the box (`~/.codex` made by its
/// first run) gets its block within a minute.
pub const REFRESH_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

/// `ptxp agent`'s keeper: [`refresh_home`] every [`REFRESH_EVERY`], never
/// while the home upload is pending. Cheap: files compared, rewritten only
/// when they differ.
pub async fn keep_home_current(home: PathBuf) {
    loop {
        tokio::time::sleep(REFRESH_EVERY).await;
        if home_pending() {
            continue;
        }
        let h = home.clone();
        if let Ok(r) = tokio::task::spawn_blocking(move || refresh_home(&h, false)).await {
            if !r.pointers.is_empty() || !r.skill.removed.is_empty() {
                eprintln!("agents: {} pointer block(s) written, {} old skill copies removed", r.pointers.len(), r.skill.removed.len());
            }
        }
    }
}

/// `ptxp agent` started while [`HOME_PENDING`] was set: the pointer blocks
/// once it is cleared (onboarding normally writes them itself first; this
/// covers an onboarding that stopped before it could, once `ptxp up` re-runs
/// setup).
pub async fn pointers_when_home_arrives(home: PathBuf) {
    while home_pending() {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
    match tokio::task::spawn_blocking(move || write_pointers(&home)).await {
        Ok(Ok(w)) if !w.is_empty() => eprintln!("agents: home arrived, {} pointer block(s) written", w.len()),
        Ok(Err(e)) => eprintln!("agents: pointer blocks not written: {e}"),
        _ => {}
    }
}

/// Box setup's part (as root, every setup, so existing boxes get it): the
/// box-local context directory owned by dev, the managed Claude Code hook,
/// opencode's system instructions, and the home's link re-pointed when an
/// older build made it.
pub fn setup_script() -> String {
    format!(
        r#"# The agents' box context (ptxp skill_box.rs): this box's /run/pt/context.md.
install -d -o dev -g dev -m 755 {dir}
if [ -L $H/.pt/context.md ] && [ "$(readlink $H/.pt/context.md)" != {file} ]; then rm -f $H/.pt/context.md; fi
[ -e $H/.pt/context.md ] || [ -L $H/.pt/context.md ] || as_dev "ln -s {file} $H/.pt/context.md"
install -d -m 755 {ms_dir} {oc_dir}
printf '%s\n' '{ms}' > {ms_path}.new && mv -f {ms_path}.new {ms_path}
printf '%s\n' '{oc}' > {oc_path}.new && mv -f {oc_path}.new {oc_path}
chmod 644 {ms_path} {oc_path}
"#,
        dir = agent_context::DIR,
        file = agent_context::FILE,
        ms_dir = parent(MANAGED_SETTINGS_PATH),
        oc_dir = parent(OPENCODE_SYSTEM_PATH),
        ms = MANAGED_SETTINGS,
        ms_path = MANAGED_SETTINGS_PATH,
        oc = OPENCODE_SYSTEM,
        oc_path = OPENCODE_SYSTEM_PATH,
    )
}

fn parent(p: &str) -> &str {
    p.rsplit_once('/').map_or("/", |(d, _)| d)
}

// ── checks ───────────────────────────────────────────────────────────────────

/// One line of `ptxp skill check`.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Finding {
    pub ok: bool,
    pub what: String,
    pub detail: String,
}

/// The box's agent wiring: the managed hook and opencode's file parse and
/// name the context file; the context link resolves to a fresh file; the
/// skill copies are this binary's. `root` is `/` on a box (tests: a fixture).
pub fn check_context(root: &Path, home: &Path, now: std::time::SystemTime) -> Vec<Finding> {
    let mut v = Vec::new();
    let under = |p: &str| root.join(p.trim_start_matches('/'));
    for (what, path, needle) in [("Claude Code managed settings", MANAGED_SETTINGS_PATH, "SessionStart"), ("opencode system config", OPENCODE_SYSTEM_PATH, "instructions")] {
        let f = match std::fs::read_to_string(under(path)) {
            Err(_) => Finding { ok: false, what: what.into(), detail: format!("{path} is missing") },
            Ok(t) => match serde_json::from_str::<serde_json::Value>(&t) {
                Err(e) => Finding { ok: false, what: what.into(), detail: format!("{path} does not parse (line {}): Claude Code will not start", e.line()) },
                Ok(j) if j.get(needle).is_some() || j.pointer("/hooks/SessionStart").is_some() => Finding { ok: true, what: what.into(), detail: format!("{path} prints ~/.pt/context.md") },
                Ok(_) => Finding { ok: false, what: what.into(), detail: format!("{path} has no {needle} entry") },
            },
        };
        v.push(f);
    }
    let link = home.join(agent_context::HOME_LINK);
    v.push(match std::fs::metadata(&link) {
        Ok(m) => {
            let age = m.modified().ok().and_then(|t| now.duration_since(t).ok()).map_or(0, |d| d.as_secs());
            let fresh = age <= 120;
            Finding { ok: fresh, what: "Box context".into(), detail: if fresh { format!("~/.pt/context.md updated {age}s ago") } else { format!("~/.pt/context.md is {age}s old: ptxp agent is not refreshing it") } }
        }
        Err(_) => Finding { ok: false, what: "Box context".into(), detail: "~/.pt/context.md does not resolve (no /run/pt/context.md yet)".into() },
    });
    let stale: Vec<String> = crate::skill::SKILL_HOMES
        .iter()
        .map(|d| home.join(d).join(crate::skill::SKILL_DIR).join("SKILL.md"))
        .filter(|p| !std::fs::read_to_string(p).is_ok_and(|t| t == crate::skill::SKILL_MD))
        .map(|p| p.strip_prefix(home).map_or(p.clone(), Path::to_path_buf).display().to_string())
        .collect();
    v.push(Finding { ok: stale.is_empty(), what: "ptxp skill".into(), detail: if stale.is_empty() { "current in ~/.claude/skills and ~/.agents/skills".into() } else { format!("missing or older: {}", stale.join(", ")) } });
    v
}

/// The migrated agent configs that may carry a token in plain text (MCP
/// headers and env, provider keys). Credential stores (`.credentials.json`,
/// `auth.json`) are credentials by design and not listed.
pub const AGENT_CONFIGS: [&str; 13] = [
    ".claude.json",
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".codex/config.toml",
    ".config/opencode/opencode.json",
    ".config/opencode/opencode.jsonc",
    ".config/opencode/config.json",
    ".pi/agent/settings.json",
    ".pi/agent/models.json",
    ".pi/agent/mcp.json",
    ".cursor/mcp.json",
    ".gemini/settings.json",
    ".mcp.json",
];

/// `<file>: <key.path>` for every value that looks like a token typed in
/// plain text. Names only: no value is ever kept or returned.
pub fn plaintext_tokens(home: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for rel in AGENT_CONFIGS {
        let Ok(text) = std::fs::read_to_string(home.join(rel)) else { continue };
        let doc: Option<serde_json::Value> = if rel.ends_with(".toml") {
            toml::from_str::<toml::Value>(&text).ok().and_then(|t| serde_json::to_value(t).ok())
        } else {
            serde_json::from_str(&strip_jsonc(&text)).ok()
        };
        let Some(doc) = doc else { continue };
        let mut keys = Vec::new();
        walk(&doc, &mut Vec::new(), &mut keys);
        for k in keys {
            out.push(format!("~/{rel}: {k}"));
        }
    }
    out
}

fn walk(v: &serde_json::Value, path: &mut Vec<String>, out: &mut Vec<String>) {
    match v {
        serde_json::Value::Object(m) => {
            for (k, x) in m {
                path.push(k.clone());
                walk(x, path, out);
                path.pop();
            }
        }
        serde_json::Value::Array(a) => {
            for (i, x) in a.iter().enumerate() {
                path.push(i.to_string());
                walk(x, path, out);
                path.pop();
            }
        }
        serde_json::Value::String(s) => {
            let key = path.last().map_or("", String::as_str);
            if looks_like_token(key, s) {
                out.push(path.iter().map(|p| if p.contains(['.', ' ', '/']) { format!("\"{p}\"") } else { p.clone() }).collect::<Vec<_>>().join("."));
            }
        }
        _ => {}
    }
}

/// A reference to a secret kept elsewhere, not the secret: `${X}`, `$X`,
/// `{env:X}`, `{file:…}`, `env:X`, `op://…`, a `!command` (pi), or a bare
/// variable name (`OPENROUTER_API_KEY`: pi reads that variable).
fn is_reference(v: &str) -> bool {
    let env_name = v.len() >= 2 && v.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_') && v.bytes().any(|b| b.is_ascii_uppercase());
    env_name || v.contains("${") || v.contains("{env:") || v.contains("{file:") || v.starts_with('$') || v.starts_with('!') || v.starts_with("env:") || v.starts_with("op://") || v.contains(" $")
}

/// Token shapes of the providers a developer's agents talk to.
fn known_shape(v: &str) -> bool {
    let w = v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")).unwrap_or(v).trim();
    let alnum = |s: &str, n: usize| s.len() >= n && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    const PREFIXES: [&str; 17] = ["sk-ant-", "sk-proj-", "ghp_", "gho_", "ghu_", "ghs_", "github_pat_", "glpat-", "xoxb-", "xoxp-", "xapp-", "sk_live_", "rk_live_", "npm_", "pt_live_", "AIza", "hf_"];
    PREFIXES.iter().any(|p| w.strip_prefix(p).is_some_and(|r| alnum(r, 16)))
        || (w.starts_with("sk-") && alnum(&w[3..], 20))
        || (w.starts_with("AKIA") && w.len() == 20 && w[4..].bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
        || ["ghp_", "github_pat_", "sk-ant-", "xoxb-", "glpat-"].iter().any(|p| v.contains(&format!("={p}")) || v.contains(&format!(":{p}")) || v.contains(&format!("/{p}")))
}

/// A secret-named key (`Authorization`, `apiKey`, `GITHUB_TOKEN`,
/// `bearer_token`, `password`, …) holding a literal of token length, or a
/// value of a known token shape under any key.
pub fn looks_like_token(key: &str, value: &str) -> bool {
    let v = value.trim();
    if v.is_empty() {
        return false;
    }
    if known_shape(v) && !v.contains("${") && !v.contains("{env:") && !v.starts_with('$') {
        return true;
    }
    if is_reference(v) {
        return false;
    }
    let k: String = key.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase();
    let secret_key = ["token", "secret", "password", "passwd", "apikey", "authorization", "bearer", "credential", "privatekey", "accesskey", "xapikey"].iter().any(|w| k.contains(w)) || k == "auth" || k == "key";
    // Not a setting about tokens (`tokenLimit: "auto"`), a path or a URL.
    let literal = v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("Basic ")).or_else(|| v.strip_prefix("token ")).unwrap_or(v);
    let plausible = literal.len() >= 16 && !literal.contains(char::is_whitespace) && !literal.starts_with(['/', '~', '.']) && !literal.contains("://");
    secret_key && plausible
}

/// JSON with comments (`//`, `/* */`) and trailing commas, as plain JSON.
pub fn strip_jsonc(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let (mut i, mut in_str) = (0, false);
    while i < b.len() {
        let c = b[i];
        if in_str {
            out.push(c);
            if c == b'\\' && i + 1 < b.len() {
                out.push(b[i + 1]);
                i += 2;
                continue;
            }
            if c == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        match c {
            b'"' => {
                in_str = true;
                out.push(c);
                i += 1;
            }
            b'/' if b.get(i + 1) == Some(&b'/') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                    i += 1;
                }
                i += 2;
            }
            b',' => {
                // A comma before only whitespace/comments and a closer is dropped.
                let mut j = i + 1;
                loop {
                    while j < b.len() && b[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if b.get(j) == Some(&b'/') && b.get(j + 1) == Some(&b'/') {
                        while j < b.len() && b[j] != b'\n' {
                            j += 1;
                        }
                    } else if b.get(j) == Some(&b'/') && b.get(j + 1) == Some(&b'*') {
                        j += 2;
                        while j + 1 < b.len() && !(b[j] == b'*' && b[j + 1] == b'/') {
                            j += 1;
                        }
                        j += 2;
                    } else {
                        break;
                    }
                }
                if !matches!(b.get(j), Some(b'}') | Some(b']')) {
                    out.push(c);
                }
                i += 1;
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_default()
}

/// `ptxp skill check`'s plain lines (the first is the doctor's detail).
pub fn summary(fs: &[Finding]) -> (bool, String) {
    let bad: Vec<&Finding> = fs.iter().filter(|f| !f.ok).collect();
    let first = if bad.is_empty() { fs.iter().map(|f| f.what.as_str()).collect::<Vec<_>>().join(", ") + ": ok" } else { bad.iter().map(|f| format!("{}: {}", f.what, f.detail)).collect::<Vec<_>>().join("; ") };
    let mut s = first + "\n";
    for f in fs {
        s.push_str(&format!("{} {} — {}\n", if f.ok { "ok  " } else { "FAIL" }, f.what, f.detail));
    }
    (bad.is_empty(), s)
}

/// The token check as findings: one line naming every file and key.
pub fn check_tokens(home: &Path) -> Vec<Finding> {
    let t = plaintext_tokens(home);
    vec![if t.is_empty() {
        Finding { ok: true, what: "Agent configs".into(), detail: "no plaintext tokens in the agents' configs".into() }
    } else {
        Finding { ok: false, what: "Agent configs".into(), detail: format!("{} plaintext token{}: {}", t.len(), if t.len() == 1 { "" } else { "s" }, t.join(", ")) }
    }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_box_files_parse_and_print_the_context() {
        let ms: serde_json::Value = serde_json::from_str(MANAGED_SETTINGS).unwrap();
        let cmd = ms.pointer("/hooks/SessionStart/0/hooks/0/command").and_then(|c| c.as_str()).unwrap();
        assert_eq!(cmd, "cat ~/.pt/context.md 2>/dev/null || true", "never fails a session start");
        assert_eq!(ms.pointer("/hooks/SessionStart/0/hooks/0/type").and_then(|c| c.as_str()), Some("command"));
        let oc: serde_json::Value = serde_json::from_str(OPENCODE_SYSTEM).unwrap();
        assert_eq!(oc["instructions"][0], "~/.pt/context.md");
        assert_eq!(oc.as_object().unwrap().len(), 2, "only instructions (and the schema) are set");
        // Single quotes would end the printf argument in setup.
        assert!(!MANAGED_SETTINGS.contains('\'') && !OPENCODE_SYSTEM.contains('\''));
    }

    #[test]
    fn the_image_writes_the_same_files() {
        let img = crate::image::SETUP_SH;
        assert!(img.contains(MANAGED_SETTINGS) && img.contains(MANAGED_SETTINGS_PATH), "ptxp/image/setup.sh: the managed hook");
        assert!(img.contains(OPENCODE_SYSTEM) && img.contains(OPENCODE_SYSTEM_PATH), "ptxp/image/setup.sh: opencode's instructions");
    }

    #[test]
    fn box_setup_writes_them_and_repoints_an_old_link() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("home/dev");
        std::fs::create_dir_all(home.join(".pt")).unwrap();
        std::os::unix::fs::symlink(agent_context::OLD_FILE, home.join(".pt/context.md")).unwrap();
        // The script against the fixture: every absolute path under it, no root needed.
        let r = root.display().to_string();
        let script = setup_script().replace(" /etc/", &format!(" {r}/etc/")).replace("install -d -o dev -g dev -m 755 /run/", &format!("install -d -m 755 {r}/run/"));
        let full = format!("set -e\nH={}\nas_dev() {{ sh -c \"$1\"; }}\n{script}", home.display());
        let o = std::process::Command::new("sh").arg("-c").arg(&full).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read_link(home.join(".pt/context.md")).unwrap(), Path::new(agent_context::FILE));
        let ms = std::fs::read_to_string(root.join(MANAGED_SETTINGS_PATH.trim_start_matches('/'))).unwrap();
        assert_eq!(ms, format!("{MANAGED_SETTINGS}\n"));
        let oc = std::fs::read_to_string(root.join(OPENCODE_SYSTEM_PATH.trim_start_matches('/'))).unwrap();
        assert_eq!(oc, format!("{OPENCODE_SYSTEM}\n"));
        assert!(root.join("run/pt").is_dir());
        // Twice is the same; a user's own file at the link's place stays.
        std::fs::remove_file(home.join(".pt/context.md")).unwrap();
        std::fs::write(home.join(".pt/context.md"), "mine\n").unwrap();
        let o = std::process::Command::new("sh").arg("-c").arg(&full).output().unwrap();
        assert!(o.status.success());
        assert_eq!(std::fs::read_to_string(home.join(".pt/context.md")).unwrap(), "mine\n");
    }

    #[test]
    fn pointer_blocks_are_marked_idempotent_and_keep_the_users_text() {
        let mine = "# My Codex rules\n\nBe terse.\n";
        let once = with_pointer(mine);
        assert!(once.starts_with(mine) && once.ends_with(&pointer_block()), "{once}");
        assert_eq!(with_pointer(&once), once, "a second write changes nothing");
        assert_eq!(strip_pointer(&once), mine);
        // An older block's text in the middle is replaced by the current one at the end.
        let old = format!("a\n\n{POINTER_BEGIN}\nold words\n{POINTER_END}\nb\n");
        let up = with_pointer(&old);
        assert!(!up.contains("old words") && up.matches(POINTER_BEGIN).count() == 1 && up.starts_with("a\nb\n"), "{up}");
        assert_eq!(with_pointer(""), pointer_block());
        assert_eq!(strip_pointer(&pointer_block()), "");
        let half = format!("x\n{POINTER_BEGIN}\nno end\n");
        assert_eq!(strip_pointer(&half), half, "a half block is the user's");
    }

    #[test]
    fn pointers_go_where_each_agent_reads_and_only_for_agents_set_up() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        assert!(write_pointers(h).unwrap().is_empty(), "no agent dirs: nothing written");
        std::fs::create_dir_all(h.join(".codex")).unwrap();
        std::fs::create_dir_all(h.join(".pi/agent")).unwrap();
        std::fs::write(h.join(".codex/AGENTS.override.md"), "override\n").unwrap();
        std::fs::write(h.join(".pi/agent/CLAUDE.md"), "pi rules\n").unwrap();
        let w = write_pointers(h).unwrap();
        assert_eq!(w, [h.join(".codex/AGENTS.override.md"), h.join(".pi/agent/CLAUDE.md")]);
        assert!(!h.join(".codex/AGENTS.md").exists());
        assert!(write_pointers(h).unwrap().is_empty(), "idempotent");
        assert_eq!(remove_pointers(h).len(), 2);
        assert_eq!(std::fs::read_to_string(h.join(".codex/AGENTS.override.md")).unwrap(), "override\n");
        assert_eq!(std::fs::read_to_string(h.join(".pi/agent/CLAUDE.md")).unwrap(), "pi rules\n");
    }

    /// R25: onboarding's agent starts while the home uploads. A pointer
    /// written into a Codex file that has not arrived yet would be the whole
    /// file, and the box's commit would put it over the user's uploaded one.
    #[test]
    fn pointers_wait_for_the_home_upload_and_then_keep_the_users_text() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        // Part of ~/.codex is on the box; AGENTS.md is still on its way.
        std::fs::create_dir_all(h.join(".codex/sessions")).unwrap();
        std::fs::create_dir_all(h.join(".pi/agent")).unwrap();
        let r = refresh_home(h, true);
        assert!(r.pointers.is_empty() && r.linked);
        assert!(!h.join(".codex/AGENTS.md").exists() && !h.join(".pi/agent/AGENTS.md").exists(), "nothing written while the upload is pending");
        // The upload arrives (the pull), then onboarding releases the hold.
        std::fs::write(h.join(".codex/AGENTS.md"), "# codex e2e x\n").unwrap();
        std::fs::write(h.join(".pi/agent/AGENTS.md"), "# pi e2e x\n").unwrap();
        let w = write_pointers(h).unwrap();
        assert_eq!(w.len(), 2);
        for (f, mine) in [(".codex/AGENTS.md", "# codex e2e x\n"), (".pi/agent/AGENTS.md", "# pi e2e x\n")] {
            let t = std::fs::read_to_string(h.join(f)).unwrap();
            assert!(t.starts_with(mine) && t.matches(POINTER_BEGIN).count() == 1, "{f}: {t}");
        }
    }

    #[test]
    fn an_explicit_agent_gets_its_block_even_before_its_first_run() {
        use crate::skill::Agent;
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        assert!(write_pointers_for(h, &[Agent::Codex], false).unwrap().is_empty());
        assert_eq!(write_pointers_for(h, &[Agent::Codex], true).unwrap(), [h.join(".codex/AGENTS.md")]);
        assert!(!h.join(".pi").exists(), "only the agent asked for");
        assert!(write_pointers_for(h, &[Agent::Claude, Agent::Opencode], true).unwrap().is_empty(), "their context comes from /etc on the box");
        let t = std::fs::read_to_string(h.join(".codex/AGENTS.md")).unwrap();
        assert!(t.contains("distributed computer") && t.contains("~/.pt/context.md") && t.contains("`ptxp` skill"));
    }

    #[test]
    fn the_hold_and_release_scripts_are_shell() {
        for s in [hold_script(true), hold_script(false), release_script()] {
            let o = std::process::Command::new("sh").arg("-n").arg("-c").arg(&s).output().unwrap();
            assert!(o.status.success(), "{s}: {}", String::from_utf8_lossy(&o.stderr));
            assert!(s.contains(HOME_PENDING));
        }
        assert!(release_script().contains("skill install") && release_script().starts_with("rm -f "));
    }

    #[test]
    fn refresh_home_installs_the_skill_points_and_links() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        std::fs::create_dir_all(h.join(".codex/skills/ptxp")).unwrap();
        std::fs::write(h.join(".codex/skills/ptxp/SKILL.md"), crate::skill::SKILL_MD).unwrap();
        std::fs::write(h.join(".codex/AGENTS.md"), "mine\n").unwrap();
        let r = refresh_home(h, false);
        assert_eq!(r.skill.installed.len(), 2);
        assert_eq!(r.skill.removed, [h.join(".codex/skills/ptxp")]);
        assert_eq!(r.pointers, [h.join(".codex/AGENTS.md")]);
        assert!(r.linked && std::fs::read_link(h.join(".pt/context.md")).unwrap() == Path::new(agent_context::FILE));
        let again = refresh_home(h, false);
        assert!(again.pointers.is_empty() && !again.linked && again.skill.removed.is_empty());
        // Uninstall takes the copies and the blocks; the user's text stays.
        crate::skill::uninstall_locally(h);
        assert_eq!(std::fs::read_to_string(h.join(".codex/AGENTS.md")).unwrap(), "mine\n");
        assert!(!h.join(".claude/skills/ptxp").exists() && !h.join(".agents/skills/ptxp").exists());
    }

    #[test]
    fn check_context_finds_a_broken_managed_file_and_a_stale_context() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("home/dev");
        let now = std::time::SystemTime::now();
        let ms = root.join(MANAGED_SETTINGS_PATH.trim_start_matches('/'));
        std::fs::create_dir_all(ms.parent().unwrap()).unwrap();
        std::fs::write(&ms, "{\"hooks\": {\"SessionStart\": [}").unwrap();
        let f = check_context(root, &home, now);
        assert!(!f[0].ok && f[0].detail.contains("does not parse"), "{f:?}");
        assert!(!f[1].ok && f[1].detail.contains("missing"));
        assert!(!f[2].ok && !f[3].ok);
        std::fs::write(&ms, MANAGED_SETTINGS).unwrap();
        let oc = root.join(OPENCODE_SYSTEM_PATH.trim_start_matches('/'));
        std::fs::create_dir_all(oc.parent().unwrap()).unwrap();
        std::fs::write(&oc, OPENCODE_SYSTEM).unwrap();
        let ctx = root.join("run/pt/context.md");
        std::fs::create_dir_all(ctx.parent().unwrap()).unwrap();
        std::fs::write(&ctx, "# PTXP box context\n").unwrap();
        crate::skill::install_locally(&home).unwrap();
        link_context(&home, &ctx).unwrap();
        let f = check_context(root, &home, now);
        assert!(f.iter().all(|x| x.ok), "{f:?}");
        let f = check_context(root, &home, now + std::time::Duration::from_secs(600));
        assert!(!f[2].ok && f[2].detail.contains("not refreshing"), "{f:?}");
        let (ok, text) = summary(&f);
        assert!(!ok && text.lines().next().unwrap().starts_with("Box context:"));
    }

    #[test]
    fn plaintext_tokens_are_named_never_shown() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let put = |rel: &str, text: &str| {
            let p = h.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        };
        put(
            ".config/opencode/opencode.jsonc",
            &format!("{{\n  // my MCP servers\n  \"mcp\": {{ \"github\": {{ \"type\": \"remote\", \"headers\": {{ \"Authorization\": \"Bearer {secret}\" }} }},\n    \"linear\": {{ \"headers\": {{ \"Authorization\": \"Bearer {{env:LINEAR_TOKEN}}\" }} }}, }},\n  /* theme */ \"theme\": \"system\",\n}}\n"),
        );
        put(".claude.json", &format!("{{\"mcpServers\": {{\"x\": {{\"env\": {{\"API_KEY\": \"0123456789abcdef0123\", \"DEBUG\": \"1\", \"HOME_DIR\": \"/home/dev/projects/very/long\"}}}}}}, \"projects\": {{\"/home/dev/code\": {{\"allowedTools\": []}}}}, \"oauthAccount\": {{\"emailAddress\": \"a@b.c\"}}, \"userID\": \"{secret}x\"}}"));
        put(".codex/config.toml", "model = \"gpt-5\"\n[mcp_servers.gh]\ncommand = \"gh-mcp\"\nbearer_token = \"abcdefghijklmnop1234\"\n[mcp_servers.gh.env]\nGITHUB_TOKEN = \"${GITHUB_TOKEN}\"\n");
        put(".pi/agent/models.json", "{\"providers\": {\"openrouter\": {\"apiKey\": \"OPENROUTER_API_KEY\", \"baseUrl\": \"https://openrouter.ai/api/v1\"}, \"x\": {\"apiKey\": \"!op read op://v/x/key\"}}}");
        put(".claude/settings.json", "{\"env\": {\"MAX_THINKING_TOKENS\": \"31999\", \"ANTHROPIC_AUTH_TOKEN\": \"sk-ant-api03-abcdefghijklmnopqrstuvwxyz\"}}");
        let t = plaintext_tokens(h);
        assert_eq!(
            t,
            [
                "~/.claude.json: mcpServers.x.env.API_KEY",
                "~/.claude.json: userID",
                "~/.claude/settings.json: env.ANTHROPIC_AUTH_TOKEN",
                "~/.codex/config.toml: mcp_servers.gh.bearer_token",
                "~/.config/opencode/opencode.jsonc: mcp.github.headers.Authorization",
            ],
            "{t:?}"
        );
        let all = format!("{t:?}{:?}", check_tokens(h));
        assert!(!all.contains("abcdefghijklmnop") && !all.contains("0123456789abcdef"), "names only, never a value");
        assert!(check_tokens(h)[0].detail.starts_with("5 plaintext tokens: ~/.claude.json: mcpServers"));
        let clean = tempfile::tempdir().unwrap();
        assert!(check_tokens(clean.path())[0].ok);
    }

    #[test]
    fn token_heuristics() {
        assert!(looks_like_token("Authorization", "Bearer abcdefghijklmnopqrstuvwxyz"));
        assert!(looks_like_token("x-api-key", "abcdefghijklmnop1234")); // gitleaks:allow (fake fixture)
        assert!(looks_like_token("url", "https://x.dev/sse?token=ghp_abcdefghijklmnopqrstuvwxyz0123")); // gitleaks:allow (fake fixture)
        assert!(looks_like_token("anything", "AKIAABCDEFGHIJKLMNOP")); // gitleaks:allow (fake fixture)
        for (k, v) in [("Authorization", "Bearer ${TOKEN}"), ("apiKey", "{env:KEY}"), ("token", "$GITHUB_TOKEN"), ("tokenLimit", "auto"), ("password", "short"), ("auth_url", "https://example.com/oauth/authorize"), ("credentialsFile", "/home/dev/.config/creds.json"), ("token", "op://vault/item/field"), ("model", "claude-opus-4-6-20260101")] {
            assert!(!looks_like_token(k, v), "{k}={v}");
        }
        assert_eq!(strip_jsonc("{\"a\": \"// not a comment\", /* x */ \"b\": [1, 2,],}"), "{\"a\": \"// not a comment\",  \"b\": [1, 2]}");
        let j: serde_json::Value = serde_json::from_str(&strip_jsonc("{\"a\": 1, // last\n /* c */ }")).unwrap();
        assert_eq!(j["a"], 1);
    }
}
