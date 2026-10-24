//! `~/.pt/context.md` on a box: what an agent reads before heavy work (the
//! skill's "where am I"). The home is shared, so the file there is a link
//! to this box's own `/run/pt/context.md`, rewritten every 15 s and on every
//! link event by `ptxp agent` (ptxp-link's agent_context.rs). This module
//! adds what only the `ptxp` binary knows: the other boxes on the same home
//! and the saved machine (the API), and the terminal sessions held here.
//! `ptxp context` prints the same text once.

use ptxp_api::{boxes, Ctx};
use ptxp_link::agent_context::{self, ContextOpts, Fleet, FleetFn, Link};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

pub use agent_context::{DIR, FILE};

/// The facts from the API, for the box `name`. `ctx` None: only the sessions.
pub async fn fleet(ctx: Option<&Ctx>, name: &str) -> Fleet {
    let sessions = tokio::task::spawn_blocking(|| ptxp_term::hold::list(&ptxp_term::hold::dir()).len()).await.ok();
    let Some(c) = ctx else { return Fleet { sessions, unavailable: true, ..Fleet::default() } };
    let t = Duration::from_secs(8);
    let (list, m) = tokio::join!(tokio::time::timeout(t, boxes::list(c)), tokio::time::timeout(t, crate::machine::read(c)));
    let Ok(Ok(all)) = list else { return Fleet { sessions, unavailable: true, ..Fleet::default() } };
    let me = all.iter().find(|b| b.name == name);
    let home = me.map(|b| b.home_volume()).unwrap_or_else(ptxp_api::spec::home_volume);
    let others = all
        .iter()
        .filter(|b| b.name != name && b.home_volume() == home)
        .map(|b| if b.is_running() { format!("{} {} {}", b.name, b.state, b.size_label()) } else { format!("{} {}", b.name, b.state) })
        .collect();
    let reference = match m {
        Ok(Ok(Some(m))) => m.versions.iter().find(|v| v.current).or(m.versions.last()).map(|v| match v.at.as_deref().and_then(|a| a.get(..10)) {
            Some(day) => format!("{} ({day})", v.version),
            None => v.version.clone(),
        }),
        _ => None,
    };
    Fleet { region: me.and_then(|b| b.region.clone()), disk_gb: me.map(|b| b.disk_gb).filter(|d| *d > 0), others, reference, unavailable: false, sessions }
}

/// The agent's [`FleetFn`]: signs in from the box's key when it can (the key
/// may land on the home after the agent started: onboarding), once.
pub fn fleet_fn() -> FleetFn {
    let held: Arc<tokio::sync::Mutex<Option<Ctx>>> = Arc::default();
    Arc::new(move || {
        let held = held.clone();
        Box::pin(async move {
            let mut g = held.lock().await;
            if g.is_none() {
                *g = Ctx::from_env(&Default::default()).ok();
            }
            fleet(g.as_ref(), &agent_context::box_name()).await
        })
    })
}

/// The box's writer options for `ptxp agent`.
pub fn opts() -> ContextOpts {
    ContextOpts { fleet: Some(fleet_fn()), ..ContextOpts::default() }
}

/// The whole file, now (`ptxp context`).
pub async fn render(ctx: Option<&Ctx>) -> String {
    let name = agent_context::box_name();
    let f = fleet(ctx, &name).await;
    let local = agent_context::read_local(Path::new("/proc"), Path::new("/work"), name);
    let link = match tokio::time::timeout(Duration::from_secs(3), ptxp_link::local::status()).await {
        Ok(Ok(v)) => Link {
            connected: v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false),
            ports: v.get("ports").and_then(|p| p.as_array()).map(|a| a.iter().filter_map(|p| p.as_u64()).filter_map(|p| u16::try_from(p).ok()).collect()).unwrap_or_default(),
        },
        _ => Link::default(),
    };
    agent_context::render(&agent_context::now_iso(), &local, (ctx.is_some()).then_some(&f), &link)
}

/// `ptxp context --watch`: rewrite [`FILE`] every 15 s until killed (by
/// hand; `ptxp agent` does this on a box).
pub async fn watch(ctx: Option<Ctx>) -> anyhow::Result<()> {
    loop {
        let text = render(ctx.as_ref()).await;
        let _ = agent_context::write(Path::new(FILE), &text);
        tokio::time::sleep(agent_context::EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn without_a_key_only_the_sessions() {
        let f = super::fleet(None, "main").await;
        assert!(f.unavailable && f.others.is_empty() && f.sessions.is_some());
    }
}
