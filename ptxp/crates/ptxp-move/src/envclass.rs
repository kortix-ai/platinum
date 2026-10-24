//! Repository env files, classified key by key (docs/internal/ptxp.md
//! "Secrets in repositories"): what moving them means, never what they hold.
//! Values are read only to find the key names; nothing here returns one.

use std::path::Path;

/// Ordered: a file is the highest class of its name and its keys.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SecretClass {
    /// Dev-lane keys and settings that are not credentials.
    Dev,
    /// Staging keys and provider credentials (tokens, passwords, API keys).
    Staging,
    /// Production access: `*_PROD*` keys, dotenvx Armor, production env files.
    Prod,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct EnvKey {
    pub name: String,
    pub class: SecretClass,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct EnvFile {
    pub path: String,
    pub class: SecretClass,
    pub keys: Vec<EnvKey>,
}

/// One key by its name (and the file's name for context).
pub fn key_class(name: &str) -> SecretClass {
    let n = name.to_ascii_uppercase();
    let part = |w: &str| n.split('_').any(|p| p == w);
    if part("PROD") || part("PRODUCTION") || part("PRD") || n.contains("ARMOR") {
        return SecretClass::Prod;
    }
    if part("STAGING") || part("STG") || part("STAGE") {
        return SecretClass::Staging;
    }
    // dotenvx's own: the dev lane's private key decrypts only the dev profile.
    if n == "DOTENV_PRIVATE_KEY" || n == "DOTENV_PRIVATE_KEY_DEV" || n == "DOTENV_PRIVATE_KEY_DEVELOPMENT" || n == "DOTENV_PRIVATE_KEY_LOCAL" {
        return SecretClass::Dev;
    }
    let cred = ["TOKEN", "SECRET", "PASSWORD", "PASSWD", "PRIVATE", "CREDENTIAL", "CREDENTIALS", "APIKEY"].iter().any(|w| part(w))
        || n.ends_with("_KEY")
        || n.contains("API_KEY")
        || n.contains("ACCESS_KEY")
        || n.ends_with("_DSN")
        || n.ends_with("DATABASE_URL");
    if cred {
        SecretClass::Staging
    } else {
        SecretClass::Dev
    }
}

/// The class a file's name alone gives it.
pub fn name_class(rel: &str) -> SecretClass {
    let b = rel.to_ascii_lowercase();
    let words: Vec<&str> = b.split(['.', '/', '-', '_']).collect();
    if words.iter().any(|w| matches!(*w, "production" | "prod" | "prd")) {
        SecretClass::Prod
    } else if words.iter().any(|w| matches!(*w, "staging" | "stg" | "stage")) {
        SecretClass::Staging
    } else {
        SecretClass::Dev
    }
}

/// `KEY=…`, `export KEY=…`, `KEY: …` names, in order (comments, blanks and
/// anything else skipped).
pub fn key_names(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let l = line.trim_start();
        let l = l.strip_prefix("export ").unwrap_or(l).trim_start();
        if l.starts_with('#') || l.is_empty() {
            continue;
        }
        let name: String = l.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '.' || *c == '-').collect();
        let rest = l[name.len()..].trim_start();
        if !name.is_empty() && (rest.starts_with('=') || rest.starts_with(':')) && !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

pub fn classify(rel: &str, text: &str) -> EnvFile {
    let keys: Vec<EnvKey> = key_names(text).into_iter().map(|n| EnvKey { class: key_class(&n), name: n }).collect();
    let class = keys.iter().map(|k| k.class).chain(std::iter::once(name_class(rel))).max().unwrap_or(SecretClass::Dev);
    EnvFile { path: rel.to_string(), class, keys }
}

/// Each env file of a repo, read here (keys only).
pub fn classify_repo(repo: &Path, files: &[String]) -> Vec<EnvFile> {
    files.iter().map(|f| classify(f, &std::fs::read_to_string(repo.join(f)).unwrap_or_default())).collect()
}

/// `text` without the lines that set any of `drop` (a `.env.keys` rewritten
/// key by key: `--skip-prod` keeps the dev and staging keys, nothing else).
pub fn without_keys(text: &str, drop: &[String]) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let names = key_names(line);
        if names.first().is_some_and(|n| drop.contains(n)) {
            continue;
        }
        out.push_str(line);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_files_are_classed_by_name_only() {
        use SecretClass::*;
        for (k, c) in [
            ("DOTENV_PRIVATE_KEY", Dev),
            ("DOTENV_PRIVATE_KEY_DEV", Dev),
            ("DOTENV_PRIVATE_KEY_STAGING", Staging),
            ("DOTENV_PRIVATE_KEY_PRODUCTION", Prod),
            ("SUPABASE_URL_PROD", Prod),
            ("DOTENVX_ARMOR_TOKEN", Prod),
            ("OPENAI_API_KEY", Staging),
            ("STRIPE_SECRET", Staging),
            ("DATABASE_URL", Staging),
            ("PORT", Dev),
            ("NEXT_PUBLIC_APP_NAME", Dev),
            ("PRODUCT_NAME", Dev),
        ] {
            assert_eq!(key_class(k), c, "{k}");
        }
        assert_eq!(name_class(".vercel/.env.production.local"), Prod);
        assert_eq!(name_class("tests/.env.staging"), Staging);
        assert_eq!(name_class(".env.local"), Dev);
    }

    #[test]
    fn a_file_is_its_highest_key_and_values_never_leave() {
        let f = classify(".env.keys", "# keys\nDOTENV_PRIVATE_KEY_DEV=aaa\nexport DOTENV_PRIVATE_KEY_PRODUCTION=\"zzz\"\nnot a line\n");
        assert_eq!(f.class, SecretClass::Prod);
        assert_eq!(f.keys.iter().map(|k| k.name.as_str()).collect::<Vec<_>>(), ["DOTENV_PRIVATE_KEY_DEV", "DOTENV_PRIVATE_KEY_PRODUCTION"]);
        let json = serde_json::to_string(&f).unwrap();
        assert!(!json.contains("aaa") && !json.contains("zzz"));
        let kept = without_keys("A=1\nDOTENV_PRIVATE_KEY_PRODUCTION=zzz\n# c\nB=2", &["DOTENV_PRIVATE_KEY_PRODUCTION".into()]);
        assert_eq!(kept, "A=1\n# c\nB=2");
    }
}
