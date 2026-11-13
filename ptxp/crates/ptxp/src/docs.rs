//! `ptxp docs [topic]`: the PTXP docs (ptxp/docs/*.md), embedded so a
//! coding agent can read them with no web sign-in. The same files render,
//! behind the same private-beta gate as the rest of PTXP, at
//! platinum.dev/ptxp/docs (apps/web/app/ptxp/docs). `ptxp docs move` is the
//! handoff prompt (ptxp/prompts/move-work.md): one sentence to any agent,
//! "Move this work to my PTXP box: run `ptxp docs move` and follow it".

use crate::output::out;
use ptxp_api::CliError;

/// One page: its slug (the topic and the web path) and its Markdown.
pub struct Page {
    pub slug: &'static str,
    pub text: &'static str,
}

/// The pages, in reading order (apps/web/app/ptxp/docs/pages.ts lists the same).
pub const PAGES: &[Page] = &[
    Page { slug: "start", text: include_str!("../../../docs/start.md") },
    Page { slug: "install", text: include_str!("../../../docs/install.md") },
    Page { slug: "daily", text: include_str!("../../../docs/daily.md") },
    Page { slug: "moving-work", text: include_str!("../../../docs/moving-work.md") },
    Page { slug: "agents", text: include_str!("../../../docs/agents.md") },
    Page { slug: "troubleshooting", text: include_str!("../../../docs/troubleshooting.md") },
];

/// The handoff prompt: how a coding agent moves the work in progress.
pub const MOVE_WORK_MD: &str = include_str!("../../../prompts/move-work.md");

/// A page's title: its first `# ` heading.
pub fn title(text: &str) -> &str {
    text.lines().find_map(|l| l.strip_prefix("# ")).map(str::trim).unwrap_or("")
}

/// The Markdown for `topic`: a page, or `move` (the handoff prompt).
pub fn topic(name: &str) -> Option<&'static str> {
    let n = name.trim().trim_end_matches(".md").to_ascii_lowercase();
    match n.as_str() {
        "move" | "move-work" => Some(MOVE_WORK_MD),
        "" | "index" | "overview" => Some(PAGES[0].text),
        _ => PAGES.iter().find(|p| p.slug == n).map(|p| p.text),
    }
}

/// The topics, one per line: `  slug  title`.
pub fn list() -> String {
    let mut s = String::from("Topics (ptxp docs <topic>; also at https://www.platinum.dev/ptxp/docs):\n");
    for p in PAGES {
        s.push_str(&format!("  {:<16} {}\n", p.slug, title(p.text)));
    }
    s.push_str(&format!("  {:<16} {}\n", "move", title(MOVE_WORK_MD)));
    s
}

/// `ptxp docs [topic]`: the page on stdout (no topic: the first page and
/// the list).
pub fn print(name: Option<&str>) -> anyhow::Result<i32> {
    match name {
        None => out(&format!("{}\n---\n\n{}", PAGES[0].text.trim_end(), list()))?,
        Some(n) => match topic(n) {
            Some(t) => out(t)?,
            None => return Err(CliError::new(format!("no docs page {n:?}")).hint("ptxp docs   (lists them)").code(2).into()),
        },
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_page_in_ptxp_docs_is_embedded_once_and_has_a_title() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs");
        let mut files: Vec<String> = std::fs::read_dir(dir).unwrap().flatten().filter_map(|e| e.file_name().to_str()?.strip_suffix(".md").map(String::from)).collect();
        files.sort();
        let mut slugs: Vec<String> = PAGES.iter().map(|p| p.slug.to_string()).collect();
        slugs.sort();
        assert_eq!(files, slugs, "ptxp/docs/*.md and docs::PAGES differ");
        for p in PAGES {
            assert!(!title(p.text).is_empty(), "{} has no # title", p.slug);
            assert_eq!(std::fs::read_to_string(format!("{dir}/{}.md", p.slug)).unwrap(), p.text);
        }
        assert!(!title(MOVE_WORK_MD).is_empty());
    }

    #[test]
    fn topics_resolve() {
        assert_eq!(topic("move"), Some(MOVE_WORK_MD));
        assert_eq!(topic("Daily.md"), Some(PAGES[2].text));
        assert_eq!(topic(""), Some(PAGES[0].text));
        assert_eq!(topic("nope"), None);
        assert!(list().contains("moving-work") && list().contains("move "));
    }

    /// The text of every code span and fenced line (shell comments dropped).
    fn code_of(md: &str) -> String {
        let mut code = String::new();
        let mut fenced = false;
        for line in md.lines() {
            if line.trim_start().starts_with("```") {
                fenced = !fenced;
                continue;
            }
            if fenced {
                let line = line.split(" #").next().unwrap_or("");
                code.push_str(if line.trim_start().starts_with('#') { "" } else { line });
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
        code
    }

    /// Each `ptxp …` in `md`'s code: the subcommands it names, and every
    /// `--flag`, checked against the real command tree. The docs never
    /// invent a command or a flag.
    fn check_invocations(md: &str, what: &str) -> usize {
        use clap::CommandFactory;
        let mut root = crate::cli::Cli::command();
        root.build();
        let code = code_of(md);
        let mut n = 0;
        for (i, _) in code.match_indices("ptxp ") {
            if code[..i].chars().last().is_some_and(|c| c.is_ascii_alphanumeric() || "-/._".contains(c)) {
                continue;
            }
            let rest = code[i + 5..].lines().next().unwrap_or("");
            let rest = rest.split(['|', ';', ')', '"', '\'', '>', '<']).next().unwrap_or("");
            let rest = rest.split("&&").next().unwrap_or("");
            let mut cur = &root;
            let mut path = vec!["ptxp".to_string()];
            let mut positional = false;
            for tok in rest.split_whitespace() {
                if tok == "--" || tok == "-" {
                    break;
                }
                if let Some(flag) = tok.strip_prefix("--") {
                    let flag = flag.split('=').next().unwrap_or(flag);
                    let known = flag == "help" || cur.get_arguments().any(|a| a.get_long() == Some(flag) || a.get_all_aliases().is_some_and(|al| al.contains(&flag)));
                    assert!(known, "{what}: `{} --{flag}` is not a flag", path.join(" "));
                    continue;
                }
                if tok.starts_with('-') {
                    continue;
                }
                if !positional {
                    if let Some(sub) = cur.find_subcommand(tok) {
                        cur = sub;
                        path.push(tok.to_string());
                        n += 1;
                        continue;
                    }
                    assert!(cur.get_subcommands().next().is_none() || path.len() > 1, "{what}: `ptxp {tok}` is not a command");
                }
                positional = true;
            }
        }
        n
    }

    #[test]
    fn every_command_and_flag_the_docs_name_exists() {
        for p in PAGES {
            assert!(check_invocations(p.text, p.slug) > 0, "{} names no command", p.slug);
        }
        assert!(check_invocations(MOVE_WORK_MD, "move-work.md") > 5);
        check_invocations(crate::skill::SKILL_MD, "SKILL.md");
        // The checker itself catches an invented flag.
        assert!(std::panic::catch_unwind(|| check_invocations("`ptxp move . --teleport`", "t")).is_err());
        assert!(std::panic::catch_unwind(|| check_invocations("`ptxp teleport`", "t")).is_err());
    }

    #[test]
    fn every_page_says_it_is_a_private_beta() {
        for p in PAGES {
            assert!(p.text.contains("Private beta"), "{} lacks the private-beta note", p.slug);
        }
    }

    #[test]
    fn the_one_liner_is_in_the_docs_and_the_prompt_and_the_skill() {
        const LINE: &str = "Move this work to my PTXP box: run `ptxp docs move` and follow it.";
        assert!(topic("moving-work").unwrap().contains(LINE));
        assert!(topic("start").unwrap().contains(LINE));
        assert!(MOVE_WORK_MD.contains("ptxp docs move"));
        assert!(crate::skill::SKILL_MD.contains("ptxp docs move"));
    }
}
