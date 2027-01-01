//! What can move: one registry entry per kind, naming the files it brings
//! (relative to `$HOME`, which is also the volume root) and the values it
//! produces in-process (keychain, gh). Detection never reads a value.

/// One registry entry per kind, in onboarding order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KindId {
    Claude,
    Codex,
    Opencode,
    Pi,
    Gh,
    Git,
    Aws,
    Gcloud,
    Npm,
    Vercel,
    Cloudflare,
    Supabase,
    Shell,
    Desktop,
}

impl KindId {
    pub const ALL: [KindId; 14] = [
        KindId::Claude, KindId::Codex, KindId::Opencode, KindId::Pi, KindId::Gh, KindId::Git, KindId::Aws,
        KindId::Gcloud, KindId::Npm, KindId::Vercel, KindId::Cloudflare, KindId::Supabase, KindId::Shell,
        KindId::Desktop,
    ];
    pub fn as_str(&self) -> &'static str {
        match self {
            KindId::Claude => "claude",
            KindId::Codex => "codex",
            KindId::Opencode => "opencode",
            KindId::Pi => "pi",
            KindId::Gh => "gh",
            KindId::Git => "git",
            KindId::Aws => "aws",
            KindId::Gcloud => "gcloud",
            KindId::Npm => "npm",
            KindId::Vercel => "vercel",
            KindId::Cloudflare => "cloudflare",
            KindId::Supabase => "supabase",
            KindId::Shell => "shell",
            KindId::Desktop => "desktop",
        }
    }
    pub fn parse(s: &str) -> Option<KindId> {
        KindId::ALL.into_iter().find(|k| k.as_str() == s)
    }
}

impl std::fmt::Display for KindId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A file or tree under `$HOME` (`rel`), landing at `to` (default the same).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PathItem {
    pub rel: &'static str,
    pub to: Option<&'static str>,
}

impl PathItem {
    pub fn dst(&self) -> &'static str {
        self.to.unwrap_or(self.rel)
    }
}

const fn p(rel: &'static str) -> PathItem {
    PathItem { rel, to: None }
}
const fn moved(rel: &'static str, to: &'static str) -> PathItem {
    PathItem { rel, to: Some(to) }
}

/// A value produced in-process, written to the volume as a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenSource {
    /// `security find-generic-password -s <service> -w` (macOS).
    Keychain(&'static str),
    /// `gh auth token` + the login → a hosts.yml.
    GhHosts,
    /// `~/.gitconfig` without this machine's helpers ([`super::portable::gitconfig`]).
    Gitconfig,
    /// Portable aliases and exports ([`super::portable::aliases`]).
    Aliases,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Generated {
    pub to: &'static str,
    pub mode: u32,
    pub source: GenSource,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Kind {
    pub id: KindId,
    pub label: &'static str,
    /// Moves without being picked (every kind found does: spec R2, "Decisions").
    pub default_on: bool,
    pub secret: bool,
    pub paths: Vec<PathItem>,
    pub generated: Vec<Generated>,
    /// Paths (relative to a path item) below which nothing is copied: caches,
    /// builds, machine state. `**/name` skips that name at any depth.
    pub skip: Vec<&'static str>,
    /// Session history prefixes: move only inside the window; `memory/` always moves.
    pub history: Vec<&'static str>,
    /// Directories whose symlinked entries are copied as their targets.
    /// Skills are usually symlinks into a repo or ~/.agents; without this a
    /// box would get none of them.
    pub follow: Vec<&'static str>,
    pub note: Option<&'static str>,
}

/// The registry for `os` (`macos`/`darwin` maps Vercel and wrangler from ~/Library).
pub fn registry(os: &str) -> Vec<Kind> {
    let mac = matches!(os, "macos" | "darwin");
    let kind = |id, label, default_on, secret, paths| Kind {
        id,
        label,
        default_on,
        secret,
        paths,
        generated: vec![],
        skip: vec![],
        history: vec![],
        follow: vec![],
        note: None,
    };
    vec![
        Kind {
            generated: vec![Generated { to: ".claude/.credentials.json", mode: 0o600, source: GenSource::Keychain("Claude Code-credentials") }],
            skip: vec!["shell-snapshots", "statsig", "ide", "local", "debug", "todos", "paste-cache", "session-env", "telemetry", "chrome", "daemon", "daemon.log"],
            history: vec!["projects", "jobs", "file-history", "transcripts"],
            follow: vec!["skills", "agents", "commands", "hooks", "rules", "plugins"],
            ..kind(KindId::Claude, "Claude Code: login, settings, skills, agents, memory, sessions", true, true, vec![p(".claude"), p(".claude.json")])
        },
        Kind {
            skip: vec!["log", "tmp", "packages", ".tmp"],
            history: vec!["sessions", "archived_sessions", "artifacts"],
            follow: vec!["skills", "prompts"],
            ..kind(KindId::Codex, "Codex: login, config, AGENTS.md, prompts, sessions", true, true, vec![p(".codex")])
        },
        Kind {
            follow: vec!["skills", "skill", "agent", "command"],
            ..kind(KindId::Opencode, "opencode: login and config", true, true, vec![p(".config/opencode"), p(".local/share/opencode/auth.json")])
        },
        Kind {
            skip: vec!["sessions-cache"],
            history: vec!["agent/sessions"],
            follow: vec!["agent/skills", "agent/prompts"],
            ..kind(KindId::Pi, "pi: login and config", true, true, vec![p(".pi")])
        },
        Kind {
            generated: vec![Generated { to: ".config/gh/hosts.yml", mode: 0o600, source: GenSource::GhHosts }],
            ..kind(KindId::Gh, "GitHub: your gh login (also git push/pull over https)", true, true, vec![])
        },
        Kind {
            generated: vec![Generated { to: ".gitconfig", mode: 0o644, source: GenSource::Gitconfig }],
            ..kind(KindId::Git, "git: identity, aliases, global ignore", true, false, vec![p(".gitignore_global"), p(".config/git/ignore")])
        },
        Kind { skip: vec!["cli/cache"], ..kind(KindId::Aws, "AWS: config, credentials, SSO cache", true, true, vec![p(".aws")]) },
        Kind {
            skip: vec!["logs", "virtenv"],
            ..kind(KindId::Gcloud, "Google Cloud: gcloud config and logins", true, true, vec![p(".config/gcloud")])
        },
        kind(KindId::Npm, "npm: registry tokens (~/.npmrc)", true, true, vec![p(".npmrc")]),
        kind(
            KindId::Vercel,
            "Vercel CLI login",
            true,
            true,
            vec![if mac { moved("Library/Application Support/com.vercel.cli", ".local/share/com.vercel.cli") } else { p(".local/share/com.vercel.cli") }],
        ),
        kind(
            KindId::Cloudflare,
            "Cloudflare wrangler login",
            true,
            true,
            vec![if mac { moved("Library/Preferences/.wrangler/config", ".config/.wrangler/config") } else { p(".config/.wrangler/config") }],
        ),
        kind(KindId::Supabase, "Supabase CLI login", true, true, vec![p(".supabase/access-token")]),
        Kind {
            generated: vec![Generated { to: ".zshrc.local", mode: 0o644, source: GenSource::Aliases }],
            ..kind(KindId::Shell, "Shell: history, and your aliases into ~/.zshrc.local", true, false, vec![p(".zsh_history")])
        },
        Kind {
            skip: vec!["**/node_modules", "**/.git"],
            note: Some("copied, not moved: your local Desktop is untouched"),
            ..kind(KindId::Desktop, "Desktop: the files on your Desktop", true, false, vec![p("Desktop")])
        },
    ]
}

/// The OS this binary runs on, as [`registry`] takes it.
pub fn this_os() -> &'static str {
    std::env::consts::OS
}

/// Names never descended into, for every kind.
pub const DEFAULT_SKIP: &[&str] = &["node_modules", ".DS_Store", ".Trash", "Cache", "Caches", "cache", ".cache", "GPUCache", "Code Cache"];

/// Agent session history to move.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub enum HistoryWindow {
    All,
    None,
    Days(u32),
}

pub const DEFAULT_HISTORY: HistoryWindow = HistoryWindow::Days(30);

impl HistoryWindow {
    /// `30` (or `30d`), `all`, `none` (or `0`).
    pub fn parse(s: &str) -> Option<HistoryWindow> {
        let s = s.trim().to_ascii_lowercase();
        match s.as_str() {
            "all" => Some(HistoryWindow::All),
            "none" | "0" | "0d" => Some(HistoryWindow::None),
            _ => s.strip_suffix('d').unwrap_or(&s).parse::<u32>().ok().map(HistoryWindow::Days),
        }
    }
    /// Days as the TS CLI reported them: None = all, 0 = none.
    pub fn days(&self) -> Option<u32> {
        match self {
            HistoryWindow::All => None,
            HistoryWindow::None => Some(0),
            HistoryWindow::Days(d) => Some(*d),
        }
    }
}

impl Default for HistoryWindow {
    fn default() -> HistoryWindow {
        DEFAULT_HISTORY
    }
}

/// What one kind would bring. Reads no values.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Found {
    pub kind: KindId,
    pub label: &'static str,
    pub default_on: bool,
    pub secret: bool,
    pub files: u64,
    pub bytes: u64,
    /// Paths that exist, and generated items that would produce a value.
    pub present: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_round_trip_and_registry_is_complete() {
        for k in KindId::ALL {
            assert_eq!(KindId::parse(k.as_str()), Some(k));
            assert_eq!(serde_json::to_string(&k).unwrap(), format!("\"{}\"", k.as_str()));
        }
        assert_eq!(KindId::parse("nope"), None);
        for os in ["macos", "linux"] {
            let r = registry(os);
            assert_eq!(r.iter().map(|k| k.id).collect::<Vec<_>>(), KindId::ALL.to_vec());
        }
    }

    #[test]
    fn mac_maps_library_paths() {
        let mac = registry("macos");
        let v = mac.iter().find(|k| k.id == KindId::Vercel).unwrap();
        assert_eq!(v.paths[0].rel, "Library/Application Support/com.vercel.cli");
        assert_eq!(v.paths[0].dst(), ".local/share/com.vercel.cli");
        let lin = registry("linux");
        let w = lin.iter().find(|k| k.id == KindId::Cloudflare).unwrap();
        assert_eq!(w.paths[0].dst(), ".config/.wrangler/config");
        assert_eq!(registry("darwin"), mac);
    }

    #[test]
    fn history_windows_parse() {
        assert_eq!(HistoryWindow::parse("30"), Some(HistoryWindow::Days(30)));
        assert_eq!(HistoryWindow::parse("7d"), Some(HistoryWindow::Days(7)));
        assert_eq!(HistoryWindow::parse("ALL"), Some(HistoryWindow::All));
        assert_eq!(HistoryWindow::parse("none"), Some(HistoryWindow::None));
        assert_eq!(HistoryWindow::parse("0"), Some(HistoryWindow::None));
        assert_eq!(HistoryWindow::parse("-1"), None);
        assert_eq!(HistoryWindow::parse("soon"), None);
        assert_eq!(HistoryWindow::default().days(), Some(30));
    }
}
