//! This computer slept, or this process was stopped: every connection opened
//! before then is suspect.
//!
//! A laptop lid freezes the process and its timers. `Instant` (the uptime
//! clock on macOS, `CLOCK_MONOTONIC` on Linux) does not advance while the
//! machine sleeps; the wall clock does. So after an hour asleep a link's
//! heartbeat timers think a second passed, and the dead sockets (the Wi-Fi,
//! the NAT and the far end forgot them long ago) were kept for another
//! 15–45 s of heartbeat silence plus 10 s connect timeouts before anything
//! redialled (prod 2026-10-30: 12 s after a wake on a quiet link, ~80 s on a
//! busy one). A stopped process (`kill -STOP`, a debugger) sees both clocks
//! jump at once.
//!
//! A network that changed under the process (Wi-Fi back after a drop,
//! another network, a VPN) is the same: the connections made over the old
//! one are gone, and a redial over the new one works now, not after the
//! next timeout and backoff.
//!
//! [`Wakes`] ticks every [`TICK`] and counts a wake whenever a tick lands
//! more than [`JUMP`] late by either clock, or this computer's IPv4
//! addresses changed. Whoever holds connections drops them on a new count
//! and redials at once, and the HTTP pool is renewed
//! ([`crate::client::renew_pools`]): its connections are as dead as the rest.
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::watch;

/// How often the clocks are compared.
pub const TICK: Duration = Duration::from_secs(1);
/// A tick this much later than due (either clock): the process did not run
/// for that long. Far above a busy runtime's scheduling delay.
pub const JUMP: Duration = Duration::from_secs(3);

/// How long the process did not run between two readings `tick` apart, if
/// that is more than [`JUMP`]: the larger of the monotonic and the wall
/// clock's lateness (a wall clock that went back counts for nothing).
pub fn jumped(mono: Duration, wall: Option<Duration>, tick: Duration) -> Option<Duration> {
    let late = mono.max(wall.unwrap_or_default()).saturating_sub(tick);
    (late > JUMP).then_some(late)
}

/// A count of the wakes seen, from a task on the current runtime (it ends
/// with the last receiver or the runtime).
#[derive(Clone)]
pub struct Wakes {
    tx: watch::Sender<u64>,
}

impl Wakes {
    /// The count, with the watcher running on the current tokio runtime.
    pub fn spawn() -> Wakes {
        let w = Wakes::manual();
        let tx = w.tx.clone();
        tokio::spawn(async move {
            let mut mono = Instant::now();
            let mut wall = SystemTime::now();
            let mut nets = addresses();
            loop {
                tokio::time::sleep(TICK).await;
                if tx.is_closed() {
                    return;
                }
                let (m, w) = (Instant::now(), SystemTime::now());
                let now = addresses();
                let slept = jumped(m.duration_since(mono), w.duration_since(wall).ok(), TICK).is_some();
                if slept || now != nets {
                    crate::client::renew_pools();
                    tx.send_modify(|n| *n += 1);
                }
                (mono, wall, nets) = (m, w, now);
            }
        });
        w
    }

    /// A count nothing bumps but [`Wakes::bump`] (tests, and whoever has a
    /// better signal).
    pub fn manual() -> Wakes {
        Wakes { tx: watch::channel(0).0 }
    }

    /// Count a wake now.
    pub fn bump(&self) {
        crate::client::renew_pools();
        self.tx.send_modify(|n| *n += 1);
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.tx.subscribe()
    }

    pub fn count(&self) -> u64 {
        *self.tx.borrow()
    }
}

/// This computer's IPv4 addresses on interfaces that are up, loopback and
/// link-local aside (IPv6 privacy addresses rotate on their own: not a
/// change of network).
pub fn addresses() -> Vec<std::net::Ipv4Addr> {
    let mut v = Vec::new();
    let mut ifs: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills a list we free below; each entry is read
    // only while the list lives.
    unsafe {
        if libc::getifaddrs(&mut ifs) != 0 {
            return v;
        }
        let mut p = ifs;
        while !p.is_null() {
            let a = (*p).ifa_addr;
            let up = (*p).ifa_flags & (libc::IFF_UP as libc::c_uint) != 0;
            if up && !a.is_null() && i32::from((*a).sa_family) == libc::AF_INET {
                let sin = &*(a as *const libc::sockaddr_in);
                let ip = std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                if !ip.is_loopback() && !ip.is_link_local() {
                    v.push(ip);
                }
            }
            p = (*p).ifa_next;
        }
        libc::freeifaddrs(ifs);
    }
    v.sort();
    v.dedup();
    v
}

/// Resolves on the next wake `rx` sees (never, once its sender is gone).
pub async fn next(rx: &mut watch::Receiver<u64>) {
    if rx.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: fn(u64) -> Duration = Duration::from_secs;

    #[test]
    fn a_late_tick_by_either_clock_is_a_wake() {
        assert_eq!(jumped(S(1), Some(S(1)), S(1)), None, "on time");
        assert_eq!(jumped(Duration::from_millis(2500), Some(S(2)), S(1)), None, "a busy runtime");
        // macOS asleep: the monotonic clock stood still, the wall clock ran.
        assert_eq!(jumped(S(1), Some(S(3601)), S(1)), Some(S(3600)));
        // A stopped process (SIGSTOP): both ran.
        assert_eq!(jumped(S(31), Some(S(31)), S(1)), Some(S(30)));
        // The wall clock set back (NTP, a manual change): only the monotonic one counts.
        assert_eq!(jumped(S(1), None, S(1)), None);
    }

    #[test]
    fn this_computers_addresses_are_listed() {
        // Whatever the machine has: stable between two reads, no loopback.
        let a = addresses();
        assert_eq!(a, addresses());
        assert!(a.iter().all(|ip| !ip.is_loopback()));
    }

    #[tokio::test]
    async fn bumps_reach_every_subscriber() {
        let w = Wakes::manual();
        let mut a = w.subscribe();
        let mut b = w.subscribe();
        w.bump();
        tokio::time::timeout(S(1), next(&mut a)).await.unwrap();
        tokio::time::timeout(S(1), next(&mut b)).await.unwrap();
        assert_eq!(w.count(), 1);
    }

    #[tokio::test]
    async fn a_stopped_process_is_seen_on_the_next_tick() {
        let w = Wakes::spawn();
        let mut rx = w.subscribe();
        // The watcher has its first reading.
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Stall this runtime's only thread past the jump: the watcher's tick is late.
        std::thread::sleep(TICK + JUMP + Duration::from_millis(500));
        tokio::time::timeout(S(3), next(&mut rx)).await.expect("a wake after the stall");
    }
}
