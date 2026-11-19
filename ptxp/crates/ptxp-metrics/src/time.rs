//! UTC timestamps without a dependency: `2026-10-24T03:24:30.421Z` and back.
//! Events are stamped and filtered with these, so they must round-trip.

use std::time::{SystemTime, UNIX_EPOCH};

/// Unix ms now.
pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Unix ms as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn iso(ms: u64) -> String {
    let (secs, milli) = (ms / 1000, ms % 1000);
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z", rem / 3600, rem / 60 % 60, rem % 60)
}

/// `YYYY-MM-DD` of unix ms (the shared store's day folder).
pub fn day(ms: u64) -> String {
    iso(ms)[..10].to_string()
}

/// `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM`, `…:SS`, `…:SS.fff`, each with an
/// optional `Z` (UTC either way; offsets are not accepted). None otherwise.
pub fn parse_iso(s: &str) -> Option<u64> {
    let s = s.trim().strip_suffix('Z').unwrap_or(s.trim());
    let (date, time) = match s.split_once(['T', ' ']) {
        Some((d, t)) => (d, Some(t)),
        None => (s, None),
    };
    let mut dp = date.splitn(3, '-');
    let y: i64 = num(dp.next()?, 4)?;
    let m: u32 = num(dp.next()?, 2)?;
    let d: u32 = num(dp.next()?, 2)?;
    if !(1..=12).contains(&m) || d == 0 || d > days_in_month(y, m) {
        return None;
    }
    let mut ms: u64 = 0;
    if let Some(t) = time {
        let (hms, frac) = match t.split_once('.') {
            Some((a, b)) => (a, Some(b)),
            None => (t, None),
        };
        let mut tp = hms.split(':');
        let h: u64 = num(tp.next()?, 2)?;
        let mi: u64 = num(tp.next()?, 2)?;
        let sec: u64 = match tp.next() {
            Some(x) => num(x, 2)?,
            None => 0,
        };
        if tp.next().is_some() || h > 23 || mi > 59 || sec > 59 {
            return None;
        }
        if let Some(f) = frac {
            if f.is_empty() || f.len() > 9 || !f.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let padded = format!("{f:0<3}");
            ms = padded[..3].parse().ok()?;
        }
        ms += (h * 3600 + mi * 60 + sec) * 1000;
    }
    let days = days_from_civil(y, m, d);
    if days < 0 {
        return None;
    }
    Some(days as u64 * 86_400_000 + ms)
}

fn num<T: std::str::FromStr>(s: &str, len: usize) -> Option<T> {
    (s.len() == len && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok())?
}

fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

// Howard Hinnant's civil calendar algorithms (proleptic Gregorian).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_instants() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        // The reference bench run 4.
        let t = parse_iso("2026-10-24T03:24:30.421Z").unwrap();
        assert_eq!(iso(t), "2026-10-24T03:24:30.421Z");
        assert_eq!(day(t), "2026-10-24");
        assert_eq!(parse_iso("2024-02-29").unwrap() % 86_400_000, 0);
        assert_eq!(iso(parse_iso("2024-02-29T23:59:59.9").unwrap()), "2024-02-29T23:59:59.900Z");
    }

    #[test]
    fn round_trips_across_years() {
        let mut t = 0u64;
        while t < 4_102_444_800_000 {
            assert_eq!(parse_iso(&iso(t)), Some(t), "{}", iso(t));
            t += 86_400_000 * 13 + 3_723_457;
        }
    }

    #[test]
    fn rejects_garbage() {
        for s in ["", "2026", "2026-13-01", "2023-02-29", "2026-10-24T24:00", "2026-10-24T10:00:00+02:00", "2026-1-01", "yesterday", "2026-10-24T10:00:00."] {
            assert_eq!(parse_iso(s), None, "{s}");
        }
    }
}
