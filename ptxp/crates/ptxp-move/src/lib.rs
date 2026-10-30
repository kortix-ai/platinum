//! Moving this computer onto Platinum. Port of
//! packages/cli/src/commands/box/{scan,migrate}.ts.
//!
//! Home: each chosen kind's files go to the home volume at the same path
//! relative to `$HOME` (the volume root). Text configs have the local home
//! path rewritten to /home/dev. Values (keychain, `gh auth token`) are read
//! in-process only after the user said yes to that kind, and never leave as
//! a command argument.
//!
//! Repos: the box clones from the remote (datacenter bandwidth), then gets
//! only what the remote lacks: a bundle of local-only commits, the
//! uncommitted diff, untracked files, ignored env-like files. Nothing heavy
//! (node_modules, builds) moves.

use std::path::{Component, Path, PathBuf};

pub use kinds::{Found, HistoryWindow, Kind, KindId};
pub use repos::RepoPlan;

pub mod agents;
pub mod armor;
pub mod collect;
pub mod envclass;
pub mod home;
pub mod kinds;
pub mod manifest;
pub mod portable;
pub mod repos;
pub mod scan;
pub mod sessions;
pub mod tools;

mod git;
mod sys;

/// `~/` expanded against `home`, made absolute against the working
/// directory and normalized lexically (`.`/`..`; symlinks are not resolved).
pub fn resolve_folder(s: &str, home: &Path) -> PathBuf {
    let p = if s == "~" {
        home.to_path_buf()
    } else if let Some(rest) = s.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(s)
    };
    let p = if p.is_absolute() { p } else { std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/")).join(p) };
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            c => out.push(c.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::kinds::KindId;
    use std::path::Path;

    #[test]
    fn project_keys_match_claude_code() {
        assert_eq!(super::repos::claude_project_key("/home/dev/.x/y"), "-home-dev--x-y");
        assert_eq!(super::repos::claude_project_key("/Users/a_b/my repo"), "-Users-a-b-my-repo");
        assert_eq!(KindId::ALL.len(), 14);
    }

    #[test]
    fn folders_resolve_against_home() {
        let h = Path::new("/h/me");
        assert_eq!(super::resolve_folder("~", h), Path::new("/h/me"));
        assert_eq!(super::resolve_folder("~/code/../src/./x/", h), Path::new("/h/me/src/x"));
        assert_eq!(super::resolve_folder("/a/b/..", h), Path::new("/a"));
        assert!(super::resolve_folder("rel", h).is_absolute());
    }
}
