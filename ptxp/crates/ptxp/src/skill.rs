//! The ptxp skill, embedded so the single binary installs it into local
//! agents and onto the home volume. skills/platinum-experience/SKILL.md is the source.

use std::path::{Path, PathBuf};

pub const SKILL_MD: &str = include_str!("../../../../skills/platinum-experience/SKILL.md");
/// The folder name in each agent's skills dir.
pub const SKILL_DIR: &str = "ptxp";
/// The migration prompt the agent-guided onboarding hands over
/// (served at platinum.dev/ptxp/migrate.md).
pub const MIGRATE_MD: &str = include_str!("../../../prompts/migrate.md");

/// Where agents discover it (docs/internal/ptxp.md "The skill"): Claude
/// Code's own folder, and the cross-agent one Codex, opencode and pi read.
pub const SKILL_HOMES: [&str; 2] = [".claude/skills", ".agents/skills"];
/// Never: Codex lists a skill there twice (deprecated), pi warns of a name
/// collision. Copies an older ptxp left there are removed.
pub const NOT_HERE: [&str; 3] = [".codex/skills", ".pi/agent/skills", ".config/opencode/skills"];

/// `<home>/<skill home>/ptxp/SKILL.md`, real copies; older copies in [`NOT_HERE`] removed.
pub fn install_locally(home: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut done = Vec::new();
    for d in SKILL_HOMES {
        let dir = home.join(d).join(SKILL_DIR);
        std::fs::create_dir_all(&dir)?;
        let p = dir.join("SKILL.md");
        ptxp_api::config::write_atomic(&p, SKILL_MD.as_bytes(), 0o644)?;
        done.push(p);
    }
    remove_old(home);
    Ok(done)
}

/// The copies [`install_locally`] made (and old ones); the folders removed.
pub fn uninstall_locally(home: &Path) -> Vec<PathBuf> {
    let mut gone = Vec::new();
    for d in SKILL_HOMES.iter().chain(NOT_HERE.iter()) {
        let dir = home.join(d).join(SKILL_DIR);
        // Only ours: a folder with our SKILL.md (a user's own `ptxp` folder stays).
        if is_ours(&dir) && std::fs::remove_dir_all(&dir).is_ok() {
            gone.push(dir);
        }
    }
    gone
}

fn is_ours(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join("SKILL.md")).is_ok_and(|t| t.contains("\nname: ptxp\n") || t.starts_with("---\nname: ptxp\n"))
}

fn remove_old(home: &Path) {
    for d in NOT_HERE {
        let dir = home.join(d).join(SKILL_DIR);
        if is_ours(&dir) {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

/// Where the skill goes on the home volume (every agent, every box).
pub fn volume_paths() -> Vec<String> {
    SKILL_HOMES.iter().map(|d| format!("/{d}/{SKILL_DIR}/SKILL.md")).collect()
}

/// Older copies on the home volume to remove.
pub fn volume_old_dirs() -> Vec<String> {
    NOT_HERE.iter().map(|d| format!("/{d}/{SKILL_DIR}")).collect()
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

    #[test]
    fn installs_where_agents_look_and_nowhere_else() {
        let tmp = tempfile::tempdir().unwrap();
        // An older ptxp's copy, and a user's own folder named ptxp.
        let old = tmp.path().join(".codex/skills/ptxp");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("SKILL.md"), SKILL_MD).unwrap();
        let theirs = tmp.path().join(".pi/agent/skills/ptxp");
        std::fs::create_dir_all(&theirs).unwrap();
        std::fs::write(theirs.join("SKILL.md"), "---\nname: something-else\n---\n").unwrap();
        let done = install_locally(tmp.path()).unwrap();
        assert_eq!(done.len(), 2);
        assert!(done[0].ends_with(".claude/skills/ptxp/SKILL.md") && done[1].ends_with(".agents/skills/ptxp/SKILL.md"));
        assert_eq!(std::fs::read_to_string(&done[1]).unwrap(), SKILL_MD);
        assert!(!old.exists(), "the deprecated Codex folder lists it twice");
        assert!(theirs.exists(), "a folder that is not ours stays");
        assert_eq!(volume_paths(), ["/.claude/skills/ptxp/SKILL.md", "/.agents/skills/ptxp/SKILL.md"]);
        assert_eq!(uninstall_locally(tmp.path()).len(), 2);
        assert!(!done[0].exists() && !done[1].exists() && theirs.exists());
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
