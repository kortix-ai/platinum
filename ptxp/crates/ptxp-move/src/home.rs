//! The home migration: every chosen kind in ONE upload (one plan, one
//! commit, only missing blocks sent). The TS version uploaded one plan per
//! kind in sequence: gh 2.1 s + git 0.8 s for two files (bench run 4).

use super::kinds::{registry, this_os, Found, Generated, HistoryWindow, Kind, KindId};
use super::portable::{config_for_box, is_text_config, REWRITE_MAX};
use super::scan::walk_kind_at;
use ptxp_api::volumes::{UploadOpts, Uploader, Volume};
use ptxp_api::Ctx;
use ptxp_ui::Sink;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct HomeReport {
    pub kind: String,
    pub files: u64,
    pub bytes: u64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct HomeResult {
    pub kinds: Vec<HomeReport>,
    /// Bytes the volume did not have already.
    pub uploaded_bytes: u64,
    pub ms: u64,
    /// Each Keychain-sourced login: moved, or what the user does instead.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub logins: Vec<LoginNote>,
}

/// A Keychain-sourced login ("Claude login"): `moved`, or `needs_ok` (the
/// item exists, macOS did not hand it over) with the one thing to do.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct LoginNote {
    pub kind: String,
    pub what: String,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

impl LoginNote {
    /// `Claude login: moved` / `Claude login: needs your OK in the macOS dialog`.
    pub fn line(&self) -> String {
        match self.state {
            "moved" => format!("{}: moved", self.what),
            _ => format!("{}: needs your OK in the macOS dialog{}", self.what, self.action.as_deref().map(|a| format!(" (else {a})")).unwrap_or_default()),
        }
    }
}

/// Generated items read from the Keychain, for `kinds`: (kind, service, to).
pub fn keychain_items(kinds: &[Kind]) -> Vec<(KindId, &'static str, &'static str)> {
    kinds
        .iter()
        .flat_map(|k| k.generated.iter().filter_map(move |g| match g.source {
            super::kinds::GenSource::Keychain(s) => Some((k.id, s, g.to)),
            _ => None,
        }))
        .collect()
}

/// The note for `read` of a Keychain item of `kind`; None when there is none.
pub fn login_note(kind: KindId, service: &str, read: &super::collect::KeychainRead) -> Option<LoginNote> {
    use super::collect::KeychainRead;
    let what = match kind {
        KindId::Claude => "Claude login".to_string(),
        k => format!("{} login", k.as_str()),
    };
    let (state, action) = match read {
        KeychainRead::Value(_) => ("moved", None),
        KeychainRead::Missing => return None,
        // The home is shared: one login on any box is every box's.
        KeychainRead::Denied => ("needs_ok", Some(match kind {
            KindId::Claude => "on the box run `claude /login` once: the home is shared, every box gets it".to_string(),
            _ => format!("click Always Allow, then `ptxp move-secret --keychain '{service}'`"),
        })),
    };
    Some(LoginNote { kind: kind.as_str().to_string(), what, state, action })
}

/// One file of the home upload.
#[derive(Clone, Debug, PartialEq)]
pub enum Item {
    /// Sent from disk as is.
    Walked { src: PathBuf, dst: String, size: u64, mode: u32, mtime_ms: u64 },
    /// Produced here: a rewritten config or a generated value.
    Bytes { data: Vec<u8>, dst: String, mode: u32 },
}

impl Item {
    pub fn dst(&self) -> &str {
        match self {
            Item::Walked { dst, .. } | Item::Bytes { dst, .. } => dst,
        }
    }
    pub fn size(&self) -> u64 {
        match self {
            Item::Walked { size, .. } => *size,
            Item::Bytes { data, .. } => data.len() as u64,
        }
    }
}

/// Reads a generated item's value ([`super::collect::read`] outside tests).
pub type Reader<'a> = dyn Fn(&Generated, &Path) -> Option<Vec<u8>> + Sync + 'a;

/// What the upload sends for `kinds`, walked in parallel (a thread per
/// kind): files at their volume paths, configs naming `home` rewritten to
/// /home/dev, generated values read in-process. A generated value replaces
/// a walked file at the same path (the keychain login over a stale
/// `.credentials.json`).
pub fn plan(home: &Path, kinds: &[Kind], window: HistoryWindow, now_ms: u64, read: &Reader<'_>) -> (Vec<Item>, Vec<HomeReport>) {
    let local_home = home.to_string_lossy().trim_end_matches('/').to_string();
    let per_kind: Vec<(KindId, Vec<Item>)> = std::thread::scope(|s| {
        let jobs: Vec<_> = kinds
            .iter()
            .map(|kind| {
                let local_home = &local_home;
                s.spawn(move || {
                    let mut items = Vec::new();
                    walk_kind_at(home, kind, window, now_ms, &mut |src, dst, size, mode, mtime_ms| {
                        items.push(config_item(src, dst, size, mode, local_home).unwrap_or_else(|| Item::Walked {
                            src: src.to_path_buf(),
                            dst: dst.to_string(),
                            size,
                            mode,
                            mtime_ms,
                        }));
                    });
                    for g in &kind.generated {
                        if let Some(data) = read(g, home) {
                            items.push(Item::Bytes { data, dst: format!("/{}", g.to), mode: g.mode });
                        }
                    }
                    (kind.id, items)
                })
            })
            .collect();
        jobs.into_iter().filter_map(|j| j.join().ok()).collect()
    });
    // The last item for a path wins.
    let mut last: HashMap<String, (usize, usize)> = HashMap::new();
    for (k, (_, items)) in per_kind.iter().enumerate() {
        for (i, it) in items.iter().enumerate() {
            last.insert(it.dst().to_string(), (k, i));
        }
    }
    let mut out = Vec::new();
    let mut reports = Vec::new();
    for (k, (id, items)) in per_kind.into_iter().enumerate() {
        let (mut files, mut bytes) = (0, 0);
        for (i, it) in items.into_iter().enumerate() {
            if last.get(it.dst()) == Some(&(k, i)) {
                files += 1;
                bytes += it.size();
                out.push(it);
            }
        }
        reports.push(HomeReport { kind: id.as_str().to_string(), files, bytes });
    }
    (out, reports)
}

/// A text config that names this machine's home, rewritten.
fn config_item(src: &Path, dst: &str, size: u64, mode: u32, local_home: &str) -> Option<Item> {
    // Only a config is read (the walk sends everything else from disk).
    if size > REWRITE_MAX || local_home.is_empty() || !is_text_config(dst) {
        return None;
    }
    let text = String::from_utf8(std::fs::read(src).ok()?).ok()?;
    Some(Item::Bytes { data: config_for_box(dst, &text, local_home)?.into_bytes(), dst: dst.to_string(), mode })
}

pub fn uploader(items: Vec<Item>) -> Uploader {
    let mut up = Uploader::new();
    for it in items {
        match it {
            Item::Walked { src, dst, size, mode, mtime_ms } => {
                up.walked(src, &dst, size, mode, mtime_ms);
            }
            Item::Bytes { data, dst, mode } => {
                up.bytes(data.into(), &dst, mode);
            }
        }
    }
    up
}

/// All chosen kinds in ONE upload (one plan, one commit, blocks in
/// parallel), configs rewritten, generated values read in-process.
pub async fn migrate(ctx: &Ctx, chosen: &[Found], window: HistoryWindow, sink: &dyn Sink) -> anyhow::Result<HomeResult> {
    let t0 = Instant::now();
    let home = ptxp_api::paths::home();
    let ids: Vec<KindId> = chosen.iter().map(|f| f.kind).collect();
    let kinds: Vec<Kind> = registry(this_os()).into_iter().filter(|k| ids.contains(&k.id)).collect();
    sink.status(&format!("reading {}", ids.iter().map(KindId::as_str).collect::<Vec<_>>().join(", ")));
    // Walking (and the keychain) runs while the volume opens. Each Keychain
    // read says how it went: a login macOS did not hand over is named.
    let planned = tokio::task::spawn_blocking(move || {
        let keyed = keychain_items(&kinds);
        let notes = std::sync::Mutex::new(Vec::new());
        let read = |g: &Generated, h: &Path| match keyed.iter().find(|k| k.2 == g.to) {
            Some(&(kind, service, _)) => {
                let r = super::collect::keychain_read(service, None);
                notes.lock().unwrap_or_else(|e| e.into_inner()).extend(login_note(kind, service, &r));
                match r {
                    super::collect::KeychainRead::Value(v) => Some(v),
                    _ => None,
                }
            }
            None => super::collect::read(g, h),
        };
        let (items, reports) = plan(&home, &kinds, window, super::sys::now_ms(), &read);
        (items, reports, notes.into_inner().unwrap_or_default())
    });
    let vol_name = ptxp_api::spec::home_volume();
    let (planned, vol) = tokio::join!(planned, Volume::open(&ctx.client, &vol_name));
    let (items, kinds, logins) = planned?;
    let vol = vol?;
    if items.is_empty() {
        return Ok(HomeResult { kinds, uploaded_bytes: 0, ms: t0.elapsed().as_millis() as u64, logins });
    }
    let total: u64 = items.iter().map(Item::size).sum();
    sink.status(&format!("uploading {} files, {}", items.len(), ptxp_ui::fmt_bytes(total)));
    // A re-run sends only what changed here since: files the home already
    // has at the same size and mtime are left out.
    let opts = UploadOpts { overwrite: true, hash_cache: Some(ptxp_api::paths::hash_cache()), skip_unchanged: true, ..UploadOpts::default() };
    let r = vol.upload(uploader(items), opts, sink).await?;
    Ok(HomeResult { kinds, uploaded_bytes: r.uploaded_bytes, ms: t0.elapsed().as_millis() as u64, logins })
}

#[cfg(test)]
mod tests {
    use super::super::kinds::{registry, GenSource};
    use super::*;

    #[test]
    fn one_plan_for_all_kinds_with_rewrites_and_generated_values() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let h = home.to_string_lossy().to_string();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(home.join(".claude/settings.json"), format!(r#"{{"hooks":"{h}/.claude/hook.sh"}}"#)).unwrap();
        std::fs::write(home.join(".claude/.credentials.json"), "stale").unwrap();
        std::fs::write(home.join(".claude/s.jsonl"), format!("{h}/x")).unwrap();
        std::fs::write(home.join(".npmrc"), "//registry/:_authToken=x\n").unwrap();
        let kinds: Vec<Kind> = registry("linux").into_iter().filter(|k| matches!(k.id, KindId::Claude | KindId::Npm | KindId::Gh)).collect();
        let fake = |g: &Generated, _: &Path| match g.source {
            GenSource::Keychain(_) => Some(b"{\"fresh\":1}".to_vec()),
            GenSource::GhHosts => None,
            _ => None,
        };
        let (items, reports) = plan(home, &kinds, HistoryWindow::All, 0, &fake);
        let by: HashMap<&str, &Item> = items.iter().map(|i| (i.dst(), i)).collect();
        match by["/.claude/settings.json"] {
            Item::Bytes { data, .. } => assert_eq!(std::str::from_utf8(data).unwrap(), r#"{"hooks":"/home/dev/.claude/hook.sh"}"#),
            other => panic!("not rewritten: {other:?}"),
        }
        // Session logs are not configs: sent as they are.
        assert!(matches!(by["/.claude/s.jsonl"], Item::Walked { .. }));
        assert!(matches!(by["/.npmrc"], Item::Walked { .. }));
        match by["/.claude/.credentials.json"] {
            Item::Bytes { data, mode, .. } => assert_eq!((data.as_slice(), *mode), (&b"{\"fresh\":1}"[..], 0o600)),
            other => panic!("keychain value lost: {other:?}"),
        }
        assert_eq!(items.iter().filter(|i| i.dst() == "/.claude/.credentials.json").count(), 1);
        assert_eq!(reports.iter().map(|r| (r.kind.as_str(), r.files)).collect::<Vec<_>>(), [("claude", 3), ("gh", 0), ("npm", 1)]);
    }

    /// The Claude login is "moved" or "needs your OK", never silently absent.
    #[test]
    fn keychain_logins_are_named() {
        use super::super::collect::KeychainRead;
        let kinds: Vec<Kind> = registry("macos");
        assert_eq!(keychain_items(&kinds), [(KindId::Claude, "Claude Code-credentials", ".claude/.credentials.json")]);
        let moved = login_note(KindId::Claude, "Claude Code-credentials", &KeychainRead::Value(b"x".to_vec())).unwrap();
        assert_eq!(moved.line(), "Claude login: moved");
        let needs = login_note(KindId::Claude, "Claude Code-credentials", &KeychainRead::Denied).unwrap();
        assert_eq!(needs.state, "needs_ok");
        assert!(needs.line().starts_with("Claude login: needs your OK in the macOS dialog (else on the box run `claude /login` once"), "{}", needs.line());
        assert_eq!(login_note(KindId::Claude, "x", &KeychainRead::Missing), None);
        let j = serde_json::to_value(HomeResult { kinds: vec![], uploaded_bytes: 0, ms: 0, logins: vec![needs] }).unwrap();
        assert_eq!(j["logins"][0]["state"], "needs_ok");
    }

    /// `ptxp move-file` and the upload rewrite a config the same way.
    #[test]
    fn move_file_and_the_upload_share_the_rewrite() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let h = home.to_string_lossy().to_string();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let text = format!(r#"{{"hooks":{{"SessionStart":[{{"hooks":[{{"command":"{h}/.claude/hooks/x.sh"}}]}}]}},"statusLine":{{"command":"{h}/bin/s"}}}}"#);
        std::fs::write(home.join(".claude/settings.json"), &text).unwrap();
        let kinds: Vec<Kind> = registry("linux").into_iter().filter(|k| k.id == KindId::Claude).collect();
        let none = |_: &Generated, _: &Path| None;
        let (items, _) = plan(home, &kinds, HistoryWindow::None, 0, &none);
        let up = items.iter().find_map(|i| match i {
            Item::Bytes { data, dst, .. } if dst == "/.claude/settings.json" => Some(data.clone()),
            _ => None,
        });
        let shared = config_for_box(".claude/settings.json", &text, &h).unwrap();
        assert_eq!(up.as_deref(), Some(shared.as_bytes()));
        assert!(!shared.contains(&h) && shared.contains("/home/dev/.claude/hooks/x.sh"));
    }
}
