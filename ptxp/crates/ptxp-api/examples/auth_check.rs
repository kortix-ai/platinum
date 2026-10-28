//! A live check of `login --token` and whoami/logout on a fixture config dir:
//! the configured key is read in-process, verified, stored in the fixture
//! (never the real dir), and forgotten there without being revoked.
//!
//!     cargo run -p ptxp-api --example auth_check
use ptxp_api::auth::{self, LoginOpts};
use ptxp_api::config::{self, Lane, Overrides};
use ptxp_api::Ctx;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let real = config::resolve(&Overrides::default());
    let token = config::token(&real.profile).ok_or_else(|| anyhow::anyhow!("not signed in"))?;
    let fixture = tempfile::tempdir()?;
    std::env::set_var("XDG_CONFIG_HOME", fixture.path());
    std::env::remove_var("PLATINUM_API_KEY");
    let lane = Lane::of(&real.api_url).unwrap_or(Lane::Prod);
    let s = config::resolve(&Overrides { profile: Some("e2e".into()), lane: Some(lane), ..Default::default() });
    let o = LoginOpts { token: Some(token), remember_urls: true, dont_open: true, ..Default::default() };
    let r = auth::login(&s, &o, &ptxp_ui::Quiet, &|_| Err(std::io::Error::other("no paste in a check"))).await?;
    println!("login: {} @ {} ({}) profile={} api={}", r.user, r.org, r.org_id, r.profile, r.api_url);
    let wrong = LoginOpts { token: config::stored_token("e2e"), org: Some("not-this-org".into()), dont_open: true, ..Default::default() };
    let e = auth::login(&s, &wrong, &ptxp_ui::Quiet, &|_| Err(std::io::Error::other("x"))).await.unwrap_err();
    println!("--org mismatch refused: {e}");
    let text = std::fs::read_to_string(fixture.path().join("platinum/config.toml"))?;
    println!("fixture config.toml:\n{text}");
    let ctx = Ctx::from_env(&Overrides { profile: Some("e2e".into()), ..Default::default() })?;
    let me = auth::whoami(&ctx).await?;
    println!("whoami: {} @ {} role={} lane={} auth={} key={:?} scopes={:?}", me.user, me.org, me.role, me.lane, me.auth, me.key_id, me.scopes);
    let out = auth::logout(&ctx.settings, false).await?;
    println!("logout (no revoke): removed={} env_key={}", out.removed, out.env_key);
    anyhow::ensure!(config::stored_token("e2e").is_none());
    anyhow::ensure!(Ctx::from_env(&Overrides { profile: Some("e2e".into()), ..Default::default() }).is_err());
    println!("signed out of the fixture profile");
    Ok(())
}
