//! The box's listening ports. On Linux the kernel is asked for listeners
//! only (NETLINK_SOCK_DIAG, `idiag_states = 1 << TCP_LISTEN`): the cost
//! follows the number of listeners, not of sockets. /proc/net/tcp{,6} prints
//! every socket, TIME_WAIT included (MBs on a box running test suites), and
//! is only the fallback.
use super::protocol::not_forwarded;
use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

const LISTEN: &str = "0A";

/// Every LISTEN row as (port, local address), forwarded or not.
pub fn listeners(texts: &[&str]) -> Vec<(u16, IpAddr)> {
    let mut out = Vec::new();
    for t in texts {
        for line in t.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 4 || f[3] != LISTEN {
                continue;
            }
            let Some((addr, port)) = f[1].rsplit_once(':') else { continue };
            let (Ok(port), Some(ip)) = (u16::from_str_radix(port, 16), parse_addr(addr)) else { continue };
            if port != 0 {
                out.push((port, ip));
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
    #[cfg(target_os = "linux")]
    if let Some(l) = diag::listeners() {
        return l;
    }
    let t = proc_texts();
    listeners(&t.iter().map(String::as_str).collect::<Vec<_>>())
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
    fn query(family: u8) -> Option<Vec<(u16, IpAddr)>> {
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
                            if port != 0 {
                                out.push((port, ip));
                            }
                        }
                    }
                    _ => {}
                }
                at += (len + 3) & !3;
            }
        }
    }

    pub fn listeners() -> Option<Vec<(u16, IpAddr)>> {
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
            assert!(got.iter().any(|(p, ip)| *p == port && ip.is_loopback()), "{got:?}");
            let t = super::super::proc_texts();
            let proc = super::super::listeners(&t.iter().map(String::as_str).collect::<Vec<_>>());
            assert!(proc.iter().any(|(p, _)| *p == port));
        }
    }
}
