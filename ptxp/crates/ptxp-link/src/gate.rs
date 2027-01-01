//! Which box ports forward, and when: the noise filter between the box's
//! listener list and the ports bound here. Pure (time is passed in).
//!
//! - well-known dev ports (3000–9999) and pinned ports forward at once;
//! - a port in the box's ephemeral range (`ip_local_port_range`) forwards
//!   only once it has listened for [`Timing::ephemeral_hold`] (test runners,
//!   language servers and build tools open and close those every second);
//! - any other port after [`Timing::debounce`];
//! - a forwarded port that stops listening is kept for [`Timing::drop_grace`]
//!   (a dev server restarting keeps its local port and makes no new
//!   notification);
//! - `ignore` in ptxp.toml is never forwarded.
use super::table::PortsConfig;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::RangeInclusive;
use std::time::{Duration, Instant};

pub const DEV_PORTS: RangeInclusive<u16> = 3000..=9999;
/// Linux's default `ip_local_port_range`, for an agent that does not say.
pub const DEFAULT_EPHEMERAL: (u16, u16) = (32768, 60999);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Timing {
    pub debounce: Duration,
    pub ephemeral_hold: Duration,
    pub drop_grace: Duration,
    /// Notifications for ports that answer HTTP within this long are one.
    pub notify_batch: Duration,
    /// How often a shifted port checks whether its own number came free here.
    pub recheck: Duration,
}

impl Default for Timing {
    fn default() -> Timing {
        Timing {
            debounce: Duration::from_secs(1),
            ephemeral_hold: Duration::from_secs(3),
            drop_grace: Duration::from_secs(2),
            notify_batch: Duration::from_secs(2),
            recheck: Duration::from_secs(5),
        }
    }
}

impl Timing {
    /// Every port at once, dropped at once (the wire tests).
    pub fn immediate() -> Timing {
        Timing { debounce: Duration::ZERO, ephemeral_hold: Duration::ZERO, drop_grace: Duration::ZERO, notify_batch: Duration::from_millis(50), recheck: Duration::from_millis(200) }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hold {
    None,
    Debounce,
    Ephemeral,
}

pub fn in_range(port: u16, (lo, hi): (u16, u16)) -> bool {
    lo <= hi && (lo..=hi).contains(&port)
}

/// How long `port` must listen before it forwards.
pub fn hold_for(port: u16, eph: (u16, u16), cfg: &PortsConfig, t: &Timing) -> (Duration, Hold) {
    if cfg.pins.contains_key(&port) || DEV_PORTS.contains(&port) {
        (Duration::ZERO, Hold::None)
    } else if in_range(port, eph) {
        (t.ephemeral_hold, Hold::Ephemeral)
    } else {
        (t.debounce, Hold::Debounce)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Step {
    pub forward: Vec<u16>,
    pub drop: Vec<u16>,
    /// Seen, not forwarded yet: how much longer, and why.
    pub waiting: Vec<(u16, Duration, Hold)>,
    /// Listening but ignored by ptxp.toml.
    pub ignored: Vec<u16>,
    /// When to step again (a hold or a grace ends).
    pub next: Option<Instant>,
}

#[derive(Clone, Debug, Default)]
pub struct Gate {
    first_seen: BTreeMap<u16, Instant>,
    gone_since: BTreeMap<u16, Instant>,
}

impl Gate {
    /// `listening`: the box's ports now (platform listeners already out);
    /// `forwarded`: the ones bound here.
    pub fn step(&mut self, now: Instant, listening: &BTreeSet<u16>, forwarded: &BTreeSet<u16>, eph: (u16, u16), cfg: &PortsConfig, t: &Timing) -> Step {
        let mut s = Step::default();
        let next = |at: Instant, s: &mut Step| s.next = Some(s.next.map_or(at, |n| n.min(at)));
        self.first_seen.retain(|p, _| listening.contains(p) && !forwarded.contains(p));
        for &p in listening {
            if cfg.ignore.contains(&p) {
                s.ignored.push(p);
                continue;
            }
            if forwarded.contains(&p) {
                self.gone_since.remove(&p);
                continue;
            }
            let first = *self.first_seen.entry(p).or_insert(now);
            let (hold, why) = hold_for(p, eph, cfg, t);
            let ready = first + hold;
            if now >= ready {
                self.first_seen.remove(&p);
                s.forward.push(p);
            } else {
                s.waiting.push((p, ready - now, why));
                next(ready, &mut s);
            }
        }
        for &p in forwarded {
            if listening.contains(&p) && !cfg.ignore.contains(&p) {
                continue;
            }
            if cfg.ignore.contains(&p) {
                self.gone_since.remove(&p);
                s.drop.push(p);
                continue;
            }
            let gone = *self.gone_since.entry(p).or_insert(now);
            if now >= gone + t.drop_grace {
                self.gone_since.remove(&p);
                s.drop.push(p);
            } else {
                next(gone + t.drop_grace, &mut s);
            }
        }
        self.gone_since.retain(|p, _| forwarded.contains(p));
        s
    }
}

/// Why a waiting port is not forwarded yet, in words.
pub fn waiting_why(left: Duration, hold: Hold) -> String {
    let s = format!("{:.1} s", left.as_secs_f64());
    match hold {
        Hold::Ephemeral => format!("in the box's ephemeral range: forwards once it has listened 3 s ({s} left)"),
        Hold::Debounce => format!("forwards in {s}"),
        Hold::None => "forwarding".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(v: &[u16]) -> BTreeSet<u16> {
        v.iter().copied().collect()
    }

    #[test]
    fn dev_ports_forward_at_once_others_after_the_debounce_ephemeral_after_three_seconds() {
        let t = Timing::default();
        let cfg = PortsConfig::default();
        let mut g = Gate::default();
        let t0 = Instant::now();
        let s = g.step(t0, &set(&[3000, 9999, 20241, 43225]), &set(&[]), DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s.forward, vec![3000, 9999]);
        assert_eq!(s.waiting.iter().map(|w| (w.0, w.2)).collect::<Vec<_>>(), vec![(20241, Hold::Debounce), (43225, Hold::Ephemeral)]);
        assert_eq!(s.next, Some(t0 + Duration::from_secs(1)));
        let fwd = set(&[3000, 9999]);
        let s = g.step(t0 + Duration::from_millis(1000), &set(&[3000, 9999, 20241, 43225]), &fwd, DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s.forward, vec![20241]);
        assert_eq!(s.next, Some(t0 + Duration::from_secs(3)));
        let fwd = set(&[3000, 9999, 20241]);
        let s = g.step(t0 + Duration::from_millis(3000), &set(&[3000, 9999, 20241, 43225]), &fwd, DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s.forward, vec![43225]);
        assert!(s.waiting.is_empty() && s.next.is_none());
    }

    #[test]
    fn a_short_lived_ephemeral_listener_is_never_forwarded() {
        let t = Timing::default();
        let cfg = PortsConfig::default();
        let mut g = Gate::default();
        let t0 = Instant::now();
        // The author's log: 34641, 37407 … open and close within a second or two.
        for (dt, ports) in [(0, vec![34641]), (500, vec![34641, 37407]), (1500, vec![37407]), (2900, vec![]), (3500, vec![34641])] {
            let s = g.step(t0 + Duration::from_millis(dt), &set(&ports), &set(&[]), DEFAULT_EPHEMERAL, &cfg, &t);
            assert!(s.forward.is_empty(), "at {dt} ms: {s:?}");
        }
        // 34641 came back at 3.5 s: its 3 s start again from there.
        let s = g.step(t0 + Duration::from_millis(6400), &set(&[34641]), &set(&[]), DEFAULT_EPHEMERAL, &cfg, &t);
        assert!(s.forward.is_empty());
        let s = g.step(t0 + Duration::from_millis(6500), &set(&[34641]), &set(&[]), DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s.forward, vec![34641]);
    }

    #[test]
    fn the_range_is_the_boxs_own() {
        let t = Timing::default();
        let cfg = PortsConfig::default();
        let mut g = Gate::default();
        let t0 = Instant::now();
        // A box with a narrowed range: 43225 is an ordinary port there (1 s).
        let s = g.step(t0, &set(&[43225]), &set(&[]), (50000, 60000), &cfg, &t);
        assert_eq!(s.waiting[0].2, Hold::Debounce);
        assert!(!in_range(5, (10, 1)), "an inverted range is empty");
    }

    #[test]
    fn a_restarting_server_keeps_its_forward_through_the_grace() {
        let t = Timing::default();
        let cfg = PortsConfig::default();
        let mut g = Gate::default();
        let t0 = Instant::now();
        let fwd = set(&[3000]);
        let s = g.step(t0, &set(&[]), &fwd, DEFAULT_EPHEMERAL, &cfg, &t);
        assert!(s.drop.is_empty());
        assert_eq!(s.next, Some(t0 + Duration::from_secs(2)));
        // Back after 1.2 s (nodemon): nothing changes.
        let s = g.step(t0 + Duration::from_millis(1200), &set(&[3000]), &fwd, DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s, Step::default());
        // Gone for good.
        g.step(t0 + Duration::from_millis(2000), &set(&[]), &fwd, DEFAULT_EPHEMERAL, &cfg, &t);
        let s = g.step(t0 + Duration::from_millis(4000), &set(&[]), &fwd, DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s.drop, vec![3000]);
    }

    #[test]
    fn pinned_ports_forward_at_once_and_ignored_ones_never() {
        let t = Timing::default();
        let cfg = super::super::table::parse_config("[ports]\n54321 = 15432\nignore = [9229, 3001]\n").unwrap();
        let mut g = Gate::default();
        let t0 = Instant::now();
        let s = g.step(t0, &set(&[54321, 9229, 3001]), &set(&[]), DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s.forward, vec![54321]);
        assert_eq!(s.ignored, vec![3001, 9229]);
        // Ignored after it was forwarded: dropped at once.
        let s = g.step(t0, &set(&[3001]), &set(&[3001]), DEFAULT_EPHEMERAL, &cfg, &t);
        assert_eq!(s.drop, vec![3001]);
    }

    #[test]
    fn immediate_timing_forwards_and_drops_in_one_step() {
        let t = Timing::immediate();
        let cfg = PortsConfig::default();
        let mut g = Gate::default();
        let t0 = Instant::now();
        assert_eq!(g.step(t0, &set(&[43225]), &set(&[]), DEFAULT_EPHEMERAL, &cfg, &t).forward, vec![43225]);
        assert_eq!(g.step(t0, &set(&[]), &set(&[43225]), DEFAULT_EPHEMERAL, &cfg, &t).drop, vec![43225]);
    }
}
