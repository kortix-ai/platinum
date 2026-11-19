//! Which build this is (DESIGN.md "Releases"): the commit and its build
//! number, stamped into every ptxp so a binary says what it was built from.
//!
//! - `PTXP_BUILD_SHA`    the commit (40 hex); else `git rev-parse HEAD`, else "unknown"
//! - `PTXP_BUILD_NUMBER` the commit's build number; else `git rev-list --count HEAD`, else 0
//!
//! The release workflow and ptxp/build.sh pass both (a Docker build has no
//! git). The version is `<major>.<minor>.<build number>` of the workspace
//! version: the commits on the release lines only fast-forward, so a later
//! build has a larger number.
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let o = Command::new("git").args(args).output().ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|s| !s.is_empty())
}

fn main() {
    for k in ["PTXP_BUILD_SHA", "PTXP_BUILD_NUMBER"] {
        println!("cargo:rerun-if-env-changed={k}");
    }
    // A commit or checkout moves HEAD (its reflog): the stamp follows.
    if let Some(d) = git(&["rev-parse", "--absolute-git-dir"]) {
        for f in ["HEAD", "logs/HEAD"] {
            let p = std::path::Path::new(&d).join(f);
            if p.exists() {
                println!("cargo:rerun-if-changed={}", p.display());
            }
        }
    }
    println!("cargo:rerun-if-changed=build.rs");
    let env = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let sha = env("PTXP_BUILD_SHA")
        .or_else(|| git(&["rev-parse", "HEAD"]))
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "unknown".into());
    let number: u64 = env("PTXP_BUILD_NUMBER").or_else(|| git(&["rev-list", "--count", "HEAD"])).and_then(|n| n.parse().ok()).unwrap_or(0);
    // A shallow clone counts only what it has: that number is not this commit's.
    let number = if env("PTXP_BUILD_NUMBER").is_none() && git(&["rev-parse", "--is-shallow-repository"]).as_deref() == Some("true") { 0 } else { number };
    let major = std::env::var("CARGO_PKG_VERSION_MAJOR").unwrap_or_else(|_| "0".into());
    let minor = std::env::var("CARGO_PKG_VERSION_MINOR").unwrap_or_else(|_| "0".into());
    println!("cargo:rustc-env=PTXP_BUILD_SHA={sha}");
    println!("cargo:rustc-env=PTXP_BUILD_VERSION={major}.{minor}.{number}");
    println!("cargo:rustc-env=PTXP_TARGET={}", std::env::var("TARGET").unwrap_or_default());
}
