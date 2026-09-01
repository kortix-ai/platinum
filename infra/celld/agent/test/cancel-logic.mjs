// CANCELLING A TURN MUST STOP THE COMMAND.
//
// pi's bash tool is handed an abort signal and honours it — for its own return
// value. That is not the same as stopping anything. Before these claims, an
// aborted `sleep 5` slept the full five seconds, ran to completion, and only
// then told the caller it had been cancelled: a user stopping a runaway build
// got no relief, the cell stayed blocked for the whole timeout, and the command
// went on touching the workspace after the agent had stopped listening.
//
// The wire is: pi names it `abortSignal` in ExecOptions (NOT `signal`, which is
// what made this a silent no-op), the env passes it to fetch, the connection
// drops, and the daemon kills the process group.
import { mkdir, rm, stat } from "node:fs/promises";
import { piTools } from "../src/pitools.js";

process.env.TOKEN = "cancel-token";
process.env.WORK_ROOT = "/tmp/cancel-work";
const PORT = 7143;
await rm(process.env.WORK_ROOT, { recursive: true, force: true });
await mkdir(process.env.WORK_ROOT, { recursive: true });
const { createDaemon } = await import("../daemon/server.js");
const server = createDaemon();
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

let bad = 0, claims = 0;
const check = (n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } };

const ops = new Map();
const sql = { exec: (q, ...a) => {
  if (/^INSERT OR IGNORE INTO ops/.test(q)) { if (!ops.has(a[0])) ops.set(a[0], { id: a[0], status: "running" }); }
  else if (/^UPDATE ops SET status/.test(q)) { const r = ops.get(a[3]); if (r) { r.status = a[0]; r.out = a[1]; } }
} };
const E = { TOOL_DAEMON_URL: `http://127.0.0.1:${PORT}`, TOOL_DAEMON_TOKEN: "cancel-token" };
const bash = () => piTools(E, "sess", sql).find((t) => t.name === "bash");
const run = async (id, command, signal) => {
  const t0 = Date.now();
  try { const r = await bash().execute(id, { command }, signal, undefined, undefined);
        return { ms: Date.now() - t0, text: r.content?.[0]?.text ?? "" }; }
  catch (e) { return { ms: Date.now() - t0, threw: String(e?.message ?? e) }; }
};
const there = async (p) => await stat(`${process.env.WORK_ROOT}/sess/${p}`).then(() => true, () => false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the caller is released promptly ─────────────────────────────────────────
const ac = new AbortController();
setTimeout(() => ac.abort(), 300);
const aborted = await run("call_abort", "sleep 5; echo LATE > late.txt", ac.signal);
check("an aborted command returns in well under its runtime, not after it",
  aborted.ms < 1500, `${aborted.ms}ms`);
check("and the caller is told it was aborted", /abort/i.test(aborted.threw ?? aborted.text), JSON.stringify(aborted).slice(0, 120));

// ── the command is actually dead ────────────────────────────────────────────
// The claim above is satisfied by merely dropping the connection. This one is
// not: if the daemon kept running it, the side effect lands after the abort.
await sleep(5500);
check("THE COMMAND ITSELF IS KILLED, not left running past the abort",
  (await there("late.txt")) === false, "late.txt was written after the abort");

// ── the whole process group goes, not just bash ─────────────────────────────
// `bash -lc` may exec a subshell; killing bash alone leaves a grandchild
// writing into the workspace with nothing left to observe it.
const ac2 = new AbortController();
setTimeout(() => ac2.abort(), 300);
await run("call_group", "( sleep 4; echo ORPHAN > orphan.txt ) & wait", ac2.signal);
await sleep(4800);
check("a grandchild process is killed with it", (await there("orphan.txt")) === false,
  "orphan.txt was written by a surviving grandchild");

// ── the ledger is not left saying 'may have run' ────────────────────────────
// 'running' is the state that means "outcome unknown", and it makes every later
// retry of that id permanently unanswerable. A cancellation is a known outcome.
check("the cell's op ledger does not strand a cancelled call at 'running'",
  ops.get("call_abort")?.status && ops.get("call_abort").status !== "running",
  JSON.stringify(ops.get("call_abort") ?? null));

// ── an un-aborted command is untouched ──────────────────────────────────────
const fine = await run("call_fine", "echo STILL_FINE");
check("a command with no abort signal still runs normally", /STILL_FINE/.test(fine.text ?? ""), JSON.stringify(fine).slice(0, 100));
const slow = await run("call_slow", "sleep 1; echo SLOW_OK");
check("and a slow one is not cancelled by its own duration", /SLOW_OK/.test(slow.text ?? ""), JSON.stringify(slow).slice(0, 100));

// ── A DROPPED CONNECTION IS NOT A CANCELLATION ──────────────────────────────
// The first version of this killed the command whenever the socket closed. That
// passed every claim above and broke crash recovery, which is the opposite
// case: a cell SIGKILLed mid-command is exactly when the command should FINISH,
// so the retry carrying the same toolCallId is answered from the ledger instead
// of running again. The two are indistinguishable at the socket, so cancelling
// says so on /cancel and a disconnect means nothing.
{
  const ac3 = new AbortController();
  fetch(`http://127.0.0.1:${PORT}/exec`, {
    method: "POST",
    headers: { authorization: "Bearer cancel-token", "content-type": "application/json" },
    body: JSON.stringify({ opId: "call_dropped-exec-0", sessionId: "sess", command: "sleep 2; echo SURVIVED > survived.txt" }),
    signal: ac3.signal,
  }).catch(() => {});
  await sleep(300);
  ac3.abort();              // the caller vanishes — no /cancel is sent
  await sleep(2600);
  check("a command whose caller merely vanished RUNS TO COMPLETION",
    (await there("survived.txt")) === true, "the command was killed by a disconnect alone");
}

await new Promise((r) => server.close(r));
console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  cancelling a turn stops the command: ${claims} claims`);
process.exit(bad ? 1 : 0);
