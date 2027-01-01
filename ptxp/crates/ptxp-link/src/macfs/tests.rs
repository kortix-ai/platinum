//! /mac without a kernel: [`Core`] against this computer's real answers
//! (answer.rs, the policy) on a fixture HOME, and against links that hang,
//! drop or go quiet.
use super::*;
use crate::answer::{answer_full, PortMap};
use crate::protocol::{FsRoot, Request};
use crate::LinkPolicy;
use sha2::Digest as _;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// The computer answering in-process, as its daemon would.
struct Here {
    policy: LinkPolicy,
    home: PathBuf,
    up: AtomicBool,
    hang: AtomicBool,
    preads: AtomicUsize,
    quiet: Mutex<Option<Duration>>,
}

impl Remote for Here {
    fn call(&self, op: Op, args: Value, _wait: Duration) -> Pending {
        let (p, h) = (self.policy.clone(), self.home.clone());
        if op == Op::FsPread {
            self.preads.fetch_add(1, Ordering::Relaxed);
        }
        let hang = self.hang.load(Ordering::Relaxed);
        Box::pin(async move {
            if hang {
                // A computer that never answers (a dead network under a live socket).
                std::future::pending::<()>().await;
            }
            match answer_full(&p, &Request { id: 1, op, args }, &PortMap::new(), &h).await {
                Ok((v, d)) => Ok((v, d.unwrap_or_default())),
                Err(e) => Err(RemoteError::Answer(e)),
            }
        })
    }
    fn connected(&self) -> bool {
        self.up.load(Ordering::Relaxed)
    }
    fn quiet_for(&self) -> Option<Duration> {
        *self.quiet.lock().unwrap()
    }
}

struct Rig {
    _dir: tempfile::TempDir,
    home: PathBuf,
    temp: PathBuf,
    here: Arc<Here>,
    core: Arc<Core>,
}

/// A fixture computer: `home` (read; write to Desktop), `tmp` (read-only),
/// both canonical (macOS's tempdir is under /var → /private/var).
fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let home = base.join("home");
    let temp = base.join("tmp/T");
    for d in ["Desktop", "Downloads", "Projects", ".ssh"] {
        std::fs::create_dir_all(home.join(d)).unwrap();
    }
    std::fs::create_dir_all(temp.join("TemporaryItems/NSIRD_screencaptureui_ClS34v")).unwrap();
    std::fs::write(home.join("Projects/notes.md"), "notes\n").unwrap();
    std::fs::write(home.join(".ssh/id_ed25519"), "secret key").unwrap();
    std::os::unix::fs::symlink("/etc/hosts", home.join("Projects/hosts-link")).unwrap();
    std::os::unix::fs::symlink("notes.md", home.join("Projects/rel-link")).unwrap();
    let policy = LinkPolicy {
        files: vec!["~".into()],
        write: true,
        write_files: vec!["~/Desktop".into()],
        read_only: vec![temp.to_string_lossy().into_owned()],
        ..LinkPolicy::default()
    };
    let here = Arc::new(Here { policy, home: home.clone(), up: AtomicBool::new(true), hang: AtomicBool::new(false), preads: AtomicUsize::new(0), quiet: Mutex::new(None) });
    let opts = Opts {
        meta_timeout: Duration::from_millis(300),
        data_timeout: Duration::from_millis(300),
        spool: base.join("spool"),
        uid: 1000,
        gid: 1000,
        ..Opts::default()
    };
    let core = Core::new(here.clone(), opts);
    Rig { _dir: dir, home, temp, here, core }
}

/// Lookups from `/mac` down to `path` (a computer path), as the kernel walks.
async fn walk(core: &Core, path: &str) -> Result<Entry, Errno> {
    let mut ino = 1;
    let mut last = None;
    for part in path.split('/').filter(|s| !s.is_empty()) {
        let e = core.lookup(ino, part).await?;
        ino = e.attr.ino;
        last = Some(e);
    }
    last.ok_or(libc::EINVAL)
}

async fn read_all(core: &Arc<Core>, path: &str) -> Result<Vec<u8>, Errno> {
    let e = walk(core, path).await?;
    let (fh, _) = core.open(e.attr.ino, false, false).await?;
    let mut out = Vec::new();
    loop {
        // The kernel's reads: 128 KiB each.
        let b = core.read(fh, out.len() as u64, 128 << 10).await?;
        if b.is_empty() {
            break;
        }
        out.extend_from_slice(&b);
    }
    core.release(fh).await?;
    Ok(out)
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

// ── what the computer shares, and how its paths stand ──

fn shared() -> Shared {
    Shared::from_roots(&FsRoots {
        home: "/Users/m".into(),
        user: "m".into(),
        roots: vec![
            FsRoot { path: "/Users/m".into(), write: true, why: "files".into() },
            FsRoot { path: "/private/var/folders/4b/k94fgt8575n7lh1hsrywfm5w0000gn/T".into(), write: false, why: "temp".into() },
        ],
        write_under: vec!["/Users/m/Desktop".into(), "/Users/m/Downloads".into()],
    })
}

#[test]
fn computer_paths_are_real_made_up_or_refused() {
    let sh = shared();
    assert_eq!(sh.place("/"), Place::Above);
    assert_eq!(sh.place("/Users"), Place::Above);
    assert_eq!(sh.place("/private/var/folders/4b"), Place::Above);
    assert_eq!(sh.place("/Users/m"), Place::Real { write: false }, "~ itself: writes only to Desktop and Downloads");
    assert_eq!(sh.place("/Users/m/Projects/a.rs"), Place::Real { write: false });
    assert_eq!(sh.place("/Users/m/Desktop/shot.png"), Place::Real { write: true });
    let shot = "/private/var/folders/4b/k94fgt8575n7lh1hsrywfm5w0000gn/T/TemporaryItems/NSIRD_screencaptureui_ClS34v/Screenshot 2026-10-27 at 00.31.15.png";
    assert_eq!(sh.place(shot), Place::Real { write: false }, "the temp folder is read-only");
    assert_eq!(sh.place("/Users/other"), Place::Outside);
    assert_eq!(sh.place("/Users/m-evil"), Place::Outside, "whole components");
    assert_eq!(sh.place("/private/var/folders/4b/k94fgt8575n7lh1hsrywfm5w0000gn/C"), Place::Outside, "only T of the per-user folder");
    assert_eq!(sh.place("/etc/hosts"), Place::Outside);
    assert_eq!(sh.place("/private/tmp"), Place::Outside, "/tmp is never the computer's");
}

#[test]
fn made_up_folders_list_only_the_way_down() {
    let sh = shared();
    assert_eq!(sh.children("/"), vec!["Users", "private"]);
    assert_eq!(sh.children("/Users"), vec!["m"]);
    assert_eq!(sh.children("/private/var/folders"), vec!["4b"]);
    assert_eq!(sh.children("/private/var/folders/4b/k94fgt8575n7lh1hsrywfm5w0000gn"), vec!["T"]);
    assert!(sh.children("/Users/m").is_empty(), "a root's own entries come from the computer");
    assert_eq!(sh.aliases(), vec![("home".to_string(), "Users/m".to_string()), ("var".to_string(), "private/var".to_string())]);
}

#[test]
fn the_whole_disk_shared_has_no_aliases() {
    let sh = Shared { roots: vec![("/".into(), false)], ..Shared::default() };
    assert_eq!(sh.place("/etc/hosts"), Place::Real { write: false });
    assert!(sh.aliases().is_empty());
}

#[test]
fn absolute_link_targets_stay_on_the_computer() {
    assert_eq!(link_target("/mac", "/Users/m/real"), "/mac/Users/m/real");
    assert_eq!(link_target("/mac", "/etc/hosts"), "/mac/etc/hosts", "never the box's /etc/hosts");
    assert_eq!(link_target("/mac", "../x"), "../x");
}

#[test]
fn computer_errors_map_to_errnos() {
    let a = |s: &str| errno_of(&RemoteError::Answer(s.into()));
    assert_eq!(a("ENOENT: ~/x: no such file or directory"), libc::ENOENT);
    assert_eq!(a("EACCES: /etc is outside what boxes may reach (~)"), libc::EACCES);
    assert_eq!(a("ENOTEMPTY: ~/d: directory not empty"), libc::ENOTEMPTY);
    assert_eq!(a("this computer's ptxp does not know that request: update ptxp here"), libc::EIO);
    assert_eq!(a("writing to this computer is not allowed: the user turned it off (ptxp link --allow-write there turns it back on)"), libc::EACCES);
    assert_eq!(errno_of(&RemoteError::Link(crate::agent::AskError::Gone)), libc::EIO);
    assert_eq!(errno_of(&RemoteError::Link(crate::agent::AskError::Timeout)), libc::EIO);
}

// ── the policy's temp roots ──

#[test]
fn the_temp_folder_is_readable_and_never_writable() {
    let r = rig();
    let shot = r.temp.join("TemporaryItems/NSIRD_screencaptureui_ClS34v/Screenshot 2026-10-27 at 00.31.15.png");
    std::fs::write(&shot, b"png").unwrap();
    let p = &r.here.policy;
    assert!(crate::policy::allowed_path(p, &s(&shot), false, &r.home).is_ok());
    let w = crate::policy::allowed_path(p, &s(&shot), true, &r.home).unwrap_err().to_string();
    assert!(w.contains("read-only for boxes"), "{w}");
    // Outside every root, temp or not.
    assert!(crate::policy::allowed_path(p, &s(&r.temp.join("../C/x")), false, &r.home).is_err());
    let roots = crate::policy::roots(p, &r.home);
    assert_eq!(roots.iter().map(|x| (x.path.clone(), x.write)).collect::<Vec<_>>(), vec![(r.home.clone(), true), (r.temp.clone(), false)]);
    // A policy with no files still reaches the temp folder, read-only.
    let only_temp = LinkPolicy { files: vec![], write: true, ..p.clone() };
    assert!(crate::policy::allowed_path(&only_temp, &s(&shot), false, &r.home).is_ok());
    assert!(crate::policy::allowed_path(&only_temp, &s(&r.home.join("Projects/notes.md")), false, &r.home).is_err());
}

#[test]
fn tmpdir_in_the_policy_is_this_users_temp_folder() {
    let home = Path::new("/nowhere");
    assert_eq!(crate::policy::expand("$TMPDIR", home), crate::policy::expand(&s(&crate::policy::temp_dir()), home));
    assert_eq!(crate::policy::expand("$TMPDIR/TemporaryItems", home), crate::policy::expand(&s(&crate::policy::temp_dir().join("TemporaryItems")), home));
    assert_eq!(crate::policy::expand("$TMPDIRx", home), Path::new("/nowhere/$TMPDIRx"), "only the whole word");
    // Defaults: the temp folder read-only, the clipboard readable (images and text).
    let d = LinkPolicy::default();
    assert_eq!(d.read_only, vec!["$TMPDIR".to_string()]);
    assert!(d.paste_images && d.paste);
    // An older link.json has neither field: it gets the defaults; an emptied list stays empty.
    let old: LinkPolicy = serde_json::from_str(r#"{"files":["~"],"write":true}"#).unwrap();
    assert_eq!(old.read_only, vec!["$TMPDIR".to_string()]);
    let off: LinkPolicy = serde_json::from_str(r#"{"files":["~"],"read_only":[]}"#).unwrap();
    assert!(off.read_only.is_empty());
    assert!(serde_json::to_string(&off).unwrap().contains("\"read_only\":[]"));
}

#[test]
fn a_protected_entry_is_listed_by_name_only() {
    let r = rig();
    let p = &r.here.policy;
    assert!(crate::policy::hidden(p, &r.home.join(".ssh/id_ed25519"), &r.home));
    assert!(!crate::policy::hidden(p, &r.home.join("Projects/notes.md"), &r.home));
    // lstat of a symlink is the link itself, even when it points outside.
    assert!(crate::policy::allowed_entry(p, &s(&r.home.join("Projects/hosts-link")), false, &r.home).is_ok());
    assert!(crate::policy::allowed_path(p, &s(&r.home.join("Projects/hosts-link")), false, &r.home).is_err());
}

// ── the filesystem over the computer's answers ──

#[tokio::test]
async fn the_exact_computer_path_resolves_through_made_up_folders() {
    let r = rig();
    let shot = r.temp.join("TemporaryItems/NSIRD_screencaptureui_ClS34v/Screenshot 2026-10-27 at 00.31.15.png");
    let png = b"\x89PNG\r\n\x1a\nfixture";
    std::fs::write(&shot, png).unwrap();
    assert_eq!(read_all(&r.core, &s(&shot)).await.unwrap(), png);
    // The way down is made up here: no request for the folders above a root.
    let e = walk(&r.core, &s(r.temp.parent().unwrap())).await.unwrap();
    assert_eq!((e.attr.kind, e.attr.perm), (Kind::Dir, 0o555));
    // A temp file is read-only, whatever its mode on the computer.
    let f = walk(&r.core, &s(&shot)).await.unwrap();
    assert_eq!(f.attr.perm & 0o222, 0, "{:o}", f.attr.perm);
    assert_eq!((f.attr.uid, f.attr.gid), (1000, 1000), "owned by dev on the box");
    assert_eq!(r.core.open(f.attr.ino, true, false).await.err(), Some(libc::EACCES));
}

#[tokio::test]
async fn listings_and_aliases() {
    let r = rig();
    let root = r.core.opendir(1).await.unwrap();
    let names: Vec<String> = r.core.readdir(root).into_iter().map(|(_, _, n)| n).collect();
    assert!(names.contains(&"home".to_string()), "{names:?}");
    let first = r.home.components().nth(1).unwrap().as_os_str().to_string_lossy().into_owned();
    assert!(names.contains(&first), "{names:?}");
    // /mac/home → the computer's home.
    let h = r.core.lookup(1, "home").await.unwrap();
    assert_eq!(h.attr.kind, Kind::Link);
    assert_eq!(r.core.readlink(h.attr.ino).await.unwrap(), s(&r.home).trim_start_matches('/'));
    // A real folder: the computer's entries; a key is listed, never read.
    let d = walk(&r.core, &s(&r.home)).await.unwrap();
    let fh = r.core.opendir(d.attr.ino).await.unwrap();
    let mut got: Vec<String> = r.core.readdir(fh).into_iter().map(|(_, _, n)| n).collect();
    got.sort();
    assert_eq!(got, vec![".ssh", "Desktop", "Downloads", "Projects"]);
    let ssh = walk(&r.core, &s(&r.home.join(".ssh/id_ed25519"))).await;
    assert_eq!(ssh.err(), Some(libc::EACCES));
    // Symlinks: an absolute target names the computer's file; a relative one stays.
    let l = walk(&r.core, &s(&r.home.join("Projects/hosts-link"))).await.unwrap();
    assert_eq!(l.attr.kind, Kind::Link);
    assert_eq!(r.core.readlink(l.attr.ino).await.unwrap(), "/mac/etc/hosts");
    let rl = walk(&r.core, &s(&r.home.join("Projects/rel-link"))).await.unwrap();
    assert_eq!(r.core.readlink(rl.attr.ino).await.unwrap(), "notes.md");
}

#[tokio::test]
async fn missing_refused_and_outside() {
    let r = rig();
    assert_eq!(walk(&r.core, &s(&r.home.join("Projects/nope.txt"))).await.err(), Some(libc::ENOENT));
    assert_eq!(walk(&r.core, "/etc/hosts").await.err(), Some(libc::EACCES), "outside every root");
    let sibling = r.home.parent().unwrap().join("other");
    std::fs::create_dir_all(&sibling).unwrap();
    assert_eq!(walk(&r.core, &s(&sibling)).await.err(), Some(libc::EACCES));
}

#[tokio::test]
async fn big_files_stream_in_blocks_with_readahead() {
    let r = rig();
    let big = r.home.join("Projects/big.bin");
    let data: Vec<u8> = (0..(9 * BLOCK + 12345)).map(|i| (i * 31 % 251) as u8).collect();
    std::fs::write(&big, &data).unwrap();
    let got = read_all(&r.core, &s(&big)).await.unwrap();
    assert_eq!(got.len(), data.len());
    assert_eq!(sha2::Sha256::digest(&got), sha2::Sha256::digest(&data));
    // One request per 1 MiB block (readahead and the reader share them), never per 128 KiB read.
    let n = r.here.preads.load(Ordering::Relaxed);
    assert!((10..=12).contains(&n), "{n} fs.pread for 10 blocks");
    let st = r.core.status();
    assert_eq!(st["bytes_read"], json!(data.len()));
    // Again: from the cache (the file did not change).
    r.here.preads.store(0, Ordering::Relaxed);
    assert_eq!(read_all(&r.core, &s(&big)).await.unwrap().len(), data.len());
    assert_eq!(r.here.preads.load(Ordering::Relaxed), 0, "cached");
    // Changed on the computer (new mtime and size): the cache goes.
    std::thread::sleep(Duration::from_millis(1100));
    std::fs::write(&big, b"short now").unwrap();
    assert_eq!(read_all(&r.core, &s(&big)).await.unwrap(), b"short now");
}

#[tokio::test]
async fn reads_at_any_offset() {
    let r = rig();
    let f = r.home.join("Projects/mid.bin");
    let data: Vec<u8> = (0..(3 * BLOCK)).map(|i| (i % 253) as u8).collect();
    std::fs::write(&f, &data).unwrap();
    let e = walk(&r.core, &s(&f)).await.unwrap();
    let (fh, _) = r.core.open(e.attr.ino, false, false).await.unwrap();
    // Across a block boundary.
    let off = BLOCK - 10;
    assert_eq!(r.core.read(fh, off, 20).await.unwrap(), &data[off as usize..off as usize + 20]);
    // Past the end: nothing.
    assert!(r.core.read(fh, 3 * BLOCK + 5, 100).await.unwrap().is_empty());
    // The tail.
    assert_eq!(r.core.read(fh, 3 * BLOCK - 3, 100).await.unwrap(), &data[data.len() - 3..]);
    r.core.release(fh).await.unwrap();
}

#[tokio::test]
async fn writes_land_where_the_user_allowed_and_nowhere_else() {
    let r = rig();
    // Desktop: create, write, close → the file is on the computer.
    let desk = walk(&r.core, &s(&r.home.join("Desktop"))).await.unwrap();
    assert_ne!(desk.attr.perm & 0o200, 0, "Desktop is writable: {:o}", desk.attr.perm);
    let (e, fh) = r.core.create(desk.attr.ino, "out.txt", 0o644).await.unwrap();
    assert_eq!(r.core.write(fh, 0, b"hello ").unwrap(), 6);
    assert_eq!(r.core.write(fh, 6, b"computer").unwrap(), 8);
    assert_eq!(r.core.getattr(e.attr.ino).await.unwrap().size, 14, "the size it has on the box while open");
    r.core.release(fh).await.unwrap();
    assert_eq!(std::fs::read(r.home.join("Desktop/out.txt")).unwrap(), b"hello computer");
    // Opened again for writing without truncate: the content is kept, appended to.
    let (fh, _) = r.core.open(e.attr.ino, true, false).await.unwrap();
    r.core.write(fh, 14, b"!").unwrap();
    r.core.release(fh).await.unwrap();
    assert_eq!(std::fs::read(r.home.join("Desktop/out.txt")).unwrap(), b"hello computer!");
    // Truncate through setattr, then rename and remove.
    r.core.setattr(e.attr.ino, Some(5), None).await.unwrap();
    assert_eq!(std::fs::read(r.home.join("Desktop/out.txt")).unwrap(), b"hello");
    r.core.rename(desk.attr.ino, "out.txt", desk.attr.ino, "moved.txt").await.unwrap();
    assert!(r.home.join("Desktop/moved.txt").exists() && !r.home.join("Desktop/out.txt").exists());
    let d = r.core.mkdir(desk.attr.ino, "sub", 0o755).await.unwrap();
    assert_eq!(d.attr.kind, Kind::Dir);
    r.core.remove(desk.attr.ino, "moved.txt", false).await.unwrap();
    r.core.remove(desk.attr.ino, "sub", true).await.unwrap();
    assert!(!r.home.join("Desktop/moved.txt").exists() && !r.home.join("Desktop/sub").exists());

    // Elsewhere in ~ (writes only to Desktop): refused, nothing written.
    let proj = walk(&r.core, &s(&r.home.join("Projects"))).await.unwrap();
    assert_eq!(proj.attr.perm & 0o222, 0, "{:o}", proj.attr.perm);
    assert_eq!(r.core.create(proj.attr.ino, "x.txt", 0o644).await.err(), Some(libc::EACCES));
    let notes = walk(&r.core, &s(&r.home.join("Projects/notes.md"))).await.unwrap();
    assert_eq!(r.core.open(notes.attr.ino, true, true).await.err(), Some(libc::EACCES));
    assert_eq!(r.core.remove(proj.attr.ino, "notes.md", false).await.err(), Some(libc::EACCES));
    assert_eq!(std::fs::read(r.home.join("Projects/notes.md")).unwrap(), b"notes\n");
    // The temp folder: never.
    let t = walk(&r.core, &s(&r.temp)).await.unwrap();
    assert_eq!(r.core.create(t.attr.ino, "x", 0o644).await.err(), Some(libc::EACCES));
    assert!(!r.temp.join("x").exists());
    // Something that runs code there, even on Desktop: the computer refuses it.
    assert_eq!(r.core.create(desk.attr.ino, "package.json", 0o644).await.err(), Some(libc::EACCES));
    assert!(!r.home.join("Desktop/package.json").exists());
}

#[tokio::test]
async fn a_dead_link_fails_at_once() {
    let r = rig();
    let f = r.home.join("Projects/notes.md");
    r.here.up.store(false, Ordering::Relaxed);
    let t = Instant::now();
    assert_eq!(walk(&r.core, &s(&f)).await.err(), Some(libc::EIO));
    assert!(t.elapsed() < Duration::from_millis(100), "{:?}", t.elapsed());
    // Never linked: /mac lists empty instead of failing.
    let fh = r.core.opendir(1).await.unwrap();
    assert!(r.core.readdir(fh).is_empty());
}

#[tokio::test]
async fn a_hung_computer_times_out_with_eio() {
    let r = rig();
    let f = r.home.join("Projects/notes.md");
    // Learn the roots and open the file while the computer answers.
    let e = walk(&r.core, &s(&f)).await.unwrap();
    let (fh, _) = r.core.open(e.attr.ino, false, false).await.unwrap();
    r.here.hang.store(true, Ordering::Relaxed);
    std::thread::sleep(Duration::from_millis(1100)); // past the attribute TTL
    let t = Instant::now();
    assert_eq!(r.core.getattr(e.attr.ino).await.err(), Some(libc::EIO));
    assert_eq!(r.core.read(fh, 0, 100).await.err(), Some(libc::EIO));
    let took = t.elapsed();
    assert!(took < Duration::from_millis(1500), "two timeouts of 300 ms: {took:?}");
    assert!(r.core.status()["last_error"].as_str().is_some_and(|s| s.contains("timed out")));
}

#[tokio::test]
async fn a_quiet_computer_fails_without_waiting() {
    let r = rig();
    let f = r.home.join("Projects/notes.md");
    walk(&r.core, &s(&f)).await.unwrap();
    std::thread::sleep(Duration::from_millis(1100));
    r.here.hang.store(true, Ordering::Relaxed);
    *r.here.quiet.lock().unwrap() = Some(Duration::from_secs(60));
    let t = Instant::now();
    assert_eq!(walk(&r.core, &s(&f)).await.err(), Some(libc::EIO));
    assert!(t.elapsed() < Duration::from_millis(100), "{:?}", t.elapsed());
}

#[tokio::test]
async fn status_counts_operations() {
    let r = rig();
    read_all(&r.core, &s(&r.home.join("Projects/notes.md"))).await.unwrap();
    let _ = walk(&r.core, "/etc/hosts").await;
    let st = r.core.status();
    assert!(st["ops"]["lookup"]["n"].as_u64().unwrap() >= 3, "{st}");
    assert!(st["ops"]["lookup"]["errors"].as_u64().unwrap() >= 1, "{st}");
    assert_eq!(st["bytes_served"], json!(6));
    assert_eq!(st["connected"], json!(true));
    let roots = st["shared"]["roots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
}

/// Events go to the recorder: a read's bytes and wait, a write's bytes.
#[tokio::test]
async fn metrics_events_for_reads_and_writes() {
    struct Keep(Mutex<Vec<ptxp_api::metrics::Event>>);
    impl ptxp_api::metrics::Recorder for Keep {
        fn record(&self, e: &ptxp_api::metrics::Event) {
            self.0.lock().unwrap().push(e.clone());
        }
    }
    let r = rig();
    let keep = Arc::new(Keep(Mutex::default()));
    r.core.set_recorder(Some(keep.clone()));
    read_all(&r.core, &s(&r.home.join("Projects/notes.md"))).await.unwrap();
    let desk = walk(&r.core, &s(&r.home.join("Desktop"))).await.unwrap();
    let (_, fh) = r.core.create(desk.attr.ino, "m.txt", 0o644).await.unwrap();
    r.core.write(fh, 0, b"12345").unwrap();
    r.core.release(fh).await.unwrap();
    r.core.flush_window();
    let ev = keep.0.lock().unwrap().clone();
    let read = ev.iter().find(|e| e.op == "macfs.read").expect("a read event");
    assert_eq!(read.bytes, Some(6));
    let write = ev.iter().find(|e| e.op == "macfs.write").expect("a write event");
    assert_eq!(write.bytes, Some(5));
    assert!(ev.iter().any(|e| e.op == "macfs.lookup" && e.attrs.contains_key("n")), "{ev:?}");
    // No path or name in any event.
    let text = serde_json::to_string(&ev).unwrap();
    assert!(!text.contains("notes") && !text.contains("Desktop") && !text.contains(&s(&r.home)), "{text}");
}

/// A computer that goes quiet while a request waits: EIO as soon as the
/// silence passes the limit, not at the request's own deadline.
#[tokio::test]
async fn a_computer_going_quiet_mid_request_fails_early() {
    let mut r = rig();
    let f = r.home.join("Projects/notes.md");
    let e = walk(&r.core, &s(&f)).await.unwrap();
    let opts = Opts { meta_timeout: Duration::from_secs(30), quiet_limit: Duration::from_millis(500), ..r.core.opts.clone() };
    r.core = Core::new(r.here.clone(), opts);
    let e2 = walk(&r.core, &s(&f)).await.unwrap();
    assert_eq!(e.attr.size, e2.attr.size);
    r.here.hang.store(true, Ordering::Relaxed);
    std::thread::sleep(Duration::from_millis(1100));
    let here = r.here.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        *here.quiet.lock().unwrap() = Some(Duration::from_secs(5));
    });
    let t = Instant::now();
    assert_eq!(r.core.getattr(e2.attr.ino).await.err(), Some(libc::EIO));
    assert!(t.elapsed() < Duration::from_secs(2), "{:?} (the deadline is 30 s)", t.elapsed());
}
