//! `ptxp verify [--fix]` and `ptxp upgrade` (docs/internal/ptxp.md
//! "Convergence", R29): a box checked the way the user will use it, and
//! repaired until it works or only the user can solve what is left.
//!
//! The checks: [`crate::doctor`]'s (agents signed in, credentials proven,
//! configs free of /Users paths, the link), the box's own (image rev, Docker,
//! the macOS shims, the image's tools), and every moved repo's dev flow
//! (the pinned package manager on PATH there, a frozen install that cannot
//! wipe `node_modules`, the repo's preflight and services, its dev server
//! answering, its fastest test) from `ptxp/verify/<repo>.toml` recipes plus
//! generic detection. Each failure carries a repair or a named user action.
//! `--fix` runs the repairs and checks again only what failed, at most
//! [`MAX_ROUNDS`] rounds; onboarding runs it before it says done.

use crate::doctor::{self, CheckResult};
use crate::ui::Ui;
use ptxp_api::boxes::DevBox;
use ptxp_api::{exec, Ctx};
use ptxp_ui::Sink;
use serde::Deserialize;
use std::time::{Duration, Instant};

pub const MAX_ROUNDS: u32 = 5;

/// The author's repos (docs/internal/ptxp-devflow-kortix.md), by file name.
pub const RECIPES: &[(&str, &str)] = &[
    ("suna", include_str!("../../../verify/suna.toml")),
    ("platinum", include_str!("../../../verify/platinum.toml")),
    ("company", include_str!("../../../verify/company.toml")),
];

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Recipe {
    /// A repo's name, or `owner/name` found in its remote.
    #[serde(default, rename = "match")]
    pub matches: Vec<String>,
    #[serde(default)]
    pub check: Vec<RecipeCheck>,
    pub dev: Option<DevServer>,
    pub test: Option<RecipeTest>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RecipeCheck {
    pub name: String,
    pub run: String,
    pub repair: Option<String>,
    pub action: Option<String>,
    pub timeout: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DevServer {
    pub start: String,
    pub url: String,
    pub timeout: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RecipeTest {
    pub run: String,
    pub timeout: Option<u64>,
}

/// The recipe for a moved repo: its name, or `owner/name` in its remote.
pub fn recipe_for(name: &str, remote: Option<&str>) -> Option<Recipe> {
    let remote = remote.unwrap_or("").trim_end_matches(".git");
    RECIPES.iter().filter_map(|(_, t)| toml::from_str::<Recipe>(t).ok()).find(|r| {
        r.matches.iter().any(|m| if m.contains('/') { remote.ends_with(m.as_str()) } else { m == name })
    })
}

/// What fixes a failed check.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Repair {
    /// A script on the box, as root.
    Sh(String),
    /// `ptxp upgrade`: the image script again, then box setup.
    Upgrade,
    /// Box setup again (shims, the link agent, dockerd).
    Setup,
    /// The box's daemons (dockerd, the link agent) started through
    /// [`exec::spawn`], then dockerd waited for: a daemon started inside a
    /// plain exec is reaped when that exec answers.
    Daemons,
    /// [`doctor::fix`]: config paths, the Claude login, stray ptxp files.
    Doctor,
    /// The link daemon here (re)started on this build, then waited for
    /// until the box sees it connected.
    Link,
    /// This computer's hook block and skill copies brought to this build.
    Local,
    /// The box key on the home (minted again when missing or dead), then
    /// the box's private mount of the home pulled so it sees it.
    BoxKey,
    /// Every box's home mount brought to the head (`crate::fresh`).
    Fresh,
}

#[derive(Clone, Debug)]
pub struct VCheck {
    /// `box`, or the repo's name.
    pub scope: String,
    pub name: String,
    /// As root; exit 0 = ok, the last line printed = the detail.
    pub script: String,
    pub timeout: u64,
    pub repair: Option<Repair>,
    /// What the user does when there is no repair, or it did not help.
    pub action: String,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Row {
    pub scope: String,
    pub check: String,
    pub ok: bool,
    pub detail: String,
    /// What `--fix` did for it, one line each.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub repaired: Vec<String>,
    /// Left for the user (failed rows only).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub action: String,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Report {
    #[serde(rename = "box")]
    pub box_name: String,
    pub ok: bool,
    pub rounds: u32,
    pub rows: Vec<Row>,
    pub ms: u64,
    /// Ports the moved repos serve that a process on this computer holds:
    /// the link shifts the box's to another local port unless that one stops.
    /// A note, not a failure (the plan lists the same before a move).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub port_collisions: Vec<crate::onboard::PortCollision>,
}

impl Report {
    /// The failed rows' actions, once each: what only the user can do.
    pub fn user_actions(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for r in self.rows.iter().filter(|r| !r.ok && !r.action.is_empty()) {
            let a = format!("{}: {}", if r.scope == "box" { r.check.clone() } else { format!("{} {}", r.scope, r.check) }, r.action);
            if !out.contains(&a) {
                out.push(a);
            }
        }
        out
    }
}

/// `cmd` as dev in a login shell (the box's PATH), in `dir` when given.
fn as_dev_in(dir: Option<&str>, cmd: &str) -> String {
    match dir {
        Some(d) => exec::as_dev(&format!("cd {} 2>/dev/null || {{ echo {} is not on this box; exit 1; }}\n{cmd}", exec::sh_quote(d), exec::sh_quote(d))),
        None => exec::as_dev(cmd),
    }
}

/// The box's own checks.
pub fn box_checks() -> Vec<VCheck> {
    let rev = ptxp_api::spec::IMAGE_REV;
    let c = |name: &str, script: String, repair: Option<Repair>, action: &str| VCheck { scope: "box".into(), name: name.into(), script, timeout: 30, repair, action: action.into() };
    vec![
        c(
            "Image",
            format!("r=$(cat /etc/pt-experience/rev 2>/dev/null); if [ \"$r\" = {rev} ]; then echo image rev $r; else echo \"image rev ${{r:-unknown}}, current is {rev}\"; exit 1; fi"),
            Some(Repair::Upgrade),
            "ptxp upgrade",
        ),
        c(
            "Docker",
            as_dev_in(None, "if docker info >/dev/null 2>&1; then echo Docker answers as dev; else pgrep -x dockerd >/dev/null && echo dockerd runs but does not answer dev || echo dockerd is not running; exit 1; fi"),
            Some(Repair::Daemons),
            "a box whose kernel cannot run Docker needs the current image: ptxp image --rebuild, then a new box (ptxp new)",
        ),
        c(
            "Mac shims",
            as_dev_in(None, "m=; for t in open xdg-open pbcopy pbpaste security pt-open; do command -v $t >/dev/null 2>&1 || m=\"$m $t\"; done; if [ -n \"$m\" ]; then echo missing:$m; exit 1; fi; echo open, xdg-open, pbcopy, pbpaste, security reach your computer"),
            Some(Repair::Setup),
            "ptxp up   (re-runs box setup, which writes them)",
        ),
        c(
            "Image tools",
            as_dev_in(None, "m=; for t in cloudflared gitleaks dotenvx pt-postgres corepack mise; do command -v $t >/dev/null 2>&1 || m=\"$m $t\"; done; if [ -n \"$m\" ]; then echo missing:$m; exit 1; fi; echo cloudflared, gitleaks, dotenvx, pt-postgres, corepack, mise"),
            Some(Repair::Upgrade),
            "ptxp upgrade",
        ),
    ]
}

/// The pinned package manager (`packageManager`), as the repo reads it.
const PM: &str = r#"pm=$(python3 -c "import json;print(json.load(open('package.json')).get('packageManager',''))" 2>/dev/null); tool=${pm%%@*}; want=${pm#*@}; want=${want%%+*}"#;

/// One moved repo's checks: generic detection, then its recipe.
pub fn repo_checks(name: &str, dest: &str, remote: Option<&str>) -> Vec<VCheck> {
    repo_checks_as(name, name, dest, remote, true)
}

/// [`repo_checks`] under `scope` (the name, or the box path when two moved
/// repos share a name). `full`: the install, preflight, recipe, dev server
/// and test; otherwise only the cheap pins (package manager, node), for
/// worktrees and the many repos past the first few without a recipe.
pub fn repo_checks_as(scope: &str, name: &str, dest: &str, remote: Option<&str>, full: bool) -> Vec<VCheck> {
    let d = Some(dest);
    let c = |check: &str, cmd: String, timeout: u64, repair: Option<String>, action: String| VCheck {
        scope: scope.into(),
        name: check.into(),
        script: as_dev_in(d, &cmd),
        timeout,
        repair: repair.map(|r| Repair::Sh(as_dev_in(d, &r))),
        action,
    };
    let mut out = vec![
        c(
            "package manager",
            format!("[ -f package.json ] || {{ echo no package.json; exit 0; }}\n{PM}\n[ -n \"$pm\" ] || {{ echo no packageManager pin; exit 0; }}\nhave=$($tool -v 2>/dev/null | tail -n1)\nif [ \"$have\" = \"$want\" ]; then echo \"$tool $have, as pinned\"; else echo \"$tool on PATH here is ${{have:-missing}}, the repo pins $want\"; exit 1; fi"),
            60,
            // corepack's shim first, no other copy (mise's) in front of it.
            Some(format!("{PM}\ncase $tool in pnpm|yarn) ;; *) exit 1 ;; esac\ncorepack enable --install-directory /opt/pt/npm/bin $tool && {{ mise uninstall --all $tool >/dev/null 2>&1; mise reshim >/dev/null 2>&1; true; }} && corepack install >/dev/null && echo \"$tool $want through corepack\"")),
            "on the box, in the repo: corepack enable pnpm && corepack install".into(),
        ),
        c(
            "node",
            "[ -f .nvmrc ] || { echo no .nvmrc; exit 0; }; want=$(tr -d 'v \\n' < .nvmrc | cut -d. -f1); have=$(node -v 2>/dev/null | tr -d v | cut -d. -f1); if [ \"$have\" = \"$want\" ]; then echo node $have, as .nvmrc says; else echo node ${have:-missing} here, .nvmrc says $want; exit 1; fi".into(),
            60,
            Some("mise install --yes >/dev/null 2>&1; mise reshim >/dev/null 2>&1; node -v".into()),
            "on the box, in the repo: mise install".into(),
        ),
        c(
            "install",
            // Never a wipe: a node_modules another pnpm major made is refused
            // before the install, and pnpm without a terminal aborts rather
            // than purge (confirm-modules-purge).
            "if [ -f pnpm-lock.yaml ]; then\n  m=node_modules/.modules.yaml; got=$(sed -n 's/^packageManager: *pnpm@//p' $m 2>/dev/null | head -n1); have=$(pnpm -v 2>/dev/null | tail -n1)\n  if [ -n \"$got\" ] && [ \"${got%%.*}\" != \"${have%%.*}\" ]; then echo \"node_modules is from pnpm $got: pnpm $have would wipe it (the package manager check fixes the pin)\"; exit 1; fi\n  out=$(pnpm install --frozen-lockfile --config.confirm-modules-purge=true </dev/null 2>&1); c=$?\nelif [ -f bun.lock ] || [ -f bun.lockb ]; then out=$(bun install --frozen-lockfile </dev/null 2>&1); c=$?\nelif [ -f yarn.lock ]; then out=$(yarn install --immutable </dev/null 2>&1); c=$?\nelse echo no lockfile at the top; exit 0; fi\nprintf '%s\\n' \"$out\" | grep -v '^ *$' | tail -n1\nexit $c".to_string(),
            900,
            None,
            "on the box, in the repo: the install it names (ptxp attach)".into(),
        ),
    ];
    if !full {
        out.retain(|c| c.name != "install");
        return out;
    }
    let recipe = recipe_for(name, remote);
    match &recipe {
        Some(r) => {
            for k in &r.check {
                out.push(c(&k.name, k.run.clone(), k.timeout.unwrap_or(120), k.repair.clone(), k.action.clone().unwrap_or_else(|| format!("on the box, in the repo: {}", k.repair.as_deref().unwrap_or(&k.run)))));
            }
        }
        // A repo's own preflight, when it has one.
        None => out.push(c(
            "preflight",
            format!("[ -f package.json ] || {{ echo no package.json; exit 0; }}\n{PM}\nfor s in doctor check; do if python3 -c \"import json,sys;sys.exit(0 if '$s' in json.load(open('package.json')).get('scripts',{{}}) else 1)\" 2>/dev/null; then out=$(${{tool:-npm}} run $s </dev/null 2>&1); c=$?; printf '%s\\n' \"$out\" | grep -v '^ *$' | tail -n1; exit $c; fi; done; echo no doctor or check script"),
            300,
            None,
            "on the box, in the repo: its doctor/check script".into(),
        )),
    }
    if let Some(dev) = recipe.as_ref().and_then(|r| r.dev.clone()) {
        let t = dev.timeout.unwrap_or(180);
        let log = dev_log(scope);
        out.push(c(DEV_SERVER, dev_script(&log, &dev.start, &dev.url, t), t + 30, None, format!("on the box, in the repo: {} (log: {log})", dev.start)));
    }
    if let Some(test) = recipe.as_ref().and_then(|r| r.test.clone()) {
        out.push(c("fastest test", format!("out=$({} </dev/null 2>&1); c=$?; printf '%s\\n' \"$out\" | grep -v '^ *$' | tail -n1; exit $c", test.run), test.timeout.unwrap_or(300), None, format!("on the box, in the repo: {}", test.run)));
    }
    out
}

/// The check that starts a dev server: one at a time across repos (two
/// repos' servers may want one port: platinum's API and suna's web, :3000).
pub const DEV_SERVER: &str = "dev server";

/// `/tmp/ptxp-verify-<scope>-dev.log`, the scope made a file name.
fn dev_log(scope: &str) -> String {
    let n: String = scope.trim_start_matches('/').chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    format!("/tmp/ptxp-verify-{n}-dev.log")
}

/// The dev server answering `url`: already (only when what answers runs
/// from this repo: another repo's server on the port is not this one), or
/// started for the proof and stopped after it (its whole process group).
fn dev_script(log: &str, start: &str, url: &str, t: u64) -> String {
    format!(
        "u={u}; port=$(printf %s \"$u\" | sed -nE 's#^[a-z]+://[^/:]+:([0-9]+).*#\\1#p')\n\
         if curl -fsS -m 3 -o /dev/null \"$u\"; then\n\
         pid=$(ss -ltnpH \"sport = :$port\" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n1 | cut -d= -f2); cwd=$( [ -n \"$pid\" ] && readlink /proc/$pid/cwd 2>/dev/null)\n\
         case \"$cwd\" in \"\"|\"$PWD\"|\"$PWD\"/*) echo \"$u answers (already running)\"; exit 0 ;; *) echo \"port $port answers from $cwd, not this repo: stop that server first\"; exit 1 ;; esac\n\
         fi\n\
         setsid sh -c {s} >{log} 2>&1 </dev/null & p=$!\n\
         stop() {{ kill -TERM -$p 2>/dev/null; j=0; while [ $j -lt 20 ] && kill -0 -$p 2>/dev/null; do sleep 0.5; j=$((j+1)); done; kill -KILL -$p 2>/dev/null; true; }}\n\
         i=0; while [ $i -lt {t} ]; do\n\
         if curl -fsS -m 3 -o /dev/null \"$u\"; then echo \"$u answered after ${{i}}s\"; stop; exit 0; fi\n\
         kill -0 $p 2>/dev/null || {{ echo \"the dev server exited: $(grep -v '^ *$' {log} | tail -n1 | cut -c1-120)\"; stop; exit 1; }}\n\
         sleep 3; i=$((i+3)); done\n\
         echo \"$u did not answer in {t}s (log: {log})\"; stop; exit 1",
        u = exec::sh_quote(url),
        s = exec::sh_quote(start),
    )
}

/// One `@@<i>\t<exit>\t<last line>` line per check ([`doctor::parse`] reads them).
pub fn script(cs: &[&VCheck]) -> String {
    let mut s = String::new();
    for (i, c) in cs.iter().enumerate() {
        s.push_str(&format!(
            "out=$(timeout {t} sh -c {q} 2>&1 </dev/null); c=$?; printf '@@{i}\\t%s\\t' \"$c\"; printf '%s\\n' \"$out\" | grep -v '^ *$' | tail -n1 | cut -c1-200; echo\n",
            t = c.timeout,
            q = exec::sh_quote(&c.script)
        ));
    }
    s
}

async fn run_batch(ctx: &Ctx, b: &DevBox, cs: &[&VCheck]) -> Vec<(bool, String)> {
    if cs.is_empty() {
        return Vec::new();
    }
    let total: u64 = cs.iter().map(|c| c.timeout).sum::<u64>() + 60;
    let got = match exec::run_long(ctx, b, &script(cs), &|_| {}, Duration::from_secs(total.min(3600))).await {
        Ok(r) => doctor::parse(&r.stdout),
        Err(e) => return cs.iter().map(|_| (false, format!("the box did not answer: {e}"))).collect(),
    };
    (0..cs.len())
        .map(|i| match got.iter().find(|g| g.0 == i) {
            Some((_, ok, d)) => (*ok, if d.is_empty() { if *ok { "ok".into() } else { "failed, nothing printed".into() } } else { d.clone() }),
            None => (false, "no answer".into()),
        })
        .collect()
}

/// A doctor row's repair.
fn doctor_repair(check: &str) -> Option<Repair> {
    match check {
        "Claude login" | "Claude Code" | "Mac paths" => Some(Repair::Doctor),
        "ptxp on the box" | "User dev" | "Agent context" | "Link agent" | "Home volume" => Some(Repair::Setup),
        "Preinstalled" => Some(Repair::Upgrade),
        "Your computer" | "Ports" | doctor::LINK_BUILD => Some(Repair::Link),
        doctor::AGENT_BUILD => Some(Repair::Setup),
        doctor::HOOK_ROW | doctor::SKILL_ROW => Some(Repair::Local),
        "Box signed in" => Some(Repair::BoxKey),
        crate::fresh::ROW => Some(Repair::Fresh),
        _ => None,
    }
}

/// Repo batches checked at once (each is an install, a preflight, tests:
/// a hundred at once would starve the box and time out).
pub const REPOS_AT_ONCE: usize = 3;
/// Repos without a recipe that get the full checks; the rest get the cheap ones.
pub const FULL_GENERIC: usize = 4;
/// How long verify waits for onboarding's background jobs (`PTXP_VERIFY_WAIT_S`).
pub const BACKGROUND_WAIT_S: u64 = 900;

/// One batch's check indexes and their (ok, detail).
type Batch = (Vec<usize>, Vec<(bool, String)>);

/// A moved repo as verify checks it.
#[derive(Clone, Debug, PartialEq)]
pub struct MovedRepo {
    pub name: String,
    pub dest: String,
    pub remote: Option<String>,
    pub worktree: bool,
}

/// The moved repos on `b`.
async fn moved_repos(ctx: &Ctx, b: &DevBox) -> Vec<MovedRepo> {
    let Ok(v) = ptxp_api::volumes::Volume::get(&ctx.client, &b.home_volume()).await else { return Vec::new() };
    let m = ptxp_move::manifest::read(&v).await.ok().flatten().unwrap_or_default();
    m.repos.into_iter().filter(|r| r.box_name == b.name && !r.dest.is_empty()).map(|r| MovedRepo { name: r.name, dest: r.dest, remote: r.remote, worktree: r.worktree_of.is_some() }).collect()
}

/// The marker [`port_script`] prints before each file: `@@ptxp-port <repo index> <file>`.
const PORT_MARK: &str = "@@ptxp-port ";

/// One exec that prints the files [`ptxp_link::holder::repo_ports`] reads,
/// for every moved main repo (a worktree serves its main repo's ports).
pub fn port_script(repos: &[MovedRepo]) -> String {
    let files: Vec<String> = ptxp_link::holder::port_files().map(exec::sh_quote).collect();
    let mut s = String::new();
    for (i, r) in repos.iter().enumerate().filter(|(_, r)| !r.worktree) {
        s.push_str(&format!("for f in {}; do [ -f {}/\"$f\" ] && {{ printf '\\n{PORT_MARK}{i} %s\\n' \"$f\"; head -c 262144 {}/\"$f\"; }}; done\n", files.join(" "), exec::sh_quote(&r.dest), exec::sh_quote(&r.dest)));
    }
    s.push_str("exit 0\n");
    s
}

/// [`port_script`]'s answer as port → the repos (by name) that serve it.
pub fn repo_ports_on_box(repos: &[MovedRepo], out: &str) -> std::collections::BTreeMap<u16, Vec<String>> {
    let mut files: std::collections::HashMap<(usize, String), String> = Default::default();
    let mut cur: Option<(usize, String)> = None;
    for line in out.split('\n') {
        if let Some((i, f)) = line.strip_prefix(PORT_MARK).and_then(|r| r.split_once(' ')) {
            cur = i.parse().ok().map(|i| (i, f.to_string()));
            if let Some(k) = &cur {
                files.entry(k.clone()).or_default();
            }
            continue;
        }
        if let Some(k) = &cur {
            let t = files.entry(k.clone()).or_default();
            t.push_str(line);
            t.push('\n');
        }
    }
    let mut by_port: std::collections::BTreeMap<u16, Vec<String>> = Default::default();
    for (i, r) in repos.iter().enumerate().filter(|(_, r)| !r.worktree) {
        for p in ptxp_link::holder::repo_ports_from(|f| files.get(&(i, f.to_string())).cloned()) {
            let v = by_port.entry(p).or_default();
            if !v.contains(&r.name) {
                v.push(r.name.clone());
            }
        }
    }
    by_port
}

/// `5432 (suna): postgres (pid 812) has it here; …`: one collision, as verify prints it.
pub fn collision_line(c: &crate::onboard::PortCollision) -> String {
    let who = c.holder.clone().unwrap_or_else(|| "another user's process".into());
    let stop = c.stop.as_ref().map(|s| format!(" (`{s}`)")).unwrap_or_default();
    format!("port {} ({}): {who} has it here; the box's is shifted to another local port unless it is stopped{stop}", c.port, c.repos.join(", "))
}

/// The moved repos' ports that something on this computer listens on (none
/// on a box: its ports are not forwarded anywhere from there).
async fn local_port_collisions(ctx: &Ctx, b: &DevBox, repos: &[MovedRepo]) -> Vec<crate::onboard::PortCollision> {
    if crate::autopilot::on_box() || repos.iter().all(|r| r.worktree) {
        return Vec::new();
    }
    let Ok(r) = exec::exec(ctx, b, &port_script(repos), Duration::from_secs(30)).await else { return Vec::new() };
    let by_port = repo_ports_on_box(repos, &r.stdout);
    tokio::task::spawn_blocking(move || crate::onboard::collisions_by_port(by_port)).await.unwrap_or_default()
}

/// Every repo's checks: scoped by name (by box path when two share one);
/// full for main repos with a recipe and the first [`FULL_GENERIC`] others,
/// the cheap pins for worktrees and the rest. `busy`: the background jobs
/// that set the repos up still run, so no repo check runs (each would race
/// them: a second install in one node_modules, Supabase stopped mid-schema);
/// their rows say so instead.
pub fn plan_repo_checks(repos: &[MovedRepo], busy: &[String]) -> (Vec<VCheck>, Vec<Row>) {
    let scope = |r: &MovedRepo| if repos.iter().filter(|o| o.name == r.name).count() > 1 { r.dest.clone() } else { r.name.clone() };
    if !busy.is_empty() {
        let rows = repos
            .iter()
            .filter(|r| !r.worktree)
            .map(|r| Row {
                scope: scope(r),
                check: "repo checks".into(),
                ok: false,
                detail: format!("not run: {} still setting up in the background", busy.join(" and ")),
                repaired: Vec::new(),
                action: format!("ptxp verify --fix again once it is done (log: {})", ptxp_move::repos::PREPARE_LOG),
            })
            .collect();
        return (Vec::new(), rows);
    }
    let mut generic = 0;
    let mut out = Vec::new();
    for r in repos {
        let recipe = recipe_for(&r.name, r.remote.as_deref()).is_some();
        let full = !r.worktree && (recipe || {
            generic += 1;
            generic <= FULL_GENERIC
        });
        out.extend(repo_checks_as(&scope(r), &r.name, &r.dest, r.remote.as_deref(), full));
    }
    (out, Vec::new())
}

/// Background jobs a move leaves on the box: (marker, what).
const BACKGROUND: &[(&str, &str)] = &[(ptxp_move::repos::PREPARE_MARKER, "local services"), (ptxp_move::repos::WORKTREE_MARKER, "worktrees")];

/// As root: each background job still running, one `what` per line. A
/// marker holds its job's pid (alive = running); an older box's empty
/// marker counts while it is under 30 minutes old.
pub fn busy_script() -> String {
    let mut s = String::new();
    for (m, what) in BACKGROUND {
        s.push_str(&format!(
            "m={m}; if [ -e \"$m\" ]; then p=$(tr -dc 0-9 < \"$m\" 2>/dev/null); if [ -n \"$p\" ]; then kill -0 \"$p\" 2>/dev/null && echo {w}; elif [ -n \"$(find \"$m\" -mmin -30 2>/dev/null)\" ]; then echo {w}; fi; fi\n",
            m = exec::sh_quote(m),
            w = exec::sh_quote(what)
        ));
    }
    s.push_str("true\n");
    s
}

/// Waits (a task line, at most `PTXP_VERIFY_WAIT_S`, default 15 min) while
/// onboarding's prepare and worktree jobs run. What still runs after that.
async fn wait_background(ctx: &Ctx, b: &DevBox, ui: &Ui) -> Vec<String> {
    let cap = std::env::var("PTXP_VERIFY_WAIT_S").ok().and_then(|v| v.parse().ok()).unwrap_or(BACKGROUND_WAIT_S);
    let t0 = Instant::now();
    let mut tk: Option<crate::ui::Tk> = None;
    loop {
        let busy: Vec<String> = match exec::exec(ctx, b, &busy_script(), Duration::from_secs(30)).await {
            Ok(r) => r.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect(),
            Err(_) => Vec::new(),
        };
        if busy.is_empty() {
            if let Some(t) = &tk {
                t.ok(Some(&format!("done after {}", ptxp_ui::fmt_duration(t0.elapsed()))));
            }
            return busy;
        }
        let t = tk.get_or_insert_with(|| ui.task("Waiting for the background setup"));
        if t0.elapsed().as_secs() >= cap {
            t.warn(&format!("{} still setting up after {}", busy.join(" and "), ptxp_ui::fmt_duration(t0.elapsed())));
            return busy;
        }
        t.set(&format!("{} setting up ({}, {})", busy.join(" and "), ptxp_move::repos::PREPARE_LOG, ptxp_ui::fmt_duration(t0.elapsed())));
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

/// The link daemon for `b` on this build, and the box seeing it connected
/// (at most `wait`). True when connected.
pub async fn ensure_linked(ctx: &Ctx, b: &DevBox, wait: Duration) -> bool {
    if std::env::var("PT_LINK").as_deref() == Ok("0") {
        return false;
    }
    let _ = ptxp_link::daemon::ensure(&b.name);
    let t0 = Instant::now();
    let probe = exec::as_dev("ptxp local status -o json 2>/dev/null | grep -Eq 'connected.{1,3}true' && echo yes");
    loop {
        if ptxp_link::daemon::running(&b.name) {
            if let Ok(r) = exec::exec(ctx, b, &probe, Duration::from_secs(15)).await {
                if r.stdout.contains("yes") {
                    return true;
                }
            }
        }
        if t0.elapsed() >= wait {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
}

/// Checks, and with `fix` repairs and checks again (only what failed), at
/// most `max_rounds` rounds. `ui` shows each round as a task line.
pub async fn run(ctx: &Ctx, b: &DevBox, fix: bool, max_rounds: u32, ui: &Ui) -> anyhow::Result<Report> {
    let t0 = Instant::now();
    let mut checks = box_checks();
    let repos = moved_repos(ctx, b).await;
    // The repos' own setup first (onboarding's prepare and worktree jobs):
    // checking a repo while it is being set up breaks both.
    let (busy, port_collisions) = tokio::join!(
        async { if repos.is_empty() { Vec::new() } else { wait_background(ctx, b, ui).await } },
        local_port_collisions(ctx, b, &repos),
    );
    let (repo_checks, deferred) = plan_repo_checks(&repos, &busy);
    checks.extend(repo_checks);
    // (row, repair) per doctor check, then per own check, by index.
    let mut doc: Vec<(CheckResult, Option<Repair>)> = Vec::new();
    let mut own: Vec<Option<(bool, String)>> = vec![None; checks.len()];
    let mut repaired: std::collections::HashMap<String, Vec<String>> = Default::default();
    let mut tried: Vec<Repair> = Vec::new();
    let mut rounds = 0;
    loop {
        rounds += 1;
        let tk = ui.task(if rounds == 1 { format!("Verifying {}", b.name) } else { format!("Verifying {} again (round {rounds})", b.name) });
        // Round 1: everything; later rounds: only what failed.
        let doc_again = doc.is_empty() || doc.iter().any(|(r, _)| !r.ok);
        let pending: Vec<usize> = (0..checks.len()).filter(|&i| own[i].as_ref().is_none_or(|o| !o.0)).collect();
        tk.set(&format!("{} checks", pending.len() + if doc_again { 1 } else { 0 }));
        let doctor_f = async {
            if doc_again {
                // The home mounts against the volume's head, from here (the API's view).
                let (d, fresh) = tokio::join!(doctor::run(ctx, b), crate::fresh::check_row(ctx, b));
                Some(d.map(|mut v| {
                    v.push(fresh);
                    v
                }))
            } else {
                None
            }
        };
        // The box's checks in one exec, each repo's in its own, a few at
        // once; then the dev servers, one at a time (two may want one port).
        let mut groups: Vec<Vec<usize>> = Vec::new();
        for &i in pending.iter().filter(|&&i| checks[i].name != DEV_SERVER) {
            match groups.iter_mut().find(|g| checks[g[0]].scope == checks[i].scope) {
                Some(g) => g.push(i),
                None => groups.push(vec![i]),
            }
        }
        for &i in pending.iter().filter(|&&i| checks[i].name == DEV_SERVER) {
            groups.push(vec![i]);
        }
        let checks_ref = &checks;
        let batches = async {
            use futures_util::StreamExt;
            let (servers, rest): (Vec<&Vec<usize>>, Vec<&Vec<usize>>) = groups.iter().partition(|g| checks_ref[g[0]].name == DEV_SERVER);
            let mut out: Vec<Batch> = futures_util::stream::iter(rest)
                .map(|g| {
                    let cs: Vec<&VCheck> = g.iter().map(|&i| &checks_ref[i]).collect();
                    async move { (g.clone(), run_batch(ctx, b, &cs).await) }
                })
                .buffered(REPOS_AT_ONCE)
                .collect()
                .await;
            for g in servers {
                let cs: Vec<&VCheck> = g.iter().map(|&i| &checks_ref[i]).collect();
                out.push((g.clone(), run_batch(ctx, b, &cs).await));
            }
            out
        };
        let (d, results) = tokio::join!(doctor_f, batches);
        if let Some(d) = d {
            doc = d?.into_iter().map(|r| {
                let rep = if r.ok { None } else { doctor_repair(&r.check) };
                (r, rep)
            }).collect();
        }
        for (g, res) in results {
            for (&i, r) in g.iter().zip(res) {
                own[i] = Some(r);
            }
        }
        let failed_own: Vec<usize> = (0..checks.len()).filter(|&i| own[i].as_ref().is_some_and(|o| !o.0)).collect();
        let failed_doc = doc.iter().filter(|(r, _)| !r.ok).count();
        let bad = failed_own.len() + failed_doc + deferred.len();
        if bad == 0 {
            tk.ok(Some("all green"));
        } else {
            tk.warn(&format!("{bad} to fix"));
        }
        if bad == 0 || !fix || rounds >= max_rounds {
            break;
        }
        // The repairs this round: each distinct one, a box-wide one at most twice.
        let mut todo: Vec<(Repair, Vec<String>)> = Vec::new();
        let mut add = |rep: Repair, key: String| match todo.iter_mut().find(|(r, _)| *r == rep) {
            Some((_, k)) => k.push(key),
            None => todo.push((rep, vec![key])),
        };
        for &i in &failed_own {
            if let Some(rep) = checks[i].repair.clone() {
                add(rep, format!("{}\0{}", checks[i].scope, checks[i].name));
            }
        }
        for (r, rep) in &doc {
            if let (false, Some(rep)) = (r.ok, rep.clone()) {
                add(rep, format!("box\0{}", r.check));
            }
        }
        todo.retain(|(rep, _)| tried.iter().filter(|t| *t == rep).count() < 2);
        // Upgrade includes box setup.
        if todo.iter().any(|(r, _)| *r == Repair::Upgrade) {
            todo.retain(|(r, _)| *r != Repair::Setup);
        }
        if todo.is_empty() {
            break;
        }
        let tr = ui.task("Repairing");
        for (rep, keys) in &todo {
            tried.push(rep.clone());
            let lines: Vec<String> = match rep {
                Repair::Upgrade => {
                    tr.set("ptxp upgrade: the image script again (keeps what is installed)");
                    match upgrade(ctx, b, &tr).await {
                        Ok(u) => vec![format!("upgraded the box to image rev {}", u.rev)],
                        Err(e) => vec![format!("upgrade failed: {e}")],
                    }
                }
                Repair::Daemons => {
                    tr.set("starting the box's daemons");
                    let started = exec::spawn(ctx, b, &crate::image::daemons_script(), Duration::from_secs(60)).await;
                    let wait = "i=0; while [ $i -lt 30 ]; do docker info >/dev/null 2>&1 && { echo dockerd started; exit 0; }; sleep 1; i=$((i+1)); done; echo dockerd did not start: $(tail -n1 /var/log/dockerd.log 2>/dev/null | cut -c1-120); exit 1";
                    match started {
                        Err(e) => vec![format!("starting the daemons failed: {e}")],
                        Ok(_) => match exec::run_long(ctx, b, wait, &|_| {}, Duration::from_secs(60)).await {
                            Ok(r) => vec![format!("{} (exit {})", r.stdout.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("started"), r.code)],
                            Err(e) => vec![format!("waiting for dockerd failed: {e}")],
                        },
                    }
                }
                Repair::Setup => {
                    tr.set("box setup again");
                    match crate::setup::setup_box(ctx, b, &tr).await {
                        Ok(_) => vec!["re-ran box setup".into()],
                        Err(e) => vec![format!("box setup failed: {e}")],
                    }
                }
                Repair::Doctor => {
                    tr.set("rewriting paths, moving logins");
                    let failed: Vec<CheckResult> = doc.iter().filter(|(r, _)| !r.ok).map(|(r, _)| r.clone()).collect();
                    match doctor::fix(ctx, b, &failed).await {
                        Ok(l) if l.is_empty() => vec!["nothing to rewrite".into()],
                        Ok(l) => l,
                        Err(e) => vec![format!("repair failed: {e}")],
                    }
                }
                Repair::Link => {
                    tr.set("starting the link on this computer and waiting for the box to see it");
                    if ensure_linked(ctx, b, Duration::from_secs(25)).await {
                        vec!["the link is up".into()]
                    } else {
                        vec!["the link did not connect in 25 s (ptxp link --status; its log: ~/.config/platinum/link-<box>.log)".into()]
                    }
                }
                Repair::BoxKey => {
                    tr.set("the box's key on your home, and the box's view of it");
                    let made = crate::onboard::refresh_box_key(ctx, &b.home_volume()).await;
                    crate::setup::pull_home(ctx, b).await;
                    // A key already on the home can still be root's (the files
                    // API wrote it): the box reads it only once it is dev's.
                    if !matches!(made, Ok(true)) {
                        crate::onboard::own_box_key(ctx, &b.home_volume()).await;
                    }
                    match made {
                        Ok(true) => vec!["minted a new box key and pulled the home on the box".into()],
                        Ok(false) => vec!["the key was on the home: pulled it onto the box".into()],
                        Err(e) => vec![format!("the box key was not refreshed: {e}")],
                    }
                }
                Repair::Fresh => {
                    tr.set("bringing the boxes' home mounts to the head");
                    match crate::fresh::ensure_fresh(ctx, &b.home_volume(), std::slice::from_ref(b), &Default::default()).await {
                        Ok(r) => vec![r.line()],
                        Err(e) => vec![format!("the home mounts were not repaired: {e}")],
                    }
                }
                Repair::Local => {
                    let mut l = Vec::new();
                    match ptxp_term::hook::refresh() {
                        Ok(f) if !f.is_empty() => l.push("moved the shell hook's block to the top, naming this ptxp".to_string()),
                        Ok(_) => {}
                        Err(e) => l.push(format!("the shell hook was not updated: {e}")),
                    }
                    match crate::skill::refresh(&ptxp_api::paths::home()) {
                        Ok(Some(r)) => l.push(format!("the skill brought current ({} removed)", r.removed.len())),
                        Ok(None) => {}
                        Err(e) => l.push(format!("the skill was not updated: {e}")),
                    }
                    if l.is_empty() {
                        l.push("nothing to update here".into());
                    }
                    l
                }
                Repair::Sh(s) => {
                    tr.set(&format!("repairing {}", keys[0].replace('\0', " ")));
                    match exec::run_long(ctx, b, s, &|_| {}, Duration::from_secs(900)).await {
                        Ok(r) => vec![format!("{} (exit {})", r.stdout.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("repaired"), r.code)],
                        Err(e) => vec![format!("repair failed: {e}")],
                    }
                }
            };
            for k in keys {
                repaired.entry(k.clone()).or_default().extend(lines.iter().cloned());
            }
            // A box-wide repair can fix any check: everything is checked again.
            if matches!(rep, Repair::Upgrade | Repair::Setup) {
                own.iter_mut().for_each(|o| *o = None);
            }
        }
        tr.ok(Some(&format!("{} repair{}", todo.len(), if todo.len() == 1 { "" } else { "s" })));
    }
    let mut rows: Vec<Row> = doc
        .iter()
        .map(|(r, _)| Row {
            scope: "box".into(),
            check: r.check.clone(),
            ok: r.ok,
            detail: r.detail.clone(),
            repaired: repaired.remove(&format!("box\0{}", r.check)).unwrap_or_default(),
            action: if r.ok { String::new() } else { r.fix.clone() },
        })
        .collect();
    for (i, c) in checks.iter().enumerate() {
        let (ok, detail) = own[i].clone().unwrap_or((false, "not checked".into()));
        rows.push(Row { scope: c.scope.clone(), check: c.name.clone(), ok, detail, repaired: repaired.remove(&format!("{}\0{}", c.scope, c.name)).unwrap_or_default(), action: if ok { String::new() } else { c.action.clone() } });
    }
    rows.extend(deferred);
    Ok(Report { box_name: b.name.clone(), ok: rows.iter().all(|r| r.ok), rounds, rows, ms: t0.elapsed().as_millis() as u64, port_collisions })
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct UpgradeReport {
    #[serde(rename = "box")]
    pub box_name: String,
    pub from: String,
    pub rev: String,
    pub ms: u64,
}

/// `ptxp upgrade`: this build's image script (`ptxp/image/setup.sh`, the
/// template's own steps, idempotent) on the running box as root, keeping
/// what is installed, then box setup. The kernel's module tree is the
/// template's: a box from an image without it needs a new box for Docker.
pub async fn upgrade(ctx: &Ctx, b: &DevBox, sink: &dyn Sink) -> anyhow::Result<UpgradeReport> {
    use base64::Engine;
    let t0 = Instant::now();
    let b64 = base64::engine::general_purpose::STANDARD.encode(crate::image::SETUP_SH);
    let script = format!(
        "echo from=$(cat /etc/pt-experience/rev 2>/dev/null)\n\
         echo {b64} | base64 -d > /tmp/pt-box-setup.sh && bash /tmp/pt-box-setup.sh >/var/log/ptxp-upgrade.log 2>&1; c=$?\n\
         rm -f /tmp/pt-box-setup.sh\n\
         [ $c = 0 ] || tail -n 5 /var/log/ptxp-upgrade.log\n\
         echo rev=$(cat /etc/pt-experience/rev 2>/dev/null)\n\
         exit $c"
    );
    sink.status(&format!("running the image script on {} (about 75 s; keeps what is installed)", b.name));
    let r = exec::run_long(ctx, b, &script, &|_| {}, Duration::from_secs(1800)).await?;
    let field = |k: &str| r.stdout.lines().find_map(|l| l.strip_prefix(k)).unwrap_or("").trim().to_string();
    if !r.ok() {
        anyhow::bail!(ptxp_api::CliError::new(format!("the image script failed on {} (exit {}): {}", b.name, r.code, r.tail(300))).hint(format!("ptxp exec {} -- 'sudo tail -50 /var/log/ptxp-upgrade.log'", b.name)));
    }
    sink.status("box setup");
    crate::setup::setup_box(ctx, b, sink).await?;
    Ok(UpgradeReport { box_name: b.name.clone(), from: field("from="), rev: field("rev="), ms: t0.elapsed().as_millis() as u64 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recipes_parse_and_match_the_authors_repos() {
        for (n, t) in RECIPES {
            let r: Recipe = toml::from_str(t).unwrap_or_else(|e| panic!("verify/{n}.toml: {e}"));
            assert!(!r.matches.is_empty(), "{n}");
        }
        assert!(recipe_for("suna", None).unwrap().dev.unwrap().url.ends_with("/v1/health"));
        assert!(recipe_for("my-suna-fork", Some("https://github.com/kortix-ai/suna.git")).is_some());
        assert!(recipe_for("platinum-p1d", Some("git@github.com:kortix-ai/platinum.git")).unwrap().check.iter().any(|c| c.name == "local Postgres"));
        assert!(recipe_for("company", None).unwrap().test.is_some());
        assert!(recipe_for("other", Some("https://github.com/me/other.git")).is_none());
    }

    #[test]
    fn the_moved_repos_ports_are_read_from_the_box() {
        let d = tempfile::tempdir().unwrap();
        let a = d.path().join("it's a");
        let wt = d.path().join("wt");
        std::fs::create_dir_all(a.join("supabase")).unwrap();
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(a.join("supabase/config.toml"), "[api]\nport = 64321\n[studio]\nenabled = false\n").unwrap();
        // No trailing newline: the next marker still starts its own line.
        std::fs::write(a.join("docker-compose.yml"), "services:\n  db:\n    ports:\n      - \"5432:5432\"").unwrap();
        std::fs::write(a.join(".env.example"), "PORT=3000\n").unwrap();
        std::fs::write(wt.join(".env.example"), "PORT=4000\n").unwrap();
        let b = d.path().join("b");
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(b.join(".env.sample"), "PORT=\"3000\"\n").unwrap();
        let mr = |name: &str, p: &std::path::Path, worktree: bool| MovedRepo { name: name.into(), dest: p.display().to_string(), remote: None, worktree };
        let repos = [mr("a", &a, false), mr("a-wt", &wt, true), mr("b", &b, false)];
        let sc = port_script(&repos);
        let o = std::process::Command::new("sh").arg("-c").arg(&sc).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        let m = repo_ports_on_box(&repos, &String::from_utf8_lossy(&o.stdout));
        let got: Vec<(u16, Vec<String>)> = m.into_iter().collect();
        let v = |x: &[&str]| x.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(got, vec![(3000, v(&["a", "b"])), (5432, v(&["a"])), (54322, v(&["a"])), (54324, v(&["a"])), (64321, v(&["a"]))], "a worktree's ports are its main repo's");
        assert!(repo_ports_on_box(&repos, "").is_empty());
        let c = crate::onboard::PortCollision { port: 5432, repos: v(&["a"]), holder: Some("postgres (pid 812)".into()), stop: Some("brew services stop postgresql@16".into()) };
        assert_eq!(collision_line(&c), "port 5432 (a): postgres (pid 812) has it here; the box's is shifted to another local port unless it is stopped (`brew services stop postgresql@16`)");
    }

    #[test]
    fn every_script_is_shell() {
        let mut all = box_checks();
        all.extend(repo_checks("suna", "/work/suna", Some("https://github.com/kortix-ai/suna.git")));
        all.extend(repo_checks("platinum", "/work/platinum", Some("https://github.com/kortix-ai/platinum.git")));
        all.extend(repo_checks("company", "/work/company", None));
        all.extend(repo_checks("x", "/work/it's here", None));
        let refs: Vec<&VCheck> = all.iter().collect();
        let mut scripts = vec![script(&refs)];
        for c in &all {
            scripts.push(c.script.clone());
            if let Some(Repair::Sh(r)) = &c.repair {
                scripts.push(r.clone());
            }
        }
        for s in scripts {
            let o = std::process::Command::new("sh").arg("-n").arg("-c").arg(&s).output().unwrap();
            assert!(o.status.success(), "{}\n{s}", String::from_utf8_lossy(&o.stderr));
        }
        // Every failure names something to do.
        assert!(all.iter().all(|c| !c.action.is_empty()));
    }

    /// The generic repo checks run for real against fixture repos (no box:
    /// `su - dev` replaced by a plain shell).
    #[test]
    fn package_manager_and_install_checks_catch_the_wrong_pnpm_without_wiping() {
        if std::process::Command::new("python3").arg("-V").output().is_err() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let repo = d.path().join("suna");
        let bin = d.path().join("bin");
        std::fs::create_dir_all(repo.join("node_modules")).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(repo.join("package.json"), r#"{"packageManager":"pnpm@8.11.0","scripts":{}}"#).unwrap();
        std::fs::write(repo.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'\n").unwrap();
        std::fs::write(repo.join("node_modules/.modules.yaml"), "layoutVersion: 5\npackageManager: pnpm@8.11.0\n").unwrap();
        std::fs::write(repo.join("node_modules/keep"), "x").unwrap();
        let pnpm = bin.join("pnpm");
        // A pnpm 11 that would wipe node_modules if it ever ran an install.
        std::fs::write(&pnpm, "#!/bin/sh\n[ \"$1\" = -v ] && { echo 11.1.0; exit 0; }\nrm -rf node_modules; exit 0\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&pnpm, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cs = repo_checks("suna", &repo.display().to_string(), None);
        let run = |name: &str| {
            let c = cs.iter().find(|c| c.name == name).unwrap();
            // The dev login shell → this shell, with the fake pnpm first.
            let s = c.script.replacen("su - dev -s /bin/bash -c", "sh -c", 1);
            let o = std::process::Command::new("sh").arg("-c").arg(&s).env("PATH", format!("{}:/usr/bin:/bin", bin.display())).output().unwrap();
            (o.status.success(), String::from_utf8_lossy(&o.stdout).trim().to_string())
        };
        assert_eq!(run("package manager"), (false, "pnpm on PATH here is 11.1.0, the repo pins 8.11.0".into()));
        let (ok, out) = run("install");
        assert!(!ok && out.contains("would wipe it"), "{out}");
        assert!(repo.join("node_modules/keep").exists(), "node_modules was wiped");
        // The right pnpm: both pass.
        std::fs::write(&pnpm, "#!/bin/sh\n[ \"$1\" = -v ] && { echo 8.11.0; exit 0; }\necho Already up to date; exit 0\n").unwrap();
        assert_eq!(run("package manager"), (true, "pnpm 8.11.0, as pinned".into()));
        assert_eq!(run("install"), (true, "Already up to date".into()));
    }

    fn repo(name: &str, dest: &str, remote: Option<&str>, worktree: bool) -> MovedRepo {
        MovedRepo { name: name.into(), dest: dest.into(), remote: remote.map(String::from), worktree }
    }

    /// Round 4's S10: while the prepare job runs (suna's Supabase schema),
    /// no repo check starts; their rows say what is still setting up.
    #[test]
    fn a_running_background_job_defers_every_repo_check() {
        let repos = [repo("suna", "/work/suna", Some("https://github.com/kortix-ai/suna.git"), false), repo("platinum", "/work/platinum", None, false), repo("suna-wt", "/work/suna-wt", None, true)];
        let (checks, rows) = plan_repo_checks(&repos, &["local services".into()]);
        assert!(checks.is_empty(), "a repo check would race the prepare job");
        assert_eq!(rows.len(), 2, "one row per main repo");
        assert!(rows.iter().all(|r| !r.ok && r.detail.contains("local services still setting up") && r.action.contains("ptxp verify --fix")));
        let (checks, rows) = plan_repo_checks(&repos, &[]);
        assert!(rows.is_empty() && !checks.is_empty());
        // The worktree gets the cheap pins only; the recipe repos everything.
        let wt: Vec<&str> = checks.iter().filter(|c| c.scope == "suna-wt").map(|c| c.name.as_str()).collect();
        assert_eq!(wt, ["package manager", "node"]);
        assert!(checks.iter().any(|c| c.scope == "suna" && c.name == DEV_SERVER));
        assert!(checks.iter().any(|c| c.scope == "platinum" && c.name == DEV_SERVER));
    }

    /// Two repos named alike are two scopes (their box paths); past the
    /// first few, repos without a recipe get the cheap checks.
    #[test]
    fn scopes_are_unique_and_the_many_get_cheap_checks() {
        let mut repos = vec![repo("platinum", "/work/Projects/kortix/platinum", None, false), repo("platinum", "/work/Projects/platinum", None, false)];
        for i in 0..8 {
            repos.push(repo(&format!("r{i}"), &format!("/work/r{i}"), None, false));
        }
        let (checks, _) = plan_repo_checks(&repos, &[]);
        assert!(checks.iter().any(|c| c.scope == "/work/Projects/platinum") && !checks.iter().any(|c| c.scope == "platinum"));
        let installs = checks.iter().filter(|c| c.name == "install").count();
        assert_eq!(installs, 2 + FULL_GENERIC, "recipe repos plus the first {FULL_GENERIC} others");
        // Dev logs are file names even for a path scope.
        assert!(checks.iter().filter(|c| c.name == DEV_SERVER).all(|c| c.script.contains("/tmp/ptxp-verify-work_Projects")));
    }

    /// platinum's API proves on its own port: suna's web holds :3000.
    #[test]
    fn platinum_and_suna_dev_servers_do_not_share_a_port() {
        let p = recipe_for("platinum", None).unwrap().dev.unwrap();
        let s = recipe_for("suna", None).unwrap().dev.unwrap();
        assert!(p.url.contains(":3100/") && p.start.contains("PORT=3100"), "{p:?}");
        assert!(!s.url.contains(":3100") && !s.url.contains(":3000"));
    }

    /// The busy probe: a marker whose pid lives is busy, a dead pid is
    /// stale, an older box's empty marker counts while fresh.
    #[test]
    fn the_busy_probe_reads_pids_in_the_markers() {
        let d = tempfile::tempdir().unwrap();
        let (m1, m2) = (d.path().join("prep"), d.path().join("wt"));
        let s = busy_script().replace(ptxp_move::repos::PREPARE_MARKER, &m1.display().to_string()).replace(ptxp_move::repos::WORKTREE_MARKER, &m2.display().to_string());
        let run = || String::from_utf8(std::process::Command::new("sh").arg("-c").arg(&s).output().unwrap().stdout).unwrap();
        assert_eq!(run(), "");
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        std::fs::write(&m1, format!("{}\n", child.id())).unwrap();
        assert_eq!(run(), "local services\n");
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(run(), "", "a dead job's marker is stale");
        std::fs::write(&m2, "").unwrap();
        assert_eq!(run(), "worktrees\n", "an old empty marker counts while fresh");
    }

    #[test]
    fn the_report_names_each_user_action_once() {
        let row = |scope: &str, check: &str, ok, action: &str| Row { scope: scope.into(), check: check.into(), ok, detail: String::new(), repaired: vec![], action: action.into() };
        let r = Report { box_name: "main".into(), ok: false, rounds: 2, ms: 0, port_collisions: Vec::new(), rows: vec![row("box", "Docker", false, "ptxp image --rebuild"), row("box", "Docker", false, "ptxp image --rebuild"), row("suna", "dev server", false, "pnpm dev"), row("box", "Image", true, "")] };
        assert_eq!(r.user_actions(), ["Docker: ptxp image --rebuild", "suna dev server: pnpm dev"]);
    }
}
