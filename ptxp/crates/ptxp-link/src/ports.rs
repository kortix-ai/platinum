//! The box's listening ports, from /proc/net/tcp and tcp6.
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

/// This machine's (the box's) listening ports.
pub fn read_ports() -> Vec<u16> {
    let t = proc_texts();
    listening_ports(&t.iter().map(String::as_str).collect::<Vec<_>>())
}

/// Where to reach `port` on this machine: loopback first, then any specific
/// address a server bound instead (one listening only on eth0 is not on 127.0.0.1).
pub(crate) fn dial_addrs(port: u16) -> Vec<IpAddr> {
    let mut out = vec![IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)];
    let t = proc_texts();
    for (p, ip) in listeners(&t.iter().map(String::as_str).collect::<Vec<_>>()) {
        if p == port && !ip.is_unspecified() && !out.contains(&ip) {
            out.push(ip);
        }
    }
    out
}
