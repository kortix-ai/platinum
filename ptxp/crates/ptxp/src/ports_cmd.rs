//! `ptxp ports`, `ptxp share`, and on a box `ptxp local ports|url|share`
//! (docs/internal/ptxp.md "The link": Ports). `ptxp ports` reads the link
//! daemon's table (`~/.config/platinum/link-<box>.json`): no API call.
use crate::cli::{Global, PortsArgs, ShareArgs};
use crate::commands::{ctx, out_caps};
use crate::output::{json, out, say, Output};
use ptxp_api::{boxes, cache, spec, CliError};
use ptxp_link::table::{self, Table, View};
use ptxp_link::{daemon, holder, share};
use serde_json::json;
use std::time::{Duration, Instant};

fn load(name: &str) -> Table {
    let mut t = table::read(name).unwrap_or_else(|| Table { box_name: name.to_string(), running: daemon::running(name), ..Table::default() });
    t.box_name = name.to_string();
    t
}

/// Boxes with a link here (a table file or a running daemon), else the remembered box.
fn names(name: Option<&str>) -> Vec<String> {
    if let Some(n) = name {
        return vec![n.to_string()];
    }
    let v = table::boxes();
    if !v.is_empty() {
        return v;
    }
    vec![default_box()]
}

fn default_box() -> String {
    cache::cached(None).map(|b| b.name).unwrap_or_else(spec::default_box)
}

fn on_a_box() -> bool {
    std::env::var_os("PT_BOX").is_some() && std::path::Path::new(ptxp_link::protocol::SOCKET_PATH).exists()
}

fn render_all(names: &[String]) -> String {
    let caps = out_caps();
    let now = table::now_secs();
    let mut s = String::new();
    for (i, n) in names.iter().enumerate() {
        let t = load(n);
        if names.len() > 1 {
            if i > 0 {
                s.push('\n');
            }
            s.push_str(&format!("{}\n", ptxp_ui::paint(ptxp_ui::Tone::Strong, format!("box {n}"))));
        }
        s.push_str(&table::render(&t, now, View::Here, &caps));
    }
    s
}

/// `ptxp ports [box] [--watch] [--take <port>]`.
pub fn ports(g: &Global, a: &PortsArgs) -> anyhow::Result<i32> {
    if let Some(p) = a.take {
        return take(g, a.name.as_deref(), p);
    }
    if a.name.is_none() && table::boxes().is_empty() && on_a_box() {
        say("on a box, `ptxp local ports` shows where this box's ports are on your computer");
    }
    let names = names(a.name.as_deref());
    if g.output == Output::Json {
        let tables: Vec<Table> = names.iter().map(|n| load(n)).collect();
        if a.name.is_some() {
            json(&tables[0])?;
        } else {
            json(&json!({ "boxes": tables }))?;
        }
        return Ok(0);
    }
    if !a.watch {
        out(&render_all(&names))?;
        return Ok(0);
    }
    // In place: the last frame's lines are rewritten.
    let mut drawn = 0usize;
    loop {
        let names = crate::ports_cmd::names(a.name.as_deref());
        let s = render_all(&names);
        let mut frame = String::new();
        if drawn > 0 {
            frame.push_str(&format!("\x1b[{drawn}F\x1b[J"));
        }
        frame.push_str(&s);
        out(&frame)?;
        drawn = s.lines().count();
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Ask the daemon to look at its shifted ports now.
fn poke(name: &str) {
    use std::io::{Read, Write};
    let Some(t) = ptxp_api::ws::LinkTerm::read(name) else { return };
    let Ok(mut c) = std::net::TcpStream::connect_timeout(&std::net::SocketAddr::from(([127, 0, 0, 1], t.port)), Duration::from_millis(500)) else { return };
    let _ = c.set_read_timeout(Some(Duration::from_secs(1)));
    let _ = c.write_all(format!("GET /recheck HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\n\r\n", t.token).as_bytes());
    let mut b = [0u8; 12];
    let _ = c.read(&mut b);
}

/// Run a suggested stop command (whitespace-separated words, no shell).
fn run_stop(cmd: &str) -> bool {
    let mut w = cmd.split_whitespace();
    let Some(prog) = w.next() else { return false };
    std::process::Command::new(prog).args(w).status().is_ok_and(|s| s.success())
}

/// `ptxp ports --take <port>`: name what holds the port here, offer to stop
/// a well-known dev service (never without a yes), then wait for the link to
/// move the box's port to the same number.
fn take(g: &Global, name: Option<&str>, port: u16) -> anyhow::Result<i32> {
    let name = name.map(String::from).unwrap_or_else(|| {
        let v = table::boxes().into_iter().filter(|b| daemon::running(b)).collect::<Vec<_>>();
        if v.len() == 1 { v[0].clone() } else { default_box() }
    });
    let t = load(&name);
    if !t.running {
        return Err(CliError::new(format!("no link to {name} is running")).hint(format!("ptxp link {name}")).code(1).into());
    }
    let row = t.row(port).cloned();
    if row.as_ref().is_some_and(|r| r.local_port == port) {
        say(&format!("box port {port} is already at localhost:{port}"));
        if g.output == Output::Json {
            json(&json!({ "box": name, "port": port, "state": "same" }))?;
        }
        return Ok(0);
    }
    if !holder::busy(port) {
        poke(&name);
        if row.is_none() {
            say(&format!("localhost:{port} is free here: box port {port} gets it as soon as it listens"));
            return Ok(0);
        }
    }
    let h = holder::holder(port);
    let why = holder::why_busy(port, h.as_ref());
    if g.output == Output::Json {
        json(&json!({ "box": name, "port": port, "state": if row.is_some() { "shifted" } else { "not forwarded" }, "local_port": row.as_ref().map(|r| r.local_port), "holder": h, "why": why }))?;
        return Ok(0);
    }
    say(&format!("{why}{}", h.as_ref().and_then(|h| h.cmd.as_deref()).map(|c| format!("\n  {c}")).unwrap_or_default()));
    match h.as_ref().and_then(|h| h.stop.clone()) {
        Some(cmd) if !g.no_input && ptxp_ui::prompt::possible() => {
            if ptxp_ui::prompt::confirm(&format!("Stop it with `{cmd}`?"), false).unwrap_or(false) {
                if !run_stop(&cmd) {
                    say(&format!("`{cmd}` did not succeed"));
                }
            } else {
                say("left running: stop it yourself, ptxp never stops what runs here");
            }
        }
        Some(cmd) => say(&format!("stop it (`{cmd}`) and box port {port} moves to localhost:{port}")),
        None => say(&format!("stop it and box port {port} moves to localhost:{port}; ptxp never stops what runs here")),
    }
    if row.is_none() {
        return Ok(0);
    }
    let ui = crate::ui::Ui::new(crate::commands::silent(g), false, None);
    let tk = ui.task(format!("waiting for localhost:{port} to be free (Ctrl-C stops waiting; the link keeps checking)"));
    let t0 = Instant::now();
    let mut last_poke = Instant::now() - Duration::from_secs(10);
    while t0.elapsed() < Duration::from_secs(600) {
        if !holder::busy(port) && last_poke.elapsed() > Duration::from_millis(900) {
            poke(&name);
            last_poke = Instant::now();
        }
        if load(&name).row(port).is_some_and(|r| r.local_port == port) {
            tk.clear();
            say(&format!("box port {port} is at localhost:{port} now"));
            return Ok(0);
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    tk.clear();
    Err(CliError::new(format!("localhost:{port} is still taken here")).code(1).into())
}

// ── ptxp share ───────────────────────────────────────────────────────────────

fn copy_to_clipboard(s: &str) -> bool {
    use std::io::Write;
    let (prog, args): (&str, &[&str]) = if cfg!(target_os = "macos") { ("pbcopy", &[]) } else { ("xclip", &["-selection", "clipboard"]) };
    let Ok(mut child) = std::process::Command::new(prog).args(args).stdin(std::process::Stdio::piped()).spawn() else { return false };
    let ok = child.stdin.take().is_some_and(|mut i| i.write_all(s.as_bytes()).is_ok());
    ok && child.wait().is_ok_and(|s| s.success())
}

fn expires_in(s: &share::Share) -> String {
    if s.public {
        "never (public)".into()
    } else {
        format!("in {}", table::age(s.expires.saturating_sub(table::now_secs())))
    }
}

/// `ptxp share <port> [box] [--public] [--ttl 1d] [--stop] [--copy] [--list]`.
pub async fn share(g: &Global, a: ShareArgs) -> anyhow::Result<i32> {
    if a.list {
        let now = table::now_secs();
        let all: Vec<share::Share> = share::read().into_iter().filter(|s| s.live(now) && a.name.as_ref().is_none_or(|n| *n == s.box_name)).collect();
        if g.output == Output::Json {
            json(&all)?;
        } else if all.is_empty() {
            say("no share links (ptxp share <port> makes one)");
        } else {
            let mut t = ptxp_ui::Table::new(["box", "port", "link", "expires"]);
            for s in &all {
                t.row([s.box_name.clone(), s.port.to_string(), s.url.clone(), expires_in(s)]);
            }
            out(&format!("{}\n", t.render(&out_caps())))?;
        }
        return Ok(0);
    }
    let Some(port) = a.port else { return Err(CliError::new("which port? ptxp share <port>").code(2).into()) };
    let name = a.name.clone().unwrap_or_else(default_box);
    let c = ctx(g)?;
    let b = boxes::must(&c, Some(&name)).await?;
    if a.stop {
        share::stop(&c, &b, port).await?;
        poke(&b.name);
        if g.output == Output::Json {
            json(&json!({ "box": b.name, "port": port, "stopped": true }))?;
        } else {
            say(&format!("box port {port} is no longer shared: every link to it stopped working"));
        }
        return Ok(0);
    }
    let ttl = match a.ttl.as_deref() {
        Some(t) => share::parse_ttl(t).ok_or_else(|| CliError::new(format!("--ttl {t}: 1h, 1d, 7d (1 minute to 365 days)")).code(2))?,
        None => share::DEFAULT_TTL,
    };
    if a.public {
        say(&format!("public: anyone with this URL reaches box port {port} on {} (no token, no login)", b.name));
    }
    let s = share::share(&c, &b, port, a.public, ttl).await?;
    // The link relays a server that listens on the box's loopback only.
    if daemon::running(&b.name) {
        poke(&b.name);
    } else if !g.quiet {
        say(&format!("the link to {} is not running: a dev server that listens on localhost only is reachable at the link once the link runs (ptxp link {})", b.name, b.name));
    }
    let copied = a.copy && copy_to_clipboard(&s.url);
    if g.output == Output::Json {
        json(&json!({ "box": s.box_name, "port": s.port, "url": s.url, "public": s.public, "expires": s.expires, "copied": copied }))?;
    } else {
        out(&format!("{}\n", s.url))?;
        if !g.quiet {
            say(&format!(
                "box port {port} on {} · {} · expires {}{}",
                b.name,
                if s.public { "public" } else { "private: the link carries its token" },
                expires_in(&s),
                if copied { " · copied" } else { "" }
            ));
        }
    }
    Ok(0)
}

// ── on the box ───────────────────────────────────────────────────────────────

/// `ptxp local ports`: where this box's ports are on the user's computer.
pub async fn local_ports(g: &Global) -> anyhow::Result<i32> {
    let (connected, tables, ports) = ptxp_link::local::ports().await?;
    if g.output == Output::Json {
        json(&json!({ "connected": connected, "computers": tables, "ports": ports }))?;
        return Ok(0);
    }
    if !connected {
        out("your computer is not connected (it links when you attach a window there)\n")?;
        return Ok(0);
    }
    if tables.is_empty() {
        let l: Vec<String> = ports.iter().map(u16::to_string).collect();
        out(&format!("forwarding {} (your computer's ptxp is older and does not say where: update it there)\n", if l.is_empty() { "nothing".into() } else { l.join(", ") }))?;
        return Ok(0);
    }
    let caps = out_caps();
    let now = table::now_secs();
    for (i, t) in tables.iter().enumerate() {
        if tables.len() > 1 {
            out(&format!("{}on {}\n", if i > 0 { "\n" } else { "" }, t.computer.clone().unwrap_or_else(|| "a computer".into())))?;
        }
        out(&table::render(t, now, View::OnBox, &caps))?;
    }
    Ok(0)
}

/// `ptxp local url <port>`: the URL for this box's port on the user's computer.
pub async fn local_url(port: u16) -> anyhow::Result<i32> {
    out(&format!("{}\n", ptxp_link::local::url(port).await?))?;
    Ok(0)
}

/// `ptxp local share <port>`: a private link, minted by the user's computer.
pub async fn local_share(g: &Global, port: u16, ttl: Option<&str>) -> anyhow::Result<i32> {
    let ttl = match ttl {
        Some(t) => share::parse_ttl(t).ok_or_else(|| CliError::new(format!("--ttl {t}: 1h, 1d or 7d")).code(2))?,
        None => share::DEFAULT_TTL,
    };
    let v = ptxp_link::local::share(port, ttl.as_secs()).await?;
    if g.output == Output::Json {
        json(&v)?;
    } else {
        out(&format!("{}\n", v.get("url").and_then(|u| u.as_str()).unwrap_or("")))?;
    }
    Ok(0)
}

/// `main  3000 · 5432→5433`: one line per linked box for `ptxp status`.
pub fn status_lines(names: &[String]) -> Vec<String> {
    names
        .iter()
        .filter(|n| daemon::running(n))
        .filter_map(|n| {
            let t = table::read(n)?;
            if t.ports.is_empty() {
                return None;
            }
            let shifted = t.ports.iter().filter(|r| r.local_port != r.box_port).count();
            let note = if shifted > 0 { format!(" ({shifted} shifted: ptxp ports)") } else { String::new() };
            Some(format!("ports {n}  {}{note}", table::compact(&t).replace(' ', " · ")))
        })
        .collect()
}

/// `3000 · 5432 on localhost (1 shifted: ptxp ports)`: the ports the link
/// forwards here for `name`, when it runs and forwards any.
pub fn ports_line(name: &str) -> Option<String> {
    if !daemon::running(name) {
        return None;
    }
    let t = table::read(name)?;
    if t.ports.is_empty() {
        return None;
    }
    let shifted = t.ports.iter().filter(|r| r.local_port != r.box_port).count();
    let note = if shifted > 0 { format!(" ({shifted} shifted: ptxp ports)") } else { String::new() };
    Some(format!("{} on localhost{note}", table::compact(&t).replace(' ', " · ")))
}

#[cfg(test)]
mod tests {
    use crate::cli::{Cli, Command, LocalCmd};
    use clap::Parser;

    #[test]
    fn the_commands_parse() {
        let c = Cli::try_parse_from(["ptxp", "ports", "main", "--watch"]).unwrap();
        assert!(matches!(c.command, Some(Command::Ports(ref a)) if a.watch && a.name.as_deref() == Some("main")));
        assert!(c.command.as_ref().unwrap().is_local(), "ptxp ports needs no API");
        let c = Cli::try_parse_from(["ptxp", "ports", "--take", "5432", "-o", "json"]).unwrap();
        assert!(matches!(c.command, Some(Command::Ports(ref a)) if a.take == Some(5432)));
        let c = Cli::try_parse_from(["ptxp", "share", "3000", "main", "--public", "--ttl", "1h", "--copy"]).unwrap();
        assert!(matches!(c.command, Some(Command::Share(ref a)) if a.port == Some(3000) && a.public && a.copy && a.ttl.as_deref() == Some("1h")));
        assert!(Cli::try_parse_from(["ptxp", "share", "--list"]).is_ok());
        let c = Cli::try_parse_from(["ptxp", "local", "url", "54321"]).unwrap();
        assert!(matches!(c.command, Some(Command::Local { action: LocalCmd::Url { port: 54321 } })));
        assert!(Cli::try_parse_from(["ptxp", "local", "ports", "-o", "json"]).is_ok());
        assert!(Cli::try_parse_from(["ptxp", "local", "share", "3000", "--ttl", "7d"]).is_ok());
    }

    #[test]
    fn status_lines_are_compact() {
        // No daemon runs for a made-up box: no line.
        assert!(super::status_lines(&["no-such-box-xyz".into()]).is_empty());
    }
}
