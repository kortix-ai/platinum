//! `ptxp doctor`: every check in ONE exec on the box (one round trip), each
//! with the command that fixes it. Every kind the manifest says moved is
//! proven to work there (R2), the preinstalled tools (R7), and the link: the
//! agent answers, this computer is connected, and a port opened on the box
//! is reachable on this computer's localhost (R9).

use ptxp_api::boxes::DevBox;
use ptxp_api::{exec, Ctx};
use ptxp_move::KindId;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct Check {
    pub name: &'static str,
    /// Runs as root on the box; exit 0 = ok, first output line = detail.
    pub script: &'static str,
    pub fix: &'static str,
    /// Only when this kind moved (None: always).
    pub kind: Option<KindId>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct CheckResult {
    pub check: String,
    pub ok: bool,
    pub detail: String,
    pub fix: String,
}

/// As dev, in a login shell (the box's PATH and env).
macro_rules! dev {
    ($s:expr) => {
        concat!("runuser -l dev -c '", $s, "'")
    };
}

pub fn checks() -> Vec<Check> {
    let c = |name, script, fix, kind| Check { name, script, fix, kind };
    vec![
        c("home volume", "mountpoint -q /home/dev || grep -q ' /home/dev ' /proc/mounts; echo mounted at /home/dev", "ptxp stop && ptxp up", None),
        c("user dev", concat!("test \"$(id -u dev)\" = 1000 && ", dev!("test -w ~ && echo uid 1000, home writable")), "ptxp up   (re-runs box setup)", None),
        c("work disk", dev!("test -w /work && df -h /work | tail -1"), "ptxp up   (re-runs box setup)", None),
        c("ptxp on the box", "/usr/local/bin/ptxp --version", "ptxp up   (installs it)", None),
        c("box signed in", dev!("ptxp whoami -o json >/dev/null && echo the box has its own key"), "ptxp onboard --yes   (writes the box's key)", None),
        c(
            "preinstalled",
            dev!("m=; for t in tmux zsh git gh aws node bun python3 uv claude codex opencode pi; do command -v $t >/dev/null || m=\"$m $t\"; done; if [ -n \"$m\" ]; then echo missing:$m; exit 1; fi; echo tmux zsh git gh aws node bun python uv and the agents"),
            "ptxp image --rebuild",
            None,
        ),
        c("claude code", dev!("claude --version | head -1 && (test -s ~/.claude/.credentials.json || test -n \"$CLAUDE_CODE_OAUTH_TOKEN\")"), "ptxp onboard --yes --only claude", Some(KindId::Claude)),
        c(
            "claude hooks",
            "f=/home/dev/.claude/settings.json; if [ -f $f ] && grep -Eq 'osascript|afplay|pbcopy|terminal-notifier|/Applications/|/opt/homebrew' $f; then echo hooks call macOS-only tools: use ptxp local notify / copy / open; exit 1; fi; echo no macOS-only hooks",
            "edit ~/.claude/settings.json on the box (ptxp local notify replaces osascript)",
            Some(KindId::Claude),
        ),
        c("codex", dev!("codex --version | head -1 && test -s ~/.codex/auth.json"), "ptxp onboard --yes --only codex", Some(KindId::Codex)),
        c("opencode", dev!("opencode --version | head -1 && (test -s ~/.local/share/opencode/auth.json || test -d ~/.config/opencode)"), "ptxp onboard --yes --only opencode", Some(KindId::Opencode)),
        c("pi", dev!("command -v pi >/dev/null && test -d ~/.pi && echo pi with its config"), "ptxp onboard --yes --only pi", Some(KindId::Pi)),
        // The failure line too ("Failed to log in …"): a rejected token says why.
        c("github", dev!("o=$(gh auth status 2>&1); s=$?; echo \"$o\" | grep -m1 -iE \"logged in|failed|invalid|not logged\"; exit $s"), "ptxp onboard --yes --only gh", Some(KindId::Gh)),
        c("git identity", dev!("git config user.email"), "ptxp onboard --yes --only git", Some(KindId::Git)),
        c("aws", dev!("aws sts get-caller-identity --query Arn --output text"), "aws sso login on the box, or ptxp onboard --yes --only aws", Some(KindId::Aws)),
        c("gcloud", dev!("test -d ~/.config/gcloud && (command -v gcloud >/dev/null && gcloud auth list --format=\"value(account)\" | head -1 || echo config moved, gcloud not installed)"), "ptxp onboard --yes --only gcloud", Some(KindId::Gcloud)),
        c("npm", dev!("test -s ~/.npmrc && (npm whoami 2>/dev/null || echo registry config moved)"), "ptxp onboard --yes --only npm", Some(KindId::Npm)),
        c("vercel", dev!("test -d ~/.local/share/com.vercel.cli && (command -v vercel >/dev/null && vercel whoami 2>/dev/null | tail -1 || echo login moved)"), "ptxp onboard --yes --only vercel", Some(KindId::Vercel)),
        c("cloudflare", dev!("test -s ~/.config/.wrangler/config/default.toml && echo wrangler login moved"), "ptxp onboard --yes --only cloudflare", Some(KindId::Cloudflare)),
        c("supabase", dev!("test -s ~/.supabase/access-token && echo supabase login moved"), "ptxp onboard --yes --only supabase", Some(KindId::Supabase)),
        c("shell", dev!("test -f ~/.zsh_history -o -f ~/.zshrc.local && echo history and aliases"), "ptxp onboard --yes --only shell", Some(KindId::Shell)),
        c("desktop", dev!("test -d ~/Desktop && echo $(ls ~/Desktop | wc -l) items"), "ptxp onboard --yes --only desktop", Some(KindId::Desktop)),
        c("link agent", "curl -s -o /dev/null -m 3 -w '%{http_code}\\n' http://127.0.0.1:47000/health | grep -q 200 && echo answering on :47000", "ptxp link   (or ptxp up re-runs setup)", None),
        c("your computer", dev!("ptxp local status -o json | grep -Eq \"connected.{1,3}true\" && echo connected"), "ptxp attach, or ptxp link <box> on your computer", None),
    ]
}

/// A port the check opens on the box for the localhost proof.
fn probe_port() -> u16 {
    let r = ptxp_api::util::rand_hex(2);
    41000 + (u16::from_str_radix(&r, 16).unwrap_or(0) % 4000)
}

/// The one script: each check, one `@@<i>\t<exit>\t<first line>` line per check.
pub fn script(cs: &[&Check]) -> String {
    let mut s = String::new();
    for (i, c) in cs.iter().enumerate() {
        s.push_str(&format!(
            "out=$(timeout 25 sh -c {} 2>&1 </dev/null); c=$?; printf '@@{i}\\t%s\\t' \"$c\"; printf '%s\\n' \"$out\" | grep -v '^$' | head -n1 | cut -c1-160; echo\n",
            exec::sh_quote(c.script)
        ));
    }
    s
}

fn server_script(p: u16) -> String {
    format!("setsid runuser -u dev -- timeout 20 python3 -m http.server {p} --bind 127.0.0.1 --directory /tmp >/dev/null 2>&1 </dev/null &\nsleep 0.2\n")
}

/// `@@i\tcode\tdetail` lines → (i, ok, detail).
pub fn parse(stdout: &str) -> Vec<(usize, bool, String)> {
    stdout
        .lines()
        .filter_map(|l| {
            let rest = l.strip_prefix("@@")?;
            let mut it = rest.splitn(3, '\t');
            let i = it.next()?.parse().ok()?;
            let code: i32 = it.next()?.trim().parse().ok()?;
            Some((i, code == 0, it.next().unwrap_or("").trim().to_string()))
        })
        .collect()
}

pub async fn run(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Vec<CheckResult>> {
    let moved: Vec<KindId> = match ptxp_api::volumes::Volume::get(&ctx.client, &b.home_volume()).await {
        Ok(v) => ptxp_move::manifest::read(&v).await.ok().flatten().map(|m| m.imported_kinds()).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let all = checks();
    let cs: Vec<&Check> = all.iter().filter(|c| c.kind.is_none_or(|k| moved.contains(&k))).collect();
    let linked = ptxp_link::daemon::running(&b.name);
    let port = linked.then(probe_port);
    // The port proof's server is a managed process (an exec's children die
    // with it), gone after 20 s; it starts while the checks run.
    let server = async {
        match port {
            Some(p) => exec::spawn(ctx, b, &server_script(p), Duration::from_secs(30)).await.map(drop),
            None => Ok(()),
        }
    };
    let sc = script(&cs);
    let (srv, r) = tokio::join!(server, exec::exec(ctx, b, &sc, Duration::from_secs(80)));
    let r = r?;
    let port = port.filter(|_| srv.is_ok());
    let got = parse(&r.stdout);
    let mut out: Vec<CheckResult> = cs
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let (ok, detail) = got.iter().find(|g| g.0 == i).map(|g| (g.1, g.2.clone())).unwrap_or((false, "no answer".into()));
            CheckResult { check: c.name.into(), ok, detail, fix: if ok { String::new() } else { c.fix.into() } }
        })
        .collect();
    out.push(match port {
        Some(p) => port_check(p).await,
        None => CheckResult {
            check: "ports".into(),
            ok: false,
            detail: "the link is not running on this computer".into(),
            fix: format!("ptxp link {}   (attach starts it)", b.name),
        },
    });
    Ok(out)
}

/// The box's port on this computer's localhost: an HTTP answer within 3 s.
async fn port_check(p: u16) -> CheckResult {
    let t0 = Instant::now();
    let ok = loop {
        if let Ok(Ok(mut s)) = tokio::time::timeout(Duration::from_millis(300), tokio::net::TcpStream::connect(("127.0.0.1", p))).await {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let _ = s.write_all(format!("HEAD / HTTP/1.0\r\nHost: localhost:{p}\r\n\r\n").as_bytes()).await;
            let mut buf = [0u8; 12];
            if let Ok(Ok(n)) = tokio::time::timeout(Duration::from_millis(800), s.read(&mut buf)).await {
                if buf[..n].starts_with(b"HTTP/") {
                    break true;
                }
            }
        }
        if t0.elapsed() > Duration::from_secs(3) {
            break false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    CheckResult {
        check: "ports".into(),
        ok,
        detail: if ok { format!("box :{p} answered on localhost:{p} in {}", ptxp_ui::fmt_duration(t0.elapsed())) } else { format!("box :{p} did not reach localhost:{p}") },
        fix: if ok { String::new() } else { "ptxp link --stop && ptxp link   (restarts the link)".into() },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_script_is_shell_and_parses() {
        let all = checks();
        let cs: Vec<&Check> = all.iter().collect();
        let s = format!("{}{}", server_script(41234), script(&cs));
        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), &s).unwrap();
        for sh in ["sh", "bash"] {
            let o = std::process::Command::new(sh).arg("-n").arg(tmp.path()).output().unwrap();
            assert!(o.status.success(), "{sh}: {}", String::from_utf8_lossy(&o.stderr));
        }
        for c in &all {
            let o = std::process::Command::new("sh").arg("-n").arg("-c").arg(c.script).output().unwrap();
            assert!(o.status.success(), "{}: {}", c.name, String::from_utf8_lossy(&o.stderr));
        }
        assert_eq!(parse("@@0\t0\tok then\n@@1\t1\tmissing: pi\nnoise\n"), [(0, true, "ok then".into()), (1, false, "missing: pi".into())]);
    }

    #[test]
    fn each_check_line_reports_exit_and_first_line() {
        let fake = [Check { name: "a", script: "echo one; echo two", fix: "", kind: None }, Check { name: "b", script: "echo nope; exit 3", fix: "", kind: None }];
        let cs: Vec<&Check> = fake.iter().collect();
        // timeout(1) is GNU; run the script with a stand-in.
        let s = format!("timeout() {{ shift; \"$@\"; }}\n{}", script(&cs));
        let o = std::process::Command::new("sh").arg("-c").arg(&s).output().unwrap();
        assert_eq!(parse(&String::from_utf8_lossy(&o.stdout)), [(0, true, "one".into()), (1, false, "nope".into())]);
    }

    #[test]
    fn every_kind_is_proven() {
        let all = checks();
        for k in KindId::ALL {
            assert!(all.iter().any(|c| c.kind == Some(k)), "no doctor check for {}", k.as_str());
        }
    }
}
