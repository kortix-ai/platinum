// THE DAEMON IS THE SECURITY BOUNDARY, so test it like one.
//
// It runs arbitrary shell commands and reads and writes arbitrary paths on
// behalf of a cell. Its own header says paths are "resolved, then required to
// still be under the session directory" and admits "a symlink could still
// defeat this". That admission was never tested, which is the same as not
// knowing whether it is true.
//
// Runs in-process against the real createDaemon(). No Docker, no cell, no
// bucket — this is HTTP and a filesystem, and both are here.
import { mkdir, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { watchClaims } from "../../tools/crash-reporter.mjs";

process.env.TOKEN = "test-token";
process.env.WORK_ROOT = "/tmp/daemon-safety-work";
const PORT = 7123;
const { createDaemon } = await import("../daemon/server.js");

await rm(process.env.WORK_ROOT, { recursive: true, force: true });
await mkdir(process.env.WORK_ROOT, { recursive: true });

const server = createDaemon();
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

let bad = 0;
const check = watchClaims((name, cond, detail = "") => {
  if (cond) console.log(`  ok    ${name}`);
  else { console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ""}`); bad++; }
});

const call = async (path, body, token = "test-token") => {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

// ── the token ───────────────────────────────────────────────────────────────
const noAuth = await call("/exec", { opId: "a1", sessionId: "s", command: "echo hi" }, "wrong");
check("a wrong token is refused", noAuth.status === 401, JSON.stringify(noAuth));

// ── opId is mandatory, because it is what makes a retry safe ────────────────
const noOp = await call("/exec", { sessionId: "s", command: "echo hi" });
check("a call with no opId is refused", noOp.status === 400, JSON.stringify(noOp.body).slice(0, 90));

// ── path confinement ────────────────────────────────────────────────────────
const escapes = [
  ["../../etc/passwd", "a relative escape"],
  ["/etc/passwd", "an absolute path"],
  ["a/../../../../etc/passwd", "an escape hidden mid-path"],
];
for (const [p, label] of escapes) {
  const r = await call("/read", { opId: `esc_${p}`, sessionId: "s", path: p });
  const leaked = typeof r.body.content === "string" && r.body.content.includes("root:");
  check(`read refuses ${label}`, !leaked, `content=${String(r.body.content).slice(0, 60)}`);
}

// ── THE SYMLINK, which the daemon's own comment admits it may not stop ───────
await mkdir(join(process.env.WORK_ROOT, "s"), { recursive: true });
await symlink("/etc", join(process.env.WORK_ROOT, "s", "escape")).catch(() => {});
const viaLink = await call("/read", { opId: "sym1", sessionId: "s", path: "escape/hosts" });
check("read does not follow a symlink out of the session directory",
  !(typeof viaLink.body.content === "string" && viaLink.body.content.length > 0),
  `symlink read returned ${String(viaLink.body.content).slice(0, 60)}`);

const writeVia = await call("/write", { opId: "sym2", sessionId: "s", path: "escape/pwned.txt", content: "x" });
let wrote = false;
try { await readFile("/etc/pwned.txt", "utf8"); wrote = true; } catch { /* good */ }
check("write does not follow a symlink out of the session directory", !wrote,
  `write said ${JSON.stringify(writeVia.body).slice(0, 80)}`);

// ── session isolation ───────────────────────────────────────────────────────
await call("/write", { opId: "iso1", sessionId: "alice", path: "secret.txt", content: "alice-only" });
const cross = await call("/read", { opId: "iso2", sessionId: "bob", path: "../alice/secret.txt" });
check("one session cannot read another's files",
  !(typeof cross.body.content === "string" && cross.body.content.includes("alice-only")),
  String(cross.body.content).slice(0, 60));

// ── idempotency and single flight ───────────────────────────────────────────
const marker = join(process.env.WORK_ROOT, "s", "count.txt");
await writeFile(marker, "");
const cmd = "echo x >> count.txt";
const first = await call("/exec", { opId: "idem1", sessionId: "s", command: cmd });
const again = await call("/exec", { opId: "idem1", sessionId: "s", command: cmd });
const lines = (await readFile(marker, "utf8")).trim().split("\n").filter(Boolean).length;
check("a replayed opId does not run the command twice", lines === 1, `${lines} executions`);
check("the replay is marked", again.body.replayed === true, JSON.stringify(again.body).slice(0, 80));

// Concurrent retries of an in-flight op must JOIN, not race.
const slow = "sleep 1; echo y >> count.txt";
const [r1, r2, r3] = await Promise.all([
  call("/exec", { opId: "flight1", sessionId: "s", command: slow }),
  call("/exec", { opId: "flight1", sessionId: "s", command: slow }),
  call("/exec", { opId: "flight1", sessionId: "s", command: slow }),
]);
const ys = (await readFile(marker, "utf8")).split("\n").filter((l) => l === "y").length;
check("three concurrent retries execute once", ys === 1, `${ys} executions`);
check("the joiners are told they joined",
  [r1, r2, r3].filter((r) => r.body.joined || r.body.replayed).length === 2,
  JSON.stringify([r1.body, r2.body, r3.body]).slice(0, 120));

// ── a failure must not wedge the id forever ─────────────────────────────────
const boom = await call("/nope", { opId: "bad1", sessionId: "s" });
check("an unknown route is a 404, not a hang", boom.status === 404, JSON.stringify(boom.body));

// ── output is bounded ───────────────────────────────────────────────────────
const big = await call("/exec", { opId: "big1", sessionId: "s", command: "head -c 200000 /dev/zero | tr '\\0' 'a'" });
check("stdout is truncated rather than unbounded",
  (big.body.stdout ?? "").length <= 50_000,
  `${(big.body.stdout ?? "").length} bytes`);

// ── timeout ─────────────────────────────────────────────────────────────────
const timed = await call("/exec", { opId: "to1", sessionId: "s", command: "sleep 5", timeout: 1 });
check("a command past its timeout is killed", timed.body.killed === true && timed.body.exitCode === 124,
  JSON.stringify(timed.body).slice(0, 90));

server.close();
console.log(bad ? `\n  ${bad} failure(s)` : "\n  the daemon boundary holds");
process.exit(bad ? 1 : 0);
