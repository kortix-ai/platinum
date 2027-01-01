//! The measurements. Lifecycle calls are made here rather than through
//! `ptxp_api::boxes`, with the same bodies, because the suite needs the time
//! between them (accept vs provisioning vs running), which a call that
//! waits server-side hides. Box state is polled every 250 ms here, faster
//! than the 1 s the CLI uses: it is the phases' resolution.

use super::{finish_row, BenchOpts, Hooks, Row, Suite, WindowWay};
use crate::event::error_code;
use futures_util::{SinkExt, StreamExt};
use ptxp_api::boxes::DevBox;
use ptxp_api::exec::{as_dev, exec, run_long};
use ptxp_api::spec::{self, Size};
use ptxp_api::ws::Message;
use ptxp_api::{ApiError, Bytes, CliError, Ctx};
use ptxp_ui::Sink;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(250);
const BOOT_TIMEOUT: Duration = Duration::from_secs(300);
/// Creates in flight at once (the org's in-flight cap is 10 at the lowest tier).
const SPAWN_CONCURRENCY: usize = 8;
/// The held shells behind windows, as attach uses them (`ptxp hold`, as dev).
const HOLD: &str = "runuser -u dev -- /usr/local/bin/ptxp hold";

pub(super) struct Bench<'a> {
    pub ctx: &'a Ctx,
    pub opts: &'a BenchOpts,
    pub hooks: &'a dyn Hooks,
    pub sink: &'a dyn Sink,
    pub run: String,
    pub rows: Mutex<Vec<Row>>,
    /// Sandbox ids to delete at the end.
    pub created: Mutex<Vec<String>>,
    /// Volumes to delete after them (the scratch uploads, the machine).
    pub volumes: Mutex<Vec<String>>,
}

fn ms(t: Instant) -> u64 {
    t.elapsed().as_millis() as u64
}

impl Bench<'_> {
    fn push(&self, r: Row) {
        finish_row(self.sink, &self.run, self.opts.suite, &r);
        if let Ok(mut rows) = self.rows.lock() {
            rows.push(r);
        }
    }

    fn name(&self, suffix: &str) -> String {
        format!("{}-{}-{suffix}", self.opts.prefix, self.run)
    }

    pub async fn suite(&self) -> anyhow::Result<()> {
        // Local first: nothing else is competing for the disk or the link.
        self.scan().await;
        if self.opts.suite == Suite::Home {
            self.upload().await;
            self.upload_home().await;
            return Ok(());
        }

        // The home the boxes mount is a test volume, made when missing.
        self.sink.status(&format!("opening the {} volume", self.opts.home));
        ptxp_api::volumes::Volume::open(&self.ctx.client, &self.opts.home).await?;

        let boxes = self.spawn_all().await;
        let Some(main) = boxes.first().cloned() else {
            for op in ["attach", "echo", "rtt", "port", "window", "home_visible", "fork", "stop", "start"] {
                self.push(Row::skipped(op, "no_box"));
            }
            self.upload().await;
            self.upload_home().await;
            return Ok(());
        };

        self.attach_echo(&main).await;
        self.rtt(&main).await;
        self.linked(&main).await;
        let fork = self.fork(&main, &self.name("f"), "fork").await;
        match (boxes.get(1), &fork) {
            (Some(other), _) | (None, Some(other)) => self.home_visible(&main, other).await,
            _ => self.push(Row::skipped("home_visible", "one_box")),
        }
        let target = fork.clone().unwrap_or_else(|| main.clone());
        self.stop_start(&target).await;
        if self.opts.suite == Suite::Full {
            self.resize(&target).await;
            let (main, machine) = self.save_and_reference(&main).await;
            self.scale(&main, machine.as_deref()).await;
        }
        self.upload().await;
        self.upload_home().await;
        Ok(())
    }

    // ── boxes ────────────────────────────────────────────────────────────────

    /// N boxes at once; each is a row, and `spawn_all` is the wall time.
    async fn spawn_all(&self) -> Vec<DevBox> {
        let n = self.opts.box_count();
        self.sink.status(&format!("spawning {n} box{}", if n == 1 { "" } else { "es" }));
        let sem = tokio::sync::Semaphore::new(SPAWN_CONCURRENCY);
        let t0 = Instant::now();
        let names: Vec<String> = (1..=n).map(|i| self.name(&i.to_string())).collect();
        let results = futures_util::future::join_all(names.iter().map(|name| async {
            let _permit = sem.acquire().await;
            self.spawn(name).await
        }))
        .await;
        let ok: Vec<DevBox> = results.into_iter().flatten().collect();
        let mut wall = Row::new("spawn_all").attr("n", n).attr("ok", ok.len());
        wall.ms = ms(t0);
        wall.ok = ok.len() == n;
        if !wall.ok {
            wall.error_code = Some("partial".into());
        }
        self.push(wall);
        ok
    }

    /// accept → provisioning (… each state it passes) → running → exec → setup.
    async fn spawn(&self, name: &str) -> Option<DevBox> {
        let t0 = Instant::now();
        let mut row = Row::new("spawn");
        row.box_name = Some(name.to_string());
        let body = create_body(name, &self.opts.home, self.opts.size, self.ctx.region());
        let created: anyhow::Result<Value> = async {
            let mut attempt = 0;
            loop {
                match self.ctx.client.post("/v1/sandboxes").json(&body).timeout(Duration::from_secs(60)).send::<Value>().await {
                    Ok(v) => return Ok(v),
                    // 429 / 503 at capacity: the platform said "later", not "no".
                    Err(e) if e.is_refused() && attempt < 5 => {
                        tokio::time::sleep(e.retry_wait(attempt)).await;
                        attempt += 1;
                    }
                    Err(e) if is_template_missing(&e) => {
                        return Err(CliError::new(format!("the box template {} is missing or not ready", spec::TEMPLATE)).hint("ptxp image").into())
                    }
                    Err(e) => return Err(e.into()),
                }
            }
        }
        .await;
        let v = match created {
            Ok(v) => v,
            Err(e) => {
                self.push(Row { box_name: row.box_name, ..Row::failed("spawn", ms(t0), &e) });
                return None;
            }
        };
        let Some(id) = v.get("id").and_then(Value::as_str).map(str::to_string) else {
            self.push(Row { box_name: row.box_name, ..Row::failed("spawn", ms(t0), &anyhow::anyhow!("create answered without an id")) });
            return None;
        };
        if let Ok(mut c) = self.created.lock() {
            c.push(id.clone());
        }
        row.sandbox_id = Some(id.clone());
        row.phases.insert("accept".into(), ms(t0));
        match self.boot(&id, &mut row, t0).await {
            Ok(b) => {
                row.ms = ms(t0);
                row.ok = true;
                self.push(row);
                Some(b)
            }
            Err(e) => {
                let mut f = Row::failed("spawn", ms(t0), &e);
                f.box_name = row.box_name;
                f.sandbox_id = row.sandbox_id;
                f.phases = row.phases;
                self.push(f);
                None
            }
        }
    }

    /// From an accepted lifecycle call to a usable box: the states it passes,
    /// the first exec, then setup. Phases land in `row`.
    async fn boot(&self, id: &str, row: &mut Row, t0: Instant) -> anyhow::Result<DevBox> {
        let mut mark = Instant::now();
        let v = until_running(self.ctx, id, &mut row.phases, &mut mark, t0 + BOOT_TIMEOUT).await?;
        row.host_id = v.get("host_id").and_then(Value::as_str).map(str::to_string);
        let b = DevBox::from_sandbox(&v).ok_or_else(|| anyhow::anyhow!("sandbox {id} is not a box"))?;
        first_exec(self.ctx, &b, &mut row.phases, &mut mark).await?;
        if let Some(f) = self.hooks.setup(self.ctx, &b) {
            f.await?;
            row.phases.insert("setup".into(), ms(mark));
        }
        Ok(b)
    }

    async fn fork(&self, from: &DevBox, name: &str, op: &str) -> Option<DevBox> {
        if let Some(f) = self.hooks.fork(self.ctx, from, name) {
            return self.product_box(op, name, f).await;
        }
        let t0 = Instant::now();
        let mut row = Row::new(op);
        row.box_name = Some(name.to_string());
        let r: anyhow::Result<DevBox> = async {
            let body = json!({
                "name": spec::sandbox_name(name),
                "metadata": { spec::META_KIND: spec::KIND_BOX, spec::META_BOX: name, spec::META_HOME: from.home.clone().unwrap_or_else(|| self.opts.home.clone()) },
            });
            let mut attempt = 0;
            let v: Value = loop {
                match self.ctx.client.post(format!("/v1/sandboxes/{}/fork", from.id)).json(&body).timeout(Duration::from_secs(180)).send().await {
                    Ok(v) => break v,
                    Err(e) if e.is_refused() && attempt < 5 => {
                        tokio::time::sleep(e.retry_wait(attempt)).await;
                        attempt += 1;
                    }
                    Err(e) => return Err(e.into()),
                }
            };
            let id = v.get("id").and_then(Value::as_str).ok_or_else(|| anyhow::anyhow!("fork answered without an id"))?.to_string();
            if let Ok(mut c) = self.created.lock() {
                c.push(id.clone());
            }
            row.sandbox_id = Some(id.clone());
            // The fork commits the source first: accept includes that wait.
            row.phases.insert("accept".into(), ms(t0));
            let mut mark = Instant::now();
            let v = until_running(self.ctx, &id, &mut row.phases, &mut mark, t0 + BOOT_TIMEOUT).await?;
            row.host_id = v.get("host_id").and_then(Value::as_str).map(str::to_string);
            // A root-volume fork drops its name, metadata and home on APIs
            // without fix/root-fork-carries-mounts (lesson 2, seen live
            // 2026-10-24): read it as the box we asked for, rename it, put the
            // metadata back, re-attach the home.
            let carried = DevBox::from_sandbox(&v).is_some_and(|b| b.sandbox_name == spec::sandbox_name(name));
            let mut b = DevBox::from_sandbox(&as_fork(v, &body)).ok_or_else(|| anyhow::anyhow!("fork {id} is not a box"))?;
            if !carried {
                let fix = json!({ "name": spec::sandbox_name(name), "metadata": body["metadata"] });
                let _ = self.ctx.client.patch(format!("/v1/sandboxes/{id}")).json(&fix).send_unit().await;
                row.attrs.insert("renamed".into(), true.into());
            }
            b.name = name.to_string();
            let mounts = ptxp_api::sandbox::mounts(self.ctx, &b).await.unwrap_or_default();
            if !mounts.iter().any(|m| m.mount_path == spec::HOME_MOUNT) {
                let req = ptxp_api::sandbox::MountReq::node(from.home.clone().unwrap_or_else(|| self.opts.home.clone()), spec::HOME_MOUNT);
                ptxp_api::sandbox::attach_mount(self.ctx, &b, &req).await?;
                row.phases.insert("home".into(), ms(mark));
                mark = Instant::now();
                row.attrs.insert("home_reattached".into(), true.into());
            }
            first_exec(self.ctx, &b, &mut row.phases, &mut mark).await?;
            if let Some(f) = self.hooks.setup(self.ctx, &b) {
                f.await?;
                row.phases.insert("setup".into(), ms(mark));
            }
            Ok(b)
        }
        .await;
        match r {
            Ok(b) => {
                row.ms = ms(t0);
                row.ok = true;
                self.push(row);
                Some(b)
            }
            Err(e) => {
                let mut f = Row::failed(op, ms(t0), &e);
                f.box_name = row.box_name;
                f.sandbox_id = row.sandbox_id;
                f.phases = row.phases;
                self.push(f);
                None
            }
        }
    }

    /// A box the product made (`ptxp fork`, a box from the reference): its
    /// call, then the first exec and box setup, as the command runs them.
    async fn product_box(&self, op: &str, name: &str, f: super::BoxFut<'_, anyhow::Result<DevBox>>) -> Option<DevBox> {
        let t0 = Instant::now();
        let mut row = Row::new(op);
        row.box_name = Some(name.to_string());
        let r: anyhow::Result<DevBox> = async {
            let b = f.await?;
            if let Ok(mut c) = self.created.lock() {
                c.push(b.id.clone());
            }
            row.sandbox_id = Some(b.id.clone());
            row.phases.insert("box".into(), ms(t0));
            let mut mark = Instant::now();
            first_exec(self.ctx, &b, &mut row.phases, &mut mark).await?;
            if let Some(s) = self.hooks.setup(self.ctx, &b) {
                s.await?;
                row.phases.insert("setup".into(), ms(mark));
            }
            Ok(b)
        }
        .await;
        row.ms = ms(t0);
        match r {
            Ok(b) => {
                row.ok = true;
                self.push(row);
                Some(b)
            }
            Err(e) => {
                let mut f = Row::failed(op, ms(t0), &e);
                (f.box_name, f.sandbox_id, f.phases) = (row.box_name, row.sandbox_id, row.phases);
                self.push(f);
                None
            }
        }
    }

    /// `full`: `ptxp save` of main (the first moves it onto a machine volume
    /// of this run), a second save (what every later one costs), and a box
    /// from that reference. The machine is deleted with the run.
    async fn save_and_reference(&self, main: &DevBox) -> (DevBox, Option<String>) {
        let machine = format!("{}-m{}", self.opts.home, self.run);
        let Some(f) = self.hooks.save(self.ctx, main, &machine) else {
            for op in ["save", "save_again", "from_ref"] {
                self.push(Row::skipped(op, "no_save"));
            }
            return (main.clone(), None);
        };
        if let Ok(mut v) = self.volumes.lock() {
            v.push(machine.clone());
        }
        self.sink.status(&format!("saving {} as the reference", main.name));
        let t0 = Instant::now();
        let nb = match f.await {
            Ok(nb) => nb,
            Err(e) => {
                self.push(Row::failed("save", ms(t0), &e).on(main));
                self.push(Row::skipped("save_again", "save_failed"));
                self.push(Row::skipped("from_ref", "save_failed"));
                return (main.clone(), None);
            }
        };
        if let Ok(mut c) = self.created.lock() {
            c.push(nb.id.clone());
        }
        let mut r = Row::new("save").on(&nb).attr("first", true);
        r.ms = ms(t0);
        r.ok = true;
        self.push(r);
        let t0 = Instant::now();
        let again = match self.hooks.save(self.ctx, &nb, &machine) {
            Some(f) => f.await,
            None => Err(anyhow::anyhow!("no save hook")),
        };
        match again {
            Ok(_) => {
                let mut r = Row::new("save_again").on(&nb);
                r.ms = ms(t0);
                r.ok = true;
                self.push(r);
            }
            Err(e) => self.push(Row::failed("save_again", ms(t0), &e).on(&nb)),
        }
        let name = self.name("r");
        self.sink.status(&format!("booting {name} from the reference"));
        if let Some(f) = self.hooks.boot_reference(self.ctx, &machine, &name, &self.opts.home, self.opts.size) {
            self.product_box("from_ref", &name, f).await;
        } else {
            self.push(Row::skipped("from_ref", "no_reference"));
        }
        (nb, Some(machine))
    }

    /// `full`: `ptxp scale N`: N boxes at once from the reference when one
    /// was saved (as the command does), else forks of `main`.
    async fn scale(&self, main: &DevBox, machine: Option<&str>) {
        let n = self.opts.scale_count();
        self.sink.status(&format!("scale {n}: {} in parallel", if machine.is_some() { "from the reference" } else { "forking main" }));
        let sem = tokio::sync::Semaphore::new(SPAWN_CONCURRENCY);
        let t0 = Instant::now();
        let names: Vec<String> = (1..=n).map(|i| self.name(&format!("s{i}"))).collect();
        let res = futures_util::future::join_all(names.iter().map(|name| async {
            let _p = sem.acquire().await;
            match machine.and_then(|m| self.hooks.boot_reference(self.ctx, m, name, &self.opts.home, self.opts.size)) {
                Some(f) => self.product_box("scale", name, f).await,
                None => self.fork(main, name, "scale").await,
            }
        }))
        .await;
        let ok = res.iter().filter(|r| r.is_some()).count();
        let mut wall = Row::new("scale_all").attr("n", n).attr("ok", ok).attr("from", if machine.is_some() { "reference" } else { "fork" });
        wall.ms = ms(t0);
        wall.ok = ok == n;
        if !wall.ok {
            wall.error_code = Some("partial".into());
        }
        self.push(wall);
    }

    /// Stop (a final commit of the root volume), then a cold start.
    async fn stop_start(&self, b: &DevBox) {
        self.sink.status(&format!("stopping {}", b.name));
        let t0 = Instant::now();
        let stopped = stop(self.ctx, &b.id).await;
        match stopped {
            Ok(()) => {
                let mut r = Row::new("stop").on(b);
                r.ms = ms(t0);
                r.ok = true;
                self.push(r);
            }
            Err(e) => {
                self.push(Row::failed("stop", ms(t0), &e).on(b));
                self.push(Row::skipped("start", "stop_failed").on(b));
                return;
            }
        }
        self.sink.status(&format!("starting {}", b.name));
        let t0 = Instant::now();
        let mut row = Row::new("start").on(b);
        let r: anyhow::Result<()> = async {
            self.ctx.client.post(format!("/v1/sandboxes/{}/start", b.id)).json(&json!({})).timeout(Duration::from_secs(60)).send_unit().await?;
            row.phases.insert("accept".into(), ms(t0));
            let mut mark = Instant::now();
            let v = until_running(self.ctx, &b.id, &mut row.phases, &mut mark, t0 + BOOT_TIMEOUT).await?;
            row.host_id = v.get("host_id").and_then(Value::as_str).map(str::to_string);
            first_exec(self.ctx, b, &mut row.phases, &mut mark).await
        }
        .await;
        self.push_result(row, t0, r);
    }

    /// `full`: CPU and RAM up one step. Live when the platform takes it,
    /// else stop → resize → start (409 `sandbox_not_resizable`).
    async fn resize(&self, b: &DevBox) {
        let (cpu, ram_mb) = (b.cpu.max(1) * 2, b.ram_mb.max(1024) * 2);
        self.sink.status(&format!("resizing {} to {cpu}c/{}g", b.name, ram_mb / 1024));
        let t0 = Instant::now();
        let mut row = Row::new("resize").on(b).attr("cpu", cpu).attr("ram_mb", ram_mb);
        let body = json!({ "cpu": cpu, "ram_mb": ram_mb });
        let r: anyhow::Result<()> = async {
            let path = format!("/v1/sandboxes/{}/resize", b.id);
            match self.ctx.client.post(&path).json(&body).timeout(Duration::from_secs(60)).send_unit().await {
                Ok(()) => {
                    row.attrs.insert("live".into(), true.into());
                    row.phases.insert("resize".into(), ms(t0));
                    return Ok(());
                }
                Err(e) if e.code() == Some("sandbox_not_resizable") => {}
                Err(e) => return Err(e.into()),
            }
            row.attrs.insert("live".into(), false.into());
            let mut mark = Instant::now();
            stop(self.ctx, &b.id).await?;
            row.phases.insert("stop".into(), ms(mark));
            mark = Instant::now();
            self.ctx.client.post(&path).json(&body).timeout(Duration::from_secs(60)).send_unit().await?;
            row.phases.insert("resize".into(), ms(mark));
            mark = Instant::now();
            self.ctx.client.post(format!("/v1/sandboxes/{}/start", b.id)).json(&json!({})).timeout(Duration::from_secs(60)).send_unit().await?;
            until_running(self.ctx, &b.id, &mut row.phases, &mut mark, t0 + BOOT_TIMEOUT).await?;
            first_exec(self.ctx, b, &mut row.phases, &mut mark).await
        }
        .await;
        self.push_result(row, t0, r);
    }

    fn push_result(&self, mut row: Row, t0: Instant, r: anyhow::Result<()>) {
        row.ms = ms(t0);
        match r {
            Ok(()) => row.ok = true,
            Err(e) => {
                row.ok = false;
                row.error_code = Some(error_code(&e));
                row.error = Some(super::one_line(&e));
            }
        }
        self.push(row);
    }

    // ── the terminal ─────────────────────────────────────────────────────────

    /// The terminal WebSocket to a held shell (`attach`: connect → first
    /// byte → shell), then `keys` keystrokes, each timed to its echo.
    async fn attach_echo(&self, b: &DevBox) {
        self.sink.status(&format!("attaching to {}", b.name));
        let t0 = Instant::now();
        let session = format!("tab-bench-{}", self.run);
        let mut row = Row::new("attach").on(b);
        let url = ptxp_api::sandbox::terminal_ws_url(self.ctx, b);
        let auth = format!("Bearer {}", self.ctx.client.token().expose());
        let ws = ptxp_api::ws::connect(&url, &[("authorization", auth.as_str())], Duration::from_secs(15)).await;
        drop(auth);
        let mut ws = match ws {
            Ok(ws) => ws,
            Err(e) => {
                self.push(Row::failed("attach", ms(t0), &e.into()).on(b));
                self.push(Row::skipped("echo", "attach_failed").on(b));
                return;
            }
        };
        row.phases.insert("connect".into(), ms(t0));
        let mut mark = Instant::now();
        // As attach starts a tab, minus the user's size; `READY-$((40+2))`
        // only reads READY-42 once the shell has run it, never in its echo.
        let init = format!(
            "export TERM=xterm-256color; stty cols 120 rows 40 -echo 2>/dev/null; exec su - dev -c \"exec /usr/local/bin/ptxp hold {session} --cols 120 --rows 40\"\n"
        );
        let mut buf: Vec<u8> = Vec::new();
        let shell: anyhow::Result<()> = async {
            ws.send(Message::text(init)).await?;
            read_until(&mut ws, &mut buf, |_| true, Duration::from_secs(20)).await?;
            row.phases.insert("first_byte".into(), ms(mark));
            mark = Instant::now();
            ws.send(Message::text("echo READY-$((40+2))\n")).await?;
            read_until(&mut ws, &mut buf, |b| contains(b, b"READY-42"), Duration::from_secs(30)).await?;
            row.phases.insert("shell".into(), ms(mark));
            Ok(())
        }
        .await;
        match shell {
            Ok(()) => {
                row.ms = ms(t0);
                row.ok = true;
                self.push(row);
            }
            Err(e) => {
                let mut f = Row::failed("attach", ms(t0), &e);
                if !buf.is_empty() {
                    f.error = Some(format!("{} · terminal said: {}", f.error.unwrap_or_default(), tail_text(&buf)));
                }
                f.box_name = row.box_name;
                f.sandbox_id = row.sandbox_id;
                f.phases = row.phases;
                self.push(f);
                self.push(Row::skipped("echo", "attach_failed").on(b));
                let _ = ws.close(None).await;
                self.kill_session(b, &session).await;
                return;
            }
        }

        self.sink.status(&format!("typing {} keystrokes on {}", self.opts.keys, b.name));
        let t0 = Instant::now();
        let mut samples = Vec::with_capacity(self.opts.keys);
        let mut lost = 0u64;
        for i in 0..self.opts.keys {
            // Ctrl-U every 40 keys keeps the line short (no wrap redraws).
            if i > 0 && i % 40 == 0 {
                let _ = ws.send(Message::binary(vec![0x15u8])).await;
                let _ = read_until(&mut ws, &mut buf, |_| false, Duration::from_millis(150)).await;
            }
            buf.clear();
            let ch = b'a' + (i % 26) as u8;
            let s = Instant::now();
            if ws.send(Message::binary(vec![ch])).await.is_err() {
                lost += (self.opts.keys - i) as u64;
                break;
            }
            match read_until(&mut ws, &mut buf, |b| b.contains(&ch), Duration::from_secs(5)).await {
                Ok(()) => samples.push(s.elapsed().as_micros() as u64),
                Err(_) => lost += 1,
            }
        }
        let _ = ws.send(Message::binary(vec![0x15u8])).await;
        let _ = ws.close(None).await;
        self.kill_session(b, &session).await;
        let mut row = echo_row(samples, lost, self.opts.keys).on(b);
        row.ms = if row.ok { row.ms } else { ms(t0) };
        self.push(row);
    }

    async fn kill_session(&self, b: &DevBox, session: &str) {
        let _ = exec(self.ctx, b, &format!("{HOLD} --kill {session} 2>/dev/null; true"), Duration::from_secs(15)).await;
    }

    // ── the link ─────────────────────────────────────────────────────────────

    /// A server starts listening on the box → it answers on this computer's
    /// localhost, with the link already up (as attach leaves it). `listen` is
    /// the box side (start + confirm), `bound` until this computer accepts on
    /// the port, `first_byte` the first answer through it; the row's time is
    /// the spec's "port → localhost" (`bound`, plus a box-side `listen` that
    /// overlaps the agent's poll). `link_ms` is the daemon's start.
    /// The link up, then the port and the new windows over it, then down.
    async fn linked(&self, b: &DevBox) {
        let up = self.port(b).await;
        if up {
            self.windows(b).await;
        } else {
            self.push(Row::skipped("window", "no_link").on(b));
        }
        if let Some(f) = self.hooks.unlink(self.ctx, b) {
            let _ = f.await;
        }
    }

    /// New windows through the ptxp binary, `windows` per way, the first of
    /// each typing the keystrokes: the platform's terminal only
    /// (`echo_window_api`), cached (attach's race, whichever path leads:
    /// `echo_window`, its `via` attr), uncached; then one more cached window
    /// once both paths have a measured echo (`echo_window_lead`: what the
    /// user feels from then on).
    async fn windows(&self, b: &DevBox) {
        let plan = [(WindowWay::CachedApi, self.opts.windows, "echo_window_api"), (WindowWay::Cached, self.opts.windows, "echo_window"), (WindowWay::Uncached, self.opts.windows, ""), (WindowWay::Cached, 1, "echo_window_lead")];
        for (way, n, echo_op) in plan {
            for i in 0..n {
                let keys = if !echo_op.is_empty() && i == 0 { self.opts.keys } else { 0 };
                self.sink.status(&format!("new window on {} ({}, {}/{n})", b.name, way.op(), i + 1));
                let Some(f) = self.hooks.window(b, way, keys) else {
                    self.push(Row::skipped(way.op(), "no_window").on(b));
                    return;
                };
                let t0 = Instant::now();
                match f.await {
                    Ok(w) => {
                        let mut r = Row::new(way.op()).on(b);
                        r.ms = w.prompt_ms;
                        r.ok = true;
                        if let Some(fb) = w.first_byte_ms {
                            r.phases.insert("first_byte".into(), fb);
                        }
                        if let Some(v) = &w.via {
                            r.attrs.insert("via".into(), v.as_str().into());
                        }
                        // The lead window's prompt is a cached one too.
                        if echo_op != "echo_window_lead" {
                            self.push(r);
                        }
                        if keys > 0 {
                            let mut e = echo_row(w.echo_us, w.lost, keys).on(b);
                            e.op = echo_op.into();
                            if let Some(v) = &w.via {
                                e.attrs.insert("via".into(), v.as_str().into());
                            }
                            self.push(e);
                        }
                    }
                    Err(e) => self.push(Row::failed(way.op(), ms(t0), &e).on(b)),
                }
            }
        }
    }

    /// TCP connect to the API's edge and to the box's preview host (the
    /// link's: the region itself), and a request on a warm connection to the
    /// API (edge → origin and back): what a keystroke cannot beat.
    async fn rtt(&self, b: &DevBox) {
        self.sink.status("timing the round trips");
        let api_host = url::Url::parse(self.ctx.client.api_url()).ok().and_then(|u| u.host_str().map(str::to_string));
        let preview = ptxp_api::sandbox::expose(self.ctx, b, 47000, Duration::from_secs(600)).await.ok();
        let box_host = preview.and_then(|p| url::Url::parse(&p.url).ok()).and_then(|u| u.host_str().map(str::to_string));
        for (op, host) in [("rtt_edge", api_host), ("rtt_box", box_host)] {
            let Some(host) = host else {
                self.push(Row::skipped(op, "no_host"));
                continue;
            };
            let t0 = Instant::now();
            // The region's preview domain, not the box's own name.
            let shown = if op == "rtt_box" { host.split_once('.').map(|(_, d)| format!("*.{d}")).unwrap_or_default() } else { host.clone() };
            match tcp_connects(&host, 443, 15).await {
                Ok(us) => self.push(sample_row(op, us).attr("host", shown)),
                Err(e) => self.push(Row::failed(op, ms(t0), &e)),
            }
        }
        let t0 = Instant::now();
        let mut us = Vec::new();
        for _ in 0..16 {
            let s = Instant::now();
            if self.ctx.client.get("/health").timeout(Duration::from_secs(10)).no_retry().send::<Value>().await.is_ok() {
                us.push(s.elapsed().as_micros() as u64);
            }
        }
        // The first opens the connection; the rest reuse it.
        if us.len() > 1 {
            us.remove(0);
            self.push(sample_row("rtt_origin", us));
        } else {
            self.push(Row::failed("rtt_origin", ms(t0), &anyhow::anyhow!("GET /health did not answer")));
        }
    }

    async fn port(&self, b: &DevBox) -> bool {
        let Some(link) = self.hooks.link(self.ctx, b) else {
            self.push(Row::skipped("port", "no_link").on(b));
            return false;
        };
        self.sink.status(&format!("linking {}", b.name));
        let lt = Instant::now();
        if let Err(e) = link.await {
            self.push(Row::failed("port", ms(lt), &e.context("link")).on(b));
            return false;
        }
        let link_ms = ms(lt);
        let Some(port) = free_local_port() else {
            self.push(Row::skipped("port", "no_free_port").on(b));
            return true;
        };
        self.sink.status(&format!("port {port} on {} → localhost", b.name));
        let t0 = Instant::now();
        let mut row = Row::new("port").on(b).attr("port", port).attr("link_ms", link_ms);
        let r: anyhow::Result<()> = async {
            let r = exec(self.ctx, b, &serve_script(port), Duration::from_secs(30)).await?;
            anyhow::ensure!(r.ok(), "the bench server did not start on the box (exit {})", r.code);
            row.phases.insert("listen".into(), ms(t0));
            let mark = Instant::now();
            // Bound here (the box's list arrived), then the first answer
            // through the tunnel (a new connection to the box per socket).
            local_bound(port, Duration::from_secs(15)).await?;
            row.phases.insert("bound".into(), ms(mark));
            let mark = Instant::now();
            local_http_ok(port, Duration::from_secs(15)).await?;
            row.phases.insert("first_byte".into(), ms(mark));
            Ok(())
        }
        .await;
        self.push_result(row, t0, r);
        let _ = exec(self.ctx, b, &format!("pkill -f 'http.server {port}' 2>/dev/null; true"), Duration::from_secs(15)).await;
        true
    }

    // ── the home volume ──────────────────────────────────────────────────────

    /// A file written on `writer` → seen on `reader` (guest clocks; `wall_ms`
    /// is the client's view: write returned → the reader's wait returned).
    async fn home_visible(&self, reader: &DevBox, writer: &DevBox) {
        self.sink.status(&format!("home: {} → {}", writer.name, reader.name));
        let nonce = super::rand_hex(6);
        let file = format!("~/.pt/bench-{nonce}");
        let t0 = Instant::now();
        let ready = Arc::new(tokio::sync::Notify::new());
        let on_line = {
            let ready = ready.clone();
            move |l: &str| {
                if l.trim() == "WAITING" {
                    ready.notify_one();
                }
            }
        };
        let wait_script = as_dev(&format!(
            "mkdir -p ~/.pt; echo WAITING; for i in $(seq 1 9000); do [ -f {file} ] && {{ date +%s%N; exit 0; }}; sleep 0.01; done; exit 1"
        ));
        let waiter = run_long(self.ctx, reader, &wait_script, &on_line, Duration::from_secs(120));
        let write = async {
            tokio::time::timeout(Duration::from_secs(60), ready.notified()).await.map_err(|_| anyhow::anyhow!("the reader never started"))?;
            let w = exec(self.ctx, writer, &as_dev(&format!("mkdir -p ~/.pt; date +%s%N; echo x > {file}; sync")), Duration::from_secs(30)).await?;
            anyhow::ensure!(w.ok(), "write on {} failed (exit {})", writer.name, w.code);
            Ok::<_, anyhow::Error>((w, Instant::now()))
        };
        let (seen, wrote) = tokio::join!(waiter, write);
        let mut row = Row::new("home_visible").on(reader).attr("writer", writer.name.as_str());
        let r: anyhow::Result<()> = (|| {
            let (w, wrote_at) = wrote?;
            let seen = seen?;
            anyhow::ensure!(seen.ok(), "never visible on {} within 90 s", reader.name);
            let t_write = last_number(&w.stdout).ok_or_else(|| anyhow::anyhow!("no write time"))?;
            let t_seen = last_number(&seen.stdout).ok_or_else(|| anyhow::anyhow!("no read time"))?;
            row.ms = t_seen.saturating_sub(t_write) / 1_000_000;
            row.attrs.insert("wall_ms".into(), ms(wrote_at).into());
            Ok(())
        })();
        let _ = exec(self.ctx, reader, &format!("rm -f /home/dev/.pt/bench-{nonce}"), Duration::from_secs(15)).await;
        match r {
            Ok(()) => {
                row.ok = true;
                self.push(row);
            }
            Err(e) => self.push(Row { box_name: row.box_name, ..Row::failed("home_visible", ms(t0), &e) }),
        }
    }

    /// Fresh random bytes to a scratch volume (every block missing: the
    /// link's speed), then the same again (nothing missing: the protocol's
    /// floor). The volume is deleted after.
    async fn upload(&self) {
        let mib = self.opts.upload_mib.unwrap_or(self.opts.suite.upload_mib()).clamp(1, 1024);
        let vol_name = format!("home-perf-{}", self.run);
        self.sink.status(&format!("uploading {mib} MiB to {vol_name}"));
        let t0 = Instant::now();
        let vol = match ptxp_api::volumes::Volume::open(&self.ctx.client, &vol_name).await {
            Ok(v) => v,
            Err(e) => {
                self.push(Row::failed("upload", ms(t0), &e.into()));
                return;
            }
        };
        let files = random_files(mib);
        let total: u64 = files.iter().map(|f| f.len() as u64).sum();
        for (op, expect_new) in [("upload", true), ("upload_warm", false)] {
            let mut up = ptxp_api::volumes::Uploader::new();
            for (i, f) in files.iter().enumerate() {
                up.bytes(f.clone(), &format!("/bench/f{i}"), 0o644);
            }
            let t = Instant::now();
            let r = vol.upload(up, ptxp_api::volumes::UploadOpts::default(), &ptxp_ui::Quiet).await;
            let took = ms(t);
            match r {
                Ok(res) => {
                    let mut row = Row::new(op).attr("files", files.len()).attr("sent_bytes", res.uploaded_bytes).attr("wire_bytes", res.wire_bytes);
                    row.phases = upload_phases(&res.phases);
                    row.ms = took;
                    row.bytes = Some(total);
                    row.attrs.insert("mib_s".into(), json!(((total as f64 / 1_048_576.0) / (took.max(1) as f64 / 1000.0) * 10.0).round() / 10.0));
                    // A warm re-upload that sends blocks again is a protocol regression.
                    row.ok = expect_new || res.uploaded_bytes == 0;
                    if !row.ok {
                        row.error_code = Some("resent_blocks".into());
                    }
                    self.push(row);
                }
                Err(e) => {
                    self.push(Row::failed(op, took, &e));
                    break;
                }
            }
        }
        if !self.opts.keep {
            let _ = self.ctx.client.delete(format!("/v1/volumes/{}", vol.id())).query("missing_ok", "true").send_unit().await;
        }
    }

    /// `--upload-home`: this computer's home as onboarding moves it, to a
    /// scratch volume: cold (fresh hash cache, every block missing), then
    /// unchanged (the cache, nothing sent).
    async fn upload_home(&self) {
        if !self.opts.upload_home {
            return;
        }
        let vol = format!("home-perf-{}-h", self.run);
        if let Ok(mut v) = self.volumes.lock() {
            v.push(vol.clone());
        }
        for (op, cold) in [("upload_home", true), ("upload_home_warm", false)] {
            let Some(f) = self.hooks.upload_home(self.ctx, &vol, cold) else {
                self.push(Row::skipped(op, "no_home_hook"));
                return;
            };
            self.sink.status(&format!("{op}: this home to {vol}"));
            let t0 = Instant::now();
            match f.await {
                Ok(h) => {
                    let took = ms(t0);
                    let mut r = Row::new(op).attr("files", h.files).attr("skipped", h.skipped).attr("sent_bytes", h.sent_bytes).attr("wire_bytes", h.wire_bytes);
                    r.ms = took;
                    r.bytes = Some(h.bytes);
                    r.phases = h.phases;
                    let mib_s = |b: u64| json!(((b as f64 / 1_048_576.0) / (took.max(1) as f64 / 1000.0) * 10.0).round() / 10.0);
                    r.attrs.insert("mib_s".into(), mib_s(h.bytes));
                    r.attrs.insert("wire_mib_s".into(), mib_s(h.wire_bytes));
                    r.ok = cold || h.sent_bytes == 0;
                    if !r.ok {
                        r.error_code = Some("resent_blocks".into());
                    }
                    self.push(r);
                }
                Err(e) => {
                    self.push(Row::failed(op, ms(t0), &e));
                    return;
                }
            }
        }
    }

    async fn scan(&self) {
        let Some(f) = self.hooks.scan() else {
            self.push(Row::skipped("scan", "no_scan"));
            return;
        };
        self.sink.status("scanning this computer");
        let t0 = Instant::now();
        match f.await {
            Ok(s) => {
                let mut r = Row::new("scan").attr("files", s.files).attr("kinds", s.kinds);
                r.ms = ms(t0);
                r.ok = true;
                self.push(r);
            }
            Err(e) => self.push(Row::failed("scan", ms(t0), &e)),
        }
    }

    /// Every sandbox the run created, deleted in parallel (unless `keep`).
    pub async fn cleanup(&self) {
        if self.opts.keep {
            return;
        }
        let ids: Vec<String> = self.created.lock().map(|c| c.clone()).unwrap_or_default();
        futures_util::future::join_all(ids.iter().map(|id| async move {
            for attempt in 0..3 {
                match self.ctx.client.delete(format!("/v1/sandboxes/{id}")).timeout(Duration::from_secs(60)).send_unit().await {
                    Ok(()) => return,
                    Err(e) if e.is_not_found() => return,
                    Err(e) if e.is_transient() => tokio::time::sleep(e.retry_wait(attempt)).await,
                    Err(_) => return,
                }
            }
        }))
        .await;
        // Volumes after the boxes that mount them (a delete is asynchronous:
        // a volume still mounted answers 409 for a little while).
        let vols: Vec<String> = self.volumes.lock().map(|v| v.clone()).unwrap_or_default();
        futures_util::future::join_all(vols.iter().map(|v| async move {
            for _ in 0..45 {
                match self.ctx.client.delete(format!("/v1/volumes/{v}")).query("missing_ok", "true").timeout(Duration::from_secs(30)).send_unit().await {
                    Ok(()) => return,
                    Err(e) if e.is_not_found() => return,
                    Err(e) if e.status() == Some(409) || e.is_transient() => tokio::time::sleep(Duration::from_secs(2)).await,
                    Err(_) => return,
                }
            }
        }))
        .await;
    }
}

/// An upload's phases as row phases.
fn upload_phases(p: &ptxp_api::volumes::UploadPhases) -> BTreeMap<String, u64> {
    [("list", p.list_ms), ("hash", p.hash_ms), ("plan", p.plan_ms), ("blocks", p.blocks_ms), ("commit", p.commit_ms)].into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// `n` TCP connects to `host:port` (one DNS lookup first), µs each.
async fn tcp_connects(host: &str, port: u16, n: usize) -> anyhow::Result<Vec<u64>> {
    let addr = tokio::net::lookup_host((host, port)).await?.next().ok_or_else(|| anyhow::anyhow!("{host} does not resolve"))?;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let s = Instant::now();
        let c = tokio::time::timeout(Duration::from_secs(5), tokio::net::TcpStream::connect(addr)).await;
        if let Ok(Ok(sock)) = c {
            out.push(s.elapsed().as_micros() as u64);
            drop(sock);
        }
    }
    anyhow::ensure!(!out.is_empty(), "no connect to {host}:{port} succeeded");
    Ok(out)
}

/// A row of samples (µs): ms = p50, attrs p90 and min in ms.
fn sample_row(op: &str, us: Vec<u64>) -> Row {
    let mut sorted = us;
    sorted.sort_unstable();
    let p = |q: f64| crate::query::percentile(&sorted, q);
    let to_ms = |us: u64| (us as f64 / 100.0).round() / 10.0;
    let mut r = Row::new(op).attr("n", sorted.len()).attr("p50", to_ms(p(50.0))).attr("p90", to_ms(p(90.0))).attr("min", to_ms(sorted[0]));
    r.ms = p(50.0).div_ceil(1000);
    r.ok = true;
    r.samples = sorted.iter().map(|u| u.div_ceil(1000)).collect();
    r
}

// ── pieces ───────────────────────────────────────────────────────────────────

/// The `ptxp_api::boxes::create` body (template, root volume, the home at
/// /home/dev shared per node, the three metadata keys, never archived or
/// deleted), for a test home. Unlike a user's primary (no idle sleep since
/// 2026-12-12) a bench box sleeps after 60 idle min, so one a run leaves
/// behind stops by itself. No env: a root-volume box created with env fails
/// to boot (lesson 1).
pub(super) fn create_body(name: &str, home: &str, size: Size, region: Option<&str>) -> Value {
    let mut body = json!({
        "template": spec::TEMPLATE,
        "name": spec::sandbox_name(name),
        "cpu": size.cpu,
        "ram_mb": size.ram_mb,
        "disk_gb": size.disk_gb,
        "root_volume": true,
        "volumes": { spec::HOME_MOUNT: ptxp_api::sandbox::node_mount_spec(home) },
        "metadata": { spec::META_KIND: spec::KIND_BOX, spec::META_BOX: name, spec::META_HOME: home },
        "auto_stop_minutes": 60,
        "auto_archive_days": 0,
        "auto_delete_days": 0,
    });
    if let Some(r) = region {
        body["region"] = Value::String(r.to_string());
    }
    body
}

/// The fork's row with the name and metadata the fork body asked for.
pub(super) fn as_fork(mut v: Value, body: &Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        o.insert("name".into(), body["name"].clone());
        let md = o.entry("metadata").or_insert_with(|| json!({}));
        if !md.is_object() {
            *md = json!({});
        }
        if let (Some(md), Some(want)) = (md.as_object_mut(), body["metadata"].as_object()) {
            for (k, x) in want {
                md.insert(k.clone(), x.clone());
            }
        }
    }
    v
}

/// The last bytes the terminal printed, readable, for a failed attach.
fn tail_text(buf: &[u8]) -> String {
    let s = String::from_utf8_lossy(&buf[buf.len().saturating_sub(400)..]);
    let clean: String = s.chars().filter(|c| !c.is_control() || *c == '\n').collect::<String>().replace('\n', " ⏎ ");
    let t = clean.trim();
    let n = t.chars().count();
    t.chars().skip(n.saturating_sub(160)).collect()
}

/// A create answers 404 `template not found` (no code) or 409 `template not ready`.
fn is_template_missing(e: &ApiError) -> bool {
    e.status() == Some(404) || matches!(e, ApiError::Http { message, .. } if message.starts_with("template not"))
}

const DEAD: &[&str] = &["failed", "failed-start", "deleted", "error"];

/// Polls until `running`; each state seen before it becomes a phase of the
/// time spent in it (`provisioning`, `starting`, …).
async fn until_running(ctx: &Ctx, id: &str, phases: &mut BTreeMap<String, u64>, mark: &mut Instant, deadline: Instant) -> anyhow::Result<Value> {
    let mut state: Option<String> = None;
    let mut errors = 0;
    loop {
        match ctx.client.get(format!("/v1/sandboxes/{id}")).timeout(Duration::from_secs(15)).send::<Value>().await {
            Ok(v) => {
                errors = 0;
                let s = v.get("state").and_then(Value::as_str).unwrap_or("").to_string();
                if state.as_deref() != Some(s.as_str()) {
                    if let Some(prev) = state.take() {
                        *phases.entry(phase_key(&prev)).or_default() += ms(*mark);
                        *mark = Instant::now();
                    }
                    state = Some(s.clone());
                }
                if s == "running" {
                    return Ok(v);
                }
                if DEAD.contains(&s.as_str()) {
                    return Err(ApiError::Http {
                        method: "GET".into(),
                        path: format!("/v1/sandboxes/{id}"),
                        status: 200,
                        code: Some(format!("box_{}", s.replace('-', "_"))),
                        message: format!("box is {s}"),
                        body: Value::Null,
                        retry_after: None,
                    }
                    .into());
                }
            }
            Err(e) if e.is_transient() && errors < 10 => errors += 1,
            Err(e) => return Err(e.into()),
        }
        if Instant::now() > deadline {
            return Err(ApiError::Timeout(format!("box {id} still {}", state.unwrap_or_default())).into());
        }
        tokio::time::sleep(POLL).await;
    }
}

/// A state as a phase key (`failed-start` → `failed_start`).
fn phase_key(state: &str) -> String {
    let k: String = state.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' }).collect();
    if k.is_empty() { "unknown".into() } else { k }
}

/// `running` is not usable yet: time to the first exec that answers.
async fn first_exec(ctx: &Ctx, b: &DevBox, phases: &mut BTreeMap<String, u64>, mark: &mut Instant) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        match exec(ctx, b, "true", Duration::from_secs(20)).await {
            Ok(_) => break,
            Err(e) if Instant::now() < deadline && (e.is_transient() || matches!(e.status(), Some(404 | 409))) => {
                tokio::time::sleep(POLL).await;
            }
            Err(e) => return Err(e.into()),
        }
    }
    phases.insert("exec".into(), ms(*mark));
    *mark = Instant::now();
    Ok(())
}

async fn stop(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    ctx.client
        .post(format!("/v1/sandboxes/{id}/stop"))
        .query("wait_for_state", "stopped")
        .json(&json!({}))
        .timeout(Duration::from_secs(180))
        .send_unit()
        .await?;
    // A wait the server cut short: poll the rest.
    let deadline = Instant::now() + Duration::from_secs(180);
    loop {
        let v: Value = ctx.client.get(format!("/v1/sandboxes/{id}")).send().await?;
        match v.get("state").and_then(Value::as_str) {
            Some("stopped" | "archived") => return Ok(()),
            Some(s) if DEAD.contains(&s) => anyhow::bail!("box is {s}"),
            _ if Instant::now() > deadline => return Err(ApiError::Timeout(format!("stopping {id}")).into()),
            _ => tokio::time::sleep(POLL).await,
        }
    }
}

/// Reads frames into `buf` until `done(buf)` or `timeout`.
async fn read_until(ws: &mut ptxp_api::ws::Ws, buf: &mut Vec<u8>, done: impl Fn(&[u8]) -> bool, timeout: Duration) -> anyhow::Result<()> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let next = tokio::time::timeout_at(deadline, ws.next()).await;
        match next {
            Err(_) => return Err(ApiError::Timeout("terminal".into()).into()),
            Ok(None) => anyhow::bail!("the terminal closed"),
            Ok(Some(Err(e))) => return Err(ApiError::Connection("terminal".into(), e.to_string()).into()),
            Ok(Some(Ok(Message::Binary(b)))) => buf.extend_from_slice(&b),
            Ok(Some(Ok(Message::Text(t)))) => buf.extend_from_slice(t.as_bytes()),
            Ok(Some(Ok(Message::Close(_)))) => anyhow::bail!("the terminal closed"),
            Ok(Some(Ok(_))) => {}
        }
        if done(buf) {
            return Ok(());
        }
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// The echo row from keystroke samples (µs): ms = p50, attrs p90/p99 and
/// the keys that never echoed. Samples are kept in ms for the trend.
pub(super) fn echo_row(samples_us: Vec<u64>, lost: u64, keys: usize) -> Row {
    let mut sorted = samples_us;
    sorted.sort_unstable();
    let p = |q: f64| crate::query::percentile(&sorted, q);
    let to_ms = |us: u64| (us as f64 / 1000.0 * 10.0).round() / 10.0;
    let mut row = Row::new("echo").attr("n", sorted.len()).attr("lost", lost).attr("keys", keys);
    row.ok = !sorted.is_empty() && lost * 20 <= keys as u64;
    if row.ok {
        row.ms = p(50.0).div_ceil(1000);
        row.attrs.insert("p50".into(), json!(to_ms(p(50.0))));
        row.attrs.insert("p90".into(), json!(to_ms(p(90.0))));
        row.attrs.insert("p99".into(), json!(to_ms(p(99.0))));
        row.attrs.insert("max".into(), json!(to_ms(sorted.last().copied().unwrap_or(0))));
    } else {
        row.error_code = Some("keys_lost".into());
    }
    row.samples = sorted.iter().map(|us| us.div_ceil(1000)).collect();
    row
}

/// The guest's `date +%s%N` (the last line that is all digits).
pub(super) fn last_number(out: &str) -> Option<u64> {
    out.lines().rev().map(str::trim).find(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit())).and_then(|l| l.parse().ok())
}

/// Starts a static server as dev on 127.0.0.1:`port` and returns once the
/// kernel lists the socket as listening (`/proc/net/tcp`, no `ss` needed).
pub(super) fn serve_script(port: u16) -> String {
    format!(
        "{start}; hex=$(printf %04X {port}); for i in $(seq 1 200); do \
         awk -v p=\":$hex\" '$2 ~ p\"$\" && $4 == \"0A\" {{ f = 1 }} END {{ exit !f }}' /proc/net/tcp /proc/net/tcp6 2>/dev/null && exit 0; \
         sleep 0.025; done; exit 1",
        start = as_dev(&format!("cd /tmp && (nohup python3 -m http.server {port} --bind 127.0.0.1 >/dev/null 2>&1 &)")),
    )
}

/// A port in the bench range that is free here, so the link can bind the
/// same number (it would pick another when taken).
fn free_local_port() -> Option<u16> {
    let mut b = [0u8; 2];
    let _ = getrandom::fill(&mut b);
    let start = 38_000 + (u16::from_le_bytes(b) % 1000);
    (0..1000u16).map(|i| 38_000 + (start - 38_000 + i) % 1000).find(|p| std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok())
}

/// Something accepts on 127.0.0.1:`port` (the link bound it).
async fn local_bound(port: u16, timeout: Duration) -> anyhow::Result<()> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_millis(200), tokio::net::TcpStream::connect(("127.0.0.1", port))).await {
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err(ApiError::Timeout(format!("localhost:{port} never bound")).into());
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// GET / on localhost:`port` until it answers HTTP (any status).
async fn local_http_ok(port: u16, timeout: Duration) -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let deadline = Instant::now() + timeout;
    loop {
        let attempt = async {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
            s.write_all(format!("GET / HTTP/1.0\r\nHost: localhost:{port}\r\n\r\n").as_bytes()).await?;
            let mut head = [0u8; 12];
            s.read_exact(&mut head).await?;
            Ok::<bool, std::io::Error>(head.starts_with(b"HTTP/"))
        };
        if let Ok(Ok(true)) = tokio::time::timeout(Duration::from_secs(2), attempt).await {
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err(ApiError::Timeout(format!("localhost:{port}")).into());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// `mib` MiB of fresh random bytes as 4 MiB files (blocks the org has never
/// seen; several files so blocks go up in parallel).
pub(super) fn random_files(mib: usize) -> Vec<Bytes> {
    let mut seed = [0u8; 8];
    let _ = getrandom::fill(&mut seed);
    let mut x = u64::from_le_bytes(seed) | 1;
    let mut left = mib << 20;
    let mut out = Vec::new();
    while left > 0 {
        let n = left.min(4 << 20);
        let mut v = Vec::with_capacity(n);
        while v.len() < n {
            // xorshift64*: fast, and plenty for bytes nobody has.
            x ^= x >> 12;
            x ^= x << 25;
            x ^= x >> 27;
            v.extend_from_slice(&x.wrapping_mul(0x2545_F491_4F6C_DD1D).to_le_bytes());
        }
        v.truncate(n);
        out.push(Bytes::from(v));
        left -= n;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_create_body_is_a_box_on_the_test_home() {
        let b = create_body("bench-ab12-1", "home-bench", Size::default(), Some("eu-west"));
        assert_eq!(b["name"], "box-bench-ab12-1");
        assert_eq!(b["template"], ptxp_api::spec::TEMPLATE);
        assert_eq!(b["root_volume"], true);
        assert_eq!(b["volumes"]["/home/dev"]["volume"], "home-bench");
        assert_eq!(b["volumes"]["/home/dev"]["share"], "node");
        assert_eq!(b["volumes"]["/home/dev"]["share_fallback"], "private");
        assert_eq!(b["metadata"]["pt.experience"], "box");
        assert_eq!(b["metadata"]["pt.box"], "bench-ab12-1");
        assert_eq!(b["metadata"]["pt.home"], "home-bench");
        assert_eq!(b["region"], "eu-west");
        assert_eq!((b["cpu"].as_u64(), b["ram_mb"].as_u64()), (Some(4), Some(8192)));
        // Lesson 1: no env on a root-volume box.
        assert!(b.get("env").is_none());
        assert!(create_body("x", "home-bench", Size::default(), None).get("region").is_none());
    }

    #[test]
    fn echo_rows() {
        let r = echo_row((1..=200).map(|i| i * 1000 + 400).collect(), 0, 200);
        assert!(r.ok);
        assert_eq!(r.ms, 101);
        assert_eq!(r.attrs["p50"], json!(100.4));
        assert_eq!(r.attrs["p90"], json!(180.4));
        assert_eq!(r.attrs["p99"], json!(198.4));
        assert_eq!(r.samples.len(), 200);
        assert_eq!(r.samples[0], 2);
        // More than 5 % of the keys lost: a failure, not a fast number.
        let bad = echo_row(vec![1000; 180], 20, 200);
        assert!(!bad.ok);
        assert_eq!(bad.error_code.as_deref(), Some("keys_lost"));
        assert!(!echo_row(vec![], 0, 0).ok);
    }

    #[test]
    fn guest_clock_lines() {
        assert_eq!(last_number("WAITING\n1761276270421000000\n"), Some(1_761_276_270_421_000_000));
        assert_eq!(last_number("1\nfoo\n"), Some(1));
        assert_eq!(last_number("no numbers"), None);
    }

    #[test]
    fn the_serve_script_checks_the_listening_socket() {
        let s = serve_script(38123);
        assert!(s.contains("http.server 38123 --bind 127.0.0.1"));
        assert!(s.contains("printf %04X 38123"));
        assert!(s.contains("/proc/net/tcp"));
        assert!(s.starts_with("su - dev"));
        // The awk program matches a LISTEN (0A) row of that port in a real table.
        let table = "  sl  local_address rem_address   st\n   0: 0100007F:94EB 00000000:0000 0A 00000000\n";
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("tcp");
        std::fs::write(&p, table).unwrap();
        let ok = std::process::Command::new("awk")
            .args(["-v", "p=:94EB", "$2 ~ p\"$\" && $4 == \"0A\" { f = 1 } END { exit !f }"])
            .arg(&p)
            .status()
            .unwrap();
        assert!(ok.success());
        let other = std::process::Command::new("awk")
            .args(["-v", "p=:94EC", "$2 ~ p\"$\" && $4 == \"0A\" { f = 1 } END { exit !f }"])
            .arg(&p)
            .status()
            .unwrap();
        assert!(!other.success());
    }

    #[test]
    fn random_files_are_fresh() {
        let a = random_files(9);
        assert_eq!(a.iter().map(|f| f.len()).collect::<Vec<_>>(), [4 << 20, 4 << 20, 1 << 20]);
        let b = random_files(1);
        assert_ne!(a[2][..64], b[0][..64]);
        // Not a repeating pattern inside a file (each 1 MiB block distinct).
        assert_ne!(a[0][..1 << 20], a[0][1 << 20..2 << 20]);
    }

    #[test]
    fn a_fork_reads_as_the_box_asked_for() {
        let body = json!({ "name": "box-bench-ab12-f", "metadata": { "pt.experience": "box", "pt.box": "bench-ab12-f", "pt.home": "home-bench" } });
        let row = json!({ "id": "sbx_1", "name": "sbx-fork-of-x", "state": "running", "metadata": { "other": "kept" } });
        let v = as_fork(row, &body);
        assert_eq!(v["name"], "box-bench-ab12-f");
        assert_eq!(v["metadata"]["pt.box"], "bench-ab12-f");
        assert_eq!(v["metadata"]["other"], "kept");
        let bare = as_fork(json!({ "id": "sbx_2", "metadata": null }), &body);
        assert_eq!(bare["metadata"]["pt.experience"], "box");
    }

    #[test]
    fn terminal_tails_are_readable() {
        assert_eq!(tail_text(b"\x1b[0msu: user dev does not exist\r\n"), "[0msu: user dev does not exist ⏎");
        assert_eq!(tail_text(&[b'x'; 1000]).len(), 160);
    }

    #[test]
    fn phase_keys() {
        assert_eq!(phase_key("provisioning"), "provisioning");
        assert_eq!(phase_key("failed-start"), "failed_start");
        assert_eq!(phase_key(""), "unknown");
    }

    #[test]
    fn a_free_port_in_range() {
        let p = free_local_port().unwrap();
        assert!((38_000..39_000).contains(&p));
    }
}
