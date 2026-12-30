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
    pub script: std::borrow::Cow<'static, str>,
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

/// The competing link client the box's agent reports, if any (exit 1).
macro_rules! link_clients_sh {
    () => {
        r#"c=$(ptxp local status -o json 2>/dev/null | grep -o "\"competing\": *\"[^\"]*\"" | sed "s/^\"competing\": *\"//; s/\"$//"); if [ -n "$c" ]; then echo "$c"; exit 1; fi; echo no competing link client"#
    };
}

/// A CLI that onboarding installs in the background: missing is a failure,
/// "still installing" while the installer runs.
macro_rules! cli {
    ($bin:literal, $then:expr) => {
        dev!(concat!("if ! command -v ", $bin, " >/dev/null; then if [ -e /tmp/ptxp-clis.running ]; then echo ", $bin, " is still installing in the background; else echo ", $bin, " is not installed; fi; exit 1; fi; ", $then))
    };
}

/// The doctor row for a competing link client (a machine's own link, two computers).
pub const LINK_CLIENTS: &str = "Link clients";

/// The doctor row for this computer's link daemon running this build.
pub const LINK_BUILD: &str = "Link on this computer";

/// The doctor row for the box's link agent running another build than this computer.
pub const AGENT_BUILD: &str = "Link agent build";

/// The fix when the box runs an older or a newer build than this computer.
const FIX_OLDER: &str = "ptxp up   (installs this computer's build)";
const FIX_NEWER: &str = "ptxp update   (this computer gets the newest ptxp)";

/// Box vs this computer, by build: (ok, detail, fix). The same commit is
/// ok; an older box build is replaced by box setup; a newer one stays
/// (box setup never downgrades) and this computer should update.
pub fn compare_builds(what: &str, theirs: Option<&ptxp_api::build::Build>, ours: &ptxp_api::build::Build) -> (bool, String, &'static str) {
    let Some(t) = theirs else {
        return (false, format!("{what} says no version"), FIX_OLDER);
    };
    if t.same_commit(ours) || (ours.sha.is_none() && t.version == ours.version) {
        return (true, format!("{what} runs ptxp {}, this computer's build", t.label()), "");
    }
    if t.newer_than(ours) {
        (false, format!("{what} runs ptxp {}, newer than this computer's {}", t.label(), ours.label()), FIX_NEWER)
    } else {
        (false, format!("{what} runs ptxp {}, not this computer's {}", t.label(), ours.label()), FIX_OLDER)
    }
}

pub fn checks() -> Vec<Check> {
    let c = |name, script: &'static str, fix, kind| Check { name, script: script.into(), fix, kind };
    vec![
        c("Home volume", "mountpoint -q /home/dev || grep -q ' /home/dev ' /proc/mounts; echo mounted at /home/dev", "ptxp stop && ptxp up", None),
        c("User dev", concat!("test \"$(id -u dev)\" = 1000 && ", dev!("test -w ~ && echo uid 1000, home writable")), "ptxp up   (re-runs box setup)", None),
        c("Work disk", dev!("test -w /work && df -BG --output=avail,size /work | tail -1 | awk \"{ sub(/G/,\\\"\\\",\\$1); sub(/G/,\\\"\\\",\\$2); print \\$1 \\\" GB free of \\\" \\$2 \\\" GB\\\" }\""), "ptxp up   (re-runs box setup)", None),
        // The box cleans its disk by itself from 80 % and the disk grows at 90 %:
        // still past 90 % means nothing more was safe to remove, or it cannot grow.
        c("Disk room", DISK_ROOM, "ptxp doctor <box> --fix   (cleans finished worktrees, unused package caches and Docker cache now; never anything with work in it)", None),
        c("ptxp on the box", "/usr/local/bin/ptxp --version", "ptxp up   (installs it)", None),
        c("Box signed in", dev!("ptxp whoami -o json >/dev/null && echo the box has its own key"), "ptxp onboard --yes   (writes the box's key)", None),
        c(
            "Preinstalled",
            dev!("m=; for t in tmux zsh git gh aws node bun python3 uv claude codex opencode pi; do command -v $t >/dev/null || m=\"$m $t\"; done; if [ -n \"$m\" ]; then echo missing:$m; exit 1; fi; echo tmux zsh git gh aws node bun python uv and the agents"),
            "ptxp image --rebuild",
            None,
        ),
        // Each kind asks its provider (or its CLI's own status), not just whether a file arrived.
        c("Claude Code", dev!("o=$(claude auth status 2>&1); s=$?; if [ $s != 0 ] || echo \"$o\" | grep -q \"loggedIn.: *false\"; then echo not signed in; exit 1; fi; echo \"$o\" | grep -o \"email.: *.[^\\\"]*\" | head -1 | sed \"s/.*: *.//\"; echo signed in"), "on the box: claude auth login   (ptxp attach <box>)", Some(KindId::Claude)),
        // The login file itself, read for its shape and expiry only (never a
        // token): proves the Keychain login arrived without starting Claude.
        c("Claude login", CLAUDE_LOGIN, "ptxp doctor --fix   (moves the login from this computer's Keychain; else on the box: claude /login, once for every box)", Some(KindId::Claude)),
        // Agent configs naming this computer's home (/Users/<you>) or calling
        // macOS-only programs: file and program names only, never contents.
        c("Mac paths", MAC_PATHS, "ptxp doctor --fix   (rewrites /Users/<you> to /home/dev in place; macOS-only programs: ptxp local notify / copy / open)", None),
        c("Codex", dev!("o=$(codex login status 2>&1); s=$?; echo \"$o\" | head -1; exit $s"), "on the box: codex login   (ptxp attach <box>)", Some(KindId::Codex)),
        // opencode has no provider ping: its login and config, and the CLI that reads them.
        c("opencode", dev!("opencode --version >/dev/null 2>&1 && (test -s ~/.local/share/opencode/auth.json || test -d ~/.config/opencode) && echo login and config, opencode $(opencode --version 2>/dev/null | head -1)"), "on the box: opencode auth login   (ptxp attach <box>)", Some(KindId::Opencode)),
        c("pi", dev!("pi --version >/dev/null 2>&1 && test -d ~/.pi/agent && echo pi $(pi --version 2>/dev/null | head -1) with its config"), "ptxp onboard --yes --only pi", Some(KindId::Pi)),
        // The failure line too ("Failed to log in …"): a rejected token says why.
        c("GitHub", dev!("o=$(gh auth status 2>&1); s=$?; echo \"$o\" | grep -m1 -iE \"logged in|failed|invalid|not logged\"; exit $s"), "on the box: gh auth login   (ptxp attach <box>)", Some(KindId::Gh)),
        c("git identity", dev!("git config user.email"), "ptxp onboard --yes --only git", Some(KindId::Git)),
        c("AWS", dev!("aws sts get-caller-identity --query Arn --output text"), "on the box: aws sso login   (ptxp attach <box>)", Some(KindId::Aws)),
        c("Google Cloud", cli!("gcloud", "o=$(gcloud auth print-access-token 2>&1 >/dev/null); s=$?; if [ $s != 0 ]; then echo \"$o\" | grep -v \"^ *$\" | head -1; exit $s; fi; gcloud config get-value account 2>/dev/null"), "on the box: gcloud auth login   (ptxp attach <box>)", Some(KindId::Gcloud)),
        // A registry config without a login is not a failure; a login must answer.
        c("npm", dev!("if grep -q _authToken ~/.npmrc 2>/dev/null; then npm whoami; else echo registry config, no login; fi"), "on the box: npm login   (ptxp attach <box>)", Some(KindId::Npm)),
        c("Vercel", cli!("vercel", "vercel whoami 2>/dev/null | tail -1"), "on the box: vercel login   (ptxp attach <box>)", Some(KindId::Vercel)),
        c("Cloudflare", cli!("wrangler", "o=$(wrangler whoami 2>&1); if echo \"$o\" | grep -qi \"not authenticated\"; then echo not signed in; exit 1; fi; echo \"$o\" | grep -m1 -iE \"associated with|logged in\" || echo signed in"), "on the box: wrangler login   (ptxp attach <box>)", Some(KindId::Cloudflare)),
        c("Supabase", cli!("supabase", "o=$(supabase projects list 2>&1 >/dev/null); s=$?; if [ $s != 0 ]; then echo \"$o\" | grep -v \"^ *$\" | head -1; exit $s; fi; echo projects listed"), "on the box: supabase login   (ptxp attach <box>)", Some(KindId::Supabase)),
        c("Shell", dev!("test -f ~/.zsh_history -o -f ~/.zshrc.local && echo history and aliases"), "ptxp onboard --yes --only shell", Some(KindId::Shell)),
        c("Desktop", dev!("test -d ~/Desktop && echo $(ls ~/Desktop | wc -l) items"), "ptxp onboard --yes --only desktop", Some(KindId::Desktop)),
        // The managed SessionStart hook parses (a broken one stops Claude Code
        // from starting), opencode's instructions entry, a fresh ~/.pt/context.md.
        c("Agent context", dev!("ptxp skill check --only context"), "ptxp up   (re-runs box setup; ptxp agent refreshes the context)", None),
        c("Agent configs", dev!("ptxp skill check --only tokens"), "on the box: replace each named value with an env reference (${NAME}, {env:NAME}) and store it with ptxp move-secret --env", None),
        c("Link agent", "curl -s -o /dev/null -m 3 -w '%{http_code}\\n' http://127.0.0.1:47000/health | grep -q 200 && echo answering on :47000", "ptxp up   (re-runs setup, which starts it)", None),
        c("Your computer", dev!("ptxp local status -o json | grep -Eq \"connected.{1,3}true\" && echo connected"), "ptxp attach, or ptxp link <box> on your computer", None),
        // One computer's link, or several side by side; never a machine's own.
        c(LINK_CLIENTS, dev!(link_clients_sh!()), "never run ptxp attach or ptxp link on a machine: on the machine, ptxp link --stop; on your computer, ptxp attach", None),
    ]
}

/// The check row for the box's own disk.
pub const DISK_ROOM: &str = "df -Pk / | awk 'NR==2 { u = $3; a = $4; p = int((u * 100 + u + a - 1) / (u + a)); printf \"%d%% used, %.1f GB free\\n\", p, a / 1048576; exit (p >= 90) }'";

/// Agent configs on the box (under /home/dev) that may name the computer's home.
pub const AGENT_CONFIGS: &[&str] = &[
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude.json",
    ".codex/config.toml",
    ".config/opencode/opencode.json",
    ".config/opencode/opencode.jsonc",
    ".config/opencode/config.json",
    ".pi/agent/settings.json",
];

/// Programs only a Mac has, as a hook or command calls them.
pub const MACOS_ONLY: &str = "osascript|afplay|terminal-notifier|pbcopy|pbpaste|/Applications/|/opt/homebrew";

/// ~/.claude/.credentials.json: present, JSON, a token in it, its expiry (keys only).
const CLAUDE_LOGIN: &str = "f=/home/dev/.claude/.credentials.json; if [ ! -s $f ]; then echo no login file on the box; exit 1; fi; python3 -c \"import json,sys,time\ntry: d=json.load(open(sys.argv[1]))\nexcept Exception: print('the login file is not valid JSON'); sys.exit(1)\no=d.get('claudeAiOauth') or {}; e=o.get('expiresAt') or 0; ok=bool(o.get('accessToken') or o.get('refreshToken'))\nleft=(e/1000-time.time())/3600 if e else None\nprint(('signed in' if ok else 'the login file has no token') + ('' if left is None else ', expires in %dh' % left if left > 0 else ', renews from its refresh token' if o.get('refreshToken') else ', expired'))\nsys.exit(0 if ok and (left is None or left > 0 or o.get('refreshToken')) else 1)\" $f";

/// Which agent configs name /Users/… and which macOS-only programs they call.
const MAC_PATHS: &str = concat!(
    "H=/home/dev; u=; m=; for f in .claude/settings.json .claude/settings.local.json .claude.json .codex/config.toml .config/opencode/opencode.json .config/opencode/opencode.jsonc .config/opencode/config.json .pi/agent/settings.json; do ",
    "[ -f $H/$f ] || continue; grep -oE '/Users/[A-Za-z0-9._-]+' $H/$f | grep -qv '^/Users/Shared$' && u=\"$u ~/$f\"; ",
    "case $f in *settings*.json) m=\"$m $(grep -ohE 'osascript|afplay|terminal-notifier|pbcopy|pbpaste|/Applications/|/opt/homebrew' $H/$f | sort -u | tr '\\n' ' ')\" ;; esac; done; ",
    "m=$(echo $m | tr ' ' '\\n' | grep . | sort -u | tr '\\n' ' ' | sed 's/ $//'); ",
    "if [ -n \"$u\" ]; then echo \"/Users paths in$u${m:+; macOS-only: $m}\"; exit 1; fi; ",
    "if [ -n \"$(echo $m)\" ]; then echo \"hooks call macOS-only programs: $m\"; exit 1; fi; echo no /Users paths, no macOS-only hooks"
);

/// Box-side repairs, as dev (`$H`, default /home/dev): every agent config
/// naming a macOS home (`/Users/<name>`) rewritten to /home/dev in place
/// (idempotent: a file without one is not touched), and ptxp's own stray
/// manifest conflict copies removed. One line per change.
pub fn repair_script() -> String {
    let mut s = String::from("H=${H:-/home/dev}\n");
    s.push_str("for f in");
    for f in AGENT_CONFIGS {
        s.push(' ');
        s.push_str(f);
    }
    s.push_str(r#"; do
  p="$H/$f"
  [ -f "$p" ] && grep -oE '/Users/[A-Za-z0-9._-]+' "$p" | grep -qv '^/Users/Shared$' || continue
  b=$(cksum < "$p")
  perl -pi -e 's#/Users/(?!Shared(?:/|$))[A-Za-z0-9._-]+(?=[/"\x27\s:,;)\]}]|$)#/home/dev#g' "$p" && [ "$(cksum < "$p")" != "$b" ] && echo "rewrote ~/$f"
done
for f in "$H/.pt/manifest (conflict "*")".json; do [ -f "$f" ] && rm -f "$f" && echo "removed ~/.pt/${f##*/}"; done
true
"#);
    s
}

/// `ptxp doctor --fix`: the box-side repairs ([`repair_script`]) and, when
/// the Claude login is missing on the box, the login moved again from this
/// computer's Keychain (with the line that says what to click). What it did,
/// one line each; the checks are then run again by the caller.
pub async fn fix(ctx: &Ctx, b: &DevBox, failed: &[CheckResult]) -> anyhow::Result<Vec<String>> {
    let mut done = Vec::new();
    let r = exec::exec(ctx, b, &format!("runuser -u dev -- sh -c {}", exec::sh_quote(&repair_script())), Duration::from_secs(60)).await?;
    done.extend(r.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from));
    if failed.iter().any(|c| !c.ok && (c.check == "Claude login" || c.check == "Claude Code")) {
        done.push(move_claude_login(ctx).await);
    }
    if failed.iter().any(|c| !c.ok && c.check == "Disk room") {
        done.push(clean_now(ctx, b).await);
    }
    Ok(done)
}

/// One cleanup pass on the box now (as dev, the agent's own rules), or why not.
async fn clean_now(ctx: &Ctx, b: &DevBox) -> String {
    match exec::run_long(ctx, b, &exec::as_dev(&format!("{} cleanup", ptxp_api::spec::BOX_BIN)), &|_| {}, Duration::from_secs(1800)).await {
        Ok(r) if r.code == 0 || !r.stdout.trim().is_empty() => format!("disk: {}", r.stdout.lines().last().unwrap_or("").trim()),
        Ok(r) => format!("disk: not cleaned ({})", r.tail(200)),
        Err(e) => format!("disk: not cleaned ({e})"),
    }
}

/// The Claude login from the Keychain to the home (0600), or what to do instead.
async fn move_claude_login(ctx: &Ctx) -> String {
    use ptxp_move::collect::{keychain_read, KeychainRead};
    let service = "Claude Code-credentials";
    match tokio::task::spawn_blocking(move || keychain_read(service, None)).await.unwrap_or(KeychainRead::Missing) {
        KeychainRead::Value(v) => match crate::secrets::put_home_file(ctx, "/.claude/.credentials.json", v).await {
            Ok(()) => "Claude login: moved".into(),
            Err(e) => format!("Claude login: not moved ({e})"),
        },
        r => ptxp_move::home::login_note(KindId::Claude, service, &r).map(|n| n.line()).unwrap_or_else(|| "Claude login: none on this computer either: on the box run `claude /login` once (every box gets it)".into()),
    }
}

/// A port the check opens on the box for the localhost proof.
fn probe_port() -> u16 {
    let r = ptxp_api::util::rand_hex(2);
    41000 + (u16::from_str_radix(&r, 16).unwrap_or(0) % 4000)
}

/// How long one check on the box may take: past it, the row says it
/// stalled (a provider's CLI waiting on its network, the link's agent).
pub const CHECK_LIMIT_S: u64 = 20;

/// Checks that run at once (a small box never starts every provider's CLI
/// together).
pub const AT_ONCE: usize = 16;

/// How long the doctor may wait on the box for `n` checks: one check's
/// limit (and its KILL grace) per group of [`AT_ONCE`], and the exec's own.
pub fn box_budget(n: usize) -> Duration {
    Duration::from_secs(n.div_ceil(AT_ONCE).max(1) as u64 * (CHECK_LIMIT_S + 2) + 15)
}

/// The one script: each check, one `@@<i>\t<exit>\t<first line>` line per check.
pub fn script(cs: &[&Check]) -> String {
    script_with(cs, CHECK_LIMIT_S)
}

/// [`script`] with each check's limit. The checks run [`AT_ONCE`] at a
/// time, each into its own files (a check's stray child never holds up the
/// answer), so the script takes one check's limit per group, not the sum:
/// one after another, 25 s each, a broken link held `ptxp doctor` until it
/// was interrupted (2026-12-29). A check past its limit is `stalled`, by name.
pub fn script_with(cs: &[&Check], limit_s: u64) -> String {
    // A full disk (/tmp is on it) must not turn every row into "stalled".
    let mut s = String::from("D=$(mktemp -d \"${TMPDIR:-/tmp}/ptxp-doctor.XXXXXX\" 2>/dev/null || mktemp -d /dev/shm/ptxp-doctor.XXXXXX)\n");
    for (i, c) in cs.iter().enumerate() {
        s.push_str(&format!("(timeout -k 2 {limit_s} sh -c {} >\"$D/{i}.out\" 2>&1 </dev/null; echo $? >\"$D/{i}.c\") &\n", exec::sh_quote(&c.script)));
        if (i + 1) % AT_ONCE == 0 {
            s.push_str("wait\n");
        }
    }
    s.push_str("wait\n");
    s.push_str(&format!(
        "for i in {}; do c=$(cat \"$D/$i.c\" 2>/dev/null); o=$(grep -v '^$' \"$D/$i.out\" 2>/dev/null | head -n1 | cut -c1-160); case \"$c\" in 124|137|'') c=124; o=\"stalled: no answer in {limit_s} s${{o:+ (last: $o)}}\" ;; esac; printf '@@%s\\t%s\\t%s\\n' \"$i\" \"$c\" \"$o\"; done\nrm -rf \"$D\"\n",
        (0..cs.len()).map(|i| i.to_string()).collect::<Vec<_>>().join(" ")
    ));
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

/// How long the home's manifest (which kinds moved) may take to read.
const MANIFEST_WAIT: Duration = Duration::from_secs(10);

pub async fn run(ctx: &Ctx, b: &DevBox) -> anyhow::Result<Vec<CheckResult>> {
    // Unread in time: the checks every box has (the kinds' are left out).
    let manifest = async {
        match ptxp_api::volumes::Volume::get(&ctx.client, &b.home_volume()).await {
            Ok(v) => ptxp_move::manifest::read(&v).await.ok().flatten().map(|m| m.imported_kinds()).unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    };
    let moved: Vec<KindId> = tokio::time::timeout(MANIFEST_WAIT, manifest).await.unwrap_or_default();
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
    let (srv, r) = tokio::join!(server, exec::exec(ctx, b, &sc, box_budget(cs.len())));
    let r = r?;
    let port = port.filter(|_| srv.is_ok());
    let got = parse(&r.stdout);
    let mut out: Vec<CheckResult> = cs
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let (ok, detail) = got.iter().find(|g| g.0 == i).map(|g| (g.1, g.2.clone())).unwrap_or((false, "no answer".into()));
            let detail = if detail.is_empty() { if ok { "ok".into() } else { "failed, nothing printed".into() } } else { detail };
            CheckResult { check: c.name.into(), ok, detail, fix: if ok { String::new() } else { c.fix.replace("<box>", &b.name) } }
        })
        .collect();
    // The box's build against this computer's: by version and commit.
    let ours = ptxp_api::build::Build::this();
    if let Some(r) = out.iter_mut().find(|r| r.check == "ptxp on the box" && r.ok) {
        let (ok, detail, fix) = compare_builds("the box", ptxp_api::build::Build::parse_version_line(&r.detail).as_ref(), &ours);
        (r.ok, r.detail, r.fix) = (ok, detail, fix.to_string());
    }
    if let Some(a) = ptxp_link::table::read(&b.name).filter(|_| linked).and_then(|t| t.agent_build) {
        let theirs = ptxp_api::build::Build::parse_version_line(&format!("ptxp {a}"));
        let (ok, detail, fix) = compare_builds("its link agent", theirs.as_ref(), &ours);
        out.push(CheckResult { check: AGENT_BUILD.into(), ok, detail, fix: fix.to_string() });
    }
    out.extend(local_rows());
    if linked {
        let current = ptxp_link::daemon::is_current(&b.name);
        out.push(CheckResult {
            check: LINK_BUILD.into(),
            ok: current,
            detail: if current { "the link daemon runs this build".into() } else { "the link daemon runs an older build of ptxp".into() },
            fix: if current { String::new() } else { format!("ptxp link {}   (replaces it with this build)", b.name) },
        });
    }
    if let Some(c) = ptxp_link::table::read(&b.name).and_then(|t| t.competing) {
        out.push(CheckResult {
            check: format!("{LINK_CLIENTS} here"),
            ok: false,
            detail: c,
            fix: "never run ptxp attach or ptxp link on a machine (on it: ptxp link --stop); one computer's link per machine answers it".into(),
        });
    }
    out.push(match port {
        Some(p) => port_check(p).await,
        None => CheckResult {
            check: "Ports".into(),
            ok: false,
            detail: "the link is not running on this computer".into(),
            fix: format!("ptxp link {}   (attach starts it)", b.name),
        },
    });
    Ok(out)
}

/// A stage of `ptxp doctor` past its budget: one row that names it and
/// its fix, never a spinner until Ctrl-C (2026-12-29: interrupted after 28 s
/// with the link broken, nothing said which probe hung).
pub fn stalled(stage: &str, budget: Duration, fix: &str) -> CheckResult {
    CheckResult { check: stage.into(), ok: false, detail: format!("stalled: no answer in {} s", budget.as_secs()), fix: fix.into() }
}

/// `f` within `budget`, else [`stalled`] for `stage`.
pub async fn within<T>(stage: &str, budget: Duration, fix: &str, f: impl std::future::Future<Output = T>) -> Result<T, CheckResult> {
    tokio::time::timeout(budget, f).await.map_err(|_| stalled(stage, budget, fix))
}

/// `f` on a thread of its own, within `budget` (None past it). For the
/// blocking probes of this computer: a stuck one is left behind, never
/// waited for, and never holds up the process's exit.
pub fn off_thread<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static, budget: Duration) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(budget).ok()
}

/// The shell hook's block on this computer is not this build's.
pub const HOOK_ROW: &str = "Shell hook";
/// The skill's copies on this computer are not this build's.
pub const SKILL_ROW: &str = "Skill on this computer";

/// This computer's own upgrade path: the shell hook's block and the
/// skill's local copies are this build's (`ptxp` repairs both on its own).
pub fn local_rows() -> Vec<CheckResult> {
    let home = ptxp_api::paths::home();
    let hook_old = ptxp_term::hook::needs_update();
    let skill_old = crate::skill::stale(&home);
    vec![
        CheckResult {
            check: HOOK_ROW.into(),
            ok: !hook_old,
            detail: if hook_old { "an older build's block (ptxp moves it to the top and names this ptxp)".into() } else { match ptxp_term::hook::state() { ptxp_term::hook::HookState::Absent => "not installed", ptxp_term::hook::HookState::Off => "this build's block, off", ptxp_term::hook::HookState::On => "this build's block, at the top" }.to_string() },
            fix: if hook_old { "ptxp hook install".into() } else { String::new() },
        },
        CheckResult {
            check: SKILL_ROW.into(),
            ok: !skill_old,
            detail: if skill_old { "older or duplicate copies of the ptxp skill".into() } else { "current (or not installed here)".into() },
            fix: if skill_old { "ptxp skill install".into() } else { String::new() },
        },
    ]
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
        check: "Ports".into(),
        ok,
        detail: if ok { format!("box :{p} answered on localhost:{p} in {}", ptxp_ui::fmt_duration(t0.elapsed())) } else { format!("box :{p} did not reach localhost:{p}") },
        fix: if ok { String::new() } else { "ptxp link --stop && ptxp link   (restarts the link)".into() },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The row prints the agent's sentence and fails; quiet agents pass.
    #[test]
    fn the_link_clients_row_reads_the_agents_status() {
        let d = tempfile::tempdir().unwrap();
        let fake = d.path().join("ptxp");
        std::fs::write(&fake, "#!/bin/sh\ncat \"$FIXTURE\"\n").unwrap();
        std::fs::set_permissions(&fake, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        // Just written: a fork elsewhere in this process can hold it open for
        // writing for a moment (ETXTBSY, which the check's shell hides): it
        // runs once directly first.
        for _ in 0..100 {
            match std::process::Command::new(&fake).env("FIXTURE", "/dev/null").output() {
                Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => std::thread::sleep(Duration::from_millis(20)),
                _ => break,
            }
        }
        let run = |json: &str| {
            let f = d.path().join("status.json");
            std::fs::write(&f, json).unwrap();
            let path = format!("{}:{}", d.path().display(), std::env::var("PATH").unwrap_or_default());
            let o = std::process::Command::new("sh").arg("-c").arg(link_clients_sh!()).env("PATH", path).env("FIXTURE", &f).output().unwrap();
            (o.status.success(), String::from_utf8_lossy(&o.stdout).trim().to_string())
        };
        let c = "a link from main2 was refused 3 min ago: a machine never links a machine; stop it there (`ptxp link --stop`)";
        assert_eq!(run(&format!("{{\n  \"connected\": true,\n  \"competing\": \"{c}\"\n}}\n")), (false, c.to_string()));
        assert_eq!(run("{\n  \"connected\": true\n}\n"), (true, "no competing link client".to_string()));
        assert!(checks().iter().any(|c| c.name == LINK_CLIENTS && c.script.contains("runuser -l dev")));
    }

    #[test]
    fn the_disk_row_reads_df() {
        let o = std::process::Command::new("sh").arg("-c").arg(DISK_ROOM).output().unwrap();
        let line = String::from_utf8_lossy(&o.stdout).trim().to_string();
        let pct: u32 = line.split('%').next().unwrap().parse().unwrap_or_else(|_| panic!("{line}"));
        assert!(line.ends_with(" GB free") && line.contains("% used, "), "{line}");
        assert_eq!(o.status.success(), pct < crate::cleanup::AUTOGROW_AT_PCT, "{line}");
        let fix = checks().into_iter().find(|c| c.name == "Disk room").unwrap().fix;
        assert!(fix.starts_with("ptxp doctor <box> --fix"));
    }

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
            let o = std::process::Command::new("sh").arg("-n").arg("-c").arg(c.script.as_ref()).output().unwrap();
            assert!(o.status.success(), "{}: {}", c.name, String::from_utf8_lossy(&o.stderr));
        }
        assert_eq!(parse("@@0\t0\tok then\n@@1\t1\tmissing: pi\nnoise\n"), [(0, true, "ok then".into()), (1, false, "missing: pi".into())]);
    }

    /// The checks run at once and a stuck one is a row that says so: the
    /// whole script takes one check's limit, not the sum (one after another
    /// at 25 s each, `ptxp doctor` sat until Ctrl-C, 2026-12-29).
    #[cfg(target_os = "linux")]
    #[test]
    fn a_stuck_check_is_named_stalled_and_never_holds_the_others() {
        let fake = [
            Check { name: "stuck", script: "echo started; sleep 30".into(), fix: "", kind: None },
            Check { name: "also stuck", script: "sleep 30".into(), fix: "", kind: None },
            Check { name: "fine", script: "echo fine".into(), fix: "", kind: None },
        ];
        let cs: Vec<&Check> = fake.iter().collect();
        let t0 = Instant::now();
        let o = std::process::Command::new("sh").arg("-c").arg(script_with(&cs, 1)).output().unwrap();
        let took = t0.elapsed();
        assert_eq!(
            parse(&String::from_utf8_lossy(&o.stdout)),
            [(0, false, "stalled: no answer in 1 s (last: started)".into()), (1, false, "stalled: no answer in 1 s".into()), (2, true, "fine".into())]
        );
        assert!(took < Duration::from_secs(6), "one limit, not the sum: {took:?}");
    }

    /// Every check fits in two groups: the doctor waits on the box at most
    /// about a minute, whatever hangs there.
    #[test]
    fn the_box_checks_fit_two_groups() {
        assert!(checks().len() <= 2 * AT_ONCE, "{} checks", checks().len());
        assert!(box_budget(checks().len()) <= Duration::from_secs(60), "{:?}", box_budget(checks().len()));
        let fake: Vec<Check> = (0..AT_ONCE + 1).map(|_| Check { name: "x", script: "true".into(), fix: "", kind: None }).collect();
        let cs: Vec<&Check> = fake.iter().collect();
        assert_eq!(script_with(&cs, 1).matches("\nwait\n").count(), 2, "one wait per group");
    }

    /// A local stage past its budget is a row naming it, at the budget.
    #[tokio::test]
    async fn a_stage_past_its_budget_is_a_stalled_row() {
        let t0 = Instant::now();
        let r = within("Checks on main", Duration::from_secs(1), "ptxp restart main", std::future::pending::<()>()).await;
        assert!(t0.elapsed() < Duration::from_secs(3));
        let row = r.expect_err("stalled");
        assert_eq!((row.check.as_str(), row.ok, row.detail.as_str(), row.fix.as_str()), ("Checks on main", false, "stalled: no answer in 1 s", "ptxp restart main"));
        assert_eq!(within("x", Duration::from_secs(1), "", async { 7 }).await.ok(), Some(7));
    }

    #[test]
    fn a_stuck_local_probe_is_left_behind() {
        let t0 = Instant::now();
        assert_eq!(off_thread(|| std::thread::sleep(Duration::from_secs(30)), Duration::from_millis(100)), None);
        assert!(t0.elapsed() < Duration::from_secs(2));
        assert_eq!(off_thread(|| 5, Duration::from_secs(5)), Some(5));
    }

    #[test]
    fn each_check_line_reports_exit_and_first_line() {
        let fake = [Check { name: "a", script: "echo one; echo two".into(), fix: "", kind: None }, Check { name: "b", script: "echo nope; exit 3".into(), fix: "", kind: None }];
        let cs: Vec<&Check> = fake.iter().collect();
        // timeout(1) is GNU; run the script with a stand-in (`-k 2 <limit>`).
        let s = format!("timeout() {{ shift 3; \"$@\"; }}\n{}", script(&cs));
        let o = std::process::Command::new("sh").arg("-c").arg(&s).output().unwrap();
        assert_eq!(parse(&String::from_utf8_lossy(&o.stdout)), [(0, true, "one".into()), (1, false, "nope".into())]);
    }

    /// The repair rewrites every macOS home in the agent configs, once, and
    /// leaves the rest; the check names files and programs, never contents.
    #[test]
    fn mac_paths_are_found_and_rewritten_in_place() {
        if std::process::Command::new("perl").arg("-v").output().is_err() {
            return;
        }
        let h = tempfile::tempdir().unwrap();
        let w = |rel: &str, t: &str| {
            let p = h.path().join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, t).unwrap();
        };
        let settings = r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"/Users/markokraemer/.claude/hooks/herdr-agent-state.sh"}]}],"Stop":[{"hooks":[{"command":"afplay /System/Library/Sounds/Glass.aiff"}]}]},"statusLine":{"command":"bash /Users/markokraemer/bin/line"},"mcpServers":{"x":{"command":"/Users/markokraemer"}},"keep":"/Users/Shared/x /home/dev/y"}"#;
        w(".claude/settings.json", settings);
        w(".claude.json", r#"{"projects":{"/Users/markokraemer/Projects/kortix/suna":{}}}"#);
        w(".codex/config.toml", "[mcp_servers.a]\ncommand = '/Users/someone.else/bin/a'\n");
        w(".config/opencode/opencode.json", r#"{"instructions":["~/.pt/context.md"]}"#);
        w(".pt/manifest (conflict 2026-10-24 0857).json", "{}");
        let run = |s: &str| {
            let o = std::process::Command::new("sh").arg("-c").arg(s).env("H", h.path()).output().unwrap();
            (o.status.success(), String::from_utf8_lossy(&o.stdout).into_owned())
        };
        // The check, against the fixture home.
        let check = MAC_PATHS.replacen("H=/home/dev", &format!("H={}", h.path().display()), 1);
        let (ok, out) = run(&check);
        assert!(!ok && out.contains("~/.claude/settings.json") && out.contains("~/.claude.json") && out.contains("~/.codex/config.toml") && out.contains("afplay"), "{out}");
        assert!(!out.contains("herdr") && !out.contains("markokraemer"), "contents leaked: {out}");
        assert!(out.trim_end().ends_with("; macOS-only: afplay"), "{out}");
        let (ok, out) = run(&repair_script());
        assert!(ok, "{out}");
        assert_eq!(out.lines().filter(|l| l.starts_with("rewrote")).count(), 3, "{out}");
        assert!(out.contains("removed ~/.pt/manifest (conflict 2026-10-24 0857).json"));
        let s = std::fs::read_to_string(h.path().join(".claude/settings.json")).unwrap();
        assert!(s.contains(r#""command":"/home/dev/.claude/hooks/herdr-agent-state.sh""#) && s.contains("bash /home/dev/bin/line") && s.contains(r#""command":"/home/dev"}"#), "{s}");
        assert!(s.contains("/Users/Shared/x") && s.contains("afplay"), "{s}");
        assert_eq!(std::fs::read_to_string(h.path().join(".claude.json")).unwrap(), r#"{"projects":{"/home/dev/Projects/kortix/suna":{}}}"#);
        assert!(std::fs::read_to_string(h.path().join(".codex/config.toml")).unwrap().contains("'/home/dev/bin/a'"));
        // Idempotent: nothing left to change.
        let (_, again) = run(&repair_script());
        assert_eq!(again.trim(), "");
        // Only the macOS-only program is left to report.
        let (ok, out) = run(&check);
        assert!(!ok && out.starts_with("hooks call macOS-only programs: afplay"), "{out}");
    }

    /// The login check reads keys and expiry only: never a token on stdout.
    #[test]
    fn the_claude_login_check_never_prints_a_token() {
        if !std::path::Path::new("/usr/bin/python3").exists() && std::process::Command::new("python3").arg("-V").output().is_err() {
            return;
        }
        let h = tempfile::tempdir().unwrap();
        let f = h.path().join(".claude/.credentials.json");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        let script = CLAUDE_LOGIN.replacen("f=/home/dev/.claude/.credentials.json", &format!("f={}", f.display()), 1);
        let run = || {
            let o = std::process::Command::new("sh").arg("-c").arg(&script).output().unwrap();
            (o.status.success(), String::from_utf8_lossy(&o.stdout).trim().to_string())
        };
        assert_eq!(run(), (false, "no login file on the box".into()));
        let later = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64) + 5 * 3_600_000 + 60_000;
        std::fs::write(&f, format!(r#"{{"claudeAiOauth":{{"accessToken":"sk-ant-oat-SECRET","refreshToken":"sk-ant-ort-SECRET","expiresAt":{later}}}}}"#)).unwrap();
        let (ok, out) = run();
        assert!(ok && out == "signed in, expires in 5h", "{out}");
        std::fs::write(&f, r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat-SECRET","refreshToken":"sk-ant-ort-SECRET","expiresAt":1000}}"#).unwrap();
        assert_eq!(run(), (true, "signed in, renews from its refresh token".into()));
        std::fs::write(&f, r#"{"claudeAiOauth":{}}"#).unwrap();
        assert_eq!(run(), (false, "the login file has no token".into()));
        std::fs::write(&f, "not json").unwrap();
        assert_eq!(run(), (false, "the login file is not valid JSON".into()));
    }

    /// The box's ptxp and its link agent against this computer's build.
    #[test]
    fn the_box_build_is_compared_with_this_computers() {
        use ptxp_api::build::Build;
        let ours = Build { version: "0.2.3790".into(), sha: Some("808b1984b6c3aa00bb11cc22dd33ee44ff556677".into()) };
        let line = |l: &str| Build::parse_version_line(l);
        let (ok, d, _) = compare_builds("the box", line("ptxp 0.2.3790 (808b1984b6c3, x86_64-linux)").as_ref(), &ours);
        assert!(ok, "{d}");
        let (ok, d, fix) = compare_builds("the box", line("ptxp 0.1.1 (x86_64-linux)").as_ref(), &ours);
        assert!(!ok && d.contains("not this computer's 0.2.3790") && fix.starts_with("ptxp up"), "{d}");
        let (ok, d, fix) = compare_builds("its link agent", line("ptxp 0.2.3801 (aaaaaaaaaaaa)").as_ref(), &ours);
        assert!(!ok && d.contains("newer than this computer's") && fix.starts_with("ptxp update"), "{d}");
        let (ok, _, _) = compare_builds("the box", None, &ours);
        assert!(!ok);
        // The agent's hello reads back through the same parser.
        assert!(line(&format!("ptxp {}", ours.label())).is_some_and(|b| b.same_commit(&ours)));
    }

    #[test]
    fn every_kind_is_proven() {
        let all = checks();
        for k in KindId::ALL {
            assert!(all.iter().any(|c| c.kind == Some(k)), "no doctor check for {}", k.as_str());
        }
    }
}
