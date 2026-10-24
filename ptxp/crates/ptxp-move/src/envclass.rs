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
    // dotenvx's public keys only encrypt: no lane's secret.
    if n.starts_with("DOTENV_PUBLIC_KEY") {
        return SecretClass::Dev;
    }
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

/// Which repository secrets move (`--secrets all|dev|dev+staging`, default
/// all; `--skip-prod` is `dev+staging`). A file above the level stays on
/// this computer; a file above it only through some keys (a `.env.keys`
/// holding every lane) moves rewritten without them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub enum SecretLevel {
    #[default]
    #[serde(rename = "all")]
    All,
    #[serde(rename = "dev+staging")]
    DevStaging,
    #[serde(rename = "dev")]
    Dev,
}

impl SecretLevel {
    /// `all`, `dev`, `dev+staging` (also `staging`, `dev,staging`, `no-prod`).
    pub fn parse(s: &str) -> Option<SecretLevel> {
        match s.trim().to_ascii_lowercase().as_str() {
            "all" | "prod" | "production" => Some(SecretLevel::All),
            "dev+staging" | "dev,staging" | "staging" | "no-prod" => Some(SecretLevel::DevStaging),
            "dev" | "dev-only" => Some(SecretLevel::Dev),
            _ => None,
        }
    }
    /// `--secrets` with `--skip-prod` on top (the stricter one wins).
    pub fn from_flags(secrets: Option<&str>, skip_prod: bool) -> Result<SecretLevel, String> {
        let l = match secrets {
            Some(s) => SecretLevel::parse(s).ok_or_else(|| format!("--secrets {s:?}: all, dev+staging or dev"))?,
            None => SecretLevel::All,
        };
        Ok(if skip_prod && l == SecretLevel::All { SecretLevel::DevStaging } else { l })
    }
    /// The highest class that moves.
    pub fn max(self) -> SecretClass {
        match self {
            SecretLevel::All => SecretClass::Prod,
            SecretLevel::DevStaging => SecretClass::Staging,
            SecretLevel::Dev => SecretClass::Dev,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            SecretLevel::All => "all",
            SecretLevel::DevStaging => "dev+staging",
            SecretLevel::Dev => "dev",
        }
    }
}

/// One file under a level: what moves (None: the whole file stays), and
/// what stays here (the file, or only the keys over the level; None: nothing).
pub fn limit(f: &EnvFile, level: SecretLevel) -> (Option<EnvFile>, Option<EnvFile>) {
    let max = level.max();
    if f.class <= max {
        return (Some(f.clone()), None);
    }
    if name_class(&f.path) > max {
        return (None, Some(f.clone()));
    }
    let (keep, held): (Vec<EnvKey>, Vec<EnvKey>) = f.keys.iter().cloned().partition(|k| k.class <= max);
    let class_of = |ks: &[EnvKey]| ks.iter().map(|k| k.class).chain(std::iter::once(name_class(&f.path))).max().unwrap_or(SecretClass::Dev);
    let kept = EnvFile { path: f.path.clone(), class: class_of(&keep), keys: keep };
    let held = EnvFile { path: f.path.clone(), class: class_of(&held), keys: held };
    (Some(kept), Some(held))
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

    /// The author's repos, with fake values: what each file is, by name only.
    #[test]
    fn the_kortix_repos_env_files_by_class() {
        use SecretClass::*;
        let fixtures: &[(&str, &str, SecretClass)] = &[
            // suna: every lane's dotenvx key in one file.
            ("apps/api/.env.keys", "#/ private keys\nDOTENV_PRIVATE_KEY=\"fake0\"\nDOTENV_PRIVATE_KEY_DEV=fake1\nDOTENV_PRIVATE_KEY_STAGING=fake2\nDOTENV_PRIVATE_KEY_PROD=fake3\n", Prod),
            ("apps/api/.env.local", "LOG_LEVEL=debug\nCLOUDFLARE_GLOBAL_API_KEY=fake\nSUPABASE_MGMT_TOKEN=fake\n", Staging),
            ("tests/.env", "API_URL=http://localhost:8008\n", Dev),
            ("tests/.env.dev", "API_URL=https://api-dev.example\n", Dev),
            ("tests/.env.staging", "API_URL=https://api-staging.example\n", Staging),
            ("apps/web/.vercel/.env.production.local", "VERCEL_ENV=production\n", Prod),
            ("apps/mobile/.env", "EXPO_PUBLIC_API=https://x\n", Dev),
            // platinum: the dev profile, materialized.
            ("apps/api/.env.dev.local", "PORT=3000\nPT_PUBLIC_API_URL=https://api-dev.example\n", Dev),
            ("apps/web/.env.local", "NEXT_PUBLIC_API_ORIGIN=https://api-dev.example\n", Dev),
            // company: business credentials and an Armor token.
            (".env", "STRIPE_SECRET_KEY=fake\nDOTENV_ARMOR_TOKEN=fake\nSLACK_BOT_TOKEN=fake\n", Prod),
            ("x/.env.keys", "DOTENV_PUBLIC_KEY_PRODUCTION=fake\nDOTENV_PRIVATE_KEY_DEV=fake\n", Dev),
        ];
        for (path, text, want) in fixtures {
            let f = classify(path, text);
            assert_eq!(f.class, *want, "{path}");
            assert!(!serde_json::to_string(&f).unwrap().contains("fake"), "{path}: a value left");
        }
        let keys = classify("apps/api/.env.local", fixtures[1].1);
        assert_eq!(keys.keys.iter().map(|k| (k.name.as_str(), k.class)).collect::<Vec<_>>(), [("LOG_LEVEL", Dev), ("CLOUDFLARE_GLOBAL_API_KEY", Staging), ("SUPABASE_MGMT_TOKEN", Staging)]);
    }

    #[test]
    fn levels_hold_back_files_or_keys() {
        use SecretClass::*;
        assert_eq!(SecretLevel::parse("ALL"), Some(SecretLevel::All));
        assert_eq!(SecretLevel::parse("dev+staging"), Some(SecretLevel::DevStaging));
        assert_eq!(SecretLevel::parse("dev"), Some(SecretLevel::Dev));
        assert_eq!(SecretLevel::parse("prod-only"), None);
        assert_eq!(SecretLevel::from_flags(None, false), Ok(SecretLevel::All));
        assert_eq!(SecretLevel::from_flags(None, true), Ok(SecretLevel::DevStaging));
        assert_eq!(SecretLevel::from_flags(Some("dev"), true), Ok(SecretLevel::Dev));
        assert!(SecretLevel::from_flags(Some("x"), false).is_err());
        assert_eq!(serde_json::to_string(&SecretLevel::DevStaging).unwrap(), "\"dev+staging\"");
        let keys = classify(".env.keys", "DOTENV_PRIVATE_KEY_DEV=a\nDOTENV_PRIVATE_KEY_STAGING=b\nDOTENV_PRIVATE_KEY_PROD=c\n");
        let (m, h) = limit(&keys, SecretLevel::All);
        assert_eq!((m.unwrap().keys.len(), h), (3, None));
        let (m, h) = limit(&keys, SecretLevel::DevStaging);
        let (m, h) = (m.unwrap(), h.unwrap());
        assert_eq!((m.class, m.keys.len()), (Staging, 2));
        assert_eq!((h.class, h.keys[0].name.as_str()), (Prod, "DOTENV_PRIVATE_KEY_PROD"));
        let (m, h) = limit(&keys, SecretLevel::Dev);
        assert_eq!((m.unwrap().class, h.unwrap().keys.len()), (Dev, 2));
        // A production file by name stays whole.
        let (m, h) = limit(&classify(".vercel/.env.production.local", "A=1\n"), SecretLevel::DevStaging);
        assert!(m.is_none() && h.is_some());
    }
}
