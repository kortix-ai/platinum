// THE TOOL DAEMON — the "workspace" half of an agent cell.
//
// The cell is a V8 isolate: no filesystem, no processes. So every tool that
// needs either one becomes an HTTP call to this daemon, which owns a directory
// per session and runs commands in it. There is no SSH and no agent protocol —
// the whole contract is three POST routes and a bearer token.
//
// THE ONE RULE THAT MATTERS: every mutating call carries `opId`, and results are
// cached by it. A cell can crash mid-command and be resumed on another node; it
// will retry the tool call with the SAME id, because pi's toolCallId is stable.
// Without the cache that retry re-runs the command — `rm -rf build && ...` twice.
// With it, the retry returns the first result and nothing runs again.
//
// The ledger is in memory here, which is honest for a prototype and wrong for
// production: restarting the daemon forgets it, so a retry that spans a daemon
// restart WILL re-run. Persisting it is a SQLite file and a day's work; the
// shape of the fix does not change.
import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, normalize, resolve } from "node:path";

const PORT = Number(process.env.PORT ?? 7070);
const TOKEN = process.env.TOKEN ?? "dev-token";
const ROOT = process.env.WORK_ROOT ?? "/tmp/agent-cell-work";

/** opId -> result. See the note above about what this does NOT survive. */
const seen = new Map();
/**
 * opId -> the promise of a call that is STILL RUNNING.
 *
 * Caching completed results is not enough, and the crash test proved it: a cell
 * killed mid-command is restarted in seconds and retries with the same
 * toolCallId while the FIRST command is still executing. `seen` has nothing
 * yet, so the retry starts a second copy — measured, runs 1 -> 2.
 *
 * That is the exact hazard the op ledger exists to name: "may have run". The
 * ledger lets the cell know; this makes the daemon do something about it, by
 * making a concurrent retry await the original instead of racing it.
 */
const inflight = new Map();
/** opId -> count, so a test can prove a retry did not re-execute. */
const ran = new Map();

// A session id arrives from the cell and becomes a directory name, so it is
// filtered rather than trusted: `../../etc` must not escape the work root.
const workdirFor = (sessionId) => {
  const safe = String(sessionId ?? "default").replace(/[^a-zA-Z0-9_-]/g, "");
  return join(ROOT, safe || "default");
};

// Same reasoning for paths inside a session, and one more step than the obvious
// one. `resolve()` is TEXTUAL: it collapses `..` but knows nothing about
// symlinks, so a link inside the session pointing at /etc passes it and then
// reads /etc. An earlier version of this file admitted that in a comment and
// left it; the test that finally asked found `read escape/hosts` returning the
// host's /etc/hosts.
//
// realpath resolves the link, so the containment check sees where the path
// actually LANDS. For a write the target may not exist yet, so the deepest
// existing ancestor is what gets resolved — a link anywhere along the way is
// still caught.
async function safePath(sessionId, p) {
  const base = await realpath(workdirFor(sessionId)).catch(() => workdirFor(sessionId));
  const wanted = resolve(base, normalize(String(p ?? "")));

  let probe = wanted;
  let real = null;
  // Walk up to the first component that exists, and resolve THAT.
  for (let i = 0; i < 64; i++) {
    try { real = await realpath(probe); break; } catch { /* keep walking up */ }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const landed = real ? real + wanted.slice(probe.length) : wanted;
  if (landed !== base && !landed.startsWith(base + "/")) {
    throw new Error(`path escapes the session workspace: ${p}`);
  }
  return landed;
}

function runShell(cwd, command, timeoutSec) {
  return new Promise((done) => {
    const child = spawn("bash", ["-lc", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", killed = false;
    const timer = setTimeout(() => { killed = true; child.kill("SIGKILL"); }, timeoutSec * 1000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({
        // Truncated from the END: the tail of a build log is the part that says
        // what failed, and an untruncated log is a context-window bill.
        stdout: out.slice(-50_000),
        stderr: err.slice(-20_000),
        exitCode: killed ? 124 : (code ?? -1),
        killed,
      });
    });
  });
}

const json = (res, code, body) => {
  const b = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(b) });
  res.end(b);
};

const readBody = (req) => new Promise((done, fail) => {
  let raw = "";
  req.on("data", (c) => { raw += c; if (raw.length > 8_000_000) { fail(new Error("body too large")); req.destroy(); } });
  req.on("end", () => { try { done(raw ? JSON.parse(raw) : {}); } catch (e) { fail(e); } });
});

export function createDaemon() {
  return createServer(async (req, res) => {
    // Declared out here so the catch can clear the in-flight registration. An
    // entry left behind makes every future retry of that id wait on a promise
    // nobody will settle — a hang instead of an error, which is worse.
    let currentOp = null;
    let settle = null;
    try {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: "unauthorized" });
      const url = new URL(req.url, "http://d");

      // Test/ops introspection: how many times each op actually executed. This is
      // what makes "the retry did not re-run" an assertion rather than a belief.
      if (url.pathname === "/_ops") {
        return json(res, 200, { ops: [...ran.entries()].map(([id, n]) => ({ id, runs: n })) });
      }
      if (url.pathname === "/health") return json(res, 200, { ok: true });
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });

      const body = await readBody(req);
      const { opId, sessionId } = body;
      if (!opId) return json(res, 400, { error: "opId is required — it is what makes a retry safe" });

      // THE IDEMPOTENCY GATE. Before any work, for every route.
      if (seen.has(opId)) return json(res, 200, { ...seen.get(opId), replayed: true });
      // SINGLE FLIGHT. A retry that arrives while the original is still running
      // waits for it rather than starting a second execution.
      if (inflight.has(opId)) {
        return json(res, 200, { ...(await inflight.get(opId)), replayed: true, joined: true });
      }

      // REGISTER BEFORE THE FIRST AWAIT. This used to sit after
      // `await mkdir(...)`, and an await is exactly where three concurrent
      // retries slip past each other: all three checked `inflight`, all three
      // found it empty, all three yielded at the mkdir, and only then did they
      // register. Measured: three retries, TWO executions.
      //
      // Nothing may await between the check above and this line.
      currentOp = opId;
      inflight.set(opId, new Promise((r) => { settle = r; }));

      const cwd = workdirFor(sessionId);
      await mkdir(cwd, { recursive: true });
      let result;

      if (url.pathname === "/exec") {
        ran.set(opId, (ran.get(opId) ?? 0) + 1);
        result = await runShell(cwd, String(body.command ?? ""), Number(body.timeout ?? 120));
      } else if (url.pathname === "/read") {
        ran.set(opId, (ran.get(opId) ?? 0) + 1);
        try {
          const text = await readFile(await safePath(sessionId, body.path), "utf8");
          const lines = text.split("\n");
          const offset = Number(body.offset ?? 0);
          const limit = Number(body.limit ?? lines.length);
          result = { content: lines.slice(offset, offset + limit).join("\n"), lines: lines.length };
        } catch (e) { result = { error: String(e.message ?? e) }; }
      } else if (url.pathname === "/write") {
        ran.set(opId, (ran.get(opId) ?? 0) + 1);
        try {
          const full = await safePath(sessionId, body.path);
          await mkdir(dirname(full), { recursive: true });
          await writeFile(full, String(body.content ?? ""), "utf8");
          result = { ok: true, path: body.path };
        } catch (e) { result = { ok: false, error: String(e.message ?? e) }; }
      } else {
        return json(res, 404, { error: "no such route" });
      }

      seen.set(opId, result);
      inflight.delete(opId);
      settle(result);
      return json(res, 200, result);
    } catch (e) {
      const failure = { error: String(e?.message ?? e) };
      if (currentOp) {
        inflight.delete(currentOp);
        // Settle the waiters with the failure rather than leaving them hanging.
        // They get an error, which is a result they can act on.
        if (settle) settle(failure);
      }
      return json(res, 500, failure);
    }
  });
}

// Only listen when run directly, so tests can import and drive it.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  createDaemon().listen(PORT, "0.0.0.0", () => {
    console.log(`[daemon] listening on :${PORT}, work root ${ROOT}`);
  });
}
