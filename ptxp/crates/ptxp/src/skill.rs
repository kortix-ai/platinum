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

/// The coding agents the skill is installed for, and the one skill folder
/// each reads (docs/internal/ptxp-skills.md "Per-agent table"): Claude Code
/// its own, Codex, opencode and pi the cross-agent `.agents/skills`, at user
/// level and in a project alike.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    Claude,
    Codex,
    Opencode,
    Pi,
}

impl Agent {
    pub const ALL: [Agent; 4] = [Agent::Claude, Agent::Codex, Agent::Opencode, Agent::Pi];

    /// The skill home this agent reads, under a home or a project root.
    pub fn skill_home(self) -> &'static str {
        match self {
            Agent::Claude => ".claude/skills",
            Agent::Codex | Agent::Opencode | Agent::Pi => ".agents/skills",
        }
    }
}

/// The skill homes `agents` need, in [`SKILL_HOMES`] order, each once
/// (empty `agents`: every agent).
pub fn homes_for(agents: &[Agent]) -> Vec<&'static str> {
    let all = if agents.is_empty() { &Agent::ALL[..] } else { agents };
    SKILL_HOMES.iter().copied().filter(|h| all.iter().any(|a| a.skill_home() == *h)).collect()
}

/// `<home>/<skill home>/ptxp/SKILL.md`, real copies, rewritten only when
/// they differ; older copies of ours elsewhere removed (only folders whose
/// SKILL.md names the skill: a user's own folder is never touched).
pub fn install_report(home: &Path) -> std::io::Result<Installed> {
    install_into(home, &SKILL_HOMES)
}

/// [`install_report`] for some agents only ([`homes_for`]).
pub fn install_for(home: &Path, agents: &[Agent]) -> std::io::Result<Installed> {
    install_into(home, &homes_for(agents))
}

fn install_into(home: &Path, homes: &[&str]) -> std::io::Result<Installed> {
    let mut r = Installed::default();
    for d in homes {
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

/// A project the skill goes into: its root (the git top level, else the
/// folder itself) and the clone's `info/exclude` (every worktree's).
#[derive(Debug, Clone)]
pub struct Project {
    pub root: PathBuf,
    pub exclude: Option<PathBuf>,
}

impl Project {
    pub fn find(path: &Path) -> std::io::Result<Project> {
        let path = std::fs::canonicalize(path)?;
        if !path.is_dir() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotADirectory, format!("{} is not a folder", path.display())));
        }
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(&path)
                .args(args)
                .stderr(std::process::Stdio::null())
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| PathBuf::from(String::from_utf8_lossy(&o.stdout).trim()))
                .filter(|p| !p.as_os_str().is_empty())
        };
        let root = git(&["rev-parse", "--show-toplevel"]).unwrap_or_else(|| path.clone());
        let exclude = git(&["rev-parse", "--path-format=absolute", "--git-common-dir"]).map(|d| d.join("info/exclude"));
        Ok(Project { root, exclude })
    }
}

/// The lines a project install puts in `info/exclude` (never `.gitignore`).
pub fn exclude_lines(homes: &[&str]) -> Vec<String> {
    homes.iter().map(|h| format!("/{h}/{SKILL_DIR}/")).collect()
}

/// The skill in a project for `agents` (empty: all): `<root>/.claude/skills/ptxp`
/// and/or `<root>/.agents/skills/ptxp`, each folder listed in the clone's
/// `info/exclude` so it never reaches a commit. A folder of somebody else's
/// is left alone. No instruction file is touched.
pub fn install_project(project: &Project, agents: &[Agent]) -> std::io::Result<Installed> {
    let homes = homes_for(agents);
    let mut r = Installed::default();
    for d in &homes {
        let dir = project.root.join(d).join(SKILL_DIR);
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
    if let Some(ex) = &project.exclude {
        let cur = std::fs::read_to_string(ex).unwrap_or_default();
        let missing: Vec<String> = exclude_lines(&homes).into_iter().filter(|l| !cur.lines().any(|c| c.trim() == l)).collect();
        if !missing.is_empty() {
            let mut next = cur.clone();
            if !next.is_empty() && !next.ends_with('\n') {
                next.push('\n');
            }
            next.push_str("# ptxp skill (ptxp skill install --project)\n");
            for l in missing {
                next.push_str(&l);
                next.push('\n');
            }
            if let Some(d) = ex.parent() {
                std::fs::create_dir_all(d)?;
            }
            ptxp_api::config::write_atomic(ex, next.as_bytes(), 0o644)?;
        }
    }
    Ok(r)
}

/// The project's copies of ours and their exclude lines; the folders removed.
pub fn uninstall_project(project: &Project) -> Vec<PathBuf> {
    let mut gone = Vec::new();
    for d in SKILL_HOMES {
        let dir = project.root.join(d).join(SKILL_DIR);
        if is_ours(&dir) && std::fs::remove_dir_all(&dir).is_ok() {
            // `skills/` and `.claude/` (or `.agents/`) the install created: gone when empty.
            for up in dir.ancestors().skip(1).take(2) {
                if std::fs::remove_dir(up).is_err() {
                    break;
                }
            }
            gone.push(dir);
        }
    }
    if let Some(ex) = &project.exclude {
        if let Ok(cur) = std::fs::read_to_string(ex) {
            let ours = exclude_lines(&SKILL_HOMES);
            let next: String = cur.lines().filter(|l| !ours.iter().any(|o| l.trim() == o) && l.trim() != "# ptxp skill (ptxp skill install --project)").map(|l| format!("{l}\n")).collect();
            if next != cur {
                let _ = ptxp_api::config::write_atomic(ex, next.as_bytes(), 0o644);
            }
        }
    }
    gone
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

    /// The frontmatter as its top-level keys (plain `key: value` lines) and
    /// `metadata`'s string map; None when it is not plain YAML of that shape.
    type Pairs = Vec<(String, String)>;

    fn frontmatter(text: &str) -> Option<(Pairs, Pairs)> {
        let body = text.strip_prefix("---\n")?;
        let end = body.find("\n---\n")?;
        let (mut top, mut meta, mut in_meta) = (Vec::new(), Vec::new(), false);
        for l in body[..end].lines() {
            if let Some(m) = l.strip_prefix("  ") {
                let (k, v) = m.split_once(": ")?;
                if !in_meta || k.contains(' ') {
                    return None;
                }
                meta.push((k.to_string(), v.to_string()));
                continue;
            }
            let (k, v) = l.split_once(':')?;
            in_meta = k == "metadata" && v.trim().is_empty();
            top.push((k.to_string(), v.trim().to_string()));
        }
        Some((top, meta))
    }

    /// One SKILL.md that every agent accepts as written (docs/internal/ptxp-skills.md
    /// "Per-agent table"): the Agent Skills spec's keys only (Codex needs
    /// name and description; pi and Codex cap the description at 1,024, Claude
    /// Code its listing at 1,536; opencode and pi take the ID from the folder,
    /// which must equal the name), plain YAML scalars every parser reads the
    /// same, and a body under the 500-line / ~5,000-token guidance.
    #[test]
    fn the_frontmatter_is_valid_for_claude_codex_opencode_and_pi() {
        let (top, meta) = frontmatter(SKILL_MD).expect("plain YAML frontmatter");
        let get = |k: &str| top.iter().find(|(x, _)| x == k).map(|(_, v)| v.as_str());
        const SPEC_KEYS: [&str; 6] = ["name", "description", "license", "compatibility", "metadata", "allowed-tools"];
        for (k, _) in &top {
            assert!(SPEC_KEYS.contains(&k.as_str()), "`{k}` is not an Agent Skills key: some agent rejects or ignores it");
        }
        let name = get("name").expect("name (Codex requires it)");
        assert_eq!(name, SKILL_DIR, "name = folder (opencode and pi take the ID from the folder)");
        assert!(name.len() <= 64 && name.split('-').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())), "{name}");
        let d = get("description").expect("description (no description: pi does not load it, opencode does not advertise it)");
        assert!(!d.is_empty() && d.chars().count() <= 1024, "description: {} chars (Codex and pi: at most 1,024)", d.chars().count());
        // A plain scalar: no `: ` or ` #` (YAML would read a map or a comment), no leading indicator.
        assert!(!d.contains(": ") && !d.contains(" #") && !d.starts_with(['"', '\'', '[', '{', '>', '|', '*', '&', '!', '%', '@', '`']), "{d}");
        for w in ["ptxp", "PTXP", "$PT_BOX", "box", "fork", "scale", "save", "distributed"] {
            assert!(d.contains(w), "the description triggers on `{w}`");
        }
        let c = get("compatibility").unwrap_or("");
        assert!(c.chars().count() <= 500 && !c.contains(": "), "compatibility");
        assert!(!meta.is_empty() && meta.iter().all(|(k, v)| !k.is_empty() && !v.is_empty() && !v.contains(": ")), "metadata is a string map: {meta:?}");
        let body = &SKILL_MD[SKILL_MD[4..].find("\n---\n").unwrap() + 9..];
        assert!(body.lines().count() < 500 && body.chars().count() / 4 < 5000, "{} lines", body.lines().count());
        assert!(!SKILL_MD.contains('\t') && !SKILL_MD.contains("\r"));
        // The model it teaches: the context first, the state model, the patterns, the limits.
        for w in ["cat ~/.pt/context.md", "home volume", "root volume", "`/work`", "disposable", "~/.pt/tasks/", "git switch -c", "Never exhaust", "Never scale beyond the budget", "Never kill other machines' work"] {
            assert!(SKILL_MD.contains(w), "the skill teaches `{w}`");
        }
    }

    /// `ptxp skill install --agent <a>`: each agent's folder, and only that.
    #[test]
    fn installs_per_agent_into_a_fixture_home() {
        assert_eq!(Agent::Claude.skill_home(), ".claude/skills");
        for a in [Agent::Codex, Agent::Opencode, Agent::Pi] {
            assert_eq!(a.skill_home(), ".agents/skills", "{a:?} reads the cross-agent folder");
        }
        assert_eq!(homes_for(&[]), SKILL_HOMES);
        assert_eq!(homes_for(&[Agent::Pi, Agent::Codex]), [".agents/skills"]);
        for (agents, want) in [(&[Agent::Claude][..], &[".claude/skills/ptxp/SKILL.md"][..]), (&[Agent::Codex], &[".agents/skills/ptxp/SKILL.md"]), (&[Agent::Opencode, Agent::Claude], &[".claude/skills/ptxp/SKILL.md", ".agents/skills/ptxp/SKILL.md"])] {
            let tmp = tempfile::tempdir().unwrap();
            let r = install_for(tmp.path(), agents).unwrap();
            let got: Vec<PathBuf> = r.installed.iter().map(|p| p.strip_prefix(tmp.path()).unwrap().to_path_buf()).collect();
            assert_eq!(got, want.iter().map(PathBuf::from).collect::<Vec<_>>(), "{agents:?}");
            for d in NOT_HERE {
                assert!(!tmp.path().join(d).exists(), "{d}: never");
            }
        }
    }

    /// `ptxp skill install --project <path>`: the folders in the repo's root
    /// (from any subfolder, and from a linked worktree), listed in the clone's
    /// common `info/exclude`, never `.gitignore`; git sees nothing new.
    #[test]
    fn a_project_install_is_excluded_from_git() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let git = |dir: &Path, args: &[&str]| {
            let o = std::process::Command::new("git").arg("-C").arg(dir).args(args).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap();
            assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
            String::from_utf8_lossy(&o.stdout).into_owned()
        };
        std::fs::create_dir_all(repo.join("src")).unwrap();
        git(&repo, &["init", "-q"]);
        std::fs::write(repo.join("src/a.txt"), "a\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a"]);
        let p = Project::find(&repo.join("src")).unwrap();
        assert_eq!(p.root, std::fs::canonicalize(&repo).unwrap());
        let r = install_project(&p, &[]).unwrap();
        assert_eq!(r.installed, [p.root.join(".claude/skills/ptxp/SKILL.md"), p.root.join(".agents/skills/ptxp/SKILL.md")]);
        let ex = std::fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
        assert!(ex.contains("/.claude/skills/ptxp/\n") && ex.contains("/.agents/skills/ptxp/\n"), "{ex}");
        assert!(!repo.join(".gitignore").exists());
        assert_eq!(git(&repo, &["status", "--porcelain"]), "", "nothing for git to commit");
        install_project(&p, &[Agent::Codex]).unwrap();
        assert_eq!(std::fs::read_to_string(repo.join(".git/info/exclude")).unwrap(), ex, "idempotent");
        // A linked worktree shares the clone's exclude.
        let wt = tmp.path().join("wt");
        git(&repo, &["worktree", "add", "-q", wt.to_str().unwrap()]);
        let pw = Project::find(&wt).unwrap();
        assert_eq!(pw.exclude.as_deref().map(std::fs::canonicalize).map(Result::unwrap), Some(std::fs::canonicalize(repo.join(".git/info/exclude")).unwrap()));
        install_project(&pw, &[Agent::Pi]).unwrap();
        assert!(wt.join(".agents/skills/ptxp/SKILL.md").exists() && !wt.join(".claude/skills/ptxp").exists());
        assert_eq!(git(&wt, &["status", "--porcelain"]), "");
        // Uninstall takes the folders and the lines, nothing else: the empty
        // `.agents/` it made goes, a `.claude/` holding the user's file stays.
        std::fs::write(repo.join(".claude/settings.json"), "{}").unwrap();
        assert_eq!(uninstall_project(&p).len(), 2);
        let after = std::fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
        assert!(!after.contains("ptxp") && !repo.join(".claude/skills/ptxp").exists(), "{after}");
        assert!(!repo.join(".agents").exists() && !repo.join(".claude/skills").exists() && repo.join(".claude/settings.json").exists());
        // Not a repository: the folder itself, no exclude.
        let plain = tmp.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        let pp = Project::find(&plain).unwrap();
        assert!(pp.exclude.is_none());
        assert_eq!(install_project(&pp, &[Agent::Claude]).unwrap().installed, [pp.root.join(".claude/skills/ptxp/SKILL.md")]);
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
