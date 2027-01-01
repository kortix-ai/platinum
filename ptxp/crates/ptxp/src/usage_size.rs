//! How big a new box is (R28 "Fat machines"): the flags, else your personal
//! default in `~/.config/platinum/ptxp.toml`, else the largest box the org's
//! plan allows (the per-box cap, up to 16 vCPU / 64 GB) with a 100 GB disk
//! that grows by itself up to the plan's root disk cap, else 16c/64g/100g
//! when the API cannot say (a create the plan refuses falls back to 4c/8g).
//! Reading the cap never fails anything: a slow or forbidden answer is the
//! fallback size.
//!
//! ```toml
//! # ~/.config/platinum/ptxp.toml
//! [box]
//! cpu = 8
//! ram = "16g"   # 512m, 16g, or GB as a bare number up to 64
//! disk = 80     # GiB
//! ```

use ptxp_api::{spec, Ctx};
use std::path::{Path, PathBuf};

/// The largest box PTXP asks for by default, whatever the tier allows.
pub const CEILING: spec::Size = spec::Size { cpu: 16, ram_mb: 65536, disk_gb: 1000 };

/// A monorepo's fallback when the cap is unknown.
pub const MONOREPO: spec::Size = spec::DEFAULT_SIZE;

/// The `[box]` table of `ptxp.toml`; each field optional.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Personal {
    pub cpu: Option<u32>,
    pub ram_mb: Option<u32>,
    pub disk_gb: Option<u32>,
}

/// `~/.config/platinum/ptxp.toml`.
pub fn path() -> PathBuf {
    ptxp_api::paths::config_dir().join("ptxp.toml")
}

/// Your personal default (empty when there is no file or it does not parse).
pub fn personal() -> Personal {
    read(&path())
}

fn read(p: &Path) -> Personal {
    std::fs::read_to_string(p).ok().map(|t| parse(&t)).unwrap_or_default()
}

/// The `[box]` table of a `ptxp.toml` text; unknown keys and bad values are left out.
pub fn parse(text: &str) -> Personal {
    let Ok(v) = text.parse::<toml::Table>() else { return Personal::default() };
    let Some(b) = v.get("box").and_then(|b| b.as_table()) else { return Personal::default() };
    let num = |k: &str| b.get(k).and_then(|x| x.as_integer()).filter(|n| *n > 0).and_then(|n| u32::try_from(n).ok());
    let ram = match b.get("ram") {
        Some(toml::Value::String(s)) => crate::cli::parse_ram(s).ok(),
        Some(toml::Value::Integer(n)) => crate::cli::parse_ram(&n.to_string()).ok(),
        _ => None,
    }
    .or_else(|| num("ram_mb"));
    Personal { cpu: num("cpu"), ram_mb: ram, disk_gb: num("disk").or_else(|| num("disk_gb")) }
}

/// The default size of a new box: your `ptxp.toml`, else the plan's per-box
/// cap (at most [`CEILING`]), else the fallback; every field within the cap.
pub fn default_size(cap: Option<spec::Size>, monorepo: bool, me: &Personal) -> spec::Size {
    let fallback = if monorepo { MONOREPO } else { spec::DEFAULT_SIZE };
    let base = match cap {
        // The disk starts at DEFAULT_SIZE's (within the plan's root disk cap)
        // and grows by itself, live, up to that cap when it fills (the API's
        // autogrow). Made at the cap it could never grow.
        Some(c) => spec::Size { cpu: c.cpu.min(CEILING.cpu), ram_mb: c.ram_mb.min(CEILING.ram_mb), disk_gb: spec::DEFAULT_SIZE.disk_gb.min(c.disk_gb).min(CEILING.disk_gb) },
        None => fallback,
    };
    let want = spec::Size { cpu: me.cpu.unwrap_or(base.cpu), ram_mb: me.ram_mb.unwrap_or(base.ram_mb), disk_gb: me.disk_gb.unwrap_or(base.disk_gb) };
    match cap {
        Some(c) => spec::Size { cpu: want.cpu.min(c.cpu), ram_mb: want.ram_mb.min(c.ram_mb), disk_gb: want.disk_gb.min(c.disk_gb) },
        None => want,
    }
}

/// [`default_size`] with the cap read from the API (`boxes::box_cap`).
pub async fn resolve(ctx: &Ctx, monorepo: bool) -> spec::Size {
    default_size(ptxp_api::boxes::box_cap(ctx).await, monorepo, &personal())
}

#[cfg(test)]
mod tests {
    use super::*;

    const T3: spec::Size = spec::Size { cpu: 16, ram_mb: 32768, disk_gb: 100 };
    const T2: spec::Size = spec::Size { cpu: 8, ram_mb: 16384, disk_gb: 50 };
    const FREE: spec::Size = spec::Size { cpu: 2, ram_mb: 2048, disk_gb: 10 };

    #[test]
    fn the_default_is_the_tier_s_largest_box() {
        let none = Personal::default();
        assert_eq!(default_size(Some(T3), false, &none), spec::Size { cpu: 16, ram_mb: 32768, disk_gb: 100 });
        assert_eq!(default_size(Some(T2), true, &none), spec::Size { cpu: 8, ram_mb: 16384, disk_gb: 50 }, "a monorepo's disk within the cap");
        assert_eq!(default_size(Some(FREE), false, &none), spec::Size { cpu: 2, ram_mb: 2048, disk_gb: 10 });
        let ultra = spec::Size { cpu: 64, ram_mb: 262144, disk_gb: 2000 };
        assert_eq!(default_size(Some(ultra), false, &none), spec::Size { cpu: 16, ram_mb: 65536, disk_gb: 100 }, "never past the ceiling; the disk starts small and grows");
        let kortix = spec::Size { cpu: 16, ram_mb: 65536, disk_gb: 500 };
        assert_eq!(
            default_size(Some(kortix), false, &none),
            spec::Size { cpu: 16, ram_mb: 65536, disk_gb: 100 },
            "a workstation: the whole per-box CPU and RAM, a disk below its 500 GB cap so autogrow can grow it"
        );
        assert_eq!(default_size(None, false, &none), spec::DEFAULT_SIZE, "the API could not say");
        assert_eq!(default_size(None, true, &none), MONOREPO);
    }

    #[test]
    fn ptxp_toml_is_a_personal_default_within_the_cap() {
        let me = parse("[box]\ncpu = 8\nram = \"16g\"\ndisk = 60\n");
        assert_eq!(me, Personal { cpu: Some(8), ram_mb: Some(16384), disk_gb: Some(60) });
        assert_eq!(default_size(Some(T3), false, &me), spec::Size { cpu: 8, ram_mb: 16384, disk_gb: 60 });
        assert_eq!(default_size(Some(FREE), false, &me), FREE, "clamped to what the plan allows");
        assert_eq!(default_size(None, false, &me), spec::Size { cpu: 8, ram_mb: 16384, disk_gb: 60 });
        assert_eq!(parse("[box]\nram = 32\n").ram_mb, Some(32768), "a bare number is GB");
        assert_eq!(parse("[box]\nram_mb = 4096\ndisk_gb = 20\n"), Personal { cpu: None, ram_mb: Some(4096), disk_gb: Some(20) });
        assert_eq!(parse("[box]\ncpu = -1\nram = \"lots\"\n"), Personal::default());
        assert_eq!(parse("not toml ["), Personal::default());
        assert_eq!(parse("[autopilot]\nenabled = false\n"), Personal::default());
    }

    #[test]
    fn a_missing_file_is_no_preference() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(read(&d.path().join("ptxp.toml")), Personal::default());
        std::fs::write(d.path().join("ptxp.toml"), "[box]\ncpu = 4\n").unwrap();
        assert_eq!(read(&d.path().join("ptxp.toml")).cpu, Some(4));
    }
}
