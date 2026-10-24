//! Moving this computer onto Platinum. Port of
//! packages/cli/src/commands/box/{scan,migrate}.ts.
//!
//! Home: each chosen kind's files go to the home volume at the same path
//! relative to `$HOME` (the volume root). Text configs have the local home
//! path rewritten to /home/dev. Values (keychain, `gh auth token`) are read
//! in-process only after the user said yes to that kind, and never leave as
//! a command argument.
//!
//! Repos: the box clones from the remote (datacenter bandwidth), then gets
//! only what the remote lacks: a bundle of local-only commits, the
//! uncommitted diff, untracked files, ignored env-like files. Nothing heavy
//! (node_modules, builds) moves.
#![allow(unused_variables, dead_code)] // skeleton: remove once implemented

use std::path::{Path, PathBuf};

pub use kinds::{Found, HistoryWindow, Kind, KindId};
pub use repos::RepoPlan;

// ── what can move ────────────────────────────────────────────────────────────

pub mod kinds {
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
            todo!()
        }
        pub fn parse(s: &str) -> Option<KindId> {
            KindId::ALL.into_iter().find(|k| k.as_str() == s)
        }
    }

    /// A file or tree under `$HOME` (`rel`), landing at `to` (default the same).
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct PathItem {
        pub rel: &'static str,
        pub to: Option<&'static str>,
    }

    /// A value produced in-process, written to the volume as a file.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum GenSource {
        /// `security find-generic-password -s <service> -w` (macOS).
        Keychain(&'static str),
        /// `gh auth token` + `gh api user` → a hosts.yml.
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
        /// Agents and logins on; heavier or riskier things ask.
        pub default_on: bool,
        pub secret: bool,
        pub paths: Vec<PathItem>,
        pub generated: Vec<Generated>,
        /// Below these names nothing is copied (caches, builds, machine state).
        pub skip: Vec<&'static str>,
        /// Session history prefixes: move only inside the window; `memory/` always moves.
        pub history: Vec<&'static str>,
        pub note: Option<&'static str>,
    }

    /// The registry for `os` (`macos` maps Vercel and wrangler from ~/Library).
    pub fn registry(os: &str) -> Vec<Kind> {
        todo!()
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
        /// `30`, `all`, `none`.
        pub fn parse(s: &str) -> Option<HistoryWindow> {
            todo!()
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
}

// ── scan ─────────────────────────────────────────────────────────────────────

pub mod scan {
    use super::kinds::{Found, HistoryWindow, Kind};
    use std::path::Path;

    /// Every kind with something present under `home`, walked in parallel
    /// (one thread per kind) with presence probes alongside. Probes are
    /// local and never read a value: `security find-generic-password` without
    /// `-w`, `gh auth token` exit status (no network). Budget: 20k files < 1 s.
    pub fn scan(home: &Path, window: HistoryWindow) -> Vec<Found> {
        todo!()
    }

    /// Does `rel` (inside a kind's tree) move under the window?
    pub fn keep_file(kind: &Kind, rel: &str, mtime_ms: u64, now_ms: u64, window: HistoryWindow) -> bool {
        todo!()
    }

    /// Every regular file of `kind` that moves: (absolute source, volume path, size, mode, mtime ms).
    /// Symlinks are not followed.
    pub fn walk_kind(home: &Path, kind: &Kind, window: HistoryWindow, visit: &mut dyn FnMut(&Path, &str, u64, u32, u64)) {
        todo!()
    }
}

// ── portable configs ─────────────────────────────────────────────────────────

/// Pure transforms of local configs into ones that work on a box.
pub mod portable {
    /// A `.gitconfig` that keeps identity, aliases and behaviour and drops every
    /// line naming this machine (credential/difftool/mergetool sections,
    /// osxkeychain, /Users/, /opt/homebrew, 1Password signing, GUI tools),
    /// then routes GitHub ssh URLs over https (gh is the credential helper).
    pub fn gitconfig(text: &str) -> String {
        todo!()
    }

    /// `alias` and `export X=` lines from the given rc texts, without macOS
    /// paths, Homebrew, GUI apps, PATH/*_HOME and anything named like a
    /// secret; deduplicated. None when nothing is left.
    pub fn aliases(texts: &[&str], hostname: &str) -> Option<String> {
        todo!()
    }

    /// The gh hosts.yml for a login.
    pub fn gh_hosts(login: &str, token: &str) -> String {
        todo!()
    }

    /// `local_home/x` → `/home/dev/x` (and a bare `local_home`).
    pub fn rewrite_home(text: &str, local_home: &str) -> String {
        todo!()
    }

    /// Configs whose home paths get rewritten (by name; ≤ 4 MiB).
    pub fn is_text_config(path: &str) -> bool {
        todo!()
    }
}

/// Values for generated items, read only after the user said yes.
pub mod collect {
    use super::kinds::Generated;
    use std::path::Path;

    pub fn read(g: &Generated, home: &Path) -> Option<Vec<u8>> {
        todo!()
    }
}

// ── agents ───────────────────────────────────────────────────────────────────

pub mod agents {
    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "lowercase")]
    pub enum AgentId {
        Claude,
        Codex,
        Opencode,
        Pi,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
    pub struct Agent {
        pub id: AgentId,
        pub bin: &'static str,
        pub label: &'static str,
        /// Where it looks for skills, under $HOME.
        pub skills_dir: &'static str,
    }

    pub const AGENTS: [Agent; 4] = [
        Agent { id: AgentId::Claude, bin: "claude", label: "Claude Code", skills_dir: ".claude/skills" },
        Agent { id: AgentId::Codex, bin: "codex", label: "Codex", skills_dir: ".codex/skills" },
        Agent { id: AgentId::Opencode, bin: "opencode", label: "opencode", skills_dir: ".config/opencode/skills" },
        Agent { id: AgentId::Pi, bin: "pi", label: "pi", skills_dir: ".pi/agent/skills" },
    ];

    /// The agents on PATH, in [`AGENTS`] order (a PATH scan, no subprocess).
    pub fn local() -> Vec<Agent> {
        todo!()
    }
}

// ── home ─────────────────────────────────────────────────────────────────────

pub mod home {
    use super::kinds::{Found, HistoryWindow};
    use ptxp_api::Ctx;
    use ptxp_ui::Sink;

    #[derive(Clone, Debug, PartialEq, serde::Serialize)]
    pub struct HomeReport {
        pub kind: String,
        pub files: u64,
        pub bytes: u64,
    }

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct HomeResult {
        pub kinds: Vec<HomeReport>,
        /// Bytes the volume did not have already.
        pub uploaded_bytes: u64,
        pub ms: u64,
    }

    /// All chosen kinds in ONE upload (one plan, one commit, blocks in
    /// parallel), configs rewritten, generated values read in-process.
    pub async fn migrate(ctx: &Ctx, chosen: &[Found], window: HistoryWindow, sink: &dyn Sink) -> anyhow::Result<HomeResult> {
        todo!()
    }
}

// ── the manifest ─────────────────────────────────────────────────────────────

pub mod manifest {
    use ptxp_api::volumes::Volume;
    use serde_json::Value;

    /// `/.pt/manifest.json` on the home volume (docs/internal/ptxp.md "The home volume").
    #[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct Manifest {
        pub version: u32,
        pub created_at: String,
        pub updated_at: String,
        pub source: Source,
        #[serde(default)]
        pub imported: Vec<Imported>,
        #[serde(default)]
        pub repos: Vec<RepoEntry>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub default_agent: Option<String>,
        /// Keys this version does not know, kept.
        #[serde(flatten)]
        pub rest: serde_json::Map<String, Value>,
    }

    #[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct Source {
        pub hostname: String,
        pub os: String,
        pub user: String,
    }

    impl Source {
        pub fn here() -> Source {
            todo!()
        }
    }

    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct Imported {
        pub kind: String,
        pub paths: Vec<String>,
        #[serde(default)]
        pub files: u64,
        #[serde(default)]
        pub bytes: u64,
        pub at: String,
    }

    #[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
    pub struct RepoEntry {
        pub name: String,
        pub remote: Option<String>,
        pub branch: String,
        #[serde(rename = "box", default)]
        pub box_name: String,
        #[serde(default)]
        pub dest: String,
        #[serde(default)]
        pub dirty_files: u64,
        #[serde(default)]
        pub moved_at: String,
    }

    pub async fn read(vol: &Volume) -> anyhow::Result<Option<Manifest>> {
        todo!()
    }

    /// Read (or start), patch, stamp `updated_at`, write.
    pub async fn update(vol: &Volume, patch: impl FnOnce(&mut Manifest) + Send) -> anyhow::Result<Manifest> {
        todo!()
    }
}

// ── repositories ─────────────────────────────────────────────────────────────

pub mod repos {
    use ptxp_api::boxes::DevBox;
    use ptxp_api::exec::ExecResult;
    use ptxp_api::Ctx;
    use ptxp_ui::Sink;
    use std::path::{Path, PathBuf};

    /// One repository (or linked worktree) to move.
    #[derive(Clone, Debug, PartialEq, serde::Serialize)]
    pub struct RepoPlan {
        #[serde(skip)]
        pub path: PathBuf,
        /// A linked worktree: the box path of its main repo, which moves first.
        pub worktree_of: Option<String>,
        pub name: String,
        /// `/work/<path relative to the chosen folder's parent>`.
        pub dest: String,
        pub remote: Option<String>,
        pub branch: String,
        pub head: String,
        /// Commits on local branches that no remote-tracking ref has.
        pub local_only_commits: u64,
        /// Tracked files changed (`git status --porcelain --untracked-files=no`).
        pub dirty: u64,
        pub untracked: Vec<String>,
        /// Ignored files that are configuration (`.env*`, `*.local`, …), < 1 MiB.
        pub env_files: Vec<String>,
    }

    /// Git repositories at or below `root` (`.git` a directory), not inside a
    /// repo, node_modules or dot dirs, `depth` levels down.
    pub fn find_repos(root: &Path, depth: usize) -> Vec<PathBuf> {
        todo!()
    }

    /// Linked worktrees of `main` that live under `root`.
    pub fn find_worktrees(main: &Path, root: &Path) -> Vec<PathBuf> {
        todo!()
    }

    /// Plans for every repo under `root`, mains first, then (with
    /// `worktrees`) their worktrees. Repos are planned in parallel.
    pub fn plan_folder(root: &Path, worktrees: bool) -> Vec<RepoPlan> {
        todo!()
    }

    pub fn plan_repo(path: &Path, base: &Path) -> RepoPlan {
        todo!()
    }

    /// Never moves: build output, dependencies, caches, `.git`.
    pub fn is_heavy(rel: &str) -> bool {
        todo!()
    }

    /// An ignored file worth bringing: `.env`, `.env.*`, `.dev.vars`, `*.local`,
    /// `*.local.*`, `.npmrc`, `.tool-versions`, `.mise.toml`, `.secret(s)`.
    pub fn keeps_ignored(rel: &str) -> bool {
        todo!()
    }

    #[derive(Clone, Debug, serde::Serialize)]
    pub struct RepoReport {
        pub name: String,
        pub dest: String,
        pub stage_ms: u64,
        pub restore_ms: u64,
        pub staged_bytes: u64,
        pub result: ExecResult,
    }

    /// Stage the local state on the home volume (`/.pt/transfer/<name>-<t>`),
    /// attach a fresh read-only mount of the home for the copy (a running
    /// private mount does not see new commits), rebuild under /work as dev,
    /// then detach (no commit) and remove the stage.
    pub async fn move_repo(ctx: &Ctx, b: &DevBox, plan: &RepoPlan, sink: &dyn Sink) -> anyhow::Result<RepoReport> {
        todo!()
    }

    /// The box-side rebuild for `plan`, reading the stage at `stage_dir`.
    pub fn restore_script(plan: &RepoPlan, stage_dir: &str) -> String {
        todo!()
    }

    /// Claude Code keys project memory by absolute path with `/` and `.` as `-`.
    pub fn claude_project_key(path: &str) -> String {
        path.replace(['/', '.'], "-")
    }

    /// One move for [`rekey`]: the local path, and where it landed.
    #[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
    pub struct Moved {
        pub from: PathBuf,
        pub to: String,
    }

    /// Re-key Claude Code's `~/.claude/projects/<key>` and `.claude.json`
    /// `projects` entries from the local paths to the box paths.
    pub async fn rekey(ctx: &Ctx, b: &DevBox, moves: &[Moved]) -> anyhow::Result<ExecResult> {
        todo!()
    }
}

/// `~/` expanded against `home`, resolved (not through symlinks).
pub fn resolve_folder(s: &str, home: &Path) -> PathBuf {
    todo!()
}

#[cfg(test)]
mod tests {
    use super::kinds::KindId;

    #[test]
    fn project_keys_match_claude_code() {
        assert_eq!(super::repos::claude_project_key("/home/dev/.x/y"), "-home-dev--x-y");
        assert_eq!(KindId::ALL.len(), 14);
    }
}
