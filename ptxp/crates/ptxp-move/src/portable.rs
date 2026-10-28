//! Pure transforms of local configs into ones that work on a box.

use ptxp_api::spec::HOME_MOUNT;

// Anything naming this machine: macOS paths, Homebrew, keychain helpers,
// signing programs under /Applications, GUI editors and diff tools.
const MACHINE: &[&str] = &[
    "/users/", "/var/folders", "/private/var", "/applications/", "/opt/homebrew", "/library/", "/volumes/", "osxkeychain",
    "1password", "op-ssh-sign", "git-credential-manager", "code --wait", "cursor --wait", "zed --wait", "subl ", "mate -w",
    "--wait --diff", "opendiff", "kaleidoscope", "smerge", "sourcetree", "bcompare",
];

fn names_machine(line: &str) -> bool {
    let l = line.to_ascii_lowercase();
    MACHINE.iter().any(|m| l.contains(m))
}

/// `[section]`, `[section "sub"]` → `section "sub"` (lowercased section name).
fn header(line: &str) -> Option<String> {
    let t = line.trim();
    let inner = t.strip_prefix('[')?.strip_suffix(']')?;
    let (name, sub) = match inner.find([' ', '"']) {
        Some(i) => (&inner[..i], inner[i..].trim()),
        None => (inner, ""),
    };
    let name = name.to_ascii_lowercase();
    Some(if sub.is_empty() { name } else { format!("{name} {sub}") })
}

fn key(line: &str) -> Option<String> {
    let t = line.trim();
    if t.is_empty() || t.starts_with('#') || t.starts_with(';') {
        return None;
    }
    Some(t.split('=').next().unwrap_or("").trim().to_ascii_lowercase())
}

/// A `.gitconfig` that keeps identity, aliases and behaviour and drops every
/// line naming this machine (credential/difftool/mergetool sections,
/// osxkeychain, /Users/, /opt/homebrew, 1Password signing, GUI tools),
/// then routes GitHub ssh URLs over https (gh is the credential helper).
pub fn gitconfig(text: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    let mut section = String::new();
    for line in text.lines() {
        if let Some(h) = header(line) {
            section = h;
        }
        let k = key(line).unwrap_or_default();
        let drop = section.starts_with("credential")
            || ["difftool", "mergetool", "gui", "gpg"].iter().any(|s| section == *s || section.starts_with(&format!("{s} ")) || section.starts_with(&format!("{s}.")))
            // A url rewrite to ssh would undo the https routing below: the box has no ssh key.
            || (section.starts_with("url ") && (section.contains("git@") || section.contains("ssh://")))
            // Signing needs a key and program that stay here: an unsignable commit fails.
            || k == "gpgsign" || k == "signingkey"
            // core.fsmonitor's daemon is macOS/Windows only.
            || k == "fsmonitor"
            // Thousands of this machine's paths (`safe.directory`), and APFS
            // facts that are wrong on ext4.
            || section == "safe"
            || (section == "core" && matches!(k.as_str(), "ignorecase" | "precomposeunicode"))
            // Pagers and diff filters the box may not have make `git diff`/`add -p` fail.
            || (matches!(k.as_str(), "pager" | "difffilter") && ["delta", "diff-so-fancy", "diff-highlight"].iter().any(|t| line.contains(t)))
            || names_machine(line);
        if !drop {
            out.push(line);
        }
    }
    // Sections a filter emptied are harmless; drop them for a readable file.
    let mut tidy: Vec<&str> = Vec::with_capacity(out.len());
    for (i, line) in out.iter().enumerate() {
        if header(line).is_some() {
            let next = out[i + 1..].iter().find(|l| !l.trim().is_empty());
            if next.is_none_or(|l| header(l).is_some()) {
                continue;
            }
        }
        tidy.push(line);
    }
    while tidy.last().is_some_and(|l| l.trim().is_empty()) {
        tidy.pop();
    }
    let mut s = tidy.join("\n");
    if !s.is_empty() {
        s.push('\n');
    }
    s.push_str(concat!(
        "[url \"https://github.com/\"]\n",
        "\tinsteadOf = git@github.com:\n",
        "\tinsteadOf = ssh://git@github.com/\n",
        "[credential \"https://github.com\"]\n",
        "\thelper =\n",
        "\thelper = !gh auth git-credential\n",
        "[credential \"https://gist.github.com\"]\n",
        "\thelper =\n",
        "\thelper = !gh auth git-credential\n",
    ));
    s
}

/// A repository's own `.git/config` for its box copy: identity, pull /
/// push / merge / diff / rebase settings, merge drivers, extra remotes,
/// lfs, a credential helper that works there, and `core.hooksPath`; this
/// computer's paths rewritten (the repo to `box_repo`, the home to
/// /home/dev), then anything still naming this machine dropped. Never the
/// rest of `core` (`ignorecase`, `precomposeunicode`, `worktree`, `bare`:
/// facts about this disk), `branch` (the move restores upstreams), `origin`
/// (the box's clone has its own) or worktree and submodule state.
pub fn repo_gitconfig(text: &str, local_repo: &str, box_repo: &str, local_home: &str) -> String {
    let text = replace_home(text, local_repo, box_repo);
    let text = replace_home(&text, local_home, HOME_MOUNT);
    const KEEP: &[&str] = &["user", "author", "committer", "pull", "push", "merge", "diff", "rebase", "rerere", "gc", "fetch", "lfs", "credential", "remote", "alias", "commit", "tag", "status", "log"];
    let mut out: Vec<&str> = Vec::new();
    let mut keep = false;
    let mut section = String::new();
    for line in text.lines() {
        if let Some(h) = header(line) {
            section = h;
            let name = section.split([' ', '.']).next().unwrap_or("");
            keep = (KEEP.contains(&name) && !(name == "remote" && section.contains("\"origin\""))) || section == "core";
            if keep {
                out.push(line);
            }
            continue;
        }
        if !keep {
            continue;
        }
        let k = key(line).unwrap_or_default();
        if k.is_empty() {
            continue;
        }
        let drop = (section == "core" && k != "hookspath") || k == "gpgsign" || k == "signingkey" || names_machine(line);
        if !drop {
            out.push(line);
        }
    }
    let mut tidy: Vec<&str> = Vec::with_capacity(out.len());
    for (i, line) in out.iter().enumerate() {
        if header(line).is_some() && out.get(i + 1).is_none_or(|l| header(l).is_some()) {
            continue;
        }
        tidy.push(line);
    }
    if tidy.is_empty() {
        return String::new();
    }
    tidy.join("\n") + "\n"
}

/// `~/.docker/config.json` for a box: registry logins (`auths`) kept; Docker
/// Desktop's credential store, helpers and context dropped (on a box they
/// name a helper and a socket that are not there, so every `docker` call
/// fails). None when it is not JSON.
pub fn docker_config(text: &str) -> Option<String> {
    let mut v: serde_json::Value = serde_json::from_str(text).ok()?;
    let o = v.as_object_mut()?;
    for k in ["credsStore", "credHelpers", "currentContext", "cliPluginsExtraDirs"] {
        o.remove(k);
    }
    serde_json::to_string_pretty(&v).ok().map(|s| s + "\n")
}

/// A Mach-O binary (or a universal one) by its first bytes: it cannot run
/// on a Linux box, so the home move leaves it here.
pub fn is_macho(head: &[u8]) -> bool {
    matches!(
        head.get(..4),
        Some([0xfe, 0xed, 0xfa, 0xce | 0xcf] | [0xce | 0xcf, 0xfa, 0xed, 0xfe] | [0xca, 0xfe, 0xba, 0xbe | 0xbf])
    )
}

/// [`is_macho`] of a file's first four bytes.
pub fn is_macho_file(p: &std::path::Path) -> bool {
    use std::io::Read;
    let mut b = [0u8; 4];
    std::fs::File::open(p).and_then(|mut f| f.read_exact(&mut b)).is_ok() && is_macho(&b)
}

/// [`gitconfig`] after this machine's home is written as `~`, so
/// `excludesfile = /Users/me/.gitignore_global` survives as `~/.gitignore_global`.
pub fn gitconfig_for(text: &str, local_home: &str) -> String {
    gitconfig(&replace_home(text, local_home, "~"))
}

// Lines that only make sense here, or that carry a secret.
const LOCAL_ONLY: &[&str] = &[
    "/users/", "/opt/homebrew", "/applications", "/library/", "/volumes/", "brew ", "open -a", "open ", "pbcopy", "pbpaste",
    "osascript", "defaults ", "launchctl", "path=", "_home=", "nvm_dir", "pyenv", "rbenv", "sdkman", "export zsh=", "zsh_",
    "ssh_auth_sock", "gpg_tty", "docker_host", "export term=", "export shell=", "export user=", "export display=",
    "bun_install", "token", "secret", "key=", "password", "passwd", "credential", "private", "auth", "sk-", "ghp_",
    "github_pat_", "xoxb-", "xoxp-", "akia",
];

fn is_portable_line(line: &str) -> bool {
    let t = line.trim_start();
    let is_alias = t.strip_prefix("alias").is_some_and(|r| {
        let r2 = r.trim_start();
        r.len() > r2.len() && r2.chars().next().is_some_and(|c| c.is_alphanumeric() || c == '_')
    });
    let is_export = t.strip_prefix("export").is_some_and(|r| {
        let r2 = r.trim_start();
        let name: String = r2.chars().take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_').collect();
        r.len() > r2.len()
            && name.chars().next().is_some_and(|c| c.is_ascii_uppercase() || c == '_')
            && r2[name.len()..].starts_with('=')
    });
    if !(is_alias || is_export) {
        return false;
    }
    let l = line.to_ascii_lowercase();
    if LOCAL_ONLY.iter().any(|p| l.contains(p)) {
        return false;
    }
    // A long opaque run is a credential whatever the name says.
    let mut run = 0;
    for c in line.chars() {
        run = if c.is_ascii_alphanumeric() || c == '_' || c == '-' { run + 1 } else { 0 };
        if run >= 32 {
            return false;
        }
    }
    true
}

/// `alias` and `export X=` lines from the given rc texts, without macOS
/// paths, Homebrew, GUI apps, PATH/*_HOME and anything named like a
/// secret; deduplicated. None when nothing is left.
pub fn aliases(texts: &[&str], hostname: &str) -> Option<String> {
    let mut seen = std::collections::HashSet::new();
    let lines: Vec<&str> = texts.iter().flat_map(|t| t.lines()).filter(|l| is_portable_line(l)).filter(|l| seen.insert(l.trim())).collect();
    if lines.is_empty() {
        return None;
    }
    Some(format!("# Imported from {hostname} by the Platinum Experience.\n{}\n", lines.join("\n")))
}

/// The gh hosts.yml for a login: the multi-account layout gh ≥ 2.40 writes,
/// with the legacy top-level keys older gh reads.
pub fn gh_hosts(login: &str, token: &str) -> String {
    if login.is_empty() {
        return format!("github.com:\n    oauth_token: {token}\n    git_protocol: https\n");
    }
    format!("github.com:\n    users:\n        {login}:\n            oauth_token: {token}\n    git_protocol: https\n    oauth_token: {token}\n    user: {login}\n")
}

/// The `user:` gh recorded for github.com in a hosts.yml.
pub fn gh_login(hosts_yml: &str) -> Option<String> {
    let mut in_github = false;
    for line in hosts_yml.lines() {
        if !line.starts_with(' ') && !line.starts_with('\t') {
            in_github = line.trim_end().trim_end_matches(':') == "github.com";
            continue;
        }
        if in_github {
            if let Some(v) = line.trim().strip_prefix("user:") {
                let v = v.trim().trim_matches('"').trim_matches('\'');
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

/// Every `local_home` that is a whole path component sequence (`/Users/me`,
/// `/Users/me/x`, not `/Users/meg`) → `to`.
fn replace_home(text: &str, local_home: &str, to: &str) -> String {
    let h = local_home.trim_end_matches('/');
    if h.is_empty() || !text.contains(h) {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find(h) {
        let after = &rest[i + h.len()..];
        let boundary = after.chars().next().is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == '-' || c == '.'));
        out.push_str(&rest[..i]);
        out.push_str(if boundary { to } else { h });
        rest = after;
    }
    out.push_str(rest);
    out
}

/// `local_home/x` → `/home/dev/x` (and a bare `local_home`).
pub fn rewrite_home(text: &str, local_home: &str) -> String {
    replace_home(text, local_home, HOME_MOUNT)
}

/// Configs whose home paths get rewritten (by name; ≤ 4 MiB).
pub fn is_text_config(path: &str) -> bool {
    const EXT: &[&str] = &["json", "toml", "yaml", "yml", "md", "txt", "ini", "cfg", "conf", "sh", "zsh", "env"];
    let base = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    if let Some((stem, ext)) = base.rsplit_once('.') {
        if (!stem.is_empty() || ext == "env") && EXT.contains(&ext) {
            return true;
        }
    }
    if matches!(base.as_str(), "config" | "settings" | "credentials" | "hosts") {
        return true;
    }
    // `.npmrc`, `zshrc`, `.bashrc`: an optional dot, letters, `rc`.
    let b = base.strip_prefix('.').unwrap_or(&base);
    b.len() > 2 && b.ends_with("rc") && b.chars().all(|c| c.is_ascii_lowercase())
}

/// Largest config [`rewrite_home`] reads.
pub const REWRITE_MAX: u64 = 4 * 1_048_576;

/// A config as a box needs it: `local_home` paths → /home/dev, for a text
/// config ([`is_text_config`], at most [`REWRITE_MAX`]) that names it; None
/// when it goes as it is. Onboarding's upload and `ptxp move-file` share it,
/// so a file re-copied by hand lands the same as one onboarding moved.
pub fn config_for_box(rel: &str, text: &str, local_home: &str) -> Option<String> {
    let local_home = local_home.trim_end_matches('/');
    if local_home.is_empty() || text.len() as u64 > REWRITE_MAX || !is_text_config(rel) || !text.contains(local_home) {
        return None;
    }
    Some(rewrite_home(text, local_home))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gitconfig_keeps_identity_and_aliases_drops_macos_helpers_routes_github_over_https() {
        let text = [
            "[user]", "\tname = Dev", "\temail = dev@example.com", "\tsigningkey = ssh-ed25519 AAAA",
            "[alias]", "\tco = checkout",
            "[credential]", "\thelper = osxkeychain",
            "[gpg \"ssh\"]", "\tprogram = /Applications/1Password.app/Contents/MacOS/op-ssh-sign",
            "[commit]", "\tgpgsign = true",
            "[core]", "\teditor = code --wait", "\tfsmonitor = true", "\tpager = delta",
            "[difftool \"ksdiff\"]", "\tcmd = ksdiff \"$LOCAL\"",
            "[url \"git@github.com:\"]", "\tinsteadOf = https://github.com/",
            "[pull]", "\trebase = true",
        ]
        .join("\n");
        let out = gitconfig(&text);
        assert!(out.contains("email = dev@example.com"));
        assert!(out.contains("co = checkout"));
        assert!(out.contains("rebase = true"));
        for gone in ["osxkeychain", "op-ssh-sign", "code --wait", "gpgsign", "signingkey", "fsmonitor", "delta", "ksdiff", "[commit]", "[core]", "[gpg", "insteadOf = https://github.com/"] {
            assert!(!out.contains(gone), "{gone} survived:\n{out}");
        }
        assert!(out.contains("insteadOf = git@github.com:"));
        assert!(out.contains("helper = !gh auth git-credential"));
        // The result is a config git reads.
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("cfg");
        std::fs::write(&f, &out).unwrap();
        let r = std::process::Command::new("git").args(["config", "--file"]).arg(&f).args(["user.email"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&r.stdout).trim(), "dev@example.com");
        let r = std::process::Command::new("git").args(["config", "--file"]).arg(&f).arg("--list").output().unwrap();
        assert!(r.status.success());
    }

    #[test]
    fn gitconfig_rewrites_home_before_filtering() {
        let out = gitconfig_for("[core]\n\texcludesfile = /Users/me/.gitignore_global\n\thooksPath = /Users/meg/hooks\n", "/Users/me");
        assert!(out.contains("excludesfile = ~/.gitignore_global"));
        assert!(!out.contains("meg"));
    }

    #[test]
    fn aliases_come_along_secrets_and_macos_paths_do_not() {
        let rc = [
            "alias gs=\"git status\"",
            "alias o=\"open -a Finder\"",
            "export EDITOR=vim",
            "export OPENAI_API_KEY=sk-123",
            "export PATH=\"/opt/homebrew/bin:$PATH\"",
            "export LONG=abcdefghijklmnopqrstuvwxyz0123456789",
            "  alias ll='ls -la'",
            "aliasx=1",
            "export lower=1",
            "echo hi",
        ]
        .join("\n");
        let out = aliases(&[&rc, "alias gs=\"git status\"\n"], "mac").unwrap();
        assert!(out.starts_with("# Imported from mac by the Platinum Experience.\n"));
        assert!(out.contains("alias gs=\"git status\""));
        assert_eq!(out.matches("alias gs").count(), 1);
        assert!(out.contains("export EDITOR=vim"));
        assert!(out.contains("alias ll='ls -la'"));
        for gone in ["sk-123", "open -a", "homebrew", "LONG", "aliasx", "lower", "echo"] {
            assert!(!out.contains(gone), "{gone} survived");
        }
        assert_eq!(aliases(&["echo nothing\n"], "mac"), None);
    }

    #[test]
    fn gh_hosts_is_both_layouts() {
        let y = gh_hosts("octo", "gho_x");
        assert!(y.contains("    users:\n        octo:\n            oauth_token: gho_x\n"));
        assert!(y.contains("    user: octo\n"));
        assert_eq!(gh_login(&y).as_deref(), Some("octo"));
        assert_eq!(gh_login("gitlab.com:\n    user: nope\n"), None);
        assert!(!gh_hosts("", "t").contains("users:"));
    }

    #[test]
    fn home_rewrites_whole_components_only() {
        let t = r#"{"a":"/Users/me/x","b":"/Users/me","c":"/Users/meg/y","d":"/Users/me.bak"}"#;
        assert_eq!(rewrite_home(t, "/Users/me/"), r#"{"a":"/home/dev/x","b":"/home/dev","c":"/Users/meg/y","d":"/Users/me.bak"}"#);
        assert_eq!(rewrite_home("no home here", "/Users/me"), "no home here");
        assert_eq!(rewrite_home("/x", ""), "/x");
    }

    #[test]
    fn text_configs_by_name() {
        for yes in [".claude/settings.json", "config.toml", "x/hosts", ".npmrc", "zshrc", ".aws/credentials", ".aws/config", "a/.env", "notes.MD", "k.yml"] {
            assert!(is_text_config(yes), "{yes}");
        }
        for no in ["s.jsonl", "a.png", "rc", "bin/tool", "x.json.gz", "file-history/abc@v2"] {
            assert!(!is_text_config(no), "{no}");
        }
    }

    #[test]
    fn gitconfig_drops_safe_directories_and_apfs_facts() {
        let text = "[core]\n\tignorecase = true\n\tprecomposeunicode = true\n\tautocrlf = input\n[safe]\n\tdirectory = /private/tmp/x\n\tdirectory = /srv/y\n\tdirectory = *\n[user]\n\tname = Dev\n";
        let out = gitconfig(text);
        assert!(!out.contains("ignorecase") && !out.contains("precomposeunicode") && !out.contains("directory"), "{out}");
        assert!(out.contains("autocrlf = input") && out.contains("name = Dev"));
    }

    #[test]
    fn a_repo_config_moves_portable_with_its_paths_rewritten() {
        let text = [
            "[core]", "\trepositoryformatversion = 0", "\tbare = false", "\tignorecase = true", "\tprecomposeunicode = true",
            "\thooksPath = /Users/me/Projects/kortix/suna/.githooks",
            "[remote \"origin\"]", "\turl = https://github.com/kortix-ai/suna.git", "\tfetch = +refs/heads/*:refs/remotes/origin/*",
            "[remote \"github\"]", "\turl = git@github.com:kortix-ai/company.git",
            "[branch \"main\"]", "\tremote = origin", "\tmerge = refs/heads/main",
            "[user]", "\tname = marko", "\temail = m@k", "\tsigningkey = /Users/me/.ssh/id",
            "[pull]", "\trebase = true",
            "[merge \"i18n-catalog\"]", "\tdriver = node apps/web/x.mjs %A",
            "[diff]", "\trenamelimit = 4000",
            "[credential \"https://github.com\"]", "\thelper = !gh auth git-credential", "\thelper = osxkeychain",
            "[worktree]", "\tguessRemote = true",
            "[extensions]", "\tworktreeConfig = true",
            "[lfs \"https://x\"]", "\taccess = basic",
            "[commit]", "\tgpgsign = true", "\ttemplate = /Users/me/.gitmessage",
        ]
        .join("\n");
        let out = repo_gitconfig(&text, "/Users/me/Projects/kortix/suna", "/work/Projects/kortix/suna", "/Users/me");
        for want in ["hooksPath = /work/Projects/kortix/suna/.githooks", "[remote \"github\"]", "email = m@k", "rebase = true", "driver = node apps/web/x.mjs %A", "renamelimit = 4000", "helper = !gh auth git-credential", "access = basic", "template = /home/dev/.gitmessage"] {
            assert!(out.contains(want), "{want} missing:\n{out}");
        }
        for gone in ["ignorecase", "precomposeunicode", "bare", "repositoryformatversion", "kortix-ai/suna.git", "[branch", "signingkey", "osxkeychain", "worktreeConfig", "guessRemote", "gpgsign", "/Users"] {
            assert!(!out.contains(gone), "{gone} survived:\n{out}");
        }
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("cfg");
        std::fs::write(&f, &out).unwrap();
        assert!(std::process::Command::new("git").args(["config", "--file"]).arg(&f).arg("--list").output().unwrap().status.success());
        assert_eq!(repo_gitconfig("[core]\n\tbare = false\n", "/a", "/b", "/h"), "");
    }

    #[test]
    fn docker_config_keeps_registry_logins_only() {
        let t = r#"{"auths":{"ghcr.io":{"auth":"ZmFrZQ=="}},"credsStore":"desktop","currentContext":"desktop-linux","credHelpers":{"x":"osxkeychain"}}"#;
        let v: serde_json::Value = serde_json::from_str(&docker_config(t).unwrap()).unwrap();
        assert_eq!(v["auths"]["ghcr.io"]["auth"], "ZmFrZQ==");
        assert!(v.get("credsStore").is_none() && v.get("currentContext").is_none() && v.get("credHelpers").is_none());
        assert_eq!(docker_config("not json"), None);
    }

    #[test]
    fn mach_o_by_magic() {
        for m in [[0xcf, 0xfa, 0xed, 0xfe], [0xce, 0xfa, 0xed, 0xfe], [0xfe, 0xed, 0xfa, 0xcf], [0xca, 0xfe, 0xba, 0xbe]] {
            assert!(is_macho(&m), "{m:x?}");
        }
        for no in [&b"\x7fELF"[..], b"#!/bin/sh", b"\xcf\xfa", b""] {
            assert!(!is_macho(no), "{no:x?}");
        }
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("bin");
        std::fs::write(&f, [0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]).unwrap();
        assert!(is_macho_file(&f) && !is_macho_file(&tmp.path().join("missing")));
    }
}
