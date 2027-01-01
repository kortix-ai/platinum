//! The shared `/work` (R27, docs/internal/ptxp.md "State model").
//!
//! When the org has node share (`GET /v1/volumes/limits` → `node_share:
//! true`) and the workspace volume exists, every box mounts it at `/work`
//! with `share: "node"` ([`ptxp_api::boxes::decide_work`]): one set of repos
//! and worktrees for every session on every box. What must not be shared
//! stays on each box's own disk, behind links in the volume that every box
//! resolves to its own path:
//!
//! | In `/work` | On this box |
//! |---|---|
//! | `.cache` (package stores, npm/bun/uv/go/turbo caches) | `/var/cache/pt` |
//! | `.data` (pt-postgres data dirs: one server per box) | `/var/lib/pt/data` |
//! | `.kortix` (the kortix CLI's worktree registry: ports, services) | `/var/lib/pt/kortix` |
//! | a repo's `.next`, `.turbo`, `target` (`ptxp work localize`) | `/var/cache/pt/build/…` |
//!
//! A link's target must exist on the box that follows it (Node's `mkdir -p`
//! through a dangling link fails with ENOENT, measured: node 22), so every
//! box creates the targets: box setup ([`work_script`]) and the agent's tick
//! ([`ensure_local_dirs`]) read `/work/.pt/local-dirs`.
//!
//! Worktrees are leased to one box ([`tick`]): `/work/.pt/leases/<key>.json`,
//! written by the box whose terminal sessions are in that worktree and
//! refreshed by its agent every 30 s; a lease without a heartbeat for
//! [`STALE_MS`] is free. Across nodes the files sync per file in about a
//! second, so two boxes can both write one in that window: the next tick
//! reads the winner and the other box sees it held (the box context and
//! `ptxp work leases` name the holder).
//!
//! Without node share `/work` stays each box's own disk, and status and the
//! box context say so. `ptxp work share` moves an existing box's `/work`
//! into the workspace once (`--dry-run` shows the plan).

use crate::cli::Global;
use crate::output::{json, out, Output};
use ptxp_api::boxes::{self, DevBox, Work, WorkLocal, WorkMount};
use ptxp_api::{exec, sandbox, spec, volumes, CliError, Ctx};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Box-local caches behind `/work/.cache`.
pub const CACHE_DIR: &str = "/var/cache/pt";
/// Box-local state behind `/work/.data`, `/work/.kortix`, and the old `/work` a migration keeps.
pub const LIB_DIR: &str = "/var/lib/pt";
/// Written by box setup: `shared` or `local`.
pub const MODE_FILE: &str = "/etc/pt-experience/work";
/// Under `/work`.
pub const LEASES: &str = ".pt/leases";
/// Under `/work`: one box-local directory per line that a link in the workspace points at.
pub const LOCAL_DIRS: &str = ".pt/local-dirs";
/// A lease without a heartbeat for this long is free (the agent beats every 30 s).
pub const STALE_MS: u64 = 120_000;
/// Where `ptxp work localize` puts a repo's build output on each box.
pub const BUILD_DIR: &str = "/var/cache/pt/build";

/// The links every shared `/work` has: name in `/work` → this box's path.
pub const LOCAL_LINKS: [(&str, &str); 3] = [(".cache", "/var/cache/pt"), (".data", "/var/lib/pt/data"), (".kortix", "/var/lib/pt/kortix")];

// ── box setup ────────────────────────────────────────────────────────────────

/// Box setup's part (root, idempotent, never fails the setup): when `/work`
/// is a mount (the workspace volume), the box-local targets, the three
/// links, the lease folder and every `local-dirs` target; then the mode
/// file. `PTXP_WORK_MOUNTED=1` stands in for the mount check (tests).
pub fn work_script() -> String {
    let links: String = LOCAL_LINKS.iter().map(|(n, t)| format!(" {n}:{t}")).collect();
    format!(
        r#"{scratch}# The shared /work (R27): caches, databases and the kortix CLI's state stay on this box.
if [ "$__scratch" = 1 ]; then
  echo scratch > {mode} 2>/dev/null || true
elif [ "${{PTXP_WORK_MOUNTED:-}}" = 1 ] || awk '$5=="/work"{{f=1}} END{{exit !f}}' /proc/self/mountinfo 2>/dev/null; then
  install -d -m 755 -o dev -g dev {cache} {lib} {lib}/data {lib}/kortix {build} 2>/dev/null || true
  for l in{links}; do
    n=${{l%%:*}}; t=${{l#*:}}
    [ -e "/work/$n" ] || [ -L "/work/$n" ] || ln -s "$t" "/work/$n" 2>/dev/null || true
  done
  install -d -m 755 -o dev -g dev /work/.pt /work/{leases} 2>/dev/null || true
  if [ -f /work/{dirs} ]; then
    while IFS= read -r d; do case "$d" in {build}/*) case "$d" in *..*) ;; *) install -d -o dev -g dev "$d" 2>/dev/null || true ;; esac ;; esac; done < /work/{dirs}
  fi
  echo shared > {mode} 2>/dev/null || true
else
  echo local > {mode} 2>/dev/null || true
fi
"#,
        cache = CACHE_DIR,
        lib = LIB_DIR,
        build = BUILD_DIR,
        leases = LEASES,
        dirs = LOCAL_DIRS,
        mode = MODE_FILE,
        scratch = scratch_script(),
    )
}

// ── the v2 layout: a scratch disk (ptxp-v2 P1) ──────────────────────────────

/// The scratch disk's folders (ptxp-v2 §2, "How rebuildable data gets onto
/// scratch"): never versioned, never replicated, rebuilt after a host loss.
pub const SCRATCH_CACHE: &str = "/scratch/cache";
pub const SCRATCH_STORE: &str = "/scratch/pnpm-store";
pub const SCRATCH_BUILD: &str = "/scratch/build";
pub const SCRATCH_TMP: &str = "/scratch/tmp";

/// Box setup's scratch part (root, idempotent, never fails the setup): when
/// `/scratch` is mounted (the platform's scratch disk), its folders and the
/// `/work/.cache` link every tool that names it follows. Sets `__scratch=1`
/// for the mode line after it. `PTXP_SCRATCH_MOUNTED=1` stands in for the
/// mount (tests).
///
/// Only what is truly rebuildable goes there: caches, the package store,
/// build output and temp files. Database data (pt-postgres, local Supabase)
/// and Docker's data root (its volumes hold those databases) stay on saved
/// disks: `/work/.data` on the work volume, `/var/lib/docker` on the machine
/// volume. A scratch disk is lost with its host, on a start elsewhere and
/// after 7 days stopped; a user's local database must not be (audit,
/// 2026-10-28).
pub fn scratch_script() -> String {
    format!(
        r#"# The v2 layout (ptxp-v2): caches and build output on the scratch disk, never saved.
__scratch=
if [ "${{PTXP_SCRATCH_MOUNTED:-}}" = 1 ] || awk '$5=="/scratch"{{f=1}} END{{exit !f}}' /proc/self/mountinfo 2>/dev/null; then
  __scratch=1
  install -d -m 755 -o dev -g dev {cache} {store} {build} 2>/dev/null || install -d -m 755 {cache} {store} {build} 2>/dev/null || true
  install -d -m 1777 {tmp} 2>/dev/null || true
  [ -e /work/.cache ] || [ -L /work/.cache ] || ln -s {cache} /work/.cache 2>/dev/null || true
fi
"#,
        cache = SCRATCH_CACHE,
        store = SCRATCH_STORE,
        build = SCRATCH_BUILD,
        tmp = SCRATCH_TMP,
    )
}

/// This box has the v2 layout's scratch disk (box setup wrote mode `scratch`).
pub fn scratch_here() -> bool {
    std::fs::read_to_string(MODE_FILE).is_ok_and(|m| m.trim() == "scratch")
}

/// Where localized build output goes on this box: the scratch disk under the
/// v2 layout, else [`BUILD_DIR`] on the machine volume.
pub fn build_dir() -> &'static str {
    if scratch_here() {
        SCRATCH_BUILD
    } else {
        BUILD_DIR
    }
}

/// For /etc/pt-experience/env-extra.sh: with a shared `/work`, the caches
/// named by their box-local path (the links resolve there too; this keeps
/// tools that resolve a cache path and compare devices honest). pnpm's
/// store is then on another filesystem than a repo's `node_modules`, so
/// pnpm copies instead of hard-linking (its `auto` import method falls
/// back by itself).
pub fn env_block() -> &'static str {
    r#"# The shared /work (R27): this box's caches (box setup writes the mode).
__w=; [ -r /etc/pt-experience/work ] && read -r __w < /etc/pt-experience/work
if [ "$__w" = shared ]; then
  export PTXP_WORK=shared XDG_CACHE_HOME=/var/cache/pt npm_config_cache=/var/cache/pt/npm BUN_INSTALL_CACHE_DIR=/var/cache/pt/bun
  export UV_CACHE_DIR=/var/cache/pt/uv PIP_CACHE_DIR=/var/cache/pt/pip TURBO_CACHE_DIR=/var/cache/pt/turbo MISE_CACHE_DIR=/var/cache/pt/mise
  export GOMODCACHE=/var/cache/pt/go/mod GOCACHE=/var/cache/pt/go/build
  export PNPM_STORE_DIR=/var/cache/pt/pnpm-store npm_config_store_dir=/var/cache/pt/pnpm-store
  export KORTIX_HOME=/var/lib/pt/kortix PT_POSTGRES_DATA=/var/lib/pt/data
elif [ "$__w" = scratch ]; then
  # The v2 layout: every cache, the one package store and temp files on the
  # scratch disk. Database data stays on the work volume (/work/.data, the
  # default) and Docker on the machine volume: both are saved.
  export PTXP_WORK=scratch XDG_CACHE_HOME=/scratch/cache npm_config_cache=/scratch/cache/npm BUN_INSTALL_CACHE_DIR=/scratch/cache/bun
  export UV_CACHE_DIR=/scratch/cache/uv PIP_CACHE_DIR=/scratch/cache/pip TURBO_CACHE_DIR=/scratch/cache/turbo MISE_CACHE_DIR=/scratch/cache/mise
  export GOMODCACHE=/scratch/cache/go/mod GOCACHE=/scratch/cache/go/build
  export PNPM_STORE_DIR=/scratch/pnpm-store npm_config_store_dir=/scratch/pnpm-store
  export TMPDIR=/scratch/tmp PYTHONPYCACHEPREFIX=/scratch/cache/pycache
  # The deps filesystem (placement.rs: XFS with reflink, where placed
  # node_modules, .venv and build output live): the stores that link into
  # them on the same filesystem, so installs clone instead of copying.
  if [ -d /scratch/deps/store ]; then
    export PNPM_STORE_DIR=/scratch/deps/store npm_config_store_dir=/scratch/deps/store
    export BUN_INSTALL_CACHE_DIR=/scratch/deps/bun UV_CACHE_DIR=/scratch/deps/uv UV_LINK_MODE=clone
  fi
else
  export PTXP_WORK=local
fi
unset __w
"#
}

// ── on a box ─────────────────────────────────────────────────────────────────

/// `/work` is a mount here (`/proc/self/mountinfo`'s fifth field).
pub fn mounted_in(mountinfo: &str, path: &str) -> bool {
    mountinfo.lines().any(|l| l.split(' ').nth(4) == Some(path))
}

/// This box's `/work` is the workspace volume.
pub fn shared_here() -> bool {
    std::fs::read_to_string("/proc/self/mountinfo").is_ok_and(|m| mounted_in(&m, spec::WORK))
}

/// The worktree (or repo) `cwd` is in: the nearest folder with a `.git`
/// (a folder or a worktree's file), under `work` and never `work` itself.
pub fn worktree_of(work: &Path, cwd: &Path) -> Option<PathBuf> {
    let mut p = cwd;
    loop {
        if p == work || !p.starts_with(work) {
            return None;
        }
        if p.join(".git").exists() {
            return Some(p.to_path_buf());
        }
        p = p.parent()?;
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Lease {
    /// The worktree, under `/work` (`/work/Projects/kortix/suna`).
    pub path: String,
    #[serde(rename = "box")]
    pub box_name: String,
    /// The terminal session that is in it (`tab-…`).
    pub session: String,
    /// Unix ms.
    pub acquired_at: u64,
    pub heartbeat_at: u64,
}

impl Lease {
    pub fn live(&self, now_ms: u64) -> bool {
        now_ms.saturating_sub(self.heartbeat_at) < STALE_MS
    }
}

/// `projects-kortix-suna-1a2b3c4d.json`: readable, and unique by a hash of the whole path.
pub fn lease_file_name(path: &str) -> String {
    let rel = path.trim_start_matches(spec::WORK).trim_matches('/');
    let mut slug: String = rel.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
    slug.truncate(80);
    let mut h: u32 = 0x811c_9dc5;
    for b in path.bytes() {
        h = (h ^ b as u32).wrapping_mul(0x0100_0193);
    }
    format!("{}-{h:08x}.json", slug.trim_matches('-'))
}

/// Every lease file under `work` (conflict copies the sync makes are not leases).
pub fn read_leases(work: &Path) -> Vec<Lease> {
    let Ok(rd) = std::fs::read_dir(work.join(LEASES)) else { return Vec::new() };
    let mut v: Vec<Lease> = rd
        .flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.ends_with(".json") && !n.starts_with('.') && !n.contains(" (conflict")
        })
        .filter_map(|e| std::fs::read(e.path()).ok())
        .filter_map(|b| serde_json::from_slice(&b).ok())
        .collect();
    v.sort_by(|a: &Lease, b: &Lease| a.path.cmp(&b.path));
    v
}

fn write_lease(work: &Path, l: &Lease) -> std::io::Result<()> {
    let dir = work.join(LEASES);
    std::fs::create_dir_all(&dir)?;
    let name = lease_file_name(&l.path);
    let tmp = dir.join(format!(".{name}.{}.tmp", l.box_name));
    std::fs::write(&tmp, serde_json::to_vec_pretty(l)?)?;
    std::fs::rename(&tmp, dir.join(name))
}

/// What one tick did.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Tick {
    /// Worktrees this box holds now.
    pub held: Vec<String>,
    /// Worktrees this box's sessions are in that another box holds.
    pub contested: Vec<Lease>,
    /// This box's leases it gave up (no session there any more).
    pub released: Vec<String>,
}

/// The leases for `me` from its sessions' working directories: a worktree a
/// session is in is taken (or refreshed) unless another box holds it live;
/// this box's leases on worktrees no session is in are released.
pub fn tick(work: &Path, me: &str, sessions: &[(String, String)], now_ms: u64) -> Tick {
    let mut want: BTreeMap<String, String> = BTreeMap::new();
    for (session, cwd) in sessions {
        if let Some(wt) = worktree_of(work, Path::new(cwd)) {
            want.entry(wt.to_string_lossy().into_owned()).or_insert_with(|| session.clone());
        }
    }
    let have: BTreeMap<String, Lease> = read_leases(work).into_iter().map(|l| (l.path.clone(), l)).collect();
    let mut t = Tick::default();
    for (path, session) in &want {
        match have.get(path) {
            Some(l) if l.box_name != me && l.live(now_ms) => t.contested.push(l.clone()),
            prev => {
                let acquired_at = prev.filter(|l| l.box_name == me).map_or(now_ms, |l| l.acquired_at);
                let l = Lease { path: path.clone(), box_name: me.into(), session: session.clone(), acquired_at, heartbeat_at: now_ms };
                if write_lease(work, &l).is_ok() {
                    t.held.push(path.clone());
                }
            }
        }
    }
    for (path, l) in &have {
        if l.box_name == me && !want.contains_key(path) && std::fs::remove_file(work.join(LEASES).join(lease_file_name(path))).is_ok() {
            t.released.push(path.clone());
        }
    }
    t
}

/// Remove the lease on `path` (whoever holds it). True when there was one.
pub fn release(work: &Path, path: &str) -> bool {
    std::fs::remove_file(work.join(LEASES).join(lease_file_name(path))).is_ok()
}

/// Every `local-dirs` target created on this box (the agent's tick; box
/// setup does the same as root). Only paths under [`BUILD_DIR`].
pub fn ensure_local_dirs(work: &Path) {
    let Ok(s) = std::fs::read_to_string(work.join(LOCAL_DIRS)) else { return };
    for d in s.lines().map(str::trim).filter(|d| (d.starts_with(&format!("{BUILD_DIR}/")) || d.starts_with(&format!("{SCRATCH_BUILD}/"))) && !d.contains("..")) {
        let _ = std::fs::create_dir_all(d);
    }
}

/// One link `ptxp work localize` makes.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct LocalLink {
    /// In the workspace (`/work/suna/apps/web/.next`).
    pub link: String,
    /// On each box (`/var/cache/pt/build/suna__apps__web/.next`).
    pub target: String,
    /// A real folder there now (build output: removed, each box rebuilds it).
    pub replaces: bool,
}

/// Build output in `repo` that each box keeps on its own disk: `.next` next
/// to a `next.config.*`, `.turbo` next to a `turbo.json` or a
/// `package.json`, `target` next to the repo's `Cargo.toml`. Folders up to
/// four deep; `node_modules`, `.git` and dot folders are not walked. A link
/// already there is left alone.
pub fn plan_localize(work: &Path, repo: &Path) -> Vec<LocalLink> {
    plan_localize_in(work, repo, build_dir(), scratch_here())
}

/// [`plan_localize`] with its box facts given: the build folder, and whether
/// `node_modules` goes there too (the v2 layout: a scratch disk, so the
/// dependency tree is never on the saved work volume; ptxp-v2 §2).
pub fn plan_localize_in(work: &Path, repo: &Path, build: &str, node_modules: bool) -> Vec<LocalLink> {
    let mut v = Vec::new();
    let rel_key = |d: &Path| -> String {
        let r = d.strip_prefix(work).unwrap_or(d).to_string_lossy().into_owned();
        r.trim_matches('/').replace('/', "__")
    };
    let mut stack = vec![(repo.to_path_buf(), 0usize)];
    while let Some((d, depth)) = stack.pop() {
        let has = |f: &str| d.join(f).is_file();
        let mut names: Vec<&str> = Vec::new();
        if ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"].iter().any(|f| has(f)) {
            names.push(".next");
        }
        if has("turbo.json") || has("package.json") {
            names.push(".turbo");
        }
        if depth == 0 && has("Cargo.toml") {
            names.push("target");
        }
        if node_modules && has("package.json") {
            names.push("node_modules");
        }
        for n in names {
            let link = d.join(n);
            if link.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
                continue;
            }
            v.push(LocalLink { link: link.to_string_lossy().into_owned(), target: format!("{build}/{}/{n}", rel_key(&d)), replaces: link.is_dir() });
        }
        if depth >= 4 {
            continue;
        }
        if let Ok(rd) = std::fs::read_dir(&d) {
            let mut subs: Vec<PathBuf> = rd
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter(|e| {
                    let n = e.file_name().to_string_lossy().into_owned();
                    !n.starts_with('.') && n != "node_modules" && n != "target" && n != "dist" && n != "build"
                })
                .map(|e| e.path())
                .collect();
            subs.sort();
            stack.extend(subs.into_iter().rev().map(|p| (p, depth + 1)));
        }
    }
    v.sort_by(|a, b| a.link.cmp(&b.link));
    v
}

/// Makes the links: the target here, a real folder removed, the link, the
/// target in `local-dirs` (every box makes it), and the link in the repo's
/// `.git/info/exclude` (git's `.next/` ignores a folder, not a link).
pub fn apply_localize(work: &Path, repo: &Path, links: &[LocalLink]) -> std::io::Result<()> {
    let manifest = work.join(LOCAL_DIRS);
    let mut have: BTreeSet<String> = std::fs::read_to_string(&manifest).unwrap_or_default().lines().map(String::from).collect();
    let excl = git_exclude(repo);
    let mut ex = excl.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
    for l in links {
        std::fs::create_dir_all(&l.target)?;
        let p = Path::new(&l.link);
        if l.replaces && p.is_dir() && !p.symlink_metadata()?.file_type().is_symlink() {
            std::fs::remove_dir_all(p)?;
        }
        std::os::unix::fs::symlink(&l.target, p)?;
        have.insert(l.target.clone());
        if let Ok(rel) = p.strip_prefix(repo) {
            let line = format!("/{}", rel.to_string_lossy());
            if !ex.lines().any(|x| x.trim() == line) {
                if !ex.is_empty() && !ex.ends_with('\n') {
                    ex.push('\n');
                }
                ex.push_str(&line);
                ex.push('\n');
            }
        }
    }
    if let Some(d) = manifest.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::write(&manifest, have.into_iter().map(|s| s + "\n").collect::<String>())?;
    if let Some(p) = excl {
        if let Some(d) = p.parent() {
            std::fs::create_dir_all(d)?;
        }
        std::fs::write(p, ex)?;
    }
    Ok(())
}

/// `<git common dir>/info/exclude` of `repo` (a worktree's `.git` file names its gitdir).
fn git_exclude(repo: &Path) -> Option<PathBuf> {
    let g = repo.join(".git");
    if g.is_dir() {
        return Some(g.join("info/exclude"));
    }
    let s = std::fs::read_to_string(&g).ok()?;
    let gitdir = PathBuf::from(s.trim().strip_prefix("gitdir:")?.trim());
    let gitdir = if gitdir.is_absolute() { gitdir } else { repo.join(gitdir) };
    let common = std::fs::read_to_string(gitdir.join("commondir")).ok().map(|c| {
        let c = PathBuf::from(c.trim());
        if c.is_absolute() {
            c
        } else {
            gitdir.join(c)
        }
    });
    Some(common.unwrap_or(gitdir).join("info/exclude"))
}

// ── the box context ──────────────────────────────────────────────────────────

/// What the context's workspace line is made from.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Here {
    pub shared: bool,
    /// From the limits (None: not asked or no answer).
    pub node_share: Option<bool>,
    pub volume: String,
    pub tick: Tick,
}

/// One bullet for `~/.pt/context.md`'s state model (after its `/work`
/// line): what stays on this box and the worktree leases, or why `/work` is
/// this box's own disk.
pub fn context_line(h: &Here) -> String {
    if h.shared {
        let mut s = format!(
            "`/work` is the workspace volume `{}` (node share). On this box only: `.cache`, `.data` (databases), `.kortix` and localized build output (`ptxp work localize`); installs and dev servers run per box. Worktree leases (`ptxp work leases`)",
            h.volume
        );
        s += &if h.tick.held.is_empty() { ": this box holds none".to_string() } else { format!(": this box holds {}", h.tick.held.join(", ")) };
        if !h.tick.contested.is_empty() {
            let who: Vec<String> = h.tick.contested.iter().map(|l| format!("{} (held by {})", l.path, l.box_name)).collect();
            s += &format!("; held by another box, so do not commit, rebase or check out there from this box: {}", who.join(", "));
        }
        s.push('.');
        s
    } else {
        let why = match h.node_share {
            Some(true) => "node share is on: `ptxp work share` on the computer moves it into the shared workspace",
            Some(false) => "node share is off for the org, so there is no shared workspace",
            None => "the shared workspace is not set up",
        };
        format!("`/work` is this box's own disk: {why}. Move work between boxes with git (push here, pull there) or `ptxp fork`.")
    }
}

/// The agent's tick on a box (every fleet read, 30 s): leases and local
/// targets when `/work` is shared; the bullet for the context.
/// `node_share` is the fleet read's answer from the limits.
pub async fn box_tick(node_share: Option<bool>) -> Option<String> {
    if !Path::new(spec::BOX_NAME_FILE).exists() {
        return None;
    }
    let me = ptxp_link::agent_context::box_name();
    let shared = shared_here();
    let mut h = Here { shared, node_share, volume: spec::work_volume(), ..Here::default() };
    if shared {
        let work = PathBuf::from(spec::WORK);
        h.tick = tokio::task::spawn_blocking(move || {
            ensure_local_dirs(&work);
            let sessions = ptxp_term::hold::list(&ptxp_term::hold::dir());
            tick(&work, &me, &sessions, now_ms())
        })
        .await
        .unwrap_or_default();
    }
    Some(context_line(&h))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

// ── the migration ────────────────────────────────────────────────────────────

/// One top-level entry of a box's `/work`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Entry {
    pub name: String,
    /// `d`, `f`, `l` (find's `%y`).
    pub kind: String,
    pub kb: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct SharePlan {
    /// Into the workspace.
    pub moves: Vec<Entry>,
    /// To this box's disk (`.cache` → /var/cache/pt, …).
    pub stays: Vec<Entry>,
    /// Already in the workspace (another box moved one by that name): left
    /// in the box's old `/work`, never merged or overwritten.
    pub conflicts: Vec<Entry>,
    pub move_kb: u64,
}

/// The plan, without I/O: `in_volume` is the workspace's top level now.
pub fn plan_share(entries: &[Entry], in_volume: &BTreeSet<String>) -> SharePlan {
    let mut p = SharePlan::default();
    for e in entries.iter().filter(|e| e.name != "lost+found") {
        if LOCAL_LINKS.iter().any(|(n, _)| *n == e.name) {
            p.stays.push(e.clone());
        } else if in_volume.contains(&e.name) {
            p.conflicts.push(e.clone());
        } else {
            p.move_kb += e.kb.unwrap_or(0);
            p.moves.push(e.clone());
        }
    }
    p
}

/// A box process whose working directory is under `/work`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Busy {
    pub pid: u32,
    pub comm: String,
    pub cwd: String,
}

/// The inventory exec's output: `e\t<kind>\t<kb>\t<name>`, `busy\t<pid>\t<comm>\t<cwd>`, `mounted=1`, `freekb=<n>`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Inventory {
    pub entries: Vec<Entry>,
    pub busy: Vec<Busy>,
    pub mounted: bool,
    pub free_kb: Option<u64>,
}

pub fn parse_inventory(out: &str) -> Inventory {
    let mut inv = Inventory::default();
    let mut kb: BTreeMap<String, u64> = BTreeMap::new();
    for l in out.lines() {
        let f: Vec<&str> = l.splitn(4, '\t').collect();
        match f.as_slice() {
            ["e", kind, _, name] => inv.entries.push(Entry { name: (*name).into(), kind: (*kind).into(), kb: None }),
            ["du", n, name] => {
                if let Ok(n) = n.parse() {
                    kb.insert((*name).into(), n);
                }
            }
            ["busy", pid, comm, cwd] => {
                if let Ok(pid) = pid.parse() {
                    inv.busy.push(Busy { pid, comm: (*comm).into(), cwd: (*cwd).into() });
                }
            }
            _ if l.trim() == "mounted=1" => inv.mounted = true,
            _ => {
                if let Some(n) = l.trim().strip_prefix("freekb=") {
                    inv.free_kb = n.parse().ok();
                }
            }
        }
    }
    for e in &mut inv.entries {
        e.kb = kb.get(&e.name).copied();
    }
    inv
}

/// Root on the box: `/work`'s top level, sizes (one `du` pass, at most 60
/// s), the processes in it (not this script), whether it is a mount, free space.
pub fn inventory_script() -> String {
    r#"W=/work
awk '$5=="/work"{f=1} END{exit !f}' /proc/self/mountinfo 2>/dev/null && echo mounted=1
find $W -mindepth 1 -maxdepth 1 -printf 'e\t%y\t-\t%f\n' 2>/dev/null
timeout 60 du -xk -d 1 $W 2>/dev/null | while IFS="$(printf '\t')" read -r k p; do [ "$p" = "$W" ] || printf 'du\t%s\t%s\n' "$k" "${p#$W/}"; done
for p in /proc/[0-9]*; do
  i=${p#/proc/}; [ "$i" = $$ ] && continue
  c=$(readlink "$p/cwd" 2>/dev/null) || continue
  case "$c" in "$W"|"$W"/*) printf 'busy\t%s\t%s\t%s\n' "$i" "$(cat "$p/comm" 2>/dev/null)" "$c" ;; esac
done
echo "freekb=$(df -k --output=avail $W 2>/dev/null | tail -1 | tr -d ' ')"
true
"#
    .into()
}

/// Root on the box: the old `/work` set aside at `old`, an empty `/work`
/// for the mount, the three box-local folders moved out of it (when not
/// there already). Prints `ok`.
pub fn swap_script(old: &str) -> String {
    let q = exec::sh_quote(old);
    let mut s = format!("set -e\ninstall -d -m 755 {LIB_DIR} /var/cache\n[ ! -e {q} ]\nmv /work {q}\ninstall -d -m 755 -o dev -g dev /work\n");
    for (n, t) in LOCAL_LINKS {
        s += &format!("if [ -d {q}/{n} ] && [ ! -L {q}/{n} ] && [ ! -e {t} ]; then mv {q}/{n} {t}; fi\n");
    }
    s += "echo ok\n";
    s
}

/// Root on the box: [`swap_script`] undone (the mount failed or ran private).
pub fn unswap_script(old: &str) -> String {
    let q = exec::sh_quote(old);
    let mut s = format!("set -e\n[ -d {q} ]\nawk '$5==\"/work\"{{f=1}} END{{exit f}}' /proc/self/mountinfo\n");
    for (n, t) in LOCAL_LINKS {
        s += &format!("if [ -d {t} ] && [ ! -e {q}/{n} ]; then mv {t} {q}/{n}; fi\n");
    }
    s += &format!("rmdir /work\nmv {q} /work\necho ok\n");
    s
}

/// Root on the box: each moved entry copied from `old` into the mounted
/// workspace (`rsync -a`: modes, times, links; hard links are copied as
/// files, a FUSE volume may not keep them), flushed. Prints `copied` last.
pub fn copy_script(old: &str, names: &[String]) -> String {
    let q = exec::sh_quote(old);
    let mut s = "set -e\nawk '$5==\"/work\"{f=1} END{exit !f}' /proc/self/mountinfo\n".to_string();
    for n in names {
        s += &format!("echo {}\nrsync -a --numeric-ids -- {q}/{} /work/\n", exec::sh_quote(&format!("copying {n}")), exec::sh_quote(n));
    }
    s += "sync\necho copied\n";
    s
}

// ── commands ─────────────────────────────────────────────────────────────────

#[derive(clap::Subcommand, Debug, Clone)]
pub enum WorkCmd {
    /// What /work is: the org's node share, the workspace volume, each box's mount, the leases.
    Status,
    /// Move a box's /work into the shared workspace, once (needs node share).
    Share {
        /// The box (default main).
        #[arg(long = "box")]
        box_name: Option<String>,
        /// Show the plan; change nothing.
        #[arg(long)]
        dry_run: bool,
        #[arg(short, long)]
        yes: bool,
        /// Go on while processes on the box are in /work (their shells keep the old copy until reopened).
        #[arg(long)]
        force: bool,
    },
    /// Who holds which worktree.
    Leases,
    /// (on a box) give up the lease on a worktree, whoever holds it.
    Release { path: Option<String> },
    /// (on a box) what is on the scratch disk and why (`--plan`: what the next scan would do).
    Placement {
        #[arg(long)]
        plan: bool,
    },
    /// (on a box) keep a folder as it is: never placed on the scratch disk, never cleaned up.
    Keep { path: Option<String> },
    /// (on a box) the box's own cleanup of /work: `--plan` shows what the next pass would do, `--log` what passes removed.
    Clean {
        /// Show what the next pass would remove and why the rest stays; change nothing.
        #[arg(long)]
        plan: bool,
        /// Every removal so far, with its branch (`git worktree add <path> <branch>` makes a worktree again).
        #[arg(long, conflicts_with = "plan")]
        log: bool,
    },
    /// (on a box) put one more ignored, untracked folder on the scratch disk.
    Scratch { path: Option<String> },
    /// (on a box) a repo's build output (.next, .turbo, target) on this box's disk.
    Localize {
        path: Option<String>,
        #[arg(long)]
        dry_run: bool,
    },
}

pub async fn run(g: &Global, cmd: Option<WorkCmd>) -> anyhow::Result<i32> {
    match cmd.unwrap_or(WorkCmd::Status) {
        WorkCmd::Status => status(g).await,
        WorkCmd::Share { box_name, dry_run, yes, force } => share(g, box_name, dry_run, yes, force).await,
        WorkCmd::Leases => leases(g).await,
        WorkCmd::Placement { plan } => crate::placement::show(g, plan).await,
        WorkCmd::Keep { path } => crate::placement::rule_cmd(g, "keep", path).await,
        WorkCmd::Clean { plan, log } => crate::cleanup::work_clean(g, plan, log).await,
        WorkCmd::Scratch { path } => crate::placement::rule_cmd(g, "scratch", path).await,
        WorkCmd::Release { path } => {
            let work = on_shared_box()?;
            let p = here_or(path)?;
            let wt = worktree_of(&work, &p).unwrap_or(p);
            let had = release(&work, &wt.to_string_lossy());
            if g.output == Output::Json {
                json(&json!({ "path": wt, "released": had }))?;
            } else {
                out(&format!("{} {}\n", wt.display(), if had { "released" } else { "had no lease" }))?;
            }
            Ok(0)
        }
        WorkCmd::Localize { path, dry_run } => {
            let work = on_shared_box()?;
            let p = here_or(path)?;
            let repo = worktree_of(&work, &p).ok_or_else(|| CliError::new(format!("{} is not in a repo under /work", p.display())).code(2))?;
            let links = plan_localize(&work, &repo);
            if !dry_run {
                apply_localize(&work, &repo, &links)?;
            }
            if g.output == Output::Json {
                json(&json!({ "repo": repo, "links": links, "dry_run": dry_run }))?;
            } else if links.is_empty() {
                out(&format!("{}: nothing to localize\n", repo.display()))?;
            } else {
                for l in &links {
                    out(&format!("{} {} → {}{}\n", if dry_run { "would link" } else { "linked" }, l.link, l.target, if l.replaces { " (its build output removed: each box rebuilds it)" } else { "" }))?;
                }
            }
            Ok(0)
        }
    }
}

fn here_or(path: Option<String>) -> anyhow::Result<PathBuf> {
    let p = match path {
        Some(p) => PathBuf::from(p),
        None => std::env::current_dir()?,
    };
    Ok(std::fs::canonicalize(&p).unwrap_or(p))
}

fn on_shared_box() -> anyhow::Result<PathBuf> {
    if !Path::new(spec::BOX_NAME_FILE).exists() {
        return Err(CliError::new("this runs on a box").hint("ptxp exec -- ptxp work …").code(2).into());
    }
    if !shared_here() {
        return Err(CliError::new("/work on this box is its own disk, not the shared workspace").hint("ptxp work status").code(2).into());
    }
    Ok(PathBuf::from(spec::WORK))
}

/// The status line for `ptxp status` (None when the limits do not answer in 3 s).
pub async fn status_line(c: &Ctx) -> Option<String> {
    let w = tokio::time::timeout(Duration::from_secs(3), boxes::work_for_create(c)).await.ok()?;
    Some(match w {
        Work::Shared { volume } => format!("work  {volume} at {}, shared by every machine (node share)", spec::WORK),
        Work::Local { reason } => format!("work  each machine's own disk at {} ({})", spec::WORK, reason.why()),
    })
}

async fn status(g: &Global) -> anyhow::Result<i32> {
    let c = crate::commands::ctx(g)?;
    let volume = spec::work_volume();
    let (limits, vol, list) = tokio::join!(volumes::limits(&c.client), volumes::Volume::get(&c.client, &volume), boxes::list(&c));
    let node_share = limits.ok().and_then(|l| l.node_share);
    let vol = vol.ok();
    let list = list?;
    let decision = boxes::decide_work(node_share, vol.is_some(), std::env::var("PTXP_WORK_SHARE").ok().as_deref(), &volume);
    let home = spec::home_volume();
    let mine: Vec<&DevBox> = list.iter().filter(|b| b.home_volume() == home).collect();
    let mounts = futures_util::future::join_all(mine.iter().map(|b| sandbox::mounts(&c, b))).await;
    let per_box: Vec<(String, &'static str, Option<String>)> = mine
        .iter()
        .zip(mounts)
        .map(|(b, m)| match m.map(|m| boxes::work_mount_kind(&m)) {
            Ok(WorkMount::Node) => (b.name.clone(), "shared", None),
            Ok(WorkMount::FellBack(r)) => (b.name.clone(), "private", r),
            Ok(WorkMount::None) => (b.name.clone(), "own disk", None),
            Err(_) => (b.name.clone(), "unknown", None),
        })
        .collect();
    let leases = match &vol {
        Some(v) => volume_leases(v).await,
        None => Vec::new(),
    };
    if g.output == Output::Json {
        json(&json!({
            "node_share": node_share,
            "volume": volume,
            "volume_exists": vol.is_some(),
            "files": vol.as_ref().map(|v| v.data.file_count),
            "bytes": vol.as_ref().map(|v| v.data.logical_bytes),
            "new_boxes": decision,
            "boxes": per_box.iter().map(|(n, k, r)| json!({ "name": n, "work": k, "fallback_reason": r })).collect::<Vec<_>>(),
            "leases": leases,
        }))?;
        return Ok(0);
    }
    let ns = match node_share {
        Some(true) => "on",
        Some(false) => "off",
        None => "unknown (no answer)",
    };
    let mut s = format!("node share  {ns}\n");
    s += &match &vol {
        Some(v) => format!("workspace   {volume}: {} files, {}\n", v.data.file_count, ptxp_ui::fmt_bytes(v.data.logical_bytes)),
        None => format!("workspace   {volume}: not made yet\n"),
    };
    s += &match &decision {
        Work::Shared { .. } => format!("new boxes   mount it at {} (share node)\n", spec::WORK),
        Work::Local { reason } => format!("new boxes   their own {} ({})\n", spec::WORK, reason.why()),
    };
    for (n, k, r) in &per_box {
        let why = r.as_deref().map(|r| format!(" ({r}: detach it, the box keeps its own disk)")).unwrap_or_default();
        s += &format!("{n:<11} /work {k}{why}\n");
    }
    if !leases.is_empty() {
        s += &lease_lines(&leases, now_ms());
    }
    if decision.volume().is_none() && node_share != Some(true) {
        s += "Each box has its own /work: other boxes do not see its files (git moves work between them).\n";
    } else if per_box.iter().any(|(_, k, _)| *k == "own disk") {
        s += "ptxp work share --box <name> --dry-run   shows what moving a box's /work in would do\n";
    }
    out(&s)?;
    Ok(0)
}

fn lease_lines(leases: &[Lease], now: u64) -> String {
    leases
        .iter()
        .map(|l| {
            let age = now.saturating_sub(l.heartbeat_at) / 1000;
            format!("lease       {} held by {} ({}, {}){}\n", l.path, l.box_name, l.session, if age < 60 { format!("{age}s ago") } else { format!("{}m ago", age / 60) }, if l.live(now) { "" } else { " stale: free" })
        })
        .collect()
}

/// The leases through the volume API (read only: as of the volume's last commit).
async fn volume_leases(v: &volumes::Volume) -> Vec<Lease> {
    let dir = format!("/{LEASES}");
    let Ok(entries) = v.list(&dir, false).await else { return Vec::new() };
    let reads = entries.iter().filter(|e| e.kind == "file" && e.path.ends_with(".json") && !e.path.contains(" (conflict")).map(|e| {
        let p = if e.path.starts_with('/') { e.path.clone() } else { format!("{dir}/{}", e.path) };
        async move { v.read(&p).await.ok().and_then(|b| serde_json::from_slice::<Lease>(&b).ok()) }
    });
    let mut out: Vec<Lease> = futures_util::future::join_all(reads).await.into_iter().flatten().collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

async fn leases(g: &Global) -> anyhow::Result<i32> {
    let list = if Path::new(spec::BOX_NAME_FILE).exists() && shared_here() {
        read_leases(Path::new(spec::WORK))
    } else {
        let c = crate::commands::ctx(g)?;
        match volumes::Volume::get(&c.client, &spec::work_volume()).await {
            Ok(v) => volume_leases(&v).await,
            Err(e) if e.is_not_found() => Vec::new(),
            Err(e) => return Err(e.into()),
        }
    };
    if g.output == Output::Json {
        json(&list)?;
    } else if list.is_empty() {
        out("no worktree leases\n")?;
    } else {
        out(&lease_lines(&list, now_ms()))?;
    }
    Ok(0)
}

fn render_plan(name: &str, volume: &str, p: &SharePlan, inv: &Inventory) -> String {
    let size = |e: &Entry| e.kb.map(|k| ptxp_ui::fmt_bytes(k * 1024)).unwrap_or_else(|| "?".into());
    let mut s = format!("Move {name}'s /work into the shared workspace `{volume}`:\n");
    for e in &p.moves {
        s += &format!("  move   {:<32} {}\n", e.name, size(e));
    }
    for e in &p.stays {
        let t = LOCAL_LINKS.iter().find(|(n, _)| *n == e.name).map_or("", |(_, t)| *t);
        s += &format!("  keep   {:<32} {} on {name} at {t} (linked from /work)\n", e.name, size(e));
    }
    for e in &p.conflicts {
        s += &format!("  skip   {:<32} already in the workspace: stays in {name}'s old /work\n", e.name);
    }
    s += &format!("  {} to copy", ptxp_ui::fmt_bytes(p.move_kb * 1024));
    if let Some(f) = inv.free_kb {
        s += &format!(" · {} free on {name}", ptxp_ui::fmt_bytes(f * 1024));
    }
    s += &format!("\n  the old /work stays on {name} at {LIB_DIR}/work-local-<time> (nothing is deleted)\n");
    if !inv.busy.is_empty() {
        let mut names: Vec<String> = inv.busy.iter().map(|b| format!("{} ({})", b.comm, b.pid)).collect();
        names.truncate(8);
        s += &format!("  {} process(es) are in /work: {}{}\n", inv.busy.len(), names.join(", "), if inv.busy.len() > 8 { ", …" } else { "" });
    }
    s
}

async fn share(g: &Global, box_name: Option<String>, dry_run: bool, yes: bool, force: bool) -> anyhow::Result<i32> {
    let c = crate::commands::ctx(g)?;
    let volume = spec::work_volume();
    let requested = std::env::var("PTXP_WORK_SHARE").ok().is_some_and(|v| v.trim() == "request");
    let limits = volumes::limits(&c.client).await.ok();
    let node_share = limits.and_then(|l| l.node_share);
    if node_share != Some(true) && !requested {
        let msg = format!("node share is off for your org: /work stays each box's own disk ({} is not mounted anywhere)", volume);
        if g.output == Output::Json {
            json(&json!({ "node_share": node_share, "moved": false, "reason": WorkLocal::NodeShareOff }))?;
            return Ok(if dry_run { 0 } else { 1 });
        }
        if dry_run {
            out(&format!("{msg}\n"))?;
            return Ok(0);
        }
        return Err(CliError::new(msg).hint("ptxp work status").into());
    }
    let b = boxes::must(&c, box_name.as_deref()).await?;
    if !b.is_running() {
        return Err(CliError::new(format!("{} is {}", b.name, b.state)).hint(format!("ptxp up {}", b.name)).into());
    }
    let mounts = sandbox::mounts(&c, &b).await?;
    match boxes::work_mount_kind(&mounts) {
        WorkMount::Node => {
            out(&format!("{}'s /work is the shared workspace already\n", b.name))?;
            return Ok(0);
        }
        WorkMount::FellBack(r) => {
            return Err(CliError::new(format!("{}'s /work is a private copy of the workspace ({})", b.name, r.unwrap_or_else(|| "no reason given".into())))
                .hint("ptxp work status")
                .into())
        }
        WorkMount::None => {}
    }
    let inv = parse_inventory(&exec::exec(&c, &b, &inventory_script(), Duration::from_secs(80)).await?.stdout);
    let vol = if dry_run { volumes::Volume::get(&c.client, &volume).await.ok() } else { Some(volumes::Volume::open(&c.client, &volume).await?) };
    let in_volume: BTreeSet<String> = match &vol {
        Some(v) => v.list("/", false).await.unwrap_or_default().into_iter().map(|e| e.path.trim_start_matches('/').to_string()).filter(|n| !n.is_empty() && !n.contains('/')).collect(),
        None => BTreeSet::new(),
    };
    let plan = plan_share(&inv.entries, &in_volume);
    if dry_run {
        if g.output == Output::Json {
            json(&json!({ "box": b.name, "volume": volume, "plan": plan, "busy": inv.busy, "free_kb": inv.free_kb, "dry_run": true }))?;
        } else {
            out(&render_plan(&b.name, &volume, &plan, &inv))?;
        }
        return Ok(0);
    }
    if g.output != Output::Json && !g.quiet {
        out(&render_plan(&b.name, &volume, &plan, &inv))?;
    }
    if !inv.busy.is_empty() && !force {
        return Err(CliError::new(format!("{} process(es) on {} are in /work", inv.busy.len(), b.name)).hint("close the box's windows (or ptxp work share --force: their shells keep the old copy until reopened)").into());
    }
    if !yes {
        if g.no_input || !ptxp_ui::prompt::possible() {
            return Err(CliError::new("move /work into the shared workspace? (needs an answer)").hint("pass --yes").code(2).into());
        }
        if !ptxp_ui::prompt::confirm("Move it?", true)? {
            return Ok(1);
        }
    }
    let old = format!("{LIB_DIR}/work-local-{}", now_ms() / 1000);
    let r = exec::exec(&c, &b, &swap_script(&old), Duration::from_secs(60)).await?;
    if !r.ok() || r.stdout.lines().last().map(str::trim) != Some("ok") {
        return Err(CliError::new(format!("could not set {}'s /work aside: {}", b.name, r.tail(300))).into());
    }
    let undo = |why: String| {
        let (c, b, old) = (&c, &b, old.clone());
        async move {
            let u = exec::exec(c, b, &unswap_script(&old), Duration::from_secs(60)).await;
            let back = matches!(&u, Ok(r) if r.ok());
            CliError::new(why).hint(if back { "nothing moved: /work is as it was".to_string() } else { format!("the old /work is at {old} on {}: sudo mv it back to /work", b.name) })
        }
    };
    let req = sandbox::MountReq::node(volume.clone(), spec::WORK);
    let m = match sandbox::attach_mount(&c, &b, &req).await {
        Ok(m) => m,
        Err(e) => return Err(undo(format!("the workspace did not mount: {e}")).await.into()),
    };
    if m.share_effective.as_deref() != Some("node") {
        let _ = sandbox::detach_mount(&c, &b, &m.id, false).await;
        let why = m.share_fallback_reason.clone().unwrap_or_else(|| "no reason given".into());
        if g.output == Output::Json {
            json(&json!({ "box": b.name, "moved": false, "share_effective": m.share_effective, "fallback_reason": why }))?;
        }
        return Err(undo(format!("the platform ran the workspace mount private ({why}): a private copy of a shared /work merges at commit, so /work stays {}'s own disk", b.name)).await.into());
    }
    let names: Vec<String> = plan.moves.iter().map(|e| e.name.clone()).collect();
    let quiet = g.quiet || g.output == Output::Json;
    let on_line = move |l: &str| {
        if !quiet {
            eprintln!("  {l}");
        }
    };
    let copied = exec::run_long(&c, &b, &copy_script(&old, &names), &on_line, Duration::from_secs(4 * 3600)).await?;
    if !copied.ok() || copied.stdout.lines().last().map(str::trim) != Some("copied") {
        return Err(CliError::new(format!("the copy into the workspace failed: {}", copied.tail(300)))
            .hint(format!("the old /work is untouched at {old} on {}; /work is the workspace mount (ptxp work share again copies what is missing)", b.name))
            .into());
    }
    let _ = exec::exec(&c, &b, &work_script(), Duration::from_secs(30)).await;
    if g.output == Output::Json {
        json(&json!({ "box": b.name, "volume": volume, "moved": true, "plan": plan, "old": old }))?;
    } else {
        out(&format!(
            "{}'s /work is the shared workspace `{volume}` ({} moved{}). Its old /work is at {old} on {}: remove it when you are happy.\n",
            b.name,
            plan.moves.len(),
            if plan.conflicts.is_empty() { String::new() } else { format!(", {} skipped", plan.conflicts.len()) },
            b.name
        ))?;
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git_repo(p: &Path) {
        std::fs::create_dir_all(p.join(".git/info")).unwrap();
    }

    /// `s` with each path moved under a temp root (placeholders first: a
    /// macOS temp dir is itself under /var).
    fn fake(s: &str, map: &[(&str, String)]) -> String {
        let mut s = s.replace("-o dev -g dev ", "");
        for (i, (k, _)) in map.iter().enumerate() {
            s = s.replace(k, &format!("\u{1}{i}\u{1}"));
        }
        for (i, (_, v)) in map.iter().enumerate() {
            s = s.replace(&format!("\u{1}{i}\u{1}"), v);
        }
        s
    }

    #[test]
    fn mountinfo() {
        let m = "22 1 254:1 / / rw,relatime - ext4 /dev/vda rw\n40 22 0:41 / /home/dev rw - fuse.pt fuse rw\n41 22 0:42 / /work rw - fuse.pt fuse rw\n";
        assert!(mounted_in(m, "/work") && mounted_in(m, "/home/dev"));
        assert!(!mounted_in("22 1 254:1 / / rw - ext4 /dev/vda rw\n", "/work"));
    }

    #[test]
    fn worktrees_are_the_nearest_git() {
        let t = tempfile::tempdir().unwrap();
        let w = t.path();
        git_repo(&w.join("suna"));
        std::fs::create_dir_all(w.join("suna/.worktrees/x/apps")).unwrap();
        std::fs::write(w.join("suna/.worktrees/x/.git"), "gitdir: ../../.git/worktrees/x\n").unwrap();
        assert_eq!(worktree_of(w, &w.join("suna/.worktrees/x/apps")), Some(w.join("suna/.worktrees/x")));
        assert_eq!(worktree_of(w, &w.join("suna")), Some(w.join("suna")));
        assert_eq!(worktree_of(w, w), None);
        assert_eq!(worktree_of(w, Path::new("/elsewhere")), None);
    }

    #[test]
    fn lease_names_are_unique_and_readable() {
        let a = lease_file_name("/work/Projects/kortix/suna");
        assert!(a.starts_with("projects-kortix-suna-") && a.ends_with(".json"), "{a}");
        assert_ne!(a, lease_file_name("/work/Projects/kortix-suna"));
    }

    #[test]
    fn leases_follow_sessions_and_respect_other_boxes() {
        let t = tempfile::tempdir().unwrap();
        let w = t.path();
        for r in ["a", "b"] {
            git_repo(&w.join(r));
        }
        let s = |n: &str, d: &str| (n.to_string(), w.join(d).to_string_lossy().into_owned());
        let a = w.join("a").to_string_lossy().into_owned();
        let b = w.join("b").to_string_lossy().into_owned();
        // main takes a; main-2 cannot, takes b.
        let t1 = tick(w, "main", &[s("tab-1", "a"), s("tab-2", "a")], 1_000);
        assert_eq!(t1.held, vec![a.clone()]);
        let t2 = tick(w, "main-2", &[s("tab-9", "a"), s("tab-8", "b")], 2_000);
        assert_eq!(t2.held, vec![b.clone()]);
        assert_eq!(t2.contested.iter().map(|l| (l.path.as_str(), l.box_name.as_str())).collect::<Vec<_>>(), [(a.as_str(), "main")]);
        // A refresh keeps the first acquisition time.
        tick(w, "main", &[s("tab-1", "a")], 30_000);
        let l = read_leases(w).into_iter().find(|l| l.path == a).unwrap();
        assert_eq!((l.acquired_at, l.heartbeat_at), (1_000, 30_000));
        // main's session left a: released; main-2 takes it on its next tick.
        let t3 = tick(w, "main", &[], 40_000);
        assert_eq!(t3.released, vec![a.clone()]);
        assert_eq!(tick(w, "main-2", &[s("tab-9", "a"), s("tab-8", "b")], 41_000).held, [a.clone(), b.clone()]);
        // A box that died stops beating: its lease goes stale and is free.
        let t4 = tick(w, "main", &[s("tab-1", "b")], 41_000 + STALE_MS);
        assert_eq!(t4.held, vec![b.clone()]);
        // Conflict copies the sync makes are not leases.
        std::fs::write(w.join(LEASES).join("x (conflict 2026-10-26).json"), serde_json::to_vec(&read_leases(w)[0]).unwrap()).unwrap();
        assert_eq!(read_leases(w).len(), 2);
        assert!(release(w, &a) && !release(w, &a));
    }

    #[test]
    fn the_share_plan() {
        let e = |n: &str, kb: u64| Entry { name: n.into(), kind: "d".into(), kb: Some(kb) };
        let inv = vec![e("suna", 100), e(".cache", 900), e(".data", 50), e(".kortix", 1), e("platinum", 30), e("lost+found", 0), e("mise.toml", 1)];
        let p = plan_share(&inv, &["platinum".to_string()].into_iter().collect());
        assert_eq!(p.moves.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["suna", "mise.toml"]);
        assert_eq!(p.stays.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), [".cache", ".data", ".kortix"]);
        assert_eq!(p.conflicts.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["platinum"]);
        assert_eq!(p.move_kb, 101);
        let text = render_plan("main", "work", &p, &Inventory::default());
        assert!(text.contains("move   suna") && text.contains("skip   platinum") && text.contains("/var/cache/pt"), "{text}");
    }

    #[test]
    fn the_inventory_parses() {
        let o = "mounted=1\ne\td\t-\tsuna\ne\tf\t-\tmise.toml\ndu\t2048\tsuna\nbusy\t42\tzsh\t/work/suna\nfreekb=1000\n";
        let i = parse_inventory(o);
        assert!(i.mounted);
        assert_eq!(i.entries[0], Entry { name: "suna".into(), kind: "d".into(), kb: Some(2048) });
        assert_eq!(i.entries[1].kb, None);
        assert_eq!(i.busy, [Busy { pid: 42, comm: "zsh".into(), cwd: "/work/suna".into() }]);
        assert_eq!(i.free_kb, Some(1000));
    }

    #[test]
    fn the_inventory_script_runs() {
        let o = std::process::Command::new("sh").arg("-c").arg(inventory_script()).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }

    /// The swap and its undo in a fake root.
    #[test]
    fn swap_and_unswap_round_trip() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path().to_string_lossy().into_owned();
        let map = [
            ("/var/cache/pt", format!("{r}/cache/pt")),
            ("/var/lib/pt/data", format!("{r}/lib/data")),
            ("/var/lib/pt/kortix", format!("{r}/lib/kortix")),
            ("/var/lib/pt", format!("{r}/lib")),
            ("/var/cache", format!("{r}/cache")),
            ("/proc/self/mountinfo", "/dev/null".to_string()),
            ("/work", format!("{r}/work")),
            ("/OLD", format!("{r}/lib/old-1")),
        ];
        std::fs::create_dir_all(format!("{r}/work/suna/.git")).unwrap();
        std::fs::create_dir_all(format!("{r}/work/.cache/pnpm-store")).unwrap();
        let sh = |s: String| std::process::Command::new("sh").arg("-c").arg(s).output().unwrap();
        let o = sh(fake(&swap_script("/OLD"), &map));
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert!(Path::new(&format!("{r}/lib/old-1/suna/.git")).is_dir());
        assert!(Path::new(&format!("{r}/cache/pt/pnpm-store")).is_dir(), "the cache moved to the box's disk");
        assert!(std::fs::read_dir(format!("{r}/work")).unwrap().next().is_none(), "an empty /work for the mount");
        assert!(!sh(fake(&swap_script("/OLD"), &map)).status.success(), "never over an earlier copy");
        let o = sh(fake(&unswap_script("/OLD"), &map));
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert!(Path::new(&format!("{r}/work/suna/.git")).is_dir() && Path::new(&format!("{r}/work/.cache/pnpm-store")).is_dir());
        assert!(!Path::new(&format!("{r}/lib/old-1")).exists());
    }

    #[test]
    fn box_setup_links_the_local_folders() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path().to_string_lossy().into_owned();
        let map = [("/etc/pt-experience/work", format!("{r}/etc/work")), ("/var/", format!("{r}/var/")), ("/etc/pt-experience", format!("{r}/etc")), ("/work", format!("{r}/work"))];
        std::fs::create_dir_all(format!("{r}/work/.pt")).unwrap();
        std::fs::create_dir_all(format!("{r}/etc")).unwrap();
        std::fs::write(format!("{r}/work/{LOCAL_DIRS}"), format!("{r}/var/cache/pt/build/suna__apps__web/.next\n/etc/evil\n{r}/var/cache/pt/build/../x\n")).unwrap();
        let o = std::process::Command::new("sh").arg("-c").arg(fake(&work_script(), &map)).env("PTXP_WORK_MOUNTED", "1").output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read_link(format!("{r}/work/.cache")).unwrap(), PathBuf::from(format!("{r}/var/cache/pt")));
        assert_eq!(std::fs::read_link(format!("{r}/work/.data")).unwrap(), PathBuf::from(format!("{r}/var/lib/pt/data")));
        assert!(Path::new(&format!("{r}/var/cache/pt/data")).symlink_metadata().is_err());
        assert!(Path::new(&format!("{r}/var/cache/pt/build/suna__apps__web/.next")).is_dir());
        assert!(!Path::new(&format!("{r}/var/cache/pt/x")).exists(), "no traversal");
        assert!(Path::new(&format!("{r}/work/.pt/leases")).is_dir());
        assert_eq!(std::fs::read_to_string(format!("{r}/etc/work")).unwrap().trim(), "shared");
        // Run again: idempotent. Then not a mount: local, nothing linked.
        assert!(std::process::Command::new("sh").arg("-c").arg(fake(&work_script(), &map)).env("PTXP_WORK_MOUNTED", "1").status().unwrap().success());
        let t2 = tempfile::tempdir().unwrap();
        let r2 = t2.path().to_string_lossy().into_owned();
        std::fs::create_dir_all(format!("{r2}/work")).unwrap();
        std::fs::create_dir_all(format!("{r2}/etc")).unwrap();
        let map2 = [("/etc/pt-experience/work", format!("{r2}/etc/work")), ("/proc/self/mountinfo", "/dev/null".to_string()), ("/etc/pt-experience", format!("{r2}/etc")), ("/work", format!("{r2}/work"))];
        let o = std::process::Command::new("sh").arg("-c").arg(fake(&work_script(), &map2)).env_remove("PTXP_WORK_MOUNTED").output().unwrap();
        assert!(o.status.success());
        assert!(!Path::new(&format!("{r2}/work/.cache")).exists());
        assert_eq!(std::fs::read_to_string(format!("{r2}/etc/work")).unwrap().trim(), "local");
    }

    #[test]
    fn the_env_block_moves_caches_only_when_shared() {
        let t = tempfile::tempdir().unwrap();
        let mode = t.path().join("work");
        let run = |m: Option<&str>| {
            match m {
                Some(m) => std::fs::write(&mode, format!("{m}\n")).unwrap(),
                None => {
                    let _ = std::fs::remove_file(&mode);
                }
            }
            let s = format!("{}\necho \"$PTXP_WORK|$PNPM_STORE_DIR|$PT_POSTGRES_DATA\"", env_block().replace("/etc/pt-experience/work", &mode.to_string_lossy()));
            let o = std::process::Command::new("sh").arg("-c").arg(s).env_remove("PNPM_STORE_DIR").env_remove("PT_POSTGRES_DATA").output().unwrap();
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        assert_eq!(run(Some("shared")), "shared|/var/cache/pt/pnpm-store|/var/lib/pt/data");
        assert_eq!(run(Some("local")), "local||");
        assert_eq!(run(None), "local||");
    }

    #[test]
    fn localize_links_build_output_per_box() {
        let t = tempfile::tempdir().unwrap();
        let w = t.path().join("work");
        let repo = w.join("suna");
        git_repo(&repo);
        std::fs::create_dir_all(repo.join("apps/web/.next/cache")).unwrap();
        std::fs::write(repo.join("apps/web/next.config.ts"), "").unwrap();
        std::fs::write(repo.join("apps/web/package.json"), "{}").unwrap();
        std::fs::write(repo.join("turbo.json"), "{}").unwrap();
        std::fs::create_dir_all(repo.join("node_modules/x")).unwrap();
        std::fs::write(repo.join("node_modules/x/package.json"), "{}").unwrap();
        let plan = plan_localize(&w, &repo);
        let got: Vec<(String, bool)> = plan.iter().map(|l| (l.link.trim_start_matches(&*repo.to_string_lossy()).to_string(), l.replaces)).collect();
        assert_eq!(got, [("/.turbo".to_string(), false), ("/apps/web/.next".to_string(), true), ("/apps/web/.turbo".to_string(), false)]);
        // The targets live under BUILD_DIR; a test writes them under its temp root.
        let root = t.path().to_string_lossy().into_owned();
        let plan: Vec<LocalLink> = plan.into_iter().map(|l| LocalLink { target: format!("{root}{}", l.target), ..l }).collect();
        apply_localize(&w, &repo, &plan).unwrap();
        let next = repo.join("apps/web/.next");
        assert!(next.symlink_metadata().unwrap().file_type().is_symlink() && next.is_dir());
        let ex = std::fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
        assert!(ex.lines().any(|l| l == "/apps/web/.next") && ex.lines().any(|l| l == "/.turbo"), "{ex}");
        assert_eq!(std::fs::read_to_string(w.join(LOCAL_DIRS)).unwrap().lines().count(), 3);
        assert!(plan_localize(&w, &repo).is_empty(), "links already there are left alone");
    }

    #[test]
    fn the_context_says_what_work_is() {
        let shared = Here {
            shared: true,
            volume: "work".into(),
            tick: Tick { held: vec!["/work/suna".into()], contested: vec![Lease { path: "/work/platinum".into(), box_name: "main-2".into(), session: "tab-1".into(), acquired_at: 0, heartbeat_at: 0 }], released: vec![] },
            ..Here::default()
        };
        let s = context_line(&shared);
        assert!(s.contains("workspace volume `work`") && s.contains("holds /work/suna") && s.contains("/work/platinum (held by main-2)"), "{s}");
        let off = context_line(&Here { node_share: Some(false), ..Here::default() });
        assert!(off.contains("own disk") && off.contains("node share is off"), "{off}");
        assert!(context_line(&Here { node_share: Some(true), ..Here::default() }).contains("ptxp work share"));
    }
    #[test]
    fn scratch_layout_routes_rebuildable_data_to_the_scratch_disk() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path().to_string_lossy().into_owned();
        let map = |s: &str| s.replace("/scratch", &format!("{r}/scratch")).replace("/work/", &format!("{r}/work/"));
        std::fs::create_dir_all(format!("{r}/work")).unwrap();
        std::fs::create_dir_all(format!("{r}/etc/docker")).unwrap();
        let dj = format!("{r}/etc/docker/daemon.json");
        std::fs::write(&dj, "{ \"log-driver\": \"local\" }\n").unwrap();
        let script = format!("{}\necho \"mode=$__scratch\"", map(&scratch_script()));
        let o = std::process::Command::new("sh").arg("-c").arg(&script).env("PTXP_SCRATCH_MOUNTED", "1").env("PTXP_DOCKER_JSON", &dj).output().unwrap();
        assert!(String::from_utf8_lossy(&o.stdout).contains("mode=1"), "{o:?}");
        for d in ["cache", "pnpm-store", "build", "tmp"] {
            assert!(Path::new(&format!("{r}/scratch/{d}")).is_dir(), "{d}");
        }
        assert_eq!(std::fs::read_link(format!("{r}/work/.cache")).unwrap().to_string_lossy(), format!("{r}/scratch/cache"));
        // Databases and Docker stay on saved disks: no pg or docker folder,
        // no /work/.data link, and Docker's data root untouched.
        assert!(!Path::new(&format!("{r}/scratch/pg")).exists() && !Path::new(&format!("{r}/scratch/docker")).exists());
        assert!(std::fs::symlink_metadata(format!("{r}/work/.data")).is_err());
        assert!(!std::fs::read_to_string(&dj).unwrap().contains("data-root"));
        // Without the disk nothing happens.
        let o = std::process::Command::new("sh").arg("-c").arg(&script).env_remove("PTXP_SCRATCH_MOUNTED").output().unwrap();
        assert!(String::from_utf8_lossy(&o.stdout).contains("mode=\n") || String::from_utf8_lossy(&o.stdout).trim() == "mode=");
    }

    #[test]
    fn scratch_mode_env_puts_caches_store_and_tmp_on_scratch_never_databases() {
        let dir = tempfile::tempdir().unwrap();
        let mode = dir.path().join("work");
        std::fs::write(&mode, "scratch\n").unwrap();
        let deps = dir.path().join("deps-store");
        let block = |with_deps: bool| {
            if with_deps {
                std::fs::create_dir_all(&deps).unwrap();
            }
            let b = env_block().replace("/etc/pt-experience/work", &mode.to_string_lossy()).replace("[ -d /scratch/deps/store ]", &format!("[ -d {} ]", deps.display()));
            let s = format!("{b}\necho \"$PTXP_WORK|$PNPM_STORE_DIR|$XDG_CACHE_HOME|$PT_POSTGRES_DATA|$TMPDIR|$GOMODCACHE|$PYTHONPYCACHEPREFIX|${{UV_LINK_MODE:-}}\"");
            let o = std::process::Command::new("sh").arg("-c").arg(s).env_remove("PT_POSTGRES_DATA").env_remove("UV_LINK_MODE").output().unwrap();
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        assert_eq!(block(false), "scratch|/scratch/pnpm-store|/scratch/cache||/scratch/tmp|/scratch/cache/go/mod|/scratch/cache/pycache|");
        // With the deps filesystem (placement.rs): the stores next to what links from them.
        assert_eq!(block(true), "scratch|/scratch/deps/store|/scratch/cache||/scratch/tmp|/scratch/cache/go/mod|/scratch/cache/pycache|clone");
    }

    #[test]
    fn scratch_localize_links_node_modules_and_build_output_to_scratch() {
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("work");
        let repo = work.join("suna");
        std::fs::create_dir_all(repo.join("apps/web")).unwrap();
        std::fs::write(repo.join("package.json"), "{}").unwrap();
        std::fs::write(repo.join("apps/web/package.json"), "{}").unwrap();
        std::fs::write(repo.join("apps/web/next.config.ts"), "").unwrap();
        std::fs::create_dir_all(repo.join("node_modules/x")).unwrap();
        let got: Vec<(String, String, bool)> = plan_localize_in(&work, &repo, SCRATCH_BUILD, true)
            .into_iter().map(|l| (l.link.strip_prefix(&*repo.to_string_lossy()).unwrap().to_string(), l.target, l.replaces)).collect();
        assert!(got.contains(&("/node_modules".into(), "/scratch/build/suna/node_modules".into(), true)), "{got:?}");
        assert!(got.contains(&("/apps/web/node_modules".into(), "/scratch/build/suna__apps__web/node_modules".into(), false)), "{got:?}");
        assert!(got.contains(&("/apps/web/.next".into(), "/scratch/build/suna__apps__web/.next".into(), false)), "{got:?}");
        // Off the v2 layout node_modules stays where it is.
        assert!(plan_localize_in(&work, &repo, BUILD_DIR, false).iter().all(|l| !l.link.ends_with("node_modules")));
    }

}
