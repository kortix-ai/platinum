//! `/.pt/manifest.json` on the home volume: what onboarding brought, from
//! where. Keys this version does not know are kept on rewrite.

use super::home::HomeResult;
use super::kinds::{Found, KindId};
use super::repos::RepoPlan;
use ptxp_api::spec::MANIFEST;
use ptxp_api::volumes::Volume;
use serde_json::Value;

/// `/.pt/manifest.json` on the home volume (docs/internal/ptxp.md "The home volume").
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Manifest {
    pub version: u32,
    pub created_at: String,
    pub updated_at: String,
    pub source: Source,
    pub imported: Vec<Imported>,
    pub repos: Vec<RepoEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_agent: Option<String>,
    /// Keys this version does not know, kept.
    #[serde(flatten)]
    pub rest: serde_json::Map<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Source {
    pub hostname: String,
    pub os: String,
    pub user: String,
}

impl Source {
    pub fn here() -> Source {
        Source { hostname: super::sys::hostname(), os: super::sys::os_name().to_string(), user: super::sys::user() }
    }
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Imported {
    pub kind: String,
    pub paths: Vec<String>,
    pub files: u64,
    pub bytes: u64,
    pub at: String,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct RepoEntry {
    pub name: String,
    pub remote: Option<String>,
    pub branch: String,
    #[serde(rename = "box")]
    pub box_name: String,
    pub dest: String,
    pub dirty_files: u64,
    pub moved_at: String,
    /// A linked worktree: its main repo's box path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_of: Option<String>,
}

impl Manifest {
    /// A first manifest for this computer.
    pub fn new(now: &str) -> Manifest {
        Manifest { version: 1, created_at: now.into(), updated_at: now.into(), source: Source::here(), ..Manifest::default() }
    }

    /// Record a home migration: one entry per kind, replacing that kind's last one.
    pub fn record_home(&mut self, chosen: &[Found], result: &HomeResult, now: &str) {
        for f in chosen {
            let r = result.kinds.iter().find(|r| r.kind == f.kind.as_str());
            let entry = Imported {
                kind: f.kind.as_str().into(),
                paths: f.present.clone(),
                files: r.map_or(f.files, |r| r.files),
                bytes: r.map_or(f.bytes, |r| r.bytes),
                at: now.into(),
            };
            match self.imported.iter_mut().find(|i| i.kind == entry.kind) {
                Some(i) => *i = entry,
                None => self.imported.push(entry),
            }
        }
        self.source = Source::here();
    }

    /// Record a moved repo, replacing an earlier move to the same place on the same box.
    pub fn record_repo(&mut self, plan: &RepoPlan, box_name: &str, now: &str) {
        let entry = RepoEntry {
            name: plan.name.clone(),
            remote: plan.remote.clone(),
            branch: plan.branch.clone(),
            box_name: box_name.into(),
            dest: plan.dest.clone(),
            dirty_files: plan.dirty + plan.untracked.len() as u64,
            moved_at: now.into(),
            worktree_of: plan.worktree_of.clone(),
        };
        match self.repos.iter_mut().find(|r| r.box_name == entry.box_name && (r.dest == entry.dest || (r.dest.is_empty() && r.name == entry.name))) {
            Some(r) => *r = entry,
            None => self.repos.push(entry),
        }
    }

    pub fn imported_kinds(&self) -> Vec<KindId> {
        self.imported.iter().filter_map(|i| KindId::parse(&i.kind)).collect()
    }
}

/// A manifest's JSON, or None when it is not one (never written, or broken).
pub fn parse(bytes: &[u8]) -> Option<Manifest> {
    serde_json::from_slice::<Value>(bytes).ok().filter(Value::is_object).and_then(|v| serde_json::from_value(v).ok())
}

pub fn to_json(m: &Manifest) -> String {
    serde_json::to_string_pretty(m).unwrap_or_else(|_| "{}".into()) + "\n"
}

pub async fn read(vol: &Volume) -> anyhow::Result<Option<Manifest>> {
    Ok(vol.read_opt(MANIFEST).await?.and_then(|b| parse(&b)))
}

/// Read (or start), patch, stamp `updated_at`, write. The manifest has one
/// writer: ptxp through the files API (never a box through its mount: box
/// setup leaves it alone, see `ptxp::image::own_home_script`), and on this
/// computer one update at a time ([`lock_at`]), so parallel ptxp runs (an
/// agent moving several repos at once) neither lose an entry nor race.
pub async fn update(vol: &Volume, patch: impl FnOnce(&mut Manifest) + Send) -> anyhow::Result<Manifest> {
    let lock_path = ptxp_api::paths::state_dir().join("manifest.lock");
    let _held = tokio::task::spawn_blocking(move || lock_at(&lock_path)).await.ok().flatten();
    let now = super::sys::now_iso();
    let mut m = read(vol).await?.unwrap_or_else(|| Manifest::new(&now));
    if m.version == 0 {
        m.version = 1;
    }
    if m.created_at.is_empty() {
        m.created_at = now.clone();
    }
    patch(&mut m);
    m.updated_at = now;
    vol.write(MANIFEST, to_json(&m).into(), Some(0o644)).await?;
    Ok(m)
}

/// An exclusive lock on `path` (made when missing), held until the file is
/// dropped; None when it cannot be made (the update goes on unlocked).
pub fn lock_at(path: &std::path::Path) -> Option<std::fs::File> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).ok()?;
    }
    let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(path).ok()?;
    f.lock().ok()?;
    Some(f)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_manifest_update_at_a_time_here() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("state/manifest.lock");
        let held = lock_at(&p).unwrap();
        let other = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
        assert!(other.try_lock().is_err(), "a second writer got in");
        drop(held);
        // Another test's fork may hold a copy of the fd until its exec
        // closes it (flock follows the open file): a short retry, not a race.
        let t0 = std::time::Instant::now();
        while other.try_lock().is_err() {
            assert!(t0.elapsed() < std::time::Duration::from_secs(5), "the lock was never released");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    fn reads_the_ts_manifest_and_keeps_unknown_keys() {
        let ts = r#"{
          "version": 1, "created_at": "a", "updated_at": "b",
          "source": { "hostname": "mac", "os": "darwin", "user": "me" },
          "imported": [ { "kind": "claude", "paths": [".claude", ".claude.json"], "at": "a" } ],
          "repos": [ { "name": "suna", "remote": "git@github.com:kortix-ai/suna.git", "branch": "main", "box": "main", "dirty_files": 3 } ],
          "default_agent": "claude",
          "future": { "x": 1 }
        }"#;
        let m = parse(ts.as_bytes()).unwrap();
        assert_eq!(m.repos[0].box_name, "main");
        assert_eq!(m.imported_kinds(), [KindId::Claude]);
        assert_eq!(m.rest["future"]["x"], 1);
        let back: Value = serde_json::from_str(&to_json(&m)).unwrap();
        assert_eq!(back["future"]["x"], 1);
        assert_eq!(back["repos"][0]["box"], "main");
        assert!(to_json(&m).ends_with("}\n"));
        assert_eq!(parse(b"not json"), None);
        assert_eq!(parse(b"[]"), None);
    }

    #[test]
    fn records_replace_their_earlier_entry() {
        let mut m = Manifest::new("t0");
        assert_eq!(m.version, 1);
        let found = Found { kind: KindId::Gh, label: "", default_on: true, secret: true, files: 1, bytes: 0, present: vec![".config/gh/hosts.yml".into()] };
        let res = HomeResult { kinds: vec![super::super::home::HomeReport { kind: "gh".into(), files: 1, bytes: 90 }], uploaded_bytes: 90, ms: 1, logins: vec![] };
        m.record_home(std::slice::from_ref(&found), &res, "t1");
        m.record_home(std::slice::from_ref(&found), &res, "t2");
        assert_eq!(m.imported.len(), 1);
        assert_eq!((m.imported[0].bytes, m.imported[0].at.as_str()), (90, "t2"));
        let plan = RepoPlan {
            path: "/x/app".into(),
            worktree_of: None,
            name: "app".into(),
            dest: "/work/x/app".into(),
            remote: None,
            branch: "main".into(),
            head: "h".into(),
            local_only_commits: 0,
            dirty: 2,
            untracked: vec!["a".into()],
            ..Default::default()
        };
        m.record_repo(&plan, "main", "t1");
        m.record_repo(&plan, "main", "t2");
        m.record_repo(&plan, "other", "t2");
        assert_eq!(m.repos.len(), 2);
        assert_eq!(m.repos[0].dirty_files, 3);
    }
}
