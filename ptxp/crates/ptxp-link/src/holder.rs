//! Who holds a port on this computer, and how it could be stopped.
//!
//! macOS: `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpc` (another user's process,
//! a root-run Postgres for one, is invisible to it without sudo: the answer
//! says so). Linux: the same /proc walk the agent does on the box. A
//! holder that is another link daemon of this computer is named as the
//! link to its box. ptxp never stops anything itself: [`Holder::stop`] is a
//! suggestion `ptxp ports --take` offers, and runs only on a yes.
use super::table::Holder;
use std::path::PathBuf;
use std::process::{Command, Stdio};

fn run(prog: &str, args: &[&str]) -> Option<String> {
    let o = Command::new(prog).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).into_owned())
}

/// `lsof -F pc` output → (pid, command) of the first process.
pub fn parse_lsof(text: &str) -> Option<(u32, String)> {
    let mut pid = None;
    for l in text.lines() {
        if let Some(p) = l.strip_prefix('p') {
            pid = p.trim().parse::<u32>().ok();
        } else if let (Some(c), Some(p)) = (l.strip_prefix('c'), pid) {
            return Some((p, c.trim().to_string()));
        }
    }
    pid.map(|p| (p, String::new()))
}

/// The process listening on `port` here, None when nothing this user can see does.
pub fn holder(port: u16) -> Option<Holder> {
    let (pid, name, cmd) = if cfg!(target_os = "linux") {
        let socks = super::ports::all_socks();
        let ino = socks.iter().find(|s| s.port == port && s.inode != 0)?.inode;
        let own = super::ports::owners(std::path::Path::new("/proc"), &[ino].into_iter().collect());
        let pid = *own.get(&ino)?;
        let (name, cmd) = super::ports::process(std::path::Path::new("/proc"), pid);
        (pid, name.unwrap_or_else(|| "?".into()), cmd)
    } else {
        let out = run("lsof", &["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fpc"])?;
        let (pid, name) = parse_lsof(&out)?;
        let cmd = run("ps", &["-o", "command=", "-p", &pid.to_string()]).map(|s| s.trim().chars().take(300).collect::<String>()).filter(|s| !s.is_empty());
        (pid, name, cmd)
    };
    let mut h = Holder { pid: Some(pid), name, cmd, stop: None };
    if let Some(b) = link_daemon_box(pid) {
        h.name = format!("the link to box {b}");
        h.cmd = None;
        return Some(h);
    }
    h.stop = stop_command(&h, port);
    Some(h)
}

/// The box whose link daemon on this computer is `pid`.
fn link_daemon_box(pid: u32) -> Option<String> {
    let rd = std::fs::read_dir(ptxp_api::paths::config_dir()).ok()?;
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        if let Some(b) = n.strip_prefix("link-").and_then(|r| r.strip_suffix(".pid")) {
            if std::fs::read_to_string(e.path()).ok().and_then(|s| s.trim().parse::<u32>().ok()) == Some(pid) {
                return Some(b.to_string());
            }
        }
    }
    None
}

/// `5432 is used here by postgres (pid 812)`, or what to run to find out.
pub fn why_busy(port: u16, h: Option<&Holder>) -> String {
    match h {
        Some(h) => format!("{port} is used here by {}", h.describe()),
        None => format!("{port} is used here by a process of another user (`sudo lsof -nP -iTCP:{port} -sTCP:LISTEN` names it)"),
    }
}

/// The Homebrew formula a binary path belongs to:
/// `/opt/homebrew/opt/postgresql@16/bin/postgres` → `postgresql@16`,
/// `/usr/local/Cellar/redis/7.2.4/bin/redis-server` → `redis`.
pub fn brew_formula(cmd: &str) -> Option<String> {
    let path = cmd.split_whitespace().next()?;
    for marker in ["/opt/homebrew/opt/", "/usr/local/opt/", "/opt/homebrew/Cellar/", "/usr/local/Cellar/", "/home/linuxbrew/.linuxbrew/opt/"] {
        if let Some(rest) = path.split_once(marker).map(|(_, r)| r) {
            let f = rest.split('/').next()?;
            if !f.is_empty() {
                return Some(f.to_string());
            }
        }
    }
    None
}

/// Docker's port publisher on this computer (Docker Desktop, OrbStack, colima).
pub fn is_docker(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    ["com.docke", "docker", "vpnkit", "orbstack", "limactl", "colima", "ssh"].iter().any(|d| n.starts_with(d)) && n != "sshd"
}

/// `docker ps` rows (id, name, supabase project label) publishing `port`.
pub fn parse_docker_ps(text: &str) -> Vec<(String, String, Option<String>)> {
    text.lines()
        .filter_map(|l| {
            let mut f = l.split('\t');
            let id = f.next()?.trim().to_string();
            let name = f.next().unwrap_or("").trim().to_string();
            let proj = f.next().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
            (!id.is_empty()).then_some((id, name, proj))
        })
        .collect()
}

/// A command that stops what holds `port`, for the well-known local dev
/// services: a Supabase CLI stack (`supabase stop --project-id …`), any
/// container publishing the port (`docker stop …`), a Homebrew service
/// (`brew services stop …`).
pub fn stop_command(h: &Holder, port: u16) -> Option<String> {
    if is_docker(&h.name) {
        let out = run("docker", &["ps", "--filter", &format!("publish={port}"), "--format", "{{.ID}}\t{{.Names}}\t{{.Label \"com.supabase.cli.project\"}}"])?;
        let rows = parse_docker_ps(&out);
        let (id, name, proj) = rows.first()?;
        if let Some(p) = proj.clone().or_else(|| name.strip_prefix("supabase_").and_then(|r| r.split_once('_')).map(|(_, p)| p.to_string())) {
            if which("supabase").is_some() {
                return Some(format!("supabase stop --project-id {p}"));
            }
        }
        return Some(format!("docker stop {id}"));
    }
    let f = brew_formula(h.cmd.as_deref().unwrap_or(""))?;
    which("brew").map(|_| format!("brew services stop {f}"))
}

pub fn which(prog: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).chain(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]).map(|d| d.join(prog)).find(|p| p.is_file())
}

/// Something answers on `port` here (127.0.0.1 or ::1).
pub fn busy(port: u16) -> bool {
    use std::net::{SocketAddr, TcpStream};
    let t = std::time::Duration::from_millis(200);
    ["127.0.0.1", "[::1]"].iter().any(|h| format!("{h}:{port}").parse::<SocketAddr>().is_ok_and(|a| TcpStream::connect_timeout(&a, t).is_ok()))
}

/// Of `ports`, the ones a process here holds, with that process: what would
/// shift if a box served them (onboarding's plan, `ptxp verify`).
pub fn collisions(ports: &[u16]) -> Vec<(u16, Option<Holder>)> {
    let mut v: Vec<u16> = ports.to_vec();
    v.sort_unstable();
    v.dedup();
    v.into_iter().filter(|p| busy(*p)).map(|p| (p, holder(p))).collect()
}

// ── the ports a repository uses ──────────────────────────────────────────────

/// The local ports a repository's dev setup serves: its Supabase config
/// (`supabase/config.toml`: api, db, studio, inbucket …), the host side of
/// its compose files' `ports:`, and `PORT=` in its env examples.
pub fn repo_ports(dir: &std::path::Path) -> Vec<u16> {
    repo_ports_from(|f| std::fs::read_to_string(dir.join(f)).ok())
}

/// The supabase configs [`repo_ports`] reads, relative to the repo.
pub const SUPABASE_FILES: &[&str] = &["supabase/config.toml", "backend/supabase/config.toml", "apps/api/supabase/config.toml"];
/// The compose files it reads.
pub const COMPOSE_FILES: &[&str] = &["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "docker-compose.dev.yml"];
/// The env examples it reads `PORT=` from.
pub const ENV_FILES: &[&str] = &[".env.example", ".env.local.example", ".env.sample"];

/// Every file [`repo_ports`] reads.
pub fn port_files() -> impl Iterator<Item = &'static str> {
    SUPABASE_FILES.iter().chain(COMPOSE_FILES).chain(ENV_FILES).copied()
}

/// [`repo_ports`] over files `read` answers (a path relative to the repo →
/// its text): a repo on this computer, or one read from a box.
pub fn repo_ports_from(read: impl Fn(&str) -> Option<String>) -> Vec<u16> {
    let mut out = Vec::new();
    for f in SUPABASE_FILES {
        if let Some(t) = read(f) {
            out.extend(supabase_ports(&t));
        }
    }
    for f in COMPOSE_FILES {
        if let Some(t) = read(f) {
            out.extend(compose_ports(&t));
        }
    }
    for f in ENV_FILES {
        if let Some(t) = read(f) {
            out.extend(t.lines().filter_map(|l| l.trim().strip_prefix("PORT=")).filter_map(|v| v.trim().trim_matches('"').parse::<u16>().ok()));
        }
    }
    out.retain(|p| *p >= 1024);
    out.sort_unstable();
    out.dedup();
    out
}

/// `port = N` in a supabase config's enabled sections (the CLI's defaults when unset).
pub fn supabase_ports(text: &str) -> Vec<u16> {
    let Ok(t) = text.parse::<toml::Table>() else { return Vec::new() };
    let mut out = Vec::new();
    for (sec, def) in [("api", 54321), ("db", 54322), ("studio", 54323), ("inbucket", 54324)] {
        let s = t.get(sec).and_then(|v| v.as_table());
        if s.and_then(|s| s.get("enabled")).and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        let p = s.and_then(|s| s.get("port")).and_then(|v| v.as_integer()).and_then(|i| u16::try_from(i).ok()).unwrap_or(def);
        out.push(p);
    }
    out
}

/// The host ports of `ports:` entries (`"5432:5432"`, `- 127.0.0.1:6379:6379`, `3000`).
pub fn compose_ports(text: &str) -> Vec<u16> {
    let mut out = Vec::new();
    let mut in_ports: Option<usize> = None;
    for line in text.lines() {
        let indent = line.len() - line.trim_start().len();
        let t = line.trim();
        if t.starts_with('#') || t.is_empty() {
            continue;
        }
        if t == "ports:" {
            in_ports = Some(indent);
            continue;
        }
        let Some(pi) = in_ports else { continue };
        let Some(item) = t.strip_prefix("- ").filter(|_| indent >= pi) else {
            in_ports = None;
            continue;
        };
        let item = item.trim().trim_matches(['"', '\'']);
        let item = item.split('/').next().unwrap_or("");
        let parts: Vec<&str> = item.split(':').collect();
        // HOST:CONTAINER, IP:HOST:CONTAINER, or a container port alone (published as itself only with host networking: skip).
        let host = match parts.len() {
            2 => parts[0],
            3 => parts[1],
            _ => continue,
        };
        if let Ok(p) = host.split('-').next().unwrap_or("").parse::<u16>() {
            out.push(p);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsof_brew_and_docker_answers_parse() {
        assert_eq!(parse_lsof("p812\ncpostgres\nf7\n"), Some((812, "postgres".into())));
        assert_eq!(parse_lsof(""), None);
        assert_eq!(brew_formula("/opt/homebrew/opt/postgresql@16/bin/postgres -D /opt/homebrew/var/postgresql@16"), Some("postgresql@16".into()));
        assert_eq!(brew_formula("/usr/local/Cellar/redis/7.2.4/bin/redis-server *:6379"), Some("redis".into()));
        assert_eq!(brew_formula("/Applications/Postgres.app/Contents/Versions/16/bin/postgres"), None);
        let rows = parse_docker_ps("a1b2c3\tsupabase_db_suna\tsuna\nd4e5\tredis-1\t\n");
        assert_eq!(rows[0], ("a1b2c3".into(), "supabase_db_suna".into(), Some("suna".into())));
        assert_eq!(rows[1].2, None);
        assert!(is_docker("com.docker.backend") && is_docker("OrbStack Helper") && !is_docker("postgres") && !is_docker("sshd"));
    }

    #[test]
    fn why_names_the_holder_or_the_way_to_find_it() {
        let h = Holder { pid: Some(812), name: "postgres".into(), cmd: None, stop: None };
        assert_eq!(why_busy(5432, Some(&h)), "5432 is used here by postgres (pid 812)");
        assert!(why_busy(5432, None).contains("sudo lsof -nP -iTCP:5432"));
    }

    #[test]
    fn a_repos_ports_come_from_supabase_compose_and_env() {
        let sb = "[api]\nport = 54321\n[db]\nport = 54322\n[studio]\nenabled = false\n";
        assert_eq!(supabase_ports(sb), vec![54321, 54322, 54324]);
        let compose = "services:\n  db:\n    image: postgres\n    ports:\n      - \"5432:5432\"\n      - 127.0.0.1:6379:6379\n      - 8000\n    volumes:\n      - x:/y\n  web:\n    ports:\n      - '3000-3001:3000-3001'\n";
        assert_eq!(compose_ports(compose), vec![5432, 6379, 3000]);
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("supabase")).unwrap();
        std::fs::write(d.path().join("supabase/config.toml"), sb).unwrap();
        std::fs::write(d.path().join("docker-compose.yml"), compose).unwrap();
        std::fs::write(d.path().join(".env.example"), "PORT=8008\nOTHER=1\n").unwrap();
        assert_eq!(repo_ports(d.path()), vec![3000, 5432, 6379, 8008, 54321, 54322, 54324]);
    }

    #[test]
    fn a_held_port_names_this_process() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let p = l.local_addr().unwrap().port();
        assert!(busy(p));
        let c = collisions(&[p, p]);
        assert_eq!(c.len(), 1);
        if let Some(h) = &c[0].1 {
            assert_eq!(h.pid, Some(std::process::id()));
        }
        drop(l);
        assert!(!busy(p));
    }
}
