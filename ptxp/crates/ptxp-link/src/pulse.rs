//! One link connection's view of the box agent's heartbeat: when the box
//! counts as gone, and whether it restarted under the connection.
//!
//! WebSocket pings prove only the next hop: the API's preview proxy answers
//! them itself, and kept answering for minutes after a box restarted (prod
//! 2026-10-28). So `/ports`, `/link` and `/mux` each end when the agent's own
//! heartbeat goes quiet for three of its beats (5 s agents: 15 s; agents
//! before 5 s beats send every 15 s: 45 s, as before), and at once when
//! another connection of the same link hears a new boot id.
//!
//! Not flapping on a slow box: the cadence is the slowest of the last
//! [`GAPS`] gaps (a slow beat lengthens the limit for a while, not for the
//! connection's life: one hiccup left a link at 45 s instead of 15 s for
//! hours, prod 2026-10-30), and a verdict is never given right after this
//! process itself stalled (the beats may be sitting unread in the socket):
//! only on a check that ran on time.
use std::time::{Duration, Instant};

/// How a connection that ended on a quiet heartbeat says so (the channel
/// prepares the link again at its first failed redial after one).
pub const QUIET: &str = "the box stopped answering (no heartbeat)";

/// How many of the last gaps between beats set the cadence.
pub const GAPS: usize = 8;

/// How long beats may go missing: three at `every`, within `min..=max`.
pub fn limit(every: Option<Duration>, min: Duration, max: Duration) -> Duration {
    let every = every.unwrap_or(Duration::from_millis(super::protocol::HEARTBEAT_OLD_MS));
    (every * 3).clamp(min, max.max(min))
}

#[derive(Debug)]
pub struct Pulse {
    /// The last beat (or the connection's start, once the agent is known to
    /// beat: a connection that never carries one is dead from its start).
    last: Option<Instant>,
    /// The last [`GAPS`] gaps between two beats on this connection.
    gaps: std::collections::VecDeque<Duration>,
    /// The boot this connection reached (its first beat's).
    boot: Option<String>,
    /// When the last check ran: a late one says this process stalled.
    checked: Instant,
    /// Gaps shorter than this are a burst of queued beats, not the cadence.
    burst: Duration,
}

/// Why a connection is over.
#[derive(Debug, PartialEq, Eq)]
pub enum Gone {
    /// No beat for this long.
    Quiet(Duration),
}

impl Pulse {
    /// `expect`: the agent is known to beat, so the clock runs from now.
    pub fn new(expect: bool, burst: Duration) -> Pulse {
        let now = Instant::now();
        Pulse { last: expect.then_some(now), gaps: Default::default(), boot: None, checked: now, burst }
    }

    /// A beat with the box's boot id; the gap since the previous one.
    pub fn beat(&mut self, boot: &str) -> Option<Duration> {
        let now = Instant::now();
        // From the previous beat, never from the connection's start.
        let gap = self.boot.as_ref().and(self.last).map(|p| now.duration_since(p));
        if let Some(g) = gap.filter(|g| *g >= self.burst) {
            if self.gaps.len() == GAPS {
                self.gaps.pop_front();
            }
            self.gaps.push_back(g);
        }
        self.last = Some(now);
        if self.boot.is_none() {
            self.boot = Some(boot.to_string());
        }
        gap
    }

    /// The boot id this connection reached.
    #[cfg(test)]
    pub fn boot(&self) -> Option<&str> {
        self.boot.as_deref()
    }

    /// The cadence seen on this connection, else `known` (the link's).
    pub fn every(&self, known: Option<Duration>) -> Option<Duration> {
        self.gaps.iter().max().copied().or(known)
    }

    /// On a check tick: gone when quiet past [`limit`]. `check` is how
    /// often this is called; a call much later than that (this process was
    /// stalled or asleep) gives no verdict this time.
    pub fn check(&mut self, known: Option<Duration>, min: Duration, max: Duration, check: Duration) -> Option<Gone> {
        let now = Instant::now();
        let late = now.duration_since(self.checked) > check * 3 + Duration::from_millis(200);
        self.checked = now;
        if late {
            return None;
        }
        let quiet = now.duration_since(self.last?);
        (quiet > limit(self.every(known), min, max)).then_some(Gone::Quiet(quiet))
    }

    /// Another connection of the link heard `now`: this one, on an older
    /// boot, reaches a box that is gone.
    pub fn outlived(&self, now: Option<&str>) -> bool {
        matches!((self.boot.as_deref(), now), (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() && a != b)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: fn(u64) -> Duration = Duration::from_secs;

    #[test]
    fn three_beats_of_the_agent_within_the_bounds() {
        let (min, max) = (S(15), S(45));
        assert_eq!(limit(Some(S(5)), min, max), S(15), "a 5 s agent: 15 s");
        assert_eq!(limit(Some(S(15)), min, max), S(45), "an agent before 5 s beats: 45 s, as before");
        assert_eq!(limit(None, min, max), S(45), "a cadence not seen yet: any agent's");
        assert_eq!(limit(Some(Duration::from_millis(500)), min, max), S(15), "never below the floor");
        assert_eq!(limit(Some(S(60)), min, max), S(45), "never above the ceiling");
    }

    #[test]
    fn the_slowest_gap_is_the_cadence_and_a_burst_is_not() {
        let mut p = Pulse::new(false, Duration::from_millis(30));
        p.beat("a");
        std::thread::sleep(Duration::from_millis(60));
        p.beat("a");
        let slow = p.every(None).unwrap();
        assert!(slow >= Duration::from_millis(60));
        // Queued beats read back to back say nothing of the cadence.
        p.beat("a");
        p.beat("a");
        assert_eq!(p.every(None), Some(slow));
        assert_eq!(p.boot(), Some("a"));
    }

    #[test]
    fn one_slow_beat_lengthens_the_limit_for_a_while_only() {
        let mut p = Pulse::new(false, Duration::from_millis(1));
        p.beat("a");
        std::thread::sleep(Duration::from_millis(40));
        p.beat("a");
        let slow = p.every(None).unwrap();
        for _ in 0..GAPS - 1 {
            std::thread::sleep(Duration::from_millis(5));
            p.beat("a");
        }
        assert_eq!(p.every(None), Some(slow), "still within the last gaps");
        std::thread::sleep(Duration::from_millis(5));
        p.beat("a");
        assert!(p.every(None).unwrap() < slow, "the slow one aged out");
    }

    #[test]
    fn quiet_past_the_limit_is_gone_but_never_right_after_a_stall() {
        let check = Duration::from_millis(20);
        let (min, max) = (Duration::from_millis(100), Duration::from_millis(100));
        let mut p = Pulse::new(true, Duration::from_millis(1));
        for _ in 0..4 {
            std::thread::sleep(check);
            assert_eq!(p.check(None, min, max, check), None, "within the limit");
        }
        // This process stalled for 400 ms: the beats may be unread in the socket.
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(p.check(None, min, max, check), None, "no verdict on a late check");
        std::thread::sleep(check);
        assert!(matches!(p.check(None, min, max, check), Some(Gone::Quiet(_))), "the next on-time check decides");
    }

    #[test]
    fn a_connection_that_never_beat_is_gone_only_once_beats_are_expected() {
        let check = Duration::from_millis(10);
        let ms = Duration::from_millis;
        let mut quiet = Pulse::new(false, ms(1));
        let mut expected = Pulse::new(true, ms(1));
        let mut gone = false;
        for _ in 0..20 {
            std::thread::sleep(check);
            assert_eq!(quiet.check(None, ms(50), ms(50), check), None, "an agent not known to beat");
            gone |= expected.check(None, ms(50), ms(50), check).is_some();
        }
        assert!(gone, "a link whose agent beats: a connection without one is dead");
    }

    #[test]
    fn a_new_boot_elsewhere_outlives_this_connection() {
        let mut p = Pulse::new(false, Duration::from_millis(1));
        assert!(!p.outlived(Some("b")), "no boot yet: nothing to compare");
        p.beat("a");
        assert!(!p.outlived(Some("a")) && !p.outlived(None) && !p.outlived(Some("")));
        assert!(p.outlived(Some("b")));
    }
}
