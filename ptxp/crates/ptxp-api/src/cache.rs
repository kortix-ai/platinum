//! The last box each name resolved to, so a new terminal window connects
//! without listing sandboxes. A stale entry costs one failed connect.
//!
//! `boxes.json` maps a box name to its [`DevBox`]. Entries written by the
//! TypeScript CLI (`sandboxName`, `ramMb`, `apiUrl`) still read.
use super::boxes::{BoxState, DevBox};
use super::{paths, spec, Value};
use std::collections::BTreeMap;
use std::path::Path;

fn read_in(path: &Path) -> BTreeMap<String, Value> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn entry(v: &Value) -> Option<DevBox> {
    if let Ok(b) = serde_json::from_value::<DevBox>(v.clone()) {
        return Some(b);
    }
    // The TS shape: camelCase keys, api_url also under raw.
    let mut row = v.clone();
    if row.get("api_url").is_none() {
        if let Some(u) = v.get("apiUrl").or_else(|| v.pointer("/raw/api_url")).cloned() {
            row["api_url"] = u;
        }
    }
    if let Some(n) = v.get("sandboxName").cloned() {
        row["name"] = n;
        if let Some(b) = v.get("name").and_then(|x| x.as_str()) {
            row["metadata"] = serde_json::json!({ spec::META_BOX: b });
        }
    }
    row["state"] = Value::from("running");
    DevBox::parse(&row)
}

/// `name`, else the machine [`spec::default_box`] names (`--box`,
/// `$PT_BOX`, the pin, the recorded primary), else the primary among the
/// cached machines ([`super::primary::choose`]). Its state reads `running`.
pub fn cached(name: Option<&str>) -> Option<DevBox> {
    cached_in(&paths::boxes_cache(), name)
}

pub fn cached_in(path: &Path, name: Option<&str>) -> Option<DevBox> {
    let all = read_in(path);
    let mut b = match name.filter(|n| !n.is_empty()) {
        Some(n) => entry(all.get(n)?)?,
        None => match all.get(&spec::default_box()).and_then(entry) {
            Some(b) => b,
            None => {
                let boxes: Vec<DevBox> = all.values().filter_map(entry).collect();
                super::primary::choose(&boxes, None, None)?.clone()
            }
        },
    };
    b.state = BoxState::Running;
    Some(b)
}

/// Every cached box.
pub fn all() -> Vec<DevBox> {
    read_in(&paths::boxes_cache()).values().filter_map(entry).collect()
}

/// Best effort; never fails the caller.
pub fn remember(b: &DevBox) {
    remember_in(&paths::boxes_cache(), b)
}

pub fn remember_in(path: &Path, b: &DevBox) {
    let mut all = read_in(path);
    let mut keep = b.clone();
    keep.error = None;
    let Ok(v) = serde_json::to_value(&keep) else { return };
    if all.get(&b.name) == Some(&v) {
        return;
    }
    all.insert(b.name.clone(), v);
    write(path, &all);
}

/// [`remember`] for a box already cached (a listing updates what attach
/// reads, such as the disk warning, without caching every box it lists).
pub fn refresh(b: &DevBox) {
    refresh_in(&paths::boxes_cache(), b)
}

pub fn refresh_in(path: &Path, b: &DevBox) {
    if read_in(path).contains_key(&b.name) {
        remember_in(path, b);
    }
}

pub fn forget(name: &str) {
    forget_in(&paths::boxes_cache(), name)
}

pub fn forget_in(path: &Path, name: &str) {
    let mut all = read_in(path);
    if all.remove(name).is_some() {
        write(path, &all);
    }
}

fn write(path: &Path, all: &BTreeMap<String, Value>) {
    if let Ok(text) = serde_json::to_vec_pretty(all) {
        let _ = super::config::write_atomic(path, &text, 0o644);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn b(name: &str, id: &str) -> DevBox {
        DevBox::from_sandbox(&json!({"id":id,"name":format!("box-{name}"),"state":"stopped","cpu":4,"ram_mb":8192,"disk_gb":40,"api_url":"https://api.platinum.dev","error":"x"})).unwrap()
    }

    #[test]
    fn remember_and_forget() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("platinum/boxes.json");
        assert!(cached_in(&p, None).is_none());
        remember_in(&p, &b("dev", "sbx_d"));
        remember_in(&p, &b("main", "sbx_m"));
        let m = cached_in(&p, Some("main")).unwrap();
        assert_eq!((m.id.as_str(), m.state.clone(), m.error.clone()), ("sbx_m", BoxState::Running, None));
        assert_eq!(cached_in(&p, Some("dev")).unwrap().id, "sbx_d");
        assert!(cached_in(&p, Some("nope")).is_none());
        forget_in(&p, "main");
        // No default box: any.
        if spec::default_box() == "main" {
            assert_eq!(cached_in(&p, None).unwrap().id, "sbx_d");
        }
        // Garbage reads as empty, and is replaced on the next write.
        std::fs::write(&p, "{not json").unwrap();
        assert!(cached_in(&p, Some("dev")).is_none());
        remember_in(&p, &b("dev", "sbx_d2"));
        assert_eq!(cached_in(&p, Some("dev")).unwrap().id, "sbx_d2");
    }

    #[test]
    fn a_listing_refreshes_only_cached_boxes_and_keeps_the_disk_state() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("boxes.json");
        refresh_in(&p, &b("main", "sbx_m"));
        assert!(cached_in(&p, Some("main")).is_none(), "not cached: not added");
        remember_in(&p, &b("main", "sbx_m"));
        let warned = DevBox::from_sandbox(&json!({"id":"sbx_m","name":"box-main","state":"running",
            "root_disk":{"volume_id":"v","mount_id":"m","state":"mounted","saved_at":null,"unsaved_bytes":5,"warning":{"code":"tree_too_large","message":"x","detail":null}}})).unwrap();
        refresh_in(&p, &warned);
        assert!(cached_in(&p, Some("main")).unwrap().disk_warning().is_some(), "attach reads the warning from here");
        refresh_in(&p, &b("main", "sbx_m"));
        assert!(cached_in(&p, Some("main")).unwrap().disk_warning().is_none(), "and its clearing");
    }

    #[test]
    fn reads_the_typescript_cache() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("boxes.json");
        std::fs::write(&p, r#"{"main":{"id":"sbx_m","name":"main","sandboxName":"box-main","cpu":4,"ramMb":8192,"diskGb":40,"region":"eu-west","apiUrl":"https://api.platinum.dev","raw":{"api_url":"https://api.platinum.dev"}}}"#).unwrap();
        let m = cached_in(&p, Some("main")).unwrap();
        assert_eq!((m.name.as_str(), m.sandbox_name.as_str(), m.ram_mb), ("main", "box-main", 8192));
        assert_eq!(m.api_url.as_deref(), Some("https://api.platinum.dev"));
    }
}
