//! `ptxp scale --for-agent N` from a box: the request goes over the link to
//! the computer, whose ptxp holds the login, the budget (ptxp.toml
//! `[autopilot]`) and the person to ask. The daemon answers [`Op::Scale`]
//! through the hook the binary installs ([`set_scaler`]); a daemon without
//! one says so instead of guessing.
use super::protocol::Op;
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

/// (the asking box, the request's args) → the answer or the reason it was refused.
pub type ScaleFn = Arc<dyn Fn(String, Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> + Send + Sync>;

static SCALER: OnceLock<ScaleFn> = OnceLock::new();

/// Installed once per daemon process by the binary (it can create boxes).
pub fn set_scaler(f: ScaleFn) {
    let _ = SCALER.set(f);
}

pub fn scaler() -> Option<ScaleFn> {
    SCALER.get().cloned()
}

/// The daemon's answer to a box's [`Op::Scale`] (`label`: the box's name).
pub async fn answer(label: &str, args: &Value) -> Result<Value, String> {
    match scaler() {
        Some(f) => f(label.to_string(), args.clone()).await,
        None => Err("this computer's ptxp cannot scale for a box: update ptxp there (ptxp upgrade)".into()),
    }
}

/// The box side: room for `agents` more agents, `why` shown to the person
/// if they are asked.
pub async fn request(agents: u32, why: Option<&str>) -> anyhow::Result<Value> {
    super::local::call(Op::Scale, json!({ "agents": agents, "reason": why })).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_request_is_a_scale_op_with_a_long_wait_and_the_daemon_hands_it_to_the_hook() {
        let q: crate::Request = serde_json::from_str(r#"{"id":7,"op":"scale","args":{"agents":3,"reason":"tests"}}"#).unwrap();
        assert_eq!(q.op, Op::Scale);
        assert!(Op::Scale.timeout() > Op::Info.timeout(), "a scale may ask the person and boot boxes");
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        set_scaler(Arc::new(|asker: String, args: Value| Box::pin(async move { Ok(json!({ "asker": asker, "agents": args["agents"] })) })));
        let v = rt.block_on(answer("main-2", &q.args)).unwrap();
        assert_eq!(v, json!({"asker": "main-2", "agents": 3}));
    }
}
