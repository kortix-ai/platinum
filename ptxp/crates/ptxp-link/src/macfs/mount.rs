//! Mounting `/mac`. The box has `/dev/fuse` but no `fusermount3`, and only
//! root may mount: the agent (dev) runs `sudo -n ptxp macfs-mount` (dev has
//! passwordless sudo), which opens `/dev/fuse`, mounts it with `allow_other`
//! and `default_permissions` (so root and Docker reach it too, by mode
//! bits), and hands the open device back over a unix socket (SCM_RIGHTS):
//! the agent then serves it as itself, never as root.
use anyhow::{bail, Context as _};
use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The computer's paths on the box: each a link into `/mac`, made only where
/// the box has nothing (a box's own `/Users` stays).
pub const NAMESPACE: &[(&str, &str)] = &[("/Users", "/mac/Users"), ("/var/folders", "/mac/private/var/folders"), ("/private/var/folders", "/mac/private/var/folders")];

/// The links in [`NAMESPACE`] the box does not have yet (root). Idempotent.
pub fn ensure_namespace() {
    for (link, target) in NAMESPACE {
        let p = Path::new(link);
        if p.symlink_metadata().is_ok() {
            continue;
        }
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Err(e) = std::os::unix::fs::symlink(target, p) {
            eprintln!("/mac: could not link {link} → {target}: {e}");
        }
    }
}

/// `mnt` is a mount point now (any filesystem).
pub fn is_mounted(mnt: &str) -> bool {
    std::fs::read_to_string("/proc/self/mountinfo").map(|t| t.lines().any(|l| l.split(' ').nth(4) == Some(mnt))).unwrap_or(false)
}

fn cstr(s: &str) -> io::Result<CString> {
    CString::new(s).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
}

/// As root: `mnt` ready (a dead mount from an agent that exited detached),
/// `/dev/fuse` mounted on it for `uid`, the open device returned.
pub fn mount_here(mnt: &str, uid: u32, gid: u32) -> anyhow::Result<OwnedFd> {
    ensure_namespace();
    let c_mnt = cstr(mnt)?;
    if is_mounted(mnt) {
        // SAFETY: a valid path; MNT_DETACH never blocks on a dead server.
        unsafe { libc::umount2(c_mnt.as_ptr(), libc::MNT_DETACH) };
    }
    if !Path::new(mnt).is_dir() {
        std::fs::create_dir_all(mnt).with_context(|| format!("create {mnt}"))?;
        // SAFETY: a valid path.
        unsafe { libc::chown(c_mnt.as_ptr(), uid, gid) };
    }
    // SAFETY: a valid path; the result is checked.
    let fd = unsafe { libc::open(c"/dev/fuse".as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error()).context("open /dev/fuse");
    }
    // SAFETY: fd was just opened and is owned here.
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };
    let opts = cstr(&format!("fd={fd},rootmode=40000,user_id={uid},group_id={gid},allow_other,default_permissions,max_read=1048576"))?;
    let flags = libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOATIME;
    // SAFETY: valid NUL-terminated strings; the result is checked.
    let rc = unsafe { libc::mount(c"ptxp-mac".as_ptr(), c_mnt.as_ptr(), c"fuse.ptxp".as_ptr(), flags, opts.as_ptr().cast()) };
    if rc != 0 {
        return Err(io::Error::last_os_error()).with_context(|| format!("mount {mnt}"));
    }
    Ok(owned)
}

/// `ptxp macfs-mount <mnt> --send <socket>` (root, through sudo).
pub fn helper(mnt: &str, send: &str, uid: u32, gid: u32) -> anyhow::Result<()> {
    // SAFETY: geteuid cannot fail.
    if unsafe { libc::geteuid() } != 0 {
        bail!("macfs-mount runs as root (sudo)");
    }
    let fd = mount_here(mnt, uid, gid)?;
    let sock = UnixStream::connect(send).with_context(|| format!("connect {send}"))?;
    send_fd(&sock, fd.as_raw_fd()).context("hand the mount back")?;
    Ok(())
}

/// The binary the helper runs as: the box's own path when the running one
/// was replaced on disk (`/proc/self/exe` then ends in "(deleted)").
fn exe() -> PathBuf {
    let boxed = Path::new(ptxp_api::spec::BOX_BIN);
    match std::env::current_exe() {
        Ok(p) if p.exists() && !p.to_string_lossy().ends_with("(deleted)") => p,
        _ => boxed.to_path_buf(),
    }
}

/// `/mac` mounted for this process: in-process as root, else via the helper.
pub fn acquire(mnt: &str, uid: u32, gid: u32) -> anyhow::Result<OwnedFd> {
    // SAFETY: geteuid cannot fail.
    if unsafe { libc::geteuid() } == 0 {
        return mount_here(mnt, uid, gid);
    }
    let dir = PathBuf::from(format!("/tmp/pt-macfs-{uid}"));
    {
        use std::os::unix::fs::DirBuilderExt;
        let _ = std::fs::DirBuilder::new().mode(0o700).recursive(true).create(&dir);
    }
    let sock = dir.join("mount.sock");
    let _ = std::fs::remove_file(&sock);
    let l = UnixListener::bind(&sock).with_context(|| format!("listen on {}", sock.display()))?;
    l.set_nonblocking(true)?;
    let out = std::process::Command::new("sudo")
        .arg("-n")
        .arg(exe())
        .arg("macfs-mount")
        .arg(mnt)
        .arg("--send")
        .arg(&sock)
        .arg("--uid")
        .arg(uid.to_string())
        .arg("--gid")
        .arg(gid.to_string())
        .stdin(std::process::Stdio::null())
        .output()
        .context("run sudo")?;
    let _ = std::fs::remove_file(&sock);
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr).trim().lines().last().unwrap_or("").to_string();
        bail!("sudo -n ptxp macfs-mount failed: {why}");
    }
    // The helper connected before it exited: the connection is waiting.
    let t = Instant::now();
    let conn = loop {
        match l.accept() {
            Ok((c, _)) => break c,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock && t.elapsed() < Duration::from_secs(5) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(e).context("the helper never handed the mount back"),
        }
    };
    conn.set_nonblocking(false)?;
    recv_fd(&conn).context("receive the mount")
}

fn send_fd(sock: &UnixStream, fd: RawFd) -> io::Result<()> {
    let mut byte = [0u8; 1];
    let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
    // SAFETY: CMSG_SPACE is a pure size computation.
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) } as usize;
    let mut cbuf = vec![0u8; space];
    // SAFETY: an all-zero msghdr is valid; every pointer set below outlives sendmsg.
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cbuf.as_mut_ptr().cast();
    msg.msg_controllen = space as _;
    // SAFETY: msg_control points at a buffer of CMSG_SPACE(sizeof fd).
    unsafe {
        let c = libc::CMSG_FIRSTHDR(&msg);
        (*c).cmsg_level = libc::SOL_SOCKET;
        (*c).cmsg_type = libc::SCM_RIGHTS;
        (*c).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<RawFd>() as u32) as _;
        std::ptr::write_unaligned(libc::CMSG_DATA(c).cast::<RawFd>(), fd);
        if libc::sendmsg(sock.as_raw_fd(), &msg, 0) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn recv_fd(sock: &UnixStream) -> io::Result<OwnedFd> {
    let mut byte = [0u8; 1];
    let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
    // SAFETY: CMSG_SPACE is a pure size computation.
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) } as usize;
    let mut cbuf = vec![0u8; space];
    // SAFETY: an all-zero msghdr is valid; every pointer set below outlives recvmsg.
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cbuf.as_mut_ptr().cast();
    msg.msg_controllen = space as _;
    // SAFETY: as above; the control message is checked before it is read.
    unsafe {
        if libc::recvmsg(sock.as_raw_fd(), &mut msg, libc::MSG_CMSG_CLOEXEC) < 0 {
            return Err(io::Error::last_os_error());
        }
        let c = libc::CMSG_FIRSTHDR(&msg);
        if c.is_null() || (*c).cmsg_level != libc::SOL_SOCKET || (*c).cmsg_type != libc::SCM_RIGHTS {
            return Err(io::Error::other("no descriptor in the message"));
        }
        let fd = std::ptr::read_unaligned(libc::CMSG_DATA(c).cast::<RawFd>());
        Ok(OwnedFd::from_raw_fd(fd))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_descriptor_crosses_a_unix_socket() {
        let (a, b) = UnixStream::pair().unwrap();
        let f = std::fs::File::open("/proc/self/mountinfo").unwrap();
        send_fd(&a, f.as_raw_fd()).unwrap();
        let got = recv_fd(&b).unwrap();
        let mut s = String::new();
        use std::io::Read;
        std::fs::File::from(got).read_to_string(&mut s).unwrap();
        assert!(s.contains(" / "), "{s}");
    }
}
