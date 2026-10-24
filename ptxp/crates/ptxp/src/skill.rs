//! The ptxp skill, embedded so the single binary installs it into local
//! agents and onto the home volume. skills/platinum-experience/SKILL.md is the source.

use std::path::{Path, PathBuf};

pub const SKILL_MD: &str = include_str!("../../../../skills/platinum-experience/SKILL.md");
/// The folder name in each agent's skills dir.
pub const SKILL_DIR: &str = "ptxp";
/// The migration prompt the agent-guided onboarding hands over
/// (served at platinum.dev/ptxp/migrate.md).
pub const MIGRATE_MD: &str = include_str!("../../../prompts/migrate.md");

/// Where agents discover it (docs/internal/ptxp-skills.md): Claude Code's
/// own folder, and the cross-agent one Codex, opencode and pi read. Nowhere
/// else: one more copy is a duplicate in some agent's list.
pub const SKILL_HOMES: [&str; 2] = [".claude/skills", ".agents/skills"];
/// Never: Codex lists a skill there twice (deprecated), pi warns of a name
/// collision, opencode already reads the two above. Copies an older ptxp
/// left there are removed.
pub const NOT_HERE: [&str; 3] = [".codex/skills", ".pi/agent/skills", ".config/opencode/skills"];
/// The skill's names, past and present: the TypeScript prototype installed
/// `platinum-experience/`. A folder is ours only when its SKILL.md says so.
pub const OUR_NAMES: [&str; 2] = ["ptxp", "platinum-experience"];

/// The `name:` in a SKILL.md's YAML frontmatter (quotes and spaces trimmed).
pub fn frontmatter_name(text: &str) -> Option<String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines();
    if lines.next()?.trim_end() != "---" {
        return None;
    }
    for l in lines {
        if l.trim_end() == "---" {
            return None;
        }
        if let Some(v) = l.strip_prefix("name:") {
            let v = v.split(" #").next().unwrap_or("").trim().trim_matches(['"', '\'']).trim();
            return (!v.is_empty()).then(|| v.to_string());
        }
    }
    None
}

/// A SKILL.md one of ours wrote (any build): its frontmatter names the skill.
pub fn is_ours_text(text: &str) -> bool {
    frontmatter_name(text).is_some_and(|n| OUR_NAMES.contains(&n.as_str()))
}

fn is_ours(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join("SKILL.md")).is_ok_and(|t| is_ours_text(&t))
}

/// What [`install_report`] did.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct Installed {
    /// The SKILL.md files now current (written or already identical).
    pub installed: Vec<PathBuf>,
    /// Older copies of ours removed from places agents should not see twice.
    pub removed: Vec<PathBuf>,
    /// A `ptxp` folder that is somebody else's: left alone, nothing written.
    pub kept: Vec<PathBuf>,
}

/// The folders older builds left that are ours: every [`OUR_NAMES`] folder in
/// [`NOT_HERE`], and the old `platinum-experience/` beside the current ones.
fn old_dirs(home: &Path) -> Vec<PathBuf> {
    let mut v = Vec::new();
    for d in NOT_HERE {
        for n in OUR_NAMES {
            v.push(home.join(d).join(n));
        }
    }
    for d in SKILL_HOMES {
        for n in OUR_NAMES.iter().filter(|n| **n != SKILL_DIR) {
            v.push(home.join(d).join(n));
        }
    }
    v
}

/// `<home>/<skill home>/ptxp/SKILL.md`, real copies, rewritten only when
/// they differ; older copies of ours elsewhere removed (only folders whose
/// SKILL.md names the skill: a user's own folder is never touched).
pub fn install_report(home: &Path) -> std::io::Result<Installed> {
    let mut r = Installed::default();
    for d in SKILL_HOMES {
        let dir = home.join(d).join(SKILL_DIR);
        let p = dir.join("SKILL.md");
        match std::fs::read_to_string(&p) {
            Ok(t) if t == SKILL_MD => {}
            Ok(t) if !is_ours_text(&t) => {
                r.kept.push(dir);
                continue;
            }
            _ => {
                std::fs::create_dir_all(&dir)?;
                ptxp_api::config::write_atomic(&p, SKILL_MD.as_bytes(), 0o644)?;
            }
        }
        r.installed.push(p);
    }
    for dir in old_dirs(home) {
        // A link (a skills manager's) is removed as a link, never followed.
        let link = std::fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink());
        if is_ours(&dir) && if link { std::fs::remove_file(&dir).is_ok() } else { std::fs::remove_dir_all(&dir).is_ok() } {
            r.removed.push(dir);
        }
    }
    Ok(r)
}

/// A copy of ours here is not this build's: one in a skill home differs
/// from [`SKILL_MD`], or an older build's is where agents list it twice.
/// False when no copy of ours exists (nothing was ever installed here).
pub fn stale(home: &Path) -> bool {
    let differs = SKILL_HOMES.iter().map(|d| home.join(d).join(SKILL_DIR).join("SKILL.md")).any(|p| std::fs::read_to_string(&p).is_ok_and(|t| t != SKILL_MD && is_ours_text(&t)));
    let missing_beside = SKILL_HOMES.iter().any(|d| !home.join(d).join(SKILL_DIR).join("SKILL.md").exists()) && SKILL_HOMES.iter().any(|d| is_ours(&home.join(d).join(SKILL_DIR)));
    differs || missing_beside || old_dirs(home).iter().any(|d| is_ours(d))
}

/// The upgrade path: [`install_report`] when a copy of ours here is
/// [`stale`] (cheap, idempotent); nothing when none was ever installed.
pub fn refresh(home: &Path) -> std::io::Result<Option<Installed>> {
    if !stale(home) {
        return Ok(None);
    }
    install_report(home).map(Some)
}

/// [`install_report`]'s installed paths.
pub fn install_locally(home: &Path) -> std::io::Result<Vec<PathBuf>> {
    Ok(install_report(home)?.installed)
}

/// The copies [`install_locally`] made (and old ones); the folders removed.
/// Only ours: a folder whose SKILL.md names the skill. On a box, the pointer
/// blocks go too ([`crate::skill_box::remove_pointers`]).
pub fn uninstall_locally(home: &Path) -> Vec<PathBuf> {
    let mut gone = Vec::new();
    let all = SKILL_HOMES.iter().map(|d| home.join(d).join(SKILL_DIR)).chain(old_dirs(home));
    for dir in all {
        let link = std::fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink());
        if is_ours(&dir) && if link { std::fs::remove_file(&dir).is_ok() } else { std::fs::remove_dir_all(&dir).is_ok() } {
            gone.push(dir);
        }
    }
    gone.extend(crate::skill_box::remove_pointers(home));
    gone
}

/// Where the skill goes on the home volume (every agent, every box).
pub fn volume_paths() -> Vec<String> {
    SKILL_HOMES.iter().map(|d| format!("/{d}/{SKILL_DIR}/SKILL.md")).collect()
}

/// Older copies on the home volume to remove, each only when its SKILL.md
/// is ours ([`is_ours_text`]).
pub fn volume_old_dirs() -> Vec<String> {
    old_dirs(Path::new("/")).iter().map(|p| p.to_string_lossy().into_owned()).collect()
}

/// The `ptxp …` commands the skill names in code (fenced blocks and inline
/// spans), for the test that keeps it to commands that exist (R12).
pub fn named_commands(md: &str) -> Vec<String> {
    let mut code = String::new();
    let mut fenced = false;
    for line in md.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            // Shell comments are prose.
            let line = line.split(" #").next().unwrap_or("");
            let line = if line.trim_start().starts_with('#') { "" } else { line };
            code.push_str(line);
            code.push('\n');
        } else {
            for (i, span) in line.split('`').enumerate() {
                if i % 2 == 1 {
                    code.push_str(span);
                    code.push('\n');
                }
            }
        }
    }
    let mut out = Vec::new();
    for (i, _) in code.match_indices("ptxp ") {
        let prev = code[..i].chars().last();
        if prev.is_some_and(|c| c.is_ascii_alphanumeric() || c == '-' || c == '/' || c == '.' || c == '_') {
            continue;
        }
        let word: String = code[i + 5..].chars().take_while(|c| c.is_ascii_lowercase() || *c == '-').collect();
        if word.starts_with(|c: char| c.is_ascii_lowercase()) && !out.contains(&word) {
            out.push(word);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    /// The author's computer: copies in all three NOT_HERE places, none in
    /// ~/.agents, an old one in ~/.claude. A refresh makes it current; a
    /// computer with no copy of ours gets none.
    #[test]
    fn a_stale_computer_is_refreshed_and_a_clean_one_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        assert!(!stale(h) && refresh(h).unwrap().is_none(), "nothing ever installed: nothing written");
        assert!(!h.join(".claude").exists());
        let put = |rel: &str, text: &str| {
            let d = h.join(rel);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("SKILL.md"), text).unwrap();
        };
        for d in NOT_HERE {
            put(&format!("{d}/ptxp"), "---\nname: ptxp\ndescription: old\n---\n");
        }
        put(".claude/skills/ptxp", "---\nname: ptxp\ndescription: old\n---\n");
        assert!(stale(h));
        let r = refresh(h).unwrap().unwrap();
        assert_eq!((r.installed.len(), r.removed.len()), (2, 3));
        assert!(!stale(h) && refresh(h).unwrap().is_none(), "current: nothing to do");
        // A copy in one home only: the other one is written.
        std::fs::remove_dir_all(h.join(".agents")).unwrap();
        assert!(stale(h));
    }

    #[test]
    fn installs_where_agents_look_and_nowhere_else() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        let put = |rel: &str, text: &str| {
            let d = h.join(rel);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("SKILL.md"), text).unwrap();
            d
        };
        // Copies older builds left where agents list them twice, under both names.
        let old_codex = put(".codex/skills/ptxp", SKILL_MD);
        let old_pi = put(".pi/agent/skills/ptxp", "---\nname: \"ptxp\"\ndescription: older\n---\n");
        let old_oc = put(".config/opencode/skills/platinum-experience", "---\nname: platinum-experience\n---\n");
        let old_ts = put(".claude/skills/platinum-experience", "---\nname: platinum-experience\n---\n");
        // Somebody else's folders with the same names stay.
        let theirs = put(".codex/skills/platinum-experience", "---\nname: something-else\n---\n");
        let no_fm = put(".pi/agent/skills/platinum-experience", "name: ptxp, but no frontmatter\n");
        let r = install_report(h).unwrap();
        assert_eq!(r.installed.len(), 2, "{r:?}");
        assert!(r.installed[0].ends_with(".claude/skills/ptxp/SKILL.md") && r.installed[1].ends_with(".agents/skills/ptxp/SKILL.md"));
        for p in &r.installed {
            assert_eq!(std::fs::read_to_string(p).unwrap(), SKILL_MD);
        }
        for d in [&old_codex, &old_pi, &old_oc, &old_ts] {
            assert!(!d.exists(), "{} should be gone", d.display());
        }
        assert_eq!(r.removed.len(), 4);
        assert!(theirs.exists() && no_fm.exists(), "a folder that is not ours stays");
        // Idempotent: nothing to do the second time.
        let r2 = install_report(h).unwrap();
        assert_eq!((r2.installed.len(), r2.removed.len()), (2, 0));
        assert_eq!(volume_paths(), ["/.claude/skills/ptxp/SKILL.md", "/.agents/skills/ptxp/SKILL.md"]);
        assert!(volume_old_dirs().contains(&"/.codex/skills/ptxp".to_string()) && volume_old_dirs().contains(&"/.claude/skills/platinum-experience".to_string()));
        assert!(!volume_old_dirs().iter().any(|d| d == "/.claude/skills/ptxp" || d == "/.agents/skills/ptxp"));
        assert_eq!(uninstall_locally(h).len(), 2);
        assert!(!r.installed[0].exists() && !r.installed[1].exists() && theirs.exists() && no_fm.exists());
    }

    #[test]
    fn a_users_own_ptxp_folder_is_never_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path().join(".claude/skills/ptxp");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("SKILL.md"), "---\nname: my-ptxp-notes\n---\nmine\n").unwrap();
        let r = install_report(tmp.path()).unwrap();
        assert_eq!(r.kept, std::slice::from_ref(&d));
        assert_eq!(r.installed.len(), 1);
        assert!(std::fs::read_to_string(d.join("SKILL.md")).unwrap().contains("mine"));
        uninstall_locally(tmp.path());
        assert!(d.join("SKILL.md").exists());
    }

    #[test]
    fn a_skills_manager_symlink_is_removed_as_a_link() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("store/ptxp");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::write(real.join("SKILL.md"), SKILL_MD).unwrap();
        std::fs::create_dir_all(tmp.path().join(".codex/skills")).unwrap();
        std::os::unix::fs::symlink(&real, tmp.path().join(".codex/skills/ptxp")).unwrap();
        let r = install_report(tmp.path()).unwrap();
        assert_eq!(r.removed.len(), 1);
        assert!(real.join("SKILL.md").exists(), "the link's target is not ours to delete");
    }

    #[test]
    fn frontmatter_names() {
        assert_eq!(frontmatter_name(SKILL_MD).as_deref(), Some("ptxp"));
        assert_eq!(frontmatter_name("---\ndescription: x\nname: 'ptxp'  # here\n---\n").as_deref(), Some("ptxp"));
        assert_eq!(frontmatter_name("---\ndescription: x\n---\nname: ptxp\n"), None, "the body is not frontmatter");
        assert_eq!(frontmatter_name("# name: ptxp\n"), None);
        assert!(is_ours_text("---\r\nname: platinum-experience\r\n---\r\n"));
        assert!(!is_ours_text("---\nname: ptxp-other\n---\n"));
    }

    #[test]
    fn the_typescript_copy_is_identical() {
        let ts = include_str!("../../../../packages/cli/src/commands/box/skill.ts");
        let start = ts.find("export const SKILL_MD = ").expect("SKILL_MD in skill.ts") + "export const SKILL_MD = ".len();
        let end = start + ts[start..].find(";\n").expect("the end of the string");
        let parsed: String = serde_json::from_str(&ts[start..end]).expect("a JSON string");
        assert_eq!(parsed, SKILL_MD, "packages/cli/src/commands/box/skill.ts drifted from skills/platinum-experience/SKILL.md");
    }

    #[test]
    fn the_skill_and_prompt_name_only_commands_that_exist() {
        let cmd = crate::cli::Cli::command();
        let names: Vec<String> = cmd.get_subcommands().flat_map(|c| std::iter::once(c.get_name().to_string()).chain(c.get_all_aliases().map(String::from))).collect();
        for doc in [SKILL_MD, MIGRATE_MD] {
            for w in named_commands(doc) {
                assert!(names.contains(&w), "the docs name `ptxp {w}`, which is not a command");
            }
        }
        assert!(SKILL_MD.contains("name: ptxp\n") || SKILL_MD.contains("\nname: ptxp\n"));
        assert_eq!(named_commands("run `ptxp status`, not ptxp prose or `myptxp x`\n```\nptxp doctor --fix\n```\n"), ["status", "doctor"]);
    }
}
