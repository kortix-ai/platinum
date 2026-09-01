// pi's REAL tools over PLATINUM'S API — the product path.
//
// execenv-logic.mjs proves the ExecutionEnv idea against the daemon. This is
// the one that matters: the same pi tools (edit above all) over
// /v1/sandboxes/:id/exec and /files*, driven against the stub that implements
// those routes as apps/api defines them, including the sandbox-scope refusal.
//
// The stub's ROOT stands in for the sandbox's filesystem, so `cwd` is a path
// under it — in the real sandbox it is /home/user inside the VM.
import { createEditTool, createReadTool, createWriteTool, createBashTool } from "@earendil-works/pi-agent-core";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { platinumExecutionEnv } from "../src/execenv.platinum.js";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = "/tmp/platinum-env-work";
const PORT = 7129;
await rm(ROOT, { recursive: true, force: true });
await mkdir(`${ROOT}/w`, { recursive: true });

const stub = spawn(process.execPath, [`${HERE}platinum-stub.mjs`], {
  env: { ...process.env, PORT: String(PORT), SANDBOX_KEY: "pt_live_envkey", SANDBOX_ID: "sbx_env", WORK_ROOT: ROOT },
  stdio: "ignore",
});
await new Promise((r) => setTimeout(r, 500));

let bad = 0;
const check = (n, c, d = "") => { if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } };
const onDisk = (p) => readFile(`${ROOT}/w/${p}`, "utf8");

const env = platinumExecutionEnv({ apiUrl: `http://127.0.0.1:${PORT}`, key: "pt_live_envkey", sandboxId: "sbx_env", cwd: `${ROOT}/w` });
const ctx = { env };
const run = (tool, id, input) => tool.execute(id, input, undefined, undefined, ctx);

// ── the env's own semantics over the native routes ──────────────────────────
let r = await env.writeFile("src/app.py", "one\ntwo\nthree\n");
check("writeFile goes through PUT /files", r.ok, JSON.stringify(r));
check("and lands on the sandbox filesystem", (await onDisk("src/app.py")).includes("two"));
r = await env.fileInfo("src/app.py");
check("fileInfo maps {is_dir,size,mtime} to pi's {kind,size,mtimeMs}",
  r.ok && r.value.kind === "file" && r.value.size > 0, JSON.stringify(r).slice(0, 100));
r = await env.exists("src/nope.py");
check("exists maps a 404 to false, not an error", r.ok && r.value === false, JSON.stringify(r));
r = await env.listDir("src");
check("listDir maps entries to pi's shape", r.ok && r.value.some((e) => e.name === "app.py" && e.kind === "file"), JSON.stringify(r).slice(0, 100));
r = await env.readBinaryFile("src/app.py");
check("readBinaryFile returns bytes from the raw route", r.ok && r.value instanceof Uint8Array && r.value.length > 0);
r = await env.readTextFile("src/missing.py");
check("a missing file is a not_found FileError", !r.ok && r.error.code === "not_found", JSON.stringify(r).slice(0, 90));

// The ops with no route, through the sandbox's own shell.
r = await env.createDir("pkg/deep");
check("createDir (via exec mkdir -p) works", r.ok, JSON.stringify(r));
r = await env.appendFile("src/app.py", "four\n");
check("appendFile (via exec >>) appends", r.ok && (await onDisk("src/app.py")).endsWith("four\n"), JSON.stringify(r));
r = await env.renameFile("src/app.py", "src/main.py");
check("renameFile (via exec mv) moves", r.ok && (await onDisk("src/main.py")).includes("one"));
r = await env.exec("exit 7");
check("exec: a non-zero exit is a RESULT with exit_code mapped", r.ok && r.value.exitCode === 7, JSON.stringify(r).slice(0, 90));

// ── pi's unmodified tools ───────────────────────────────────────────────────
const before = await onDisk("src/main.py");
const res = await run(createEditTool(), "e1", { path: "src/main.py", edits: [{ oldText: "two", newText: "TWO" }] });
const after = await onDisk("src/main.py");
check("pi's edit tool changed exactly the target line over Platinum's API",
  after.includes("TWO") && after.replace("TWO", "two") === before, JSON.stringify(after));
check("the edit returned a diff", typeof res?.details?.diff === "string" && res.details.diff.length > 0);
const rd = await run(createReadTool(), "r1", { path: "src/main.py" });
check("pi's read tool works over Platinum", JSON.stringify(rd).includes("TWO"));
await run(createWriteTool(), "w1", { path: "gen/out.txt", content: "made by pi" });
check("pi's write tool creates parents over Platinum", (await onDisk("gen/out.txt")) === "made by pi");
// Caught, not awaited bare: pi's bash tool THROWS on a non-zero exit, and an
// uncaught throw ends the process without printing a FAIL — a regression would
// look like a crash rather than a failing claim. Verified by mutation: dropping
// the `cd` from exec makes this fail here instead of aborting the run.
let b;
try { b = await run(createBashTool(), "b1", { command: "cat gen/out.txt" }); }
catch (e) { b = { threw: String(e?.message ?? e) }; }
check("pi's bash tool runs over Platinum's /exec, in the env's cwd",
  JSON.stringify(b).includes("made by pi"), JSON.stringify(b).slice(0, 140));

// ── the scope refusal still holds underneath all of it ──────────────────────
const other = platinumExecutionEnv({ apiUrl: `http://127.0.0.1:${PORT}`, key: "pt_live_envkey", sandboxId: "sbx_someone_else", cwd: `${ROOT}/w` });
r = await other.readTextFile("src/main.py");
check("a key scoped to another sandbox is refused, as a FileError not a throw",
  !r.ok && r.error.code === "permission_denied", JSON.stringify(r).slice(0, 100));

stub.kill();
console.log(bad ? `\n  ${bad} failure(s)` : "\n  pi's own tools run over Platinum's API");
process.exit(bad ? 1 : 0);
