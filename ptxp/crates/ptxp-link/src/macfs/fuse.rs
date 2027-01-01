//! [`Core`] on the kernel (fuser, no libfuse): each request is answered on
//! the agent's runtime, so a slow read never holds up a `stat` behind it.
use super::{Attr, Core, Kind};
use fuser::{
    Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, KernelConfig, LockOwner, OpenAccMode, OpenFlags, RenameFlags,
    ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite, ReplyXattr, Request, TimeOrNow,
    WriteFlags,
};
use std::ffi::OsStr;
use std::sync::Arc;
use std::time::SystemTime;

struct Fs {
    core: Arc<Core>,
    rt: tokio::runtime::Handle,
}

fn kind(k: Kind) -> FileType {
    match k {
        Kind::Dir => FileType::Directory,
        Kind::File => FileType::RegularFile,
        Kind::Link => FileType::Symlink,
        Kind::Other => FileType::NamedPipe,
    }
}

fn file_attr(a: &Attr) -> FileAttr {
    FileAttr {
        ino: INodeNo(a.ino),
        size: a.size,
        blocks: a.size.div_ceil(512),
        atime: a.mtime,
        mtime: a.mtime,
        ctime: a.ctime,
        crtime: a.mtime,
        kind: kind(a.kind),
        perm: a.perm,
        nlink: a.nlink,
        uid: a.uid,
        gid: a.gid,
        rdev: 0,
        blksize: super::BLOCK as u32,
        flags: 0,
    }
}

fn err(n: i32) -> Errno {
    Errno::from_i32(n)
}

/// A name the computer can have (its paths are UTF-8).
fn name_of(n: &OsStr) -> Option<String> {
    n.to_str().filter(|s| !s.is_empty() && !s.contains('/')).map(str::to_string)
}

impl Fs {
    fn go<F: std::future::Future<Output = ()> + Send + 'static>(&self, f: F) {
        self.rt.spawn(f);
    }
}

impl Filesystem for Fs {
    fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> std::io::Result<()> {
        let _ = config.set_max_readahead(1 << 20);
        let _ = config.set_max_background(64);
        let _ = config.set_congestion_threshold(48);
        Ok(())
    }

    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let Some(name) = name_of(name) else { return reply.error(Errno::ENOENT) };
        let c = self.core.clone();
        self.go(async move {
            match c.lookup(parent.0, &name).await {
                Ok(e) => reply.entry(&e.ttl, &file_attr(&e.attr), Generation(0)),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn forget(&self, _req: &Request, ino: INodeNo, nlookup: u64) {
        self.core.forget(ino.0, nlookup);
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        let c = self.core.clone();
        self.go(async move {
            match c.getattr(ino.0).await {
                Ok(a) => reply.attr(&c.opts.attr_ttl, &file_attr(&a)),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        _mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<TimeOrNow>,
        _mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        reply: ReplyAttr,
    ) {
        let c = self.core.clone();
        self.go(async move {
            match c.setattr(ino.0, size, fh.map(|f| f.0)).await {
                Ok(a) => reply.attr(&c.opts.attr_ttl, &file_attr(&a)),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn readlink(&self, _req: &Request, ino: INodeNo, reply: ReplyData) {
        let c = self.core.clone();
        self.go(async move {
            match c.readlink(ino.0).await {
                Ok(t) => reply.data(t.as_bytes()),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn mkdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, mode: u32, umask: u32, reply: ReplyEntry) {
        let Some(name) = name_of(name) else { return reply.error(Errno::EINVAL) };
        let c = self.core.clone();
        self.go(async move {
            match c.mkdir(parent.0, &name, mode & !umask).await {
                Ok(e) => reply.entry(&e.ttl, &file_attr(&e.attr), Generation(0)),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        self.remove(parent, name, false, reply);
    }

    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        self.remove(parent, name, true, reply);
    }

    fn rename(&self, _req: &Request, parent: INodeNo, name: &OsStr, newparent: INodeNo, newname: &OsStr, flags: RenameFlags, reply: ReplyEmpty) {
        let (Some(name), Some(newname)) = (name_of(name), name_of(newname)) else { return reply.error(Errno::EINVAL) };
        if !flags.is_empty() {
            return reply.error(Errno::EINVAL);
        }
        let c = self.core.clone();
        self.go(async move {
            match c.rename(parent.0, &name, newparent.0, &newname).await {
                Ok(()) => reply.ok(),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn open(&self, _req: &Request, ino: INodeNo, flags: OpenFlags, reply: ReplyOpen) {
        let write = !matches!(flags.acc_mode(), OpenAccMode::O_RDONLY);
        let trunc = flags.0 & libc::O_TRUNC != 0;
        let c = self.core.clone();
        self.go(async move {
            match c.open(ino.0, write, trunc).await {
                Ok((fh, keep)) => reply.opened(FileHandle(fh), if keep { FopenFlags::FOPEN_KEEP_CACHE } else { FopenFlags::empty() }),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn read(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, offset: u64, size: u32, _flags: OpenFlags, _lock: Option<LockOwner>, reply: ReplyData) {
        let c = self.core.clone();
        self.go(async move {
            match c.read(fh.0, offset, size).await {
                Ok(b) => reply.data(&b),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn write(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _wf: WriteFlags,
        _flags: OpenFlags,
        _lock: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        match self.core.write(fh.0, offset, data) {
            Ok(n) => reply.written(n),
            Err(n) => reply.error(err(n)),
        }
    }

    fn flush(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _lock: LockOwner, reply: ReplyEmpty) {
        let c = self.core.clone();
        self.go(async move {
            match c.flush(fh.0).await {
                Ok(()) => reply.ok(),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn release(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _flags: OpenFlags, _lock: Option<LockOwner>, _flush: bool, reply: ReplyEmpty) {
        let c = self.core.clone();
        self.go(async move {
            match c.release(fh.0).await {
                Ok(()) => reply.ok(),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn fsync(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _datasync: bool, reply: ReplyEmpty) {
        let c = self.core.clone();
        self.go(async move {
            match c.flush(fh.0).await {
                Ok(()) => reply.ok(),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        let c = self.core.clone();
        self.go(async move {
            match c.opendir(ino.0).await {
                Ok(fh) => reply.opened(FileHandle(fh), FopenFlags::empty()),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn readdir(&self, _req: &Request, ino: INodeNo, fh: FileHandle, offset: u64, mut reply: ReplyDirectory) {
        // `.` is 1, `..` 2, entry i is i + 3: the kernel resumes from an offset.
        let entries = self.core.readdir(fh.0);
        let mut i = offset;
        if i == 0 {
            if reply.add(ino, 1, FileType::Directory, ".") {
                return reply.ok();
            }
            i = 1;
        }
        if i == 1 {
            if reply.add(ino, 2, FileType::Directory, "..") {
                return reply.ok();
            }
            i = 2;
        }
        for (k, (child, kd, name)) in entries.iter().enumerate().skip((i - 2) as usize) {
            if reply.add(INodeNo(*child), k as u64 + 3, kind(*kd), name) {
                break;
            }
        }
        reply.ok();
    }

    fn releasedir(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _flags: OpenFlags, reply: ReplyEmpty) {
        self.core.releasedir(fh.0);
        reply.ok();
    }

    fn statfs(&self, _req: &Request, _ino: INodeNo, reply: ReplyStatfs) {
        // The computer's free space is not asked for: large, so tools write.
        reply.statfs(1 << 30, 1 << 29, 1 << 29, 1 << 24, 1 << 23, 4096, 255, 4096);
    }

    fn create(&self, _req: &Request, parent: INodeNo, name: &OsStr, mode: u32, umask: u32, _flags: i32, reply: ReplyCreate) {
        let Some(name) = name_of(name) else { return reply.error(Errno::EINVAL) };
        let c = self.core.clone();
        self.go(async move {
            match c.create(parent.0, &name, mode & !umask).await {
                Ok((e, fh)) => reply.created(&e.ttl, &file_attr(&e.attr), Generation(0), FileHandle(fh), FopenFlags::empty()),
                Err(n) => reply.error(err(n)),
            }
        });
    }

    fn access(&self, _req: &Request, _ino: INodeNo, _mask: fuser::AccessFlags, reply: ReplyEmpty) {
        reply.ok(); // default_permissions: the kernel checks the mode bits
    }

    fn getxattr(&self, _req: &Request, _ino: INodeNo, _name: &OsStr, _size: u32, reply: ReplyXattr) {
        reply.error(Errno::NO_XATTR);
    }

    fn listxattr(&self, _req: &Request, _ino: INodeNo, size: u32, reply: ReplyXattr) {
        if size == 0 {
            reply.size(0)
        } else {
            reply.data(&[])
        }
    }
}

impl Fs {
    fn remove(&self, parent: INodeNo, name: &OsStr, dir: bool, reply: ReplyEmpty) {
        let Some(name) = name_of(name) else { return reply.error(Errno::ENOENT) };
        let c = self.core.clone();
        self.go(async move {
            match c.remove(parent.0, &name, dir).await {
                Ok(()) => reply.ok(),
                Err(n) => reply.error(err(n)),
            }
        });
    }
}

/// Mount (through the root helper), serve until the mount goes away.
pub async fn serve(core: Arc<Core>) -> anyhow::Result<()> {
    let mnt = core.opts.mountpoint.clone();
    let (uid, gid) = (core.opts.uid, core.opts.gid);
    let fd = tokio::task::spawn_blocking(move || super::mount::acquire(&mnt, uid, gid)).await??;
    let fs = Fs { core: core.clone(), rt: tokio::runtime::Handle::current() };
    let mut cfg = fuser::Config::default();
    cfg.acl = fuser::SessionACL::All;
    cfg.n_threads = Some(2);
    // The handshake reads the kernel's INIT: blocking, off the runtime.
    let bg = tokio::task::spawn_blocking(move || fuser::Session::from_fd(fs, fd, fuser::SessionACL::All, cfg).and_then(|s| s.spawn())).await??;
    core.set_mounted(true);
    eprintln!("{} /mac: mounted (the computer's files; /Users and /var/folders point here)", super::super::clock());
    tokio::task::spawn_blocking(move || bg.join()).await??;
    Ok(())
}
