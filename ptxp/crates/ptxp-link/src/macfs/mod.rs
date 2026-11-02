//! `/mac`: the computer's files as a filesystem on the box, served by the
//! link agent (docs/internal/ptxp.md "The link", "/mac").
//!
//! A path from the user's computer works on the box as it is: box setup
//! points `/Users` at `/mac/Users` and `/var/folders`, `/private/var/folders`
//! at `/mac/private/var/folders`, so a screenshot dragged into a terminal
//! (`/var/folders/…/T/TemporaryItems/…/Screenshot ….png`) opens on the box.
//! `/mac/home` is the computer's home. `/tmp` stays the box's own.
//!
//! This module is the filesystem without the kernel: an inode table over
//! the computer's paths, the folders above what the policy shares (made up
//! here, listing only the way down to each root), attributes cached for a
//! second, file data in 1 MiB blocks with readahead (`fs.pread`, binary
//! frames on /link, no base64), writes spooled on the box and sent in
//! chunks on close. Every request has a timeout and a link that is down
//! answers at once: a process reading `/mac` gets `EIO`, never a hang.
//! `fuse.rs` (Linux) puts it on the kernel; `mount.rs` mounts it as root.
use super::protocol::{fs_errno, FsAttr, FsRoots, Op};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "linux")]
pub mod fuse;
#[cfg(target_os = "linux")]
pub mod mount;
#[cfg(test)]
mod tests;

pub const MOUNTPOINT: &str = "/mac";
/// File data is fetched in blocks of this size.
pub const BLOCK: u64 = 1 << 20;
/// Writes go to the computer in chunks of this size (`fs.write_at`).
const UPLOAD_CHUNK: usize = 4 << 20;

pub type Pending = Pin<Box<dyn Future<Output = Result<(Value, Vec<u8>), RemoteError>> + Send>>;

/// The computer, as /mac reaches it: the agent's /link (agent.rs) or a test's.
pub trait Remote: Send + Sync {
    /// One request, answered within `wait` (the agent enforces it; so does [`Core`]).
    fn call(&self, op: Op, args: Value, wait: Duration) -> Pending;
    /// A /link is up.
    fn connected(&self) -> bool;
    /// How long the computer has said nothing (its daemon pings every 5 s).
    fn quiet_for(&self) -> Option<Duration> {
        None
    }
    /// Changes when the computer reconnects: roots are fetched again.
    fn link_gen(&self) -> u64 {
        0
    }
}

#[derive(Debug, Clone)]
pub enum RemoteError {
    Link(super::agent::AskError),
    /// The computer's error text (`EACCES: …` for the fs ops).
    Answer(String),
}

/// An errno (this target's numbers): what a process on the box gets.
pub type Errno = i32;

#[derive(Clone, Debug)]
pub struct Opts {
    pub mountpoint: String,
    pub uid: u32,
    pub gid: u32,
    /// Attributes and listings of the computer's files are trusted this long.
    pub attr_ttl: Duration,
    /// stat, list, mkdir, rename, …
    pub meta_timeout: Duration,
    /// One block of data, one upload chunk.
    pub data_timeout: Duration,
    /// The computer said nothing for this long: it is gone (fail at once).
    pub quiet_limit: Duration,
    /// Blocks kept on the box (LRU), all files together.
    pub cache_bytes: usize,
    /// Most blocks fetched ahead of a sequential reader.
    pub readahead: u64,
    /// Where writes are spooled before they go (box-local, 0700).
    pub spool: PathBuf,
}

impl Default for Opts {
    fn default() -> Opts {
        // SAFETY: getuid/getgid cannot fail.
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        Opts {
            mountpoint: MOUNTPOINT.into(),
            uid,
            gid,
            attr_ttl: Duration::from_secs(1),
            meta_timeout: Duration::from_secs(10),
            data_timeout: Duration::from_secs(20),
            quiet_limit: super::protocol::COMPUTER_QUIET,
            cache_bytes: 192 << 20,
            readahead: 8,
            spool: PathBuf::from(format!("/tmp/pt-macfs-{uid}")),
        }
    }
}

// ── what the computer shares ─────────────────────────────────────────────────

/// Where a path of the computer stands against the roots it shares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    /// At or under a root: the computer's own file.
    Real { write: bool },
    /// Above a root (`/Users`, `/private/var/folders/4b`): made up here.
    Above,
    /// Neither: refused (`EACCES`).
    Outside,
}

/// The computer's roots, as `fs.roots` answered.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Shared {
    pub roots: Vec<(String, bool)>,
    pub write_under: Vec<String>,
    pub home: String,
    pub user: String,
}

/// `p` is `root` or inside it, whole components (`/Users/m-evil` is not in `/Users/m`).
pub fn under(p: &str, root: &str) -> bool {
    root == "/" || p == root || (p.starts_with(root) && p.as_bytes().get(root.len()) == Some(&b'/'))
}

pub fn join(parent: &str, name: &str) -> String {
    if parent == "/" {
        format!("/{name}")
    } else {
        format!("{parent}/{name}")
    }
}

impl Shared {
    pub fn from_roots(r: &FsRoots) -> Shared {
        Shared {
            roots: r.roots.iter().map(|x| (x.path.trim_end_matches('/').to_string(), x.write)).map(|(p, w)| (if p.is_empty() { "/".into() } else { p }, w)).collect(),
            write_under: r.write_under.iter().map(|p| p.trim_end_matches('/').to_string()).collect(),
            home: r.home.clone(),
            user: r.user.clone(),
        }
    }

    pub fn place(&self, p: &str) -> Place {
        let mut real = false;
        let mut write = false;
        for (r, w) in &self.roots {
            if under(p, r) {
                real = true;
                write |= *w;
            }
        }
        if real {
            let narrowed = !self.write_under.is_empty() && !self.write_under.iter().any(|u| under(p, u));
            return Place::Real { write: write && !narrowed };
        }
        if self.roots.iter().any(|(r, _)| under(r, p)) {
            return Place::Above;
        }
        Place::Outside
    }

    /// A made-up folder's entries: the next component of every root below it.
    pub fn children(&self, p: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for (r, _) in &self.roots {
            if r != p && under(r, p) {
                let rest = if p == "/" { &r[1..] } else { &r[p.len() + 1..] };
                if let Some(first) = rest.split('/').next().filter(|s| !s.is_empty()) {
                    if !out.iter().any(|x| x == first) {
                        out.push(first.to_string());
                    }
                }
            }
        }
        out.sort();
        out
    }

    /// The links in `/mac` itself: `home` → the computer's home, and `var`
    /// → `private/var` when a root is there (macOS's own `/var` link).
    pub fn aliases(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if self.place("/") != Place::Above {
            return out; // the whole disk is shared: its own names stand
        }
        if !self.home.is_empty() && self.home != "/" && self.place(&self.home) != Place::Outside {
            out.push(("home".to_string(), self.home.trim_start_matches('/').to_string()));
        }
        if self.roots.iter().any(|(r, _)| under(r, "/private/var")) {
            out.push(("var".to_string(), "private/var".to_string()));
        }
        out
    }
}

/// The box-side path for a symlink target the computer stored: an absolute
/// target names the computer's file (`/Users/m/x` → `/mac/Users/m/x`), never
/// the box's own.
pub fn link_target(mountpoint: &str, target: &str) -> String {
    if target.starts_with('/') {
        format!("{}{target}", mountpoint.trim_end_matches('/'))
    } else {
        target.to_string()
    }
}

/// The errno a remote failure maps to. A link that is down is EIO.
pub fn errno_of(e: &RemoteError) -> Errno {
    match e {
        RemoteError::Link(_) => libc::EIO,
        RemoteError::Answer(s) => match fs_errno(s) {
            Some(n) => errno_named(n),
            None if s.contains("does not know that request") => libc::EIO,
            // `fs.write_at` and `fs.mkdir` predate the errno tags: their
            // policy refusals and io errors are words (policy.rs, answer.rs).
            None if REFUSALS.iter().any(|r| s.contains(r)) => libc::EACCES,
            None if s.ends_with("no such file or directory") => libc::ENOENT,
            None => libc::EIO,
        },
    }
}

/// The policy's refusals (policy.rs `check`), as the computer words them.
const REFUSALS: &[&str] = &[
    "not allowed",
    "outside what boxes may reach",
    "may not reach files",
    "may write only to",
    "read-only for boxes",
    "no policy allows it",
    "held back on this computer",
    "none of the folders boxes may reach",
    "permission denied",
];

pub fn errno_named(n: &str) -> Errno {
    match n {
        "ENOENT" => libc::ENOENT,
        "EACCES" => libc::EACCES,
        "EPERM" => libc::EPERM,
        "EEXIST" => libc::EEXIST,
        "ENOTDIR" => libc::ENOTDIR,
        "EISDIR" => libc::EISDIR,
        "ENOTEMPTY" => libc::ENOTEMPTY,
        "EXDEV" => libc::EXDEV,
        "EINVAL" => libc::EINVAL,
        "ENAMETOOLONG" => libc::ENAMETOOLONG,
        "ELOOP" => libc::ELOOP,
        "ENOSPC" => libc::ENOSPC,
        "EROFS" => libc::EROFS,
        "EBUSY" => libc::EBUSY,
        _ => libc::EIO,
    }
}

// ── attributes as the kernel sees them ───────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Dir,
    File,
    Link,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attr {
    pub ino: u64,
    pub kind: Kind,
    pub size: u64,
    pub perm: u16,
    pub nlink: u32,
    pub mtime: SystemTime,
    pub ctime: SystemTime,
    pub uid: u32,
    pub gid: u32,
}

fn time_of(ns: i64) -> SystemTime {
    if ns >= 0 {
        UNIX_EPOCH + Duration::from_nanos(ns as u64)
    } else {
        UNIX_EPOCH
    }
}

fn kind_of(a: &FsAttr) -> Kind {
    match a.kind.as_str() {
        "dir" => Kind::Dir,
        "file" => Kind::File,
        "link" => Kind::Link,
        _ => Kind::Other,
    }
}

// ── the inode table ──────────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Eq)]
enum NKind {
    Root,
    /// Above a root (or a root's way down while roots are unknown).
    Above,
    /// `home`, `var` in `/mac`: a symlink with this target.
    Alias(String),
    Real,
}

#[derive(Clone, Debug)]
struct Node {
    parent: u64,
    name: String,
    kind: NKind,
    attr: Option<(FsAttr, Instant)>,
    lookups: u64,
}

#[derive(Default)]
struct Table {
    nodes: HashMap<u64, Node>,
    by_name: HashMap<(u64, String), u64>,
    next: u64,
}

impl Table {
    fn new() -> Table {
        let mut t = Table { next: 2, ..Table::default() };
        t.nodes.insert(1, Node { parent: 1, name: String::new(), kind: NKind::Root, attr: None, lookups: 1 });
        t
    }

    fn path(&self, ino: u64) -> Option<String> {
        let mut parts = Vec::new();
        let mut cur = ino;
        for _ in 0..4096 {
            let n = self.nodes.get(&cur)?;
            if n.kind == NKind::Root {
                parts.reverse();
                return Some(if parts.is_empty() { "/".into() } else { format!("/{}", parts.join("/")) });
            }
            parts.push(n.name.as_str());
            cur = n.parent;
        }
        None
    }

    /// The node for `parent/name`, made when new; its kind updated.
    fn child(&mut self, parent: u64, name: &str, kind: NKind) -> u64 {
        if let Some(&ino) = self.by_name.get(&(parent, name.to_string())) {
            if let Some(n) = self.nodes.get_mut(&ino) {
                if n.kind != kind {
                    n.kind = kind;
                    n.attr = None;
                }
            }
            return ino;
        }
        let ino = self.next;
        self.next += 1;
        self.nodes.insert(ino, Node { parent, name: name.to_string(), kind, attr: None, lookups: 0 });
        self.by_name.insert((parent, name.to_string()), ino);
        ino
    }

    fn unlink(&mut self, parent: u64, name: &str) {
        if let Some(ino) = self.by_name.remove(&(parent, name.to_string())) {
            // The node stays while the kernel holds it (an open file); it no longer has a name.
            if let Some(n) = self.nodes.get_mut(&ino) {
                n.attr = None;
            }
        }
    }

    /// Drops nodes nobody holds once the table is big (a `find` over the home).
    fn prune(&mut self, open: &[u64]) {
        if self.nodes.len() < 100_000 {
            return;
        }
        let mut keep: std::collections::HashSet<u64> = std::collections::HashSet::new();
        for (ino, n) in &self.nodes {
            if n.lookups > 0 || open.contains(ino) || n.kind == NKind::Root {
                let mut cur = *ino;
                while keep.insert(cur) {
                    match self.nodes.get(&cur) {
                        Some(n) if n.kind != NKind::Root => cur = n.parent,
                        _ => break,
                    }
                }
            }
        }
        self.nodes.retain(|ino, _| keep.contains(ino));
        self.by_name.retain(|_, ino| keep.contains(ino));
    }
}

// ── blocks ───────────────────────────────────────────────────────────────────

type BlockResult = Result<Arc<Vec<u8>>, Errno>;

struct Slot {
    cell: tokio::sync::OnceCell<BlockResult>,
}

#[derive(Default)]
struct Blocks {
    map: HashMap<(u64, u64), Arc<Slot>>,
    order: VecDeque<((u64, u64), usize)>,
    bytes: usize,
}

impl Blocks {
    fn drop_ino(&mut self, ino: u64) {
        self.map.retain(|(i, _), _| *i != ino);
        let mut freed = 0;
        self.order.retain(|((i, _), n)| {
            if *i == ino {
                freed += n;
                false
            } else {
                true
            }
        });
        self.bytes -= freed.min(self.bytes);
    }

    fn admit(&mut self, key: (u64, u64), n: usize, cap: usize) {
        self.order.push_back((key, n));
        self.bytes += n;
        while self.bytes > cap {
            let Some((k, m)) = self.order.pop_front() else { break };
            self.bytes -= m.min(self.bytes);
            self.map.remove(&k);
        }
    }
}

// ── open files ───────────────────────────────────────────────────────────────

struct Spool {
    file: std::fs::File,
    path: PathBuf,
    dirty: bool,
}

impl Drop for Spool {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

struct Handle {
    ino: u64,
    path: String,
    /// `(mtime_ns, size)` when opened: a block from another version drops the cache.
    stamp: (i64, u64),
    next_block: u64,
    ahead: u64,
    spool: Option<Spool>,
    mode: u32,
    remote_bytes: u64,
    waited: Duration,
    fetched: u64,
    hits: u64,
}

// ── counters ─────────────────────────────────────────────────────────────────

#[derive(Default, Clone)]
struct OpStat {
    n: u64,
    errors: u64,
    recent: VecDeque<u32>,
}

#[derive(Default)]
struct Stats {
    ops: HashMap<&'static str, OpStat>,
    bytes_read: u64,
    bytes_served: u64,
    bytes_written: u64,
    hits: u64,
    misses: u64,
    last_error: Option<String>,
    window: HashMap<&'static str, OpStat>,
}

fn pct(v: &VecDeque<u32>, p: f64) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    let mut s: Vec<u32> = v.iter().copied().collect();
    s.sort_unstable();
    s[((p * s.len() as f64) as usize).min(s.len() - 1)] as f64 / 1000.0
}

/// Events for the hill-climb log (ptxp-metrics), when the binary installs one.
pub type Recorder = Arc<dyn ptxp_api::metrics::Recorder>;

// ── the filesystem ───────────────────────────────────────────────────────────

pub struct Core {
    remote: Arc<dyn Remote>,
    pub opts: Opts,
    table: Mutex<Table>,
    shared: Mutex<Option<(Shared, Instant, u64)>>,
    roots_lock: tokio::sync::Mutex<()>,
    blocks: Mutex<Blocks>,
    handles: Mutex<HashMap<u64, Handle>>,
    dirs: Mutex<HashMap<u64, Listing>>,
    next_fh: std::sync::atomic::AtomicU64,
    stats: Mutex<Stats>,
    mounted: std::sync::atomic::AtomicBool,
    recorder: Mutex<Option<Recorder>>,
    logged: Mutex<HashMap<String, Instant>>,
    started: SystemTime,
}

/// A folder's entries: inode, kind, name.
pub type Listing = Vec<(u64, Kind, String)>;

pub struct Entry {
    pub attr: Attr,
    pub ttl: Duration,
}

impl Core {
    pub fn new(remote: Arc<dyn Remote>, opts: Opts) -> Arc<Core> {
        Arc::new(Core {
            remote,
            opts,
            table: Mutex::new(Table::new()),
            shared: Mutex::new(None),
            roots_lock: tokio::sync::Mutex::new(()),
            blocks: Mutex::default(),
            handles: Mutex::default(),
            dirs: Mutex::default(),
            next_fh: std::sync::atomic::AtomicU64::new(1),
            stats: Mutex::default(),
            mounted: std::sync::atomic::AtomicBool::new(false),
            recorder: Mutex::new(None),
            logged: Mutex::default(),
            started: SystemTime::now(),
        })
    }

    pub fn set_recorder(&self, r: Option<Recorder>) {
        *self.recorder.lock().unwrap() = r;
    }

    pub fn is_mounted(&self) -> bool {
        self.mounted.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn set_mounted(&self, on: bool) {
        self.mounted.store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// One line in the agent's log, the same text at most once a minute.
    fn log(&self, text: String) {
        let mut seen = self.logged.lock().unwrap();
        seen.retain(|_, t| t.elapsed() < Duration::from_secs(60));
        if seen.len() < 256 && !seen.contains_key(&text) {
            eprintln!("{} /mac: {text}", super::clock());
            seen.insert(text, Instant::now());
        }
    }

    fn note(&self, op: &'static str, took: Duration, err: Option<Errno>) {
        let us = took.as_micros().min(u32::MAX as u128) as u32;
        let add = |st: &mut OpStat| {
            st.n += 1;
            if err.is_some() {
                st.errors += 1;
            }
            st.recent.push_back(us);
            if st.recent.len() > 512 {
                st.recent.pop_front();
            }
        };
        let mut s = self.stats.lock().unwrap();
        add(s.ops.entry(op).or_default());
        add(s.window.entry(op).or_default());
    }

    /// A remote call with its own deadline (whatever the remote does), and
    /// at once `EIO` when the link is down or has gone quiet.
    async fn call(&self, op: Op, args: Value, wait: Duration) -> Result<(Value, Vec<u8>), Errno> {
        if !self.remote.connected() {
            self.log("your computer is not connected: /mac answers EIO until it links (ptxp attach there)".into());
            return Err(libc::EIO);
        }
        if self.remote.quiet_for().is_some_and(|q| q > self.opts.quiet_limit) {
            self.log(format!("your computer has said nothing for {}s: /mac answers EIO until it does", self.opts.quiet_limit.as_secs()));
            return Err(libc::EIO);
        }
        // The answer, or the deadline, or the computer going quiet while it is
        // awaited (a killed daemon behind an edge that keeps the socket open).
        let deadline = tokio::time::Instant::now() + wait + Duration::from_millis(250);
        let fut = self.remote.call(op, args, wait);
        tokio::pin!(fut);
        let r = loop {
            tokio::select! {
                r = &mut fut => break Ok(r),
                _ = tokio::time::sleep_until(deadline.min(tokio::time::Instant::now() + Duration::from_millis(250))) => {
                    if self.remote.quiet_for().is_some_and(|q| q > self.opts.quiet_limit) {
                        self.log(format!("your computer has said nothing for {}s: /mac answers EIO until it does", self.opts.quiet_limit.as_secs()));
                        return Err(libc::EIO);
                    }
                    if tokio::time::Instant::now() >= deadline {
                        break Err(());
                    }
                }
            }
        };
        match r {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => {
                let n = errno_of(&e);
                let text = match &e {
                    RemoteError::Link(l) => l.text().to_string(),
                    RemoteError::Answer(s) => s.clone(),
                };
                if n == libc::EACCES {
                    self.log(format!("refused (EACCES): {}", text.trim_start_matches("EACCES: ")));
                } else if n == libc::EIO {
                    self.log(format!("{op:?} failed (EIO): {text}"));
                }
                if n != libc::ENOENT {
                    self.stats.lock().unwrap().last_error = Some(text);
                }
                Err(n)
            }
            Err(_) => {
                self.log(format!("your computer did not answer {op:?} within {:.1}s (EIO)", wait.as_secs_f64()));
                self.stats.lock().unwrap().last_error = Some(format!("{op:?} timed out"));
                Err(libc::EIO)
            }
        }
    }

    /// The roots, fetched when unknown, older than 30 s or the link changed.
    async fn shared(&self) -> Result<Shared, Errno> {
        let fresh = |s: &Option<(Shared, Instant, u64)>| s.as_ref().filter(|(_, at, g)| at.elapsed() < Duration::from_secs(30) && *g == self.remote.link_gen()).map(|(s, _, _)| s.clone());
        if let Some(s) = fresh(&self.shared.lock().unwrap()) {
            return Ok(s);
        }
        let _one = self.roots_lock.lock().await;
        if let Some(s) = fresh(&self.shared.lock().unwrap()) {
            return Ok(s);
        }
        let gen = self.remote.link_gen();
        match self.call(Op::FsRoots, json!({}), self.opts.meta_timeout).await {
            Ok((v, _)) => {
                let r: FsRoots = serde_json::from_value(v).unwrap_or_default();
                let s = Shared::from_roots(&r);
                if s.roots.is_empty() {
                    self.log("your computer shares no folders with boxes (ptxp link --allow-files ~ there)".into());
                }
                *self.shared.lock().unwrap() = Some((s.clone(), Instant::now(), gen));
                Ok(s)
            }
            // The last roots known still shape the folders above them; their files answer EIO.
            Err(e) => self.shared.lock().unwrap().as_ref().map(|(s, _, _)| s.clone()).ok_or(e),
        }
    }

    /// What the last `fs.roots` said, without asking.
    pub fn known_roots(&self) -> Option<Shared> {
        self.shared.lock().unwrap().as_ref().map(|(s, _, _)| s.clone())
    }

    fn made_up(&self, ino: u64) -> Attr {
        Attr { ino, kind: Kind::Dir, size: 0, perm: 0o555, nlink: 2, mtime: self.started, ctime: self.started, uid: self.opts.uid, gid: self.opts.gid }
    }

    fn alias_attr(&self, ino: u64, target: &str) -> Attr {
        Attr { ino, kind: Kind::Link, size: target.len() as u64, perm: 0o777, nlink: 1, mtime: self.started, ctime: self.started, uid: self.opts.uid, gid: self.opts.gid }
    }

    fn attr_of(&self, ino: u64, a: &FsAttr, write: bool) -> Attr {
        let kind = kind_of(a);
        let mut perm = (a.mode & 0o7777) as u16;
        if !write && kind != Kind::Link {
            perm &= !0o222;
        }
        // An open file being written: the size it has on the box.
        let size = self.handles.lock().unwrap().values().find(|h| h.ino == ino && h.spool.as_ref().is_some_and(|s| s.dirty)).and_then(|h| h.spool.as_ref()?.file.metadata().ok()).map(|m| m.len()).unwrap_or(a.size);
        Attr {
            ino,
            kind,
            size,
            perm: if kind == Kind::Link { 0o777 } else { perm },
            nlink: if kind == Kind::Dir { 2 } else { 1 },
            mtime: time_of(a.mtime_ns),
            ctime: time_of(a.ctime_ns.max(a.mtime_ns)),
            uid: self.opts.uid,
            gid: self.opts.gid,
        }
    }

    /// A fresh `fs.lstat`; a changed file drops its cached blocks.
    async fn stat_remote(&self, ino: u64, path: &str) -> Result<FsAttr, Errno> {
        let (v, _) = self.call(Op::FsLstat, json!({ "path": path }), self.opts.meta_timeout).await?;
        let a: FsAttr = serde_json::from_value(v).map_err(|_| libc::EIO)?;
        self.remember(ino, a.clone());
        Ok(a)
    }

    fn remember(&self, ino: u64, a: FsAttr) {
        let changed = {
            let mut t = self.table.lock().unwrap();
            let Some(n) = t.nodes.get_mut(&ino) else { return };
            let changed = n.attr.as_ref().is_some_and(|(old, _)| old.mtime_ns != a.mtime_ns || old.size != a.size);
            n.attr = Some((a, Instant::now()));
            changed
        };
        if changed {
            self.blocks.lock().unwrap().drop_ino(ino);
        }
    }

    fn cached(&self, ino: u64) -> Option<FsAttr> {
        let t = self.table.lock().unwrap();
        let (a, at) = t.nodes.get(&ino)?.attr.as_ref()?;
        (at.elapsed() < self.opts.attr_ttl).then(|| a.clone())
    }

    /// The node's path and how it stands, or ENOENT/ESTALE.
    fn node(&self, ino: u64) -> Result<(String, NKind), Errno> {
        let t = self.table.lock().unwrap();
        let n = t.nodes.get(&ino).ok_or(libc::ENOENT)?;
        let kind = n.kind.clone();
        Ok((t.path(ino).ok_or(libc::ENOENT)?, kind))
    }

    fn timed<T>(&self, op: &'static str, t: Instant, r: Result<T, Errno>) -> Result<T, Errno> {
        self.note(op, t.elapsed(), r.as_ref().err().copied());
        r
    }

    // ── the operations the kernel asks for ──

    pub async fn lookup(&self, parent: u64, name: &str) -> Result<Entry, Errno> {
        let t = Instant::now();
        let r = self.lookup_inner(parent, name).await;
        if let Ok(e) = &r {
            if let Some(n) = self.table.lock().unwrap().nodes.get_mut(&e.attr.ino) {
                n.lookups += 1;
            }
        }
        self.timed("lookup", t, r)
    }

    async fn lookup_inner(&self, parent: u64, name: &str) -> Result<Entry, Errno> {
        let (ppath, pkind) = self.node(parent)?;
        if matches!(pkind, NKind::Alias(_)) {
            return Err(libc::ENOTDIR);
        }
        let sh = self.shared().await?;
        if pkind == NKind::Root {
            if let Some((_, target)) = sh.aliases().into_iter().find(|(n, _)| n == name) {
                let ino = self.table.lock().unwrap().child(parent, name, NKind::Alias(target.clone()));
                return Ok(Entry { attr: self.alias_attr(ino, &target), ttl: Duration::from_secs(10) });
            }
        }
        let path = join(&ppath, name);
        match sh.place(&path) {
            Place::Above => {
                let ino = self.table.lock().unwrap().child(parent, name, NKind::Above);
                Ok(Entry { attr: self.made_up(ino), ttl: Duration::from_secs(10) })
            }
            Place::Outside => {
                self.log(format!("refused (EACCES): {path} is outside what your computer shares with boxes (ptxp link --status there)"));
                Err(libc::EACCES)
            }
            Place::Real { write } => {
                let ino = self.table.lock().unwrap().child(parent, name, NKind::Real);
                let a = match self.cached(ino) {
                    Some(a) => a,
                    None => self.stat_remote(ino, &path).await?,
                };
                Ok(Entry { attr: self.attr_of(ino, &a, write), ttl: self.opts.attr_ttl })
            }
        }
    }

    pub fn forget(&self, ino: u64, n: u64) {
        let open: Vec<u64> = self.handles.lock().unwrap().values().map(|h| h.ino).collect();
        let mut t = self.table.lock().unwrap();
        if let Some(node) = t.nodes.get_mut(&ino) {
            node.lookups = node.lookups.saturating_sub(n);
        }
        t.prune(&open);
    }

    pub async fn getattr(&self, ino: u64) -> Result<Attr, Errno> {
        let t = Instant::now();
        let r = self.getattr_inner(ino).await;
        self.timed("getattr", t, r)
    }

    async fn getattr_inner(&self, ino: u64) -> Result<Attr, Errno> {
        let (path, kind) = self.node(ino)?;
        match kind {
            NKind::Root => {
                let sh = self.shared().await.ok();
                match sh.map(|s| s.place("/")) {
                    Some(Place::Real { write }) => {
                        let a = match self.cached(ino) {
                            Some(a) => a,
                            None => self.stat_remote(ino, "/").await?,
                        };
                        Ok(self.attr_of(ino, &a, write))
                    }
                    _ => Ok(self.made_up(ino)),
                }
            }
            NKind::Above => Ok(self.made_up(ino)),
            NKind::Alias(t) => Ok(self.alias_attr(ino, &t)),
            NKind::Real => {
                let sh = self.shared().await?;
                let write = match sh.place(&path) {
                    Place::Real { write } => write,
                    _ => return Err(libc::EACCES),
                };
                let a = match self.cached(ino) {
                    Some(a) => a,
                    None => self.stat_remote(ino, &path).await?,
                };
                Ok(self.attr_of(ino, &a, write))
            }
        }
    }

    pub async fn readlink(&self, ino: u64) -> Result<String, Errno> {
        let t = Instant::now();
        let r = async {
            let (path, kind) = self.node(ino)?;
            match kind {
                NKind::Alias(t) => Ok(t),
                NKind::Real => {
                    let a = match self.cached(ino) {
                        Some(a) => a,
                        None => self.stat_remote(ino, &path).await?,
                    };
                    a.target.map(|t| link_target(&self.opts.mountpoint, &t)).ok_or(libc::EINVAL)
                }
                _ => Err(libc::EINVAL),
            }
        }
        .await;
        self.timed("readlink", t, r)
    }

    /// A folder's entries (`.` and `..` not included), kept for the
    /// handle's readdir calls so paging sees one listing.
    pub async fn opendir(&self, ino: u64) -> Result<u64, Errno> {
        let t = Instant::now();
        let r = self.list(ino).await;
        let r = self.timed("readdir", t, r).map(|entries| {
            let fh = self.next_fh.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.dirs.lock().unwrap().insert(fh, entries);
            fh
        });
        r
    }

    pub fn readdir(&self, fh: u64) -> Listing {
        self.dirs.lock().unwrap().get(&fh).cloned().unwrap_or_default()
    }

    pub fn releasedir(&self, fh: u64) {
        self.dirs.lock().unwrap().remove(&fh);
    }

    async fn list(&self, ino: u64) -> Result<Listing, Errno> {
        let (path, kind) = self.node(ino)?;
        let sh = match self.shared().await {
            Ok(s) => s,
            // Not linked and never was: `ls /mac` is empty, not an error.
            Err(_) if kind == NKind::Root => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let place = sh.place(&path);
        match (kind.clone(), place) {
            (NKind::Alias(_), _) => Err(libc::ENOTDIR),
            (NKind::Root | NKind::Above, Place::Above) => {
                let mut out = Vec::new();
                if kind == NKind::Root {
                    for (name, target) in sh.aliases() {
                        let c = self.table.lock().unwrap().child(ino, &name, NKind::Alias(target));
                        out.push((c, Kind::Link, name));
                    }
                }
                for name in sh.children(&path) {
                    let child = join(&path, &name);
                    let k = if sh.place(&child) == Place::Above { NKind::Above } else { NKind::Real };
                    let c = self.table.lock().unwrap().child(ino, &name, k);
                    out.push((c, Kind::Dir, name));
                }
                Ok(out)
            }
            (_, Place::Real { .. }) => {
                let (v, _) = self.call(Op::FsReaddir, json!({ "path": path }), self.opts.meta_timeout).await?;
                let entries: Vec<FsAttr> = v.get("entries").cloned().and_then(|e| serde_json::from_value(e).ok()).unwrap_or_default();
                let mut out = Vec::with_capacity(entries.len());
                for e in entries {
                    if e.name.is_empty() || e.name.contains('/') || e.name == "." || e.name == ".." {
                        continue;
                    }
                    let c = self.table.lock().unwrap().child(ino, &e.name, NKind::Real);
                    let kind = if e.kind == "denied" { Kind::File } else { kind_of(&e) };
                    if e.kind != "denied" {
                        self.remember(c, e.clone());
                    }
                    out.push((c, kind, e.name));
                }
                Ok(out)
            }
            (_, Place::Outside) => Err(libc::EACCES),
            (_, Place::Above) => Err(libc::ENOENT),
        }
    }

    /// A handle on a file. Opened for writing, its content is spooled on
    /// the box (empty with `truncate`) and sent back on flush/close.
    /// The bool: the kernel may keep its cached pages (the file did not change).
    pub async fn open(&self, ino: u64, write: bool, truncate: bool) -> Result<(u64, bool), Errno> {
        let t = Instant::now();
        let r = self.open_inner(ino, write, truncate).await;
        self.timed("open", t, r)
    }

    async fn open_inner(&self, ino: u64, write: bool, truncate: bool) -> Result<(u64, bool), Errno> {
        let (path, kind) = self.node(ino)?;
        if kind != NKind::Real {
            return Err(if write { libc::EACCES } else { libc::EISDIR });
        }
        let sh = self.shared().await?;
        let writable = matches!(sh.place(&path), Place::Real { write: true });
        if write && !writable {
            self.log(format!("refused (EACCES): {path} is read-only for boxes"));
            return Err(libc::EACCES);
        }
        let before = self.table.lock().unwrap().nodes.get(&ino).and_then(|n| n.attr.as_ref().map(|(a, _)| (a.mtime_ns, a.size)));
        let a = self.stat_remote(ino, &path).await?;
        if kind_of(&a) == Kind::Dir {
            return Err(libc::EISDIR);
        }
        let keep = before == Some((a.mtime_ns, a.size));
        let spool = if write {
            let mut s = self.new_spool()?;
            if !truncate {
                self.download(&path, a.size, &s.file).await?;
            }
            s.dirty = truncate;
            Some(s)
        } else {
            None
        };
        let fh = self.next_fh.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let h = Handle { ino, path, stamp: (a.mtime_ns, a.size), next_block: 0, ahead: 2, spool, mode: a.mode & 0o777, remote_bytes: 0, waited: Duration::ZERO, fetched: 0, hits: 0 };
        self.handles.lock().unwrap().insert(fh, h);
        Ok((fh, keep && !write))
    }

    fn new_spool(&self) -> Result<Spool, Errno> {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        let _ = std::fs::DirBuilder::new().mode(0o700).recursive(true).create(&self.opts.spool);
        let n = self.next_fh.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = self.opts.spool.join(format!("{}-{n}", std::process::id()));
        let file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(true).mode(0o600).open(&path).map_err(|e| e.raw_os_error().unwrap_or(libc::EIO))?;
        Ok(Spool { file, path, dirty: false })
    }

    async fn download(&self, path: &str, size: u64, to: &std::fs::File) -> Result<(), Errno> {
        use std::os::unix::fs::FileExt;
        let mut off = 0u64;
        while off < size {
            let (_, data) = self.call(Op::FsPread, json!({ "path": path, "offset": off, "len": super::answer::MAX_PREAD }), self.opts.data_timeout).await?;
            if data.is_empty() {
                break;
            }
            to.write_all_at(&data, off).map_err(|e| e.raw_os_error().unwrap_or(libc::EIO))?;
            off += data.len() as u64;
        }
        Ok(())
    }

    /// File data through the block cache, with readahead for a sequential reader.
    pub async fn read(self: &Arc<Self>, fh: u64, offset: u64, size: u32) -> Result<Vec<u8>, Errno> {
        let t = Instant::now();
        let r = self.read_inner(fh, offset, size).await;
        if let Ok(b) = &r {
            self.stats.lock().unwrap().bytes_served += b.len() as u64;
        }
        self.timed("read", t, r)
    }

    async fn read_inner(self: &Arc<Self>, fh: u64, offset: u64, size: u32) -> Result<Vec<u8>, Errno> {
        let (ino, path, stamp, spool, ahead) = {
            let mut hs = self.handles.lock().unwrap();
            let h = hs.get_mut(&fh).ok_or(libc::EBADF)?;
            let first = offset / BLOCK;
            // Sequential: the window grows to `readahead`; a seek resets it.
            if first == h.next_block || first + 1 == h.next_block {
                h.ahead = (h.ahead * 2).min(self.opts.readahead.max(1));
            } else {
                h.ahead = 2;
            }
            h.next_block = (offset + size as u64).div_ceil(BLOCK);
            let spool = h.spool.as_ref().and_then(|s| s.file.try_clone().ok());
            (h.ino, h.path.clone(), h.stamp, spool, h.ahead)
        };
        if let Some(f) = spool {
            use std::os::unix::fs::FileExt;
            let mut buf = vec![0u8; size as usize];
            let n = f.read_at(&mut buf, offset).map_err(|e| e.raw_os_error().unwrap_or(libc::EIO))?;
            buf.truncate(n);
            return Ok(buf);
        }
        let file_size = stamp.1;
        if offset >= file_size || size == 0 {
            return Ok(Vec::new());
        }
        let end = (offset + size as u64).min(file_size);
        let (first, last) = (offset / BLOCK, (end - 1) / BLOCK);
        let last_block = (file_size - 1) / BLOCK;
        for b in last + 1..=(last + ahead).min(last_block) {
            let me = self.clone();
            let p = path.clone();
            tokio::spawn(async move {
                let _ = me.block(fh, ino, &p, b, true).await;
            });
        }
        let mut wants = Vec::new();
        for b in first..=last {
            wants.push(self.block(fh, ino, &path, b, false));
        }
        let blocks = futures_util::future::join_all(wants).await;
        let mut out = Vec::with_capacity((end - offset) as usize);
        for (i, b) in blocks.into_iter().enumerate() {
            let data = b?;
            let bstart = (first + i as u64) * BLOCK;
            let from = offset.saturating_sub(bstart) as usize;
            let to = ((end - bstart) as usize).min(data.len());
            if from < to {
                out.extend_from_slice(&data[from..to]);
            }
            if data.len() < BLOCK as usize && first + i as u64 != last_block {
                break; // the file shrank under the reader
            }
        }
        Ok(out)
    }

    /// One block: from the cache, from a fetch already on its way, or fetched now.
    async fn block(&self, fh: u64, ino: u64, path: &str, idx: u64, ahead: bool) -> BlockResult {
        let slot = {
            let mut b = self.blocks.lock().unwrap();
            b.map.entry((ino, idx)).or_insert_with(|| Arc::new(Slot { cell: tokio::sync::OnceCell::new() })).clone()
        };
        let was_ready = slot.cell.initialized();
        let t = Instant::now();
        let got = std::sync::atomic::AtomicUsize::new(0);
        let r = slot
            .cell
            .get_or_init(|| async {
                let (v, data) = self.call(Op::FsPread, json!({ "path": path, "offset": idx * BLOCK, "len": BLOCK }), self.opts.data_timeout).await?;
                got.store(data.len(), std::sync::atomic::Ordering::Relaxed);
                let mt = v.get("mtime_ns").and_then(Value::as_i64).unwrap_or(0);
                let size = v.get("size").and_then(Value::as_u64).unwrap_or(0);
                // Another version of the file: what was cached of it goes.
                let stale = {
                    let mut hs = self.handles.lock().unwrap();
                    match hs.get_mut(&fh) {
                        Some(h) if h.stamp != (mt, size) => {
                            h.stamp = (mt, size);
                            true
                        }
                        _ => false,
                    }
                };
                if stale {
                    if let Some(n) = self.table.lock().unwrap().nodes.get_mut(&ino) {
                        n.attr = None;
                    }
                    let mut b = self.blocks.lock().unwrap();
                    b.drop_ino(ino);
                    b.map.insert((ino, idx), slot.clone());
                }
                Ok(Arc::new(data))
            })
            .await
            .clone();
        let fetched = got.load(std::sync::atomic::Ordering::Relaxed);
        {
            let mut b = self.blocks.lock().unwrap();
            match &r {
                Ok(d) if fetched > 0 => b.admit((ino, idx), d.len(), self.opts.cache_bytes),
                // Never keep a failure: the next read asks again.
                Err(_) if b.map.get(&(ino, idx)).is_some_and(|s| Arc::ptr_eq(s, &slot)) => {
                    b.map.remove(&(ino, idx));
                }
                _ => {}
            }
        }
        let mut s = self.stats.lock().unwrap();
        if was_ready {
            s.hits += 1;
        } else if fetched > 0 {
            s.misses += 1;
            s.bytes_read += fetched as u64;
        }
        drop(s);
        if let Some(h) = self.handles.lock().unwrap().get_mut(&fh) {
            if was_ready {
                h.hits += 1;
            }
            if fetched > 0 {
                h.fetched += 1;
                h.remote_bytes += fetched as u64;
                if !ahead {
                    h.waited += t.elapsed();
                }
            }
        }
        r
    }

    pub fn write(&self, fh: u64, offset: u64, data: &[u8]) -> Result<u32, Errno> {
        use std::os::unix::fs::FileExt;
        let t = Instant::now();
        let r = (|| {
            let mut hs = self.handles.lock().unwrap();
            let h = hs.get_mut(&fh).ok_or(libc::EBADF)?;
            let s = h.spool.as_mut().ok_or(libc::EBADF)?;
            s.file.write_all_at(data, offset).map_err(|e| e.raw_os_error().unwrap_or(libc::EIO))?;
            s.dirty = true;
            Ok(data.len() as u32)
        })();
        self.timed("write", t, r)
    }

    /// The spooled content to the computer (part file, renamed into place there).
    pub async fn flush(&self, fh: u64) -> Result<(), Errno> {
        let job = {
            let hs = self.handles.lock().unwrap();
            let Some(h) = hs.get(&fh) else { return Ok(()) };
            match &h.spool {
                Some(s) if s.dirty => Some((h.ino, h.path.clone(), h.mode, s.file.try_clone().map_err(|_| libc::EIO)?)),
                _ => None,
            }
        };
        let Some((ino, path, mode, file)) = job else { return Ok(()) };
        let t = Instant::now();
        let r = self.upload(&path, &file, mode).await;
        let bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
        let r = self.timed("upload", t, r);
        if r.is_ok() {
            if let Some(s) = self.handles.lock().unwrap().get_mut(&fh).and_then(|h| h.spool.as_mut()) {
                s.dirty = false;
            }
            self.stats.lock().unwrap().bytes_written += bytes;
        }
        if let Some(n) = self.table.lock().unwrap().nodes.get_mut(&ino) {
            n.attr = None;
        }
        self.blocks.lock().unwrap().drop_ino(ino);
        self.event("macfs.write", t.elapsed(), Some(bytes), r.err(), &[]);
        r
    }

    async fn upload(&self, path: &str, file: &std::fs::File, mode: u32) -> Result<(), Errno> {
        use base64::Engine as _;
        use std::os::unix::fs::FileExt;
        let size = file.metadata().map_err(|_| libc::EIO)?.len();
        let part = ptxp_api::util::rand_hex(8);
        let mut off = 0u64;
        let mut buf = vec![0u8; UPLOAD_CHUNK];
        loop {
            let n = (size - off).min(UPLOAD_CHUNK as u64) as usize;
            file.read_exact_at(&mut buf[..n], off).map_err(|_| libc::EIO)?;
            let done = off + n as u64 >= size;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
            let args = json!({ "path": path, "part": part, "offset": off, "b64": b64, "done": done, "mode": mode });
            self.call(Op::FsWriteAt, args, self.opts.data_timeout).await?;
            off += n as u64;
            if done {
                return Ok(());
            }
        }
    }

    pub async fn release(&self, fh: u64) -> Result<(), Errno> {
        let r = self.flush(fh).await;
        let h = self.handles.lock().unwrap().remove(&fh);
        if let Some(h) = h {
            if h.remote_bytes > 0 {
                self.event("macfs.read", h.waited, Some(h.remote_bytes), None, &[("blocks", json!(h.fetched)), ("cached_blocks", json!(h.hits))]);
            }
        }
        r
    }

    /// A new file: created empty on the computer, then open for writing.
    pub async fn create(&self, parent: u64, name: &str, mode: u32) -> Result<(Entry, u64), Errno> {
        let t = Instant::now();
        let r = async {
            let (ppath, _) = self.node(parent)?;
            let path = join(&ppath, name);
            let sh = self.shared().await?;
            if !matches!(sh.place(&path), Place::Real { write: true }) {
                self.log(format!("refused (EACCES): {path} is not writable for boxes"));
                return Err(libc::EACCES);
            }
            let part = ptxp_api::util::rand_hex(8);
            self.call(Op::FsWriteAt, json!({ "path": path, "part": part, "offset": 0, "b64": "", "done": true, "mode": mode & 0o777 }), self.opts.meta_timeout).await?;
            let ino = self.table.lock().unwrap().child(parent, name, NKind::Real);
            let a = self.stat_remote(ino, &path).await?;
            let spool = self.new_spool()?;
            let fh = self.next_fh.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let h = Handle { ino, path, stamp: (a.mtime_ns, a.size), next_block: 0, ahead: 2, spool: Some(spool), mode: mode & 0o777, remote_bytes: 0, waited: Duration::ZERO, fetched: 0, hits: 0 };
            self.handles.lock().unwrap().insert(fh, h);
            if let Some(n) = self.table.lock().unwrap().nodes.get_mut(&ino) {
                n.lookups += 1;
            }
            Ok((Entry { attr: self.attr_of(ino, &a, true), ttl: self.opts.attr_ttl }, fh))
        }
        .await;
        self.timed("create", t, r)
    }

    pub async fn mkdir(&self, parent: u64, name: &str, mode: u32) -> Result<Entry, Errno> {
        let t = Instant::now();
        let r = async {
            let (ppath, _) = self.node(parent)?;
            let path = join(&ppath, name);
            self.writable(&path).await?;
            self.call(Op::FsMkdir, json!({ "path": path, "exclusive": true, "mode": mode & 0o777 }), self.opts.meta_timeout).await?;
            let ino = self.table.lock().unwrap().child(parent, name, NKind::Real);
            let a = self.stat_remote(ino, &path).await?;
            if let Some(n) = self.table.lock().unwrap().nodes.get_mut(&ino) {
                n.lookups += 1;
            }
            Ok(Entry { attr: self.attr_of(ino, &a, true), ttl: self.opts.attr_ttl })
        }
        .await;
        self.timed("mkdir", t, r)
    }

    async fn writable(&self, path: &str) -> Result<(), Errno> {
        let sh = self.shared().await?;
        if matches!(sh.place(path), Place::Real { write: true }) {
            Ok(())
        } else {
            self.log(format!("refused (EACCES): {path} is not writable for boxes"));
            Err(libc::EACCES)
        }
    }

    pub async fn remove(&self, parent: u64, name: &str, dir: bool) -> Result<(), Errno> {
        let t = Instant::now();
        let r = async {
            let (ppath, _) = self.node(parent)?;
            let path = join(&ppath, name);
            self.writable(&path).await?;
            self.call(if dir { Op::FsRmdir } else { Op::FsUnlink }, json!({ "path": path }), self.opts.meta_timeout).await?;
            self.table.lock().unwrap().unlink(parent, name);
            Ok(())
        }
        .await;
        self.timed(if dir { "rmdir" } else { "unlink" }, t, r)
    }

    pub async fn rename(&self, parent: u64, name: &str, newparent: u64, newname: &str) -> Result<(), Errno> {
        let t = Instant::now();
        let r = async {
            let (from_dir, _) = self.node(parent)?;
            let (to_dir, _) = self.node(newparent)?;
            let (from, to) = (join(&from_dir, name), join(&to_dir, newname));
            self.writable(&from).await?;
            self.writable(&to).await?;
            self.call(Op::FsRename, json!({ "path": from, "to": to }), self.opts.meta_timeout).await?;
            let mut tb = self.table.lock().unwrap();
            tb.unlink(newparent, newname);
            if let Some(ino) = tb.by_name.remove(&(parent, name.to_string())) {
                if let Some(n) = tb.nodes.get_mut(&ino) {
                    n.parent = newparent;
                    n.name = newname.to_string();
                    n.attr = None;
                }
                tb.by_name.insert((newparent, newname.to_string()), ino);
            }
            Ok(())
        }
        .await;
        self.timed("rename", t, r)
    }

    /// Only a size change does anything (truncate); modes and times stay
    /// as the computer has them.
    pub async fn setattr(&self, ino: u64, size: Option<u64>, fh: Option<u64>) -> Result<Attr, Errno> {
        let t = Instant::now();
        let r = async {
            if let Some(size) = size {
                let spooled = {
                    let mut hs = self.handles.lock().unwrap();
                    let key = fh.filter(|f| hs.get(f).is_some_and(|h| h.spool.is_some())).or_else(|| hs.iter().find(|(_, h)| h.ino == ino && h.spool.is_some()).map(|(k, _)| *k));
                    let h = key.and_then(|k| hs.get_mut(&k));
                    match h.and_then(|h| h.spool.as_mut()) {
                        Some(s) => {
                            s.file.set_len(size).map_err(|e| e.raw_os_error().unwrap_or(libc::EIO))?;
                            s.dirty = true;
                            true
                        }
                        None => false,
                    }
                };
                if !spooled {
                    let (path, _) = self.node(ino)?;
                    self.writable(&path).await?;
                    self.call(Op::FsTruncate, json!({ "path": path, "size": size }), self.opts.meta_timeout).await?;
                    self.blocks.lock().unwrap().drop_ino(ino);
                }
                if let Some(n) = self.table.lock().unwrap().nodes.get_mut(&ino) {
                    n.attr = None;
                }
            }
            self.getattr_inner(ino).await
        }
        .await;
        self.timed("setattr", t, r)
    }

    // ── status and metrics ──

    fn event(&self, op: &str, took: Duration, bytes: Option<u64>, err: Option<Errno>, attrs: &[(&str, Value)]) {
        let Some(r) = self.recorder.lock().unwrap().clone() else { return };
        let mut s = ptxp_api::metrics::Span::start(op);
        if let Some(b) = bytes {
            s.bytes(b);
        }
        for (k, v) in attrs {
            s.attr(k, v.clone());
        }
        let mut e = s.end(err.is_none(), err.map(errno_text));
        e.ms = took.as_millis() as u64;
        r.record(&e);
    }

    /// Per op over the last minute: one event each (`macfs.lookup`, ms = p50).
    pub fn flush_window(&self) {
        let window: Vec<(&'static str, OpStat)> = std::mem::take(&mut self.stats.lock().unwrap().window).into_iter().collect();
        for (op, st) in window {
            if st.n == 0 {
                continue;
            }
            let name = format!("macfs.{op}");
            let p50 = pct(&st.recent, 0.5);
            self.event(&name, Duration::from_micros((p50 * 1000.0) as u64), None, None, &[("n", json!(st.n)), ("errors", json!(st.errors)), ("p99_ms", json!(pct(&st.recent, 0.99)))]);
        }
    }

    /// [`Core::status`] with the roots asked for first while linked.
    pub async fn status_fresh(&self) -> Value {
        if self.remote.connected() {
            let _ = self.shared().await;
        }
        self.status()
    }

    /// `ptxp local fs status`.
    pub fn status(&self) -> Value {
        let s = self.stats.lock().unwrap();
        let mut ops = serde_json::Map::new();
        let mut names: Vec<&&str> = s.ops.keys().collect();
        names.sort();
        for k in names {
            let o = &s.ops[*k];
            ops.insert((*k).to_string(), json!({ "n": o.n, "errors": o.errors, "p50_ms": pct(&o.recent, 0.5), "p99_ms": pct(&o.recent, 0.99) }));
        }
        let roots = self.known_roots().map(|r| {
            json!({
                "home": r.home,
                "roots": r.roots.iter().map(|(p, w)| json!({ "path": p, "write": *w && r.write_under.is_empty(), "write_under": if *w { r.write_under.iter().filter(|u| under(u, p)).cloned().collect::<Vec<_>>() } else { Vec::new() } })).collect::<Vec<_>>(),
            })
        });
        json!({
            "mounted": self.mounted.load(std::sync::atomic::Ordering::Relaxed),
            "mountpoint": self.opts.mountpoint,
            "connected": self.remote.connected(),
            // Since the computer's last heartbeat (null: it sends none, an older ptxp there).
            "quiet_ms": self.remote.quiet_for().map(|d| d.as_millis() as u64),
            "shared": roots,
            "ops": ops,
            "bytes_read": s.bytes_read,
            "bytes_served": s.bytes_served,
            "bytes_written": s.bytes_written,
            "cache": { "bytes": self.blocks.lock().unwrap().bytes, "hits": s.hits, "misses": s.misses },
            "open_files": self.handles.lock().unwrap().len(),
            "last_error": s.last_error,
        })
    }
}

fn errno_text(e: Errno) -> &'static str {
    match e {
        libc::ENOENT => "enoent",
        libc::EACCES => "eacces",
        libc::EIO => "eio",
        libc::EEXIST => "eexist",
        _ => "errno",
    }
}

/// Mount `/mac` and serve it while the agent runs (Linux; elsewhere nothing).
/// A failed mount is retried every 30 s (an image without sudo says why once).
pub async fn run(core: Arc<Core>) {
    {
        let c = core.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                c.flush_window();
            }
        });
    }
    #[cfg(target_os = "linux")]
    {
        let mut said = String::new();
        loop {
            match fuse::serve(core.clone()).await {
                Ok(()) => {
                    core.set_mounted(false);
                    eprintln!("{} /mac: the mount ended; mounting again", super::clock());
                }
                Err(e) => {
                    core.set_mounted(false);
                    let t = format!("{e:#}");
                    if t != said {
                        eprintln!("{} /mac: not mounted: {t}", super::clock());
                        said = t;
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = core;
        std::future::pending::<()>().await;
    }
}
