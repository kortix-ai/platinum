//! The box's listening ports. On Linux the kernel is asked for listeners
//! only (NETLINK_SOCK_DIAG, `idiag_states = 1 << TCP_LISTEN`): the cost
//! follows the number of listeners, not of sockets. /proc/net/tcp{,6} prints
//! every socket, TIME_WAIT included (MBs on a box running test suites), and
//! is only the fallback.
use super::protocol::not_forwarded;
use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

const LISTEN: &str = "0A";

/// One listening socket: its port, address and the kernel's inode for it
/// (what `/proc/<pid>/fd/*` links to as `socket:[inode]`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sock {
    pub port: u16,
    pub ip: IpAddr,
    pub inode: u64,
    pub uid: u32,
    /// A listener's accept queue now, and its backlog (netlink only; 0 from /proc).
    pub queued: u32,
    pub backlog: u32,
}

/// Every LISTEN row as (port, local address), forwarded or not.
pub fn listeners(texts: &[&str]) -> Vec<(u16, IpAddr)> {
    listeners_full(texts).into_iter().map(|s| (s.port, s.ip)).collect()
}

/// [`listeners`] with each socket's inode and owner.
pub fn listeners_full(texts: &[&str]) -> Vec<Sock> {
    let mut out = Vec::new();
    for t in texts {
        for line in t.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 4 || f[3] != LISTEN {
                continue;
            }
            let Some((addr, port)) = f[1].rsplit_once(':') else { continue };
            let (Ok(port), Some(ip)) = (u16::from_str_radix(port, 16), parse_addr(addr)) else { continue };
            let uid = f.get(7).and_then(|v| v.parse().ok()).unwrap_or(0);
            let inode = f.get(9).and_then(|v| v.parse().ok()).unwrap_or(0);
            if port != 0 {
                out.push(Sock { port, ip, inode, uid, queued: 0, backlog: 0 });
            }
        }
    }
    out
}

/// /proc prints each 32-bit word of the address as the host reads it (`%08X`),
/// so the bytes are the word in native order: `0100007F` is 127.0.0.1 here.
fn parse_addr(hex: &str) -> Option<IpAddr> {
    let word = |s: &str| u32::from_str_radix(s, 16).ok().map(u32::to_ne_bytes);
    match hex.len() {
        8 => Some(IpAddr::V4(Ipv4Addr::from(word(hex)?))),
        32 => {
            let mut b = [0u8; 16];
            for i in 0..4 {
                b[i * 4..i * 4 + 4].copy_from_slice(&word(hex.get(i * 8..i * 8 + 8)?)?);
            }
            let v6 = Ipv6Addr::from(b);
            Some(v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6)))
        }
        _ => None,
    }
}

/// Listening TCP ports (state 0A) in /proc/net/tcp and tcp6 texts,
/// sorted, without [`not_forwarded`] ones.
pub fn listening_ports(texts: &[&str]) -> Vec<u16> {
    let set: BTreeSet<u16> = listeners(texts).into_iter().map(|(p, _)| p).filter(|p| !not_forwarded(*p)).collect();
    set.into_iter().collect()
}

pub(crate) fn proc_texts() -> Vec<String> {
    ["/proc/net/tcp", "/proc/net/tcp6"].iter().filter_map(|f| std::fs::read_to_string(f).ok()).collect()
}

/// Every listener (port, address): the kernel's answer, else /proc.
pub fn all_listeners() -> Vec<(u16, IpAddr)> {
    all_socks().into_iter().map(|s| (s.port, s.ip)).collect()
}

/// [`all_listeners`] with inodes.
pub fn all_socks() -> Vec<Sock> {
    #[cfg(target_os = "linux")]
    if let Some(l) = diag::listeners() {
        return l;
    }
    let t = proc_texts();
    listeners_full(&t.iter().map(String::as_str).collect::<Vec<_>>())
}

/// This machine's ephemeral port range (`/proc/sys/net/ipv4/ip_local_port_range`).
pub fn ephemeral_range() -> Option<(u16, u16)> {
    parse_range(&std::fs::read_to_string("/proc/sys/net/ipv4/ip_local_port_range").ok()?)
}

pub fn parse_range(text: &str) -> Option<(u16, u16)> {
    let mut it = text.split_whitespace().map(|v| v.parse::<u16>().ok());
    Some((it.next()??, it.next()??))
}

/// Which process holds each socket inode: `/proc/<pid>/fd/*` → `socket:[N]`.
/// Only processes this user may read (on a box: dev's, which is what users run).
pub fn owners(proc_root: &std::path::Path, inodes: &std::collections::HashSet<u64>) -> std::collections::HashMap<u64, u32> {
    let mut out = std::collections::HashMap::new();
    if inodes.is_empty() {
        return out;
    }
    let Ok(rd) = std::fs::read_dir(proc_root) else { return out };
    for e in rd.flatten() {
        let Some(pid) = e.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        let Ok(fds) = std::fs::read_dir(e.path().join("fd")) else { continue };
        for fd in fds.flatten() {
            let Ok(l) = std::fs::read_link(fd.path()) else { continue };
            let l = l.to_string_lossy();
            if let Some(n) = l.strip_prefix("socket:[").and_then(|r| r.strip_suffix(']')).and_then(|n| n.parse::<u64>().ok()) {
                if inodes.contains(&n) {
                    out.entry(n).or_insert(pid);
                }
            }
        }
        if out.len() == inodes.len() {
            break;
        }
    }
    out
}

/// `(comm, cmdline)` of a pid under `proc_root`; the command line's
/// arguments joined by spaces, at most 200 characters.
pub fn process(proc_root: &std::path::Path, pid: u32) -> (Option<String>, Option<String>) {
    let d = proc_root.join(pid.to_string());
    let comm = std::fs::read_to_string(d.join("comm")).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let cmd = std::fs::read(d.join("cmdline")).ok().map(|b| {
        let s: Vec<String> = b.split(|c| *c == 0).filter(|a| !a.is_empty()).map(|a| String::from_utf8_lossy(a).into_owned()).collect();
        // The program by its name, not its path: `node /work/app/server.js`.
        let mut s = s;
        if let Some(first) = s.first_mut() {
            if let Some(base) = first.rsplit('/').next() {
                *first = base.to_string();
            }
        }
        s.join(" ").chars().take(200).collect::<String>()
    }).filter(|s| !s.is_empty());
    (comm, cmd)
}

/// The platform's own listeners are never forwarded: ptxp itself (the
/// agent, `ptxp hold`) and the sandbox's processes.
pub fn is_platform(proc_root: &std::path::Path, pid: u32) -> bool {
    let exe = std::fs::read_link(proc_root.join(pid.to_string()).join("exe")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let exe = exe.trim_end_matches(" (deleted)");
    exe.ends_with("/ptxp") || exe == ptxp_api::spec::BOX_BIN
}

/// What listens on each of `ports` on this machine (pid, name, command
/// line, platform or not). `known` are earlier answers, reused while the
/// socket is the same one.
pub fn describe(ports: &[u16], known: &std::collections::HashMap<u16, (u64, super::protocol::Listener)>) -> Vec<(u64, super::protocol::Listener)> {
    use super::protocol::Listener;
    let proc_root = std::path::Path::new("/proc");
    let socks = all_socks();
    let inode_of = |p: u16| socks.iter().find(|s| s.port == p && s.inode != 0).map(|s| s.inode).unwrap_or(0);
    let mut want = std::collections::HashSet::new();
    for &p in ports {
        let ino = inode_of(p);
        if ino != 0 && known.get(&p).is_none_or(|(k, _)| *k != ino) {
            want.insert(ino);
        }
    }
    let own = owners(proc_root, &want);
    ports
        .iter()
        .map(|&p| {
            let ino = inode_of(p);
            if let Some((k, l)) = known.get(&p).filter(|(k, _)| *k == ino && ino != 0) {
                return (*k, l.clone());
            }
            let mut l = Listener { port: p, ..Listener::default() };
            if let Some(&pid) = own.get(&ino) {
                let (name, cmd) = process(proc_root, pid);
                l.pid = Some(pid);
                l.name = name;
                l.cmd = cmd;
                l.platform = is_platform(proc_root, pid);
            }
            (ino, l)
        })
        .collect()
}

/// This machine's (the box's) listening ports.
pub fn read_ports() -> Vec<u16> {
    let set: BTreeSet<u16> = all_listeners().into_iter().map(|(p, _)| p).filter(|p| !not_forwarded(*p)).collect();
    set.into_iter().collect()
}

/// Where to reach `port` on this machine besides loopback: any specific
/// address a server bound instead (one listening only on eth0 is not on
/// 127.0.0.1). Read only when loopback refused.
pub(crate) fn bound_addrs(port: u16) -> Vec<IpAddr> {
    let mut out = Vec::new();
    for (p, ip) in all_listeners() {
        if p == port && !ip.is_unspecified() && !ip.is_loopback() && !out.contains(&ip) {
            out.push(ip);
        }
    }
    out
}

/// This machine's IPv4 addresses other than loopback (getifaddrs).
pub fn local_v4() -> Vec<Ipv4Addr> {
    let mut out = Vec::new();
    let mut ifs: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills a list we free with freeifaddrs; every node is read before that.
    if unsafe { libc::getifaddrs(&mut ifs) } != 0 {
        return out;
    }
    let mut cur = ifs;
    while !cur.is_null() {
        let ifa = unsafe { &*cur };
        if !ifa.ifa_addr.is_null() && i32::from(unsafe { (*ifa.ifa_addr).sa_family }) == libc::AF_INET {
            let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
            let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
            if !ip.is_loopback() && !out.contains(&ip) {
                out.push(ip);
            }
        }
        cur = ifa.ifa_next;
    }
    unsafe { libc::freeifaddrs(ifs) };
    out
}

/// `port` listens on loopback only here (a dev server on 127.0.0.1): the
/// platform's preview proxy, which connects to the box's own address, gets
/// nothing from it.
pub fn loopback_only(port: u16) -> bool {
    let l: Vec<IpAddr> = all_listeners().into_iter().filter(|(p, _)| *p == port).map(|(_, ip)| ip).collect();
    !l.is_empty() && l.iter().all(|ip| ip.is_loopback())
}

/// Room left in the accept queue of the listener on `port` (Linux holds
/// backlog + 1 connections; a connect beyond that has its SYN dropped and
/// retried by the kernel only after 1 s). None: not known here.
pub fn accept_room(port: u16) -> Option<u32> {
    #[cfg(target_os = "linux")]
    if let Some(l) = diag::listeners() {
        return l.iter().filter(|s| s.port == port && s.backlog > 0).map(|s| (s.backlog + 1).saturating_sub(s.queued)).min();
    }
    let _ = port;
    None
}

pub(crate) const LOOPBACK: [IpAddr; 2] = [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)];

/// `inet_diag` over NETLINK_SOCK_DIAG: TCP listeners of both families.
#[cfg(target_os = "linux")]
mod diag {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    const NETLINK_SOCK_DIAG: i32 = 4;
    const SOCK_DIAG_BY_FAMILY: u16 = 20;
    const TCP_LISTEN: u32 = 10;
    const NLMSG_DONE: u16 = 3;
    const NLMSG_ERROR: u16 = 2;

    /// The request: nlmsghdr (16) + inet_diag_req_v2 (56).
    fn request(family: u8, seq: u32) -> Vec<u8> {
        let mut b = Vec::with_capacity(72);
        b.extend_from_slice(&72u32.to_ne_bytes());
        b.extend_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes());
        b.extend_from_slice(&((libc::NLM_F_REQUEST | libc::NLM_F_DUMP) as u16).to_ne_bytes());
        b.extend_from_slice(&seq.to_ne_bytes());
        b.extend_from_slice(&0u32.to_ne_bytes());
        b.push(family);
        b.push(libc::IPPROTO_TCP as u8);
        b.push(0); // idiag_ext
        b.push(0); // pad
        b.extend_from_slice(&(1u32 << TCP_LISTEN).to_ne_bytes());
        b.extend_from_slice(&[0u8; 48]); // inet_diag_sockid: any
        b
    }

    /// One family's listeners, or None when netlink is unavailable.
    fn query(family: u8) -> Option<Vec<super::Sock>> {
        // SAFETY: plain socket calls on an fd we own and close.
        let fd = unsafe { libc::socket(libc::AF_NETLINK, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, NETLINK_SOCK_DIAG) };
        if fd < 0 {
            return None;
        }
        struct Fd(i32);
        impl Drop for Fd {
            fn drop(&mut self) {
                unsafe { libc::close(self.0) };
            }
        }
        let _g = Fd(fd);
        let tv = libc::timeval { tv_sec: 1, tv_usec: 0 };
        unsafe { libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_RCVTIMEO, (&tv as *const libc::timeval).cast(), std::mem::size_of::<libc::timeval>() as u32) };
        let req = request(family, 1);
        if unsafe { libc::send(fd, req.as_ptr().cast(), req.len(), 0) } < 0 {
            return None;
        }
        let mut out = Vec::new();
        let mut buf = vec![0u8; 64 << 10];
        loop {
            let n = unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), 0) };
            if n <= 0 {
                return None;
            }
            let mut at = 0usize;
            let n = n as usize;
            while at + 16 <= n {
                let len = u32::from_ne_bytes(buf[at..at + 4].try_into().ok()?) as usize;
                let ty = u16::from_ne_bytes(buf[at + 4..at + 6].try_into().ok()?);
                if len < 16 || at + len > n {
                    return None;
                }
                match ty {
                    NLMSG_DONE => return Some(out),
                    NLMSG_ERROR => return None,
                    SOCK_DIAG_BY_FAMILY => {
                        // inet_diag_msg: family, state, timer, retrans, then the sockid.
                        let m = &buf[at + 16..at + len];
                        if m.len() >= 4 + 4 + 16 {
                            let port = u16::from_be_bytes([m[4], m[5]]);
                            let src = &m[8..24];
                            let ip = if m[0] == libc::AF_INET as u8 {
                                IpAddr::V4(Ipv4Addr::new(src[0], src[1], src[2], src[3]))
                            } else {
                                let mut a = [0u8; 16];
                                a.copy_from_slice(src);
                                let v6 = Ipv6Addr::from(a);
                                v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6))
                            };
                            // idiag_uid at 64, idiag_inode at 68.
                            let u32_at = |o: usize| m.get(o..o + 4).map(|b| u32::from_ne_bytes([b[0], b[1], b[2], b[3]])).unwrap_or(0);
                            if port != 0 {
                                // For a listener, idiag_rqueue is its accept queue and idiag_wqueue its backlog.
                                out.push(super::Sock { port, ip, inode: u32_at(68) as u64, uid: u32_at(64), queued: u32_at(56), backlog: u32_at(60) });
                            }
                        }
                    }
                    _ => {}
                }
                at += (len + 3) & !3;
            }
        }
    }

    pub fn listeners() -> Option<Vec<super::Sock>> {
        let mut v = query(libc::AF_INET as u8)?;
        v.extend(query(libc::AF_INET6 as u8).unwrap_or_default());
        Some(v)
    }

    #[cfg(test)]
    mod tests {
        /// The kernel's answer matches /proc's (the same listeners).
        #[test]
        fn netlink_and_proc_agree() {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = l.local_addr().unwrap().port();
            let Some(got) = super::listeners() else { return };
            assert!(got.iter().any(|s| s.port == port && s.ip.is_loopback() && s.inode != 0), "{got:?}");
            let t = super::super::proc_texts();
            let proc = super::super::listeners(&t.iter().map(String::as_str).collect::<Vec<_>>());
            assert!(proc.iter().any(|(p, _)| *p == port));
            // Both name the same socket, and /proc/self/fd holds it.
            let ino = got.iter().find(|s| s.port == port).unwrap().inode;
            let own = super::super::owners(std::path::Path::new("/proc"), &[ino].into_iter().collect());
            assert_eq!(own.get(&ino), Some(&std::process::id()));
            drop(l);
        }
    }
}
