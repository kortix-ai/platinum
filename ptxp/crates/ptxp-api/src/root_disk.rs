//! A box's root disk as the API reports it (`root_disk` on every sandbox
//! response, apps/api/src/vol/rootDisk.ts), and the one line a person or an
//! agent reads when it is not being saved.
//!
//! Why it is loud: on 2026-10-27 a box's disk stopped saving for four hours
//! (the folder tree grew too large to save) and nothing showed it; when the
//! box was stopped its unsaved changes were lost. An API without the field
//! (older control planes) parses as `None`.

/// `root_disk`: null when the box does not boot from a volume.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct RootDisk {
    #[serde(default)]
    pub volume_id: String,
    #[serde(default)]
    pub mount_id: String,
    /// The mount state as-is (mounted, unflushed, parked, pending, ...).
    #[serde(default)]
    pub state: String,
    /// When the disk was last saved, ISO 8601 UTC.
    #[serde(default)]
    pub saved_at: Option<String>,
    #[serde(default)]
    pub unsaved_bytes: u64,
    /// Non-null when the disk is not being saved (or has not finished saving).
    #[serde(default)]
    pub warning: Option<RootDiskWarning>,
    /// Its size in GB (disk_gb). Absent from control planes before live grow.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_gb: Option<u32>,
    /// The largest it may grow to (the plan's root disk cap).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_gb: Option<u32>,
    /// It grows by itself, live, up to this when nearly full; 0 = off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autogrow_max_gb: Option<u32>,
    /// The guest's last report of `/`: percent used and bytes free.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_pct: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_bytes: Option<u64>,
    /// ptxp-v2 P1, the enforced RPO (present where the org has it on):
    /// seconds since the oldest change not saved yet (0: all saved), and
    /// whether the host slows writes until a save lands. The server's
    /// `warning` (code `unsaved_age`) says so past the limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsaved_age_s: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backpressure: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct RootDiskWarning {
    /// `tree_too_large`, `commit_failed`, `unflushed`, or another host code.
    #[serde(default)]
    pub code: String,
    /// The server's sentence: the consequence first, then how to recover.
    #[serde(default)]
    pub message: String,
    /// The raw error the host reported.
    #[serde(default)]
    pub detail: Option<String>,
}

impl RootDisk {
    /// `root_disk` of a sandbox row; None when absent, null or malformed.
    pub fn from_sandbox(v: &serde_json::Value) -> Option<RootDisk> {
        v.get("root_disk").filter(|x| x.is_object()).and_then(|x| serde_json::from_value(x.clone()).ok())
    }

    /// Whether it grows by itself when nearly full, and up to what.
    pub fn autogrows(&self) -> Option<u32> {
        self.autogrow_max_gb.filter(|m| *m > 0)
    }

    /// `80 GB, 12.1 GB free · grows by itself (live) up to 500 GB when 90% full`:
    /// the disk line of `ptxp status` and the box context. None from an API
    /// without the size fields.
    pub fn size_line(&self) -> Option<String> {
        let size = self.size_gb?;
        let free = self.free_bytes.map(|f| format!(", {} free", human_bytes(f))).unwrap_or_default();
        let grow = match self.autogrows() {
            Some(m) if m > size => format!(" · grows by itself, live, up to {m} GB when 90% full"),
            Some(_) => " · at its largest size".to_string(),
            None => match self.max_gb.filter(|m| *m > size) {
                Some(m) => format!(" · autogrow off; `ptxp resize --disk N` grows it live up to {m} GB"),
                None => " · autogrow off".to_string(),
            },
        };
        Some(format!("{size} GB{free}{grow}"))
    }

    /// Its size and what is free, and nothing about growth: for a mount
    /// (/work) whose growth the API does not report, so no line ever lends
    /// it the root disk's (`98 GB, 7.8 GB free`; `92% used` without a size).
    pub fn usage_line(&self) -> Option<String> {
        match (self.size_gb, self.free_bytes, self.used_pct) {
            (Some(size), free, _) => Some(format!("{size} GB{}", free.map(|f| format!(", {} free", human_bytes(f))).unwrap_or_default())),
            (None, _, Some(p)) => Some(format!("{p}% used")),
            _ => None,
        }
    }

    /// The warning, when the disk is not being saved.
    pub fn warning(&self) -> Option<&RootDiskWarning> {
        self.warning.as_ref().filter(|w| !w.code.is_empty() || !w.message.is_empty())
    }

    /// One line for `ptxp status` and attach, without the glyph:
    /// `disk not saving since 00:43 UTC (14.6 GB unsaved): the folder tree is too large to save — delete files to recover`.
    /// `now_secs` decides whether the date is shown (not when it is today, UTC).
    pub fn warning_line(&self, now_secs: u64) -> Option<String> {
        let w = self.warning()?;
        let since = self.saved_at.as_deref().map(|s| format!(" since {}", short_time(s, now_secs))).unwrap_or_default();
        let size = if self.unsaved_bytes > 0 { format!(" ({} unsaved)", human_bytes(self.unsaved_bytes)) } else { String::new() };
        Some(match w.code.as_str() {
            "tree_too_large" => format!(
                "disk not saving{since}{size}: the folder tree is too large to save — delete files (node_modules, caches, docker data) to recover; stopping the box now loses these changes"
            ),
            "unflushed" => format!("disk still saving{since}{size}: changes have not reached storage yet (kept on its host)"),
            _ => {
                let msg = w.message.trim();
                if msg.is_empty() {
                    format!("disk not saving{since}{size} ({}): stopping the box now loses these changes", w.code)
                } else {
                    format!("disk not saving{since}{size}: {msg}")
                }
            }
        })
    }
}

/// Saving has fallen behind when there are unsaved changes older than this
/// (the RPO for work, docs/internal/ptxp-v2.md §2). A healthy running disk
/// saves 10 s after a write and at most every 5 s after that.
pub const SAVE_BEHIND_SECS: u64 = 60;

/// What an idle disk always shows unsaved with nothing changed: the ext4
/// superblock a freeze, thaw or mount rewrites and the journal superblock a
/// mount rewrites, two 4 KiB units no save takes on their own (vold's
/// `onlyThawNoise`; the API's `THAW_NOISE_BYTES`). Every idle box reported
/// 4096 unsaved bytes, and `ptxp status` called it "saving is behind".
pub const THAW_NOISE_BYTES: u64 = 8192;

impl RootDisk {
    /// Seconds since the last save, when the API says when that was.
    pub fn save_age(&self, now_secs: u64) -> Option<u64> {
        Some(now_secs.saturating_sub(unix_secs(self.saved_at.as_deref()?)?))
    }

    /// The client's RPO watch, for a live disk the server raises nothing
    /// about: `disk has 1.2 GB unsaved from 4 min ago: …`. Only real changes
    /// count (more than [`THAW_NOISE_BYTES`]), and their age is the host's
    /// `unsaved_age_s` (the oldest unsaved write) where the API has it. Without
    /// it the last save's age stands in, which only means something while
    /// bytes wait: a save with nothing to store does not move `saved_at`.
    /// Only from a fresh read: a cached row's ages grow by themselves.
    pub fn behind_line(&self, now_secs: u64) -> Option<String> {
        if self.warning().is_some() || self.unsaved_bytes <= THAW_NOISE_BYTES || self.state != "mounted" {
            return None;
        }
        let (age, what) = match self.unsaved_age_s {
            Some(a) => (a, "changes"),
            None => (self.save_age(now_secs)?, "last saved"),
        };
        if age <= SAVE_BEHIND_SECS {
            return None;
        }
        let bytes = human_bytes(self.unsaved_bytes);
        Some(match what {
            "changes" => format!("disk has {bytes} unsaved from {} ago: saving is behind; stopping the box now may lose these changes", age_text(age)),
            _ => format!("disk last saved {} ago ({bytes} unsaved): saving is behind; stopping the box now may lose these changes", age_text(age)),
        })
    }
}

/// `75 s`, `4 min`, `3 h 5 min`.
fn age_text(s: u64) -> String {
    match s {
        0..=119 => format!("{s} s"),
        120..=3599 => format!("{} min", s / 60),
        _ if s % 3600 / 60 == 0 => format!("{} h", s / 3600),
        _ => format!("{} h {} min", s / 3600, s % 3600 / 60),
    }
}

/// Unix seconds of `YYYY-MM-DDTHH:MM:SS[.fff](Z|+00:00)`; None otherwise.
pub(crate) fn unix_secs(iso: &str) -> Option<u64> {
    let b = iso.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let tz = iso[19..].trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    if !matches!(tz, "Z" | "" | "+00:00") {
        return None;
    }
    let num = |r: std::ops::Range<usize>| iso.get(r)?.parse::<i64>().ok();
    let (y, m, d, hh, mm, ss) = (num(0..4)?, num(5..7)?, num(8..10)?, num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Howard Hinnant's days_from_civil.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(days * 86_400 + hh * 3600 + mm * 60 + ss).ok()
}

/// `14.6 GB`, `312 MB`: decimal units, like the API's message.
pub fn human_bytes(n: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let (mut v, mut i) = (n as f64, 0);
    while v >= 1000.0 && i < UNITS.len() - 1 {
        v /= 1000.0;
        i += 1;
    }
    if i == 0 || v >= 100.0 { format!("{} {}", v.round() as u64, UNITS[i]) } else { format!("{v:.1} {}", UNITS[i]) }
}

/// `00:43 UTC` today, else `2026-10-26 00:43 UTC`; anything unparsable as is.
fn short_time(iso: &str, now_secs: u64) -> String {
    let (Some(day), Some(hm)) = (iso.get(..10), iso.get(11..16)) else { return iso.to_string() };
    if day == today(now_secs) { format!("{hm} UTC") } else { format!("{day} {hm} UTC") }
}

/// `YYYY-MM-DD` (UTC) of a unix time (Howard Hinnant's civil_from_days).
fn today(secs: u64) -> String {
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Now, as unix seconds.
pub fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 2026-10-27T12:00:00Z
    const NOON: u64 = 1_793_102_400;

    fn tree() -> serde_json::Value {
        json!({
            "id": "sbx_1", "state": "running",
            "root_disk": {
                "volume_id": "vol_1", "mount_id": "vm_1", "state": "mounted",
                "saved_at": "2026-10-27T00:43:00.000Z", "unsaved_bytes": 14_600_000_000u64,
                "warning": { "code": "tree_too_large", "message": "This box's disk is not being saved: the folder tree is too large to save; ...", "detail": "tree_too_large: degraded: ..." }
            }
        })
    }

    #[test]
    fn noon_is_the_27th() {
        assert_eq!(today(NOON), "2026-10-27");
    }

    #[test]
    fn parses_with_and_without_root_disk() {
        let d = RootDisk::from_sandbox(&tree()).unwrap();
        assert_eq!(d.state, "mounted");
        assert_eq!(d.unsaved_bytes, 14_600_000_000);
        assert_eq!(d.warning().unwrap().code, "tree_too_large");
        assert_eq!(RootDisk::from_sandbox(&json!({ "id": "sbx_2" })), None, "an older API has no field");
        assert_eq!(RootDisk::from_sandbox(&json!({ "id": "sbx_2", "root_disk": null })), None);
        let ok = RootDisk::from_sandbox(&json!({ "root_disk": { "volume_id": "v", "mount_id": "m", "state": "mounted", "saved_at": null, "unsaved_bytes": 0, "warning": null } })).unwrap();
        assert!(ok.warning().is_none() && ok.warning_line(NOON).is_none());
    }

    #[test]
    fn the_warning_line_leads_with_the_consequence() {
        let d = RootDisk::from_sandbox(&tree()).unwrap();
        assert_eq!(
            d.warning_line(NOON).unwrap(),
            "disk not saving since 00:43 UTC (14.6 GB unsaved): the folder tree is too large to save — delete files (node_modules, caches, docker data) to recover; stopping the box now loses these changes"
        );
        assert!(d.warning_line(NOON + 86_400).unwrap().starts_with("disk not saving since 2026-10-27 00:43 UTC (14.6 GB unsaved)"));
    }

    #[test]
    fn other_codes_carry_the_servers_message() {
        let mut d = RootDisk::from_sandbox(&tree()).unwrap();
        d.warning = Some(RootDiskWarning { code: "commit_failed".into(), message: "This box's disk is not being saved: S3 is down.".into(), detail: None });
        assert_eq!(d.warning_line(NOON).unwrap(), "disk not saving since 00:43 UTC (14.6 GB unsaved): This box's disk is not being saved: S3 is down.");
        d.warning = Some(RootDiskWarning { code: "unflushed".into(), ..Default::default() });
        d.saved_at = None;
        d.unsaved_bytes = 0;
        assert_eq!(d.warning_line(NOON).unwrap(), "disk still saving: changes have not reached storage yet (kept on its host)");
    }

    #[test]
    fn the_size_line_says_how_it_grows() {
        let mut d = RootDisk::from_sandbox(&json!({ "root_disk": { "volume_id": "v", "mount_id": "m", "state": "mounted",
            "size_gb": 80, "max_gb": 500, "autogrow_max_gb": 500, "used_pct": 84, "free_bytes": 12_818_718_720u64 } }))
        .unwrap();
        assert_eq!(d.size_line().unwrap(), "80 GB, 12.8 GB free · grows by itself, live, up to 500 GB when 90% full");
        d.autogrow_max_gb = Some(0);
        assert_eq!(d.size_line().unwrap(), "80 GB, 12.8 GB free · autogrow off; `ptxp resize --disk N` grows it live up to 500 GB");
        d.autogrow_max_gb = Some(80);
        d.free_bytes = None;
        assert_eq!(d.size_line().unwrap(), "80 GB · at its largest size");
        assert_eq!(RootDisk::from_sandbox(&tree()).unwrap().size_line(), None, "an older API says nothing about size");
    }

    #[test]
    fn iso_times_read_as_unix_seconds() {
        assert_eq!(unix_secs("2026-10-27T12:00:00Z"), Some(NOON));
        assert_eq!(unix_secs("2026-10-27T12:00:00.123Z"), Some(NOON));
        assert_eq!(unix_secs("2026-10-27T12:00:00+00:00"), Some(NOON));
        assert_eq!(unix_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(unix_secs("2024-02-29T00:00:00Z"), Some(1_709_164_800));
        assert_eq!(unix_secs("2026-10-27T12:00:00+02:00"), None, "only UTC");
        assert_eq!(unix_secs("yesterday"), None);
    }

    fn live(saved_at: &str, unsaved: u64) -> RootDisk {
        RootDisk { state: "mounted".into(), saved_at: Some(saved_at.into()), unsaved_bytes: unsaved, ..Default::default() }
    }

    #[test]
    fn a_disk_behind_on_saving_is_named_after_a_minute() {
        assert_eq!(live("2026-10-27T11:59:30Z", 5_000_000).behind_line(NOON), None, "30 s: a save is on its way");
        assert_eq!(live("2026-10-27T11:59:00Z", 5_000_000).behind_line(NOON), None, "60 s exactly is still within");
        assert_eq!(
            live("2026-10-27T11:58:45Z", 4_562_944).behind_line(NOON).unwrap(),
            "disk last saved 75 s ago (4.6 MB unsaved): saving is behind; stopping the box now may lose these changes"
        );
        assert!(live("2026-10-27T08:55:00Z", 9000).behind_line(NOON).unwrap().starts_with("disk last saved 3 h 5 min ago (9.0 KB unsaved)"));
        assert_eq!(live("2026-10-27T08:00:00Z", 0).behind_line(NOON), None, "nothing unsaved: nothing at risk");
        let mut parked = live("2026-10-27T08:00:00Z", 90_000);
        parked.state = "parked".into();
        assert_eq!(parked.behind_line(NOON), None, "a stopped box's disk is the server's to report");
        let mut warned = live("2026-10-27T08:00:00Z", 90_000);
        warned.warning = Some(RootDiskWarning { code: "commit_failed".into(), ..Default::default() });
        assert_eq!(warned.behind_line(NOON), None, "the server's warning says it already");
        let mut never = live("x", 90_000);
        never.saved_at = None;
        assert_eq!(never.behind_line(NOON), None);
    }

    /// Every idle box shows 4096 unsaved bytes (a thaw's superblock) and a
    /// last save hours old, because a save with nothing to store moves
    /// nothing. That is not a disk behind on saving.
    #[test]
    fn an_idle_box_is_not_behind() {
        for noise in [1, 4096, THAW_NOISE_BYTES] {
            assert_eq!(live("2026-10-27T08:00:00Z", noise).behind_line(NOON), None, "{noise} B is the thaw noise");
        }
        let mut idle = live("2026-10-27T08:00:00Z", 4096);
        idle.unsaved_age_s = Some(0);
        assert_eq!(idle.behind_line(NOON), None);
        assert!(live("2026-10-27T08:00:00Z", THAW_NOISE_BYTES + 1).behind_line(NOON).is_some(), "past the noise it is real");
    }

    /// Where the host reports the oldest unsaved write, its age decides, not
    /// the last save's: a busy disk that saved four hours ago and has only
    /// just been written to is not behind; one whose writes wait is.
    #[test]
    fn the_unsaved_age_decides_when_the_api_has_it() {
        let mut fresh = live("2026-10-27T08:00:00Z", 5_000_000);
        fresh.unsaved_age_s = Some(12);
        assert_eq!(fresh.behind_line(NOON), None, "written 12 s ago, the save is on its way");
        let mut old = live("2026-10-27T11:59:55Z", 5_000_000);
        old.unsaved_age_s = Some(240);
        assert_eq!(
            old.behind_line(NOON).unwrap(),
            "disk has 5.0 MB unsaved from 4 min ago: saving is behind; stopping the box now may lose these changes"
        );
        let mut saved = live("2026-10-27T08:00:00Z", 5_000_000);
        saved.unsaved_age_s = Some(0);
        assert_eq!(saved.behind_line(NOON), None, "0: every write is saved");
        let mut unsaved_noise = live("2026-10-27T08:00:00Z", 4096);
        unsaved_noise.unsaved_age_s = Some(900);
        assert_eq!(unsaved_noise.behind_line(NOON), None, "4 KiB is not worth a warning");
    }

    #[test]
    fn human_bytes_decimal() {
        assert_eq!(human_bytes(0), "0 B");
        assert_eq!(human_bytes(312_000_000), "312 MB");
        assert_eq!(human_bytes(14_600_000_000), "14.6 GB");
    }
}

/// `scratch_disk` (ptxp-v2 P1): the box's never-saved local disk at /scratch.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ScratchDisk {
    #[serde(default)]
    pub size_gb: u32,
    /// What it holds on its host (whole GiB, refreshed at most every 15 min).
    #[serde(default)]
    pub allocated_bytes: u64,
    /// pending, present or evicted.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub host_id: Option<String>,
}

impl ScratchDisk {
    /// `scratch 100 GB, 12.0 GB used (never saved)`; `scratch evicted: rebuilt at the next start`.
    pub fn line(&self) -> String {
        match self.state.as_str() {
            "evicted" => format!("scratch {} GB evicted (never saved): the next start makes a new empty one", self.size_gb),
            _ => format!("scratch {} GB, {} used (never saved)", self.size_gb, human_bytes(self.allocated_bytes)),
        }
    }
}
