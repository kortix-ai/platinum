// THE SECRET HANDLING, tested — because it was wrong once and shipped.
//
// celldctl decides what reaches the bucket. `celld deploy` uploads
// wrangler.json's vars into the deployment manifest, so anything left in that
// file is stored, versioned, and readable by anything with bucket access. Three
// manifests once held a complete ChatGPT OAuth JWT because of one line here.
//
// The fix was to send credentials as CELLD_VAR_* on the node instead. Nothing
// stopped it coming back until this file existed.
//
// Pure logic: a JSON file in, a JSON file out. No Docker, no celld, no bucket.
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { watchClaims } from "../../tools/crash-reporter.mjs";

const HERE = new URL(".", import.meta.url).pathname;
const WRANGLER = `${HERE}../wrangler.json`;
const AUTH = `${HERE}../auth.json`;
const BACKUP = `${HERE}../wrangler.json.testbak`;
const AUTH_BACKUP = `${HERE}../auth.json.testbak`;

let bad = 0;
const check = watchClaims((name, cond, detail = "") => {
  if (cond) console.log(`  ok    ${name}`);
  else { console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ""}`); bad++; }
});

// Restore whatever was here, whatever happens — this test writes real files.
copyFileSync(WRANGLER, BACKUP);
const hadAuth = existsSync(AUTH);
if (hadAuth) copyFileSync(AUTH, AUTH_BACKUP);
const restore = () => {
  copyFileSync(BACKUP, WRANGLER); unlinkSync(BACKUP);
  if (hadAuth) { copyFileSync(AUTH_BACKUP, AUTH); unlinkSync(AUTH_BACKUP); }
  else if (existsSync(AUTH)) unlinkSync(AUTH);
};
process.on("exit", restore);

const vars = () => JSON.parse(readFileSync(WRANGLER, "utf8")).vars ?? {};
const SECRETISH = /(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)/i;
const ALLOWED = new Set(["MODEL_BASE_URL", "TOOL_DAEMON_URL", "MODEL_PROVIDER", "MODEL_ID"]);

const { syncWorkerVars, modelCredential, oauthTokenFor, dockerEnv, celldArgs, configFingerprint, freePort } =
  await import("../celldctl.mjs");

// ── an API key from the environment ─────────────────────────────────────────
process.env.MODEL_API_KEY = "sk-super-secret-value";
delete process.env.PT_AGENT_SCRIPTED;
if (existsSync(AUTH)) unlinkSync(AUTH);

let summary = syncWorkerVars();
check("the credential is used", /openai|anthropic|codex|google|groq/i.test(summary), summary);
check("the summary says it did NOT go to the bucket", /CELLD_VAR/.test(summary), summary);

let leaked = Object.entries(vars()).filter(([k, v]) => SECRETISH.test(k) && !ALLOWED.has(k) && v);
check("no secret-shaped var with a value is written to wrangler.json",
  leaked.length === 0, JSON.stringify(leaked));
check("MODEL_API_KEY is absent from the deployment config",
  !("MODEL_API_KEY" in vars()), JSON.stringify(Object.keys(vars())));
check("TOOL_DAEMON_TOKEN is absent from the deployment config",
  !("TOOL_DAEMON_TOKEN" in vars()), JSON.stringify(Object.keys(vars())));
check("the non-secret vars ARE written, so the worker is configured",
  typeof vars().MODEL_PROVIDER === "string" && typeof vars().TOOL_DAEMON_URL === "string",
  JSON.stringify(vars()));

// ── the credential still reaches the node ───────────────────────────────────
const env = dockerEnv();
const joined = env.join(" ");
check("the credential rides CELLD_VAR_MODEL_API_KEY on the container",
  joined.includes("CELLD_VAR_MODEL_API_KEY=sk-super-secret-value"), joined.slice(0, 120));
check("the daemon token rides CELLD_VAR_TOOL_DAEMON_TOKEN too",
  /CELLD_VAR_TOOL_DAEMON_TOKEN=/.test(joined));
check("the node id is passed, since celld routes a cell by it",
  /CELLD_NODE=/.test(joined));

// ── a subscription login instead of a key ───────────────────────────────────
delete process.env.MODEL_API_KEY;
writeFileSync(AUTH, JSON.stringify({
  "openai-codex": { type: "oauth", access: "oauth-access-token-value", refresh: "r", expires: Date.now() + 3_600_000 },
}, null, 2));
check("an oauth login is read from auth.json's `access` field",
  oauthTokenFor("openai-codex") === "oauth-access-token-value", String(oauthTokenFor("openai-codex")));
check("a provider with no login yields nothing",
  oauthTokenFor("anthropic") === undefined, String(oauthTokenFor("anthropic")));

summary = syncWorkerVars();
check("a subscription login is used when there is no API key",
  /CELLD_VAR/.test(summary) && !/scripted/.test(summary), summary);
leaked = Object.entries(vars()).filter(([k, v]) => SECRETISH.test(k) && !ALLOWED.has(k) && v);
check("the oauth token does not reach wrangler.json either", leaked.length === 0, JSON.stringify(leaked));

// ── the test pin ────────────────────────────────────────────────────────────
process.env.PT_AGENT_SCRIPTED = "1";
summary = syncWorkerVars();
check("PT_AGENT_SCRIPTED=1 forces the scripted model even with a login present",
  /scripted/.test(summary), summary);
check("and blanks the provider, so no real model can be reached",
  vars().MODEL_PROVIDER === "", JSON.stringify(vars().MODEL_PROVIDER));
check("the credential is empty under the pin",
  dockerEnv().join(" ").includes("CELLD_VAR_MODEL_API_KEY="), "");
check("a pinned run still cannot leak a secret",
  Object.entries(vars()).filter(([k, v]) => SECRETISH.test(k) && !ALLOWED.has(k) && v).length === 0);
delete process.env.PT_AGENT_SCRIPTED;

// ── the celld invocation ────────────────────────────────────────────────────
const args = celldArgs().join(" ");
for (const flag of ["--bucket", "--endpoint", "--region", "--listen", "--internal-listen", "--advertise"]) {
  check(`celld is invoked with ${flag}`, args.includes(flag), args.slice(0, 100));
}

// ── a config change must restart the node ───────────────────────────────────
// `up` skips the restart when the deployment version is unchanged, which is
// what stopped this machine's Docker VM dying under six restarts a run. But the
// skip compared the BUNDLE only, and node vars are passed with `docker run -e`:
// changing one and re-running `up` printed "already serving" and kept the old
// value. Repointing the workspace at another sandbox, or rotating the sandbox
// key, silently did not apply.
const fpBefore = configFingerprint();
const savedWs = process.env.PT_WORKSPACE_ID;
process.env.PT_WORKSPACE_ID = "sbx_somewhere_else";
check("changing the workspace changes the config fingerprint, so `up` restarts",
  configFingerprint() !== fpBefore, `${fpBefore} vs ${configFingerprint()}`);
process.env.PT_WORKSPACE_ID = savedWs === undefined ? "" : savedWs;
if (savedWs === undefined) delete process.env.PT_WORKSPACE_ID;
check("and an unchanged config keeps the same fingerprint, so `up` still skips",
  configFingerprint() === fpBefore, `${fpBefore} vs ${configFingerprint()}`);
// The label lands on the container where anyone on the host can read it.
check("the fingerprint is a hash, never the secret values themselves",
  !configFingerprint().includes(modelCredential() || "\u0000") && /^[0-9a-f]{16}$/.test(configFingerprint()),
  configFingerprint());

// ── FREEING A PORT MUST NOT KILL THE FAR END ────────────────────────────────
// This was `lsof -ti tcp:PORT | xargs kill -9`, and it SIGKILLed OrbStack once
// per test sweep. `lsof -ti tcp:PORT` lists every process holding a socket on
// that port, INCLUDING THE PROCESS AT THE OTHER END OF A CONNECTION — and the
// cell dials host.docker.internal, so OrbStack proxies it and sits there with
// an ESTABLISHED socket next to our daemon's LISTEN.
//
// Reproduced exactly: a node process LISTENs, a non-node process connects. Only
// the listener may die.
{
  const { spawn } = await import("node:child_process");
  const PORT_UNDER_TEST = 7167;
  const listener = spawn(process.execPath, ["-e",
    `require('node:net').createServer(c=>c.on('data',()=>{})).listen(${PORT_UNDER_TEST},'127.0.0.1')`], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 600));
  // The stand-in for OrbStack: not node, holding an ESTABLISHED socket.
  const farEnd = spawn("python3", ["-c",
    `import socket,time
s=socket.create_connection(('127.0.0.1',${PORT_UNDER_TEST}))
time.sleep(30)`], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 800));
  const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  check("the far end is connected before the port is freed", running(farEnd.pid) && running(listener.pid));
  freePort(PORT_UNDER_TEST);
  await new Promise((r) => setTimeout(r, 500));
  check("freeing a port kills the listener that squats it", !running(listener.pid));
  check("AND LEAVES THE PROCESS AT THE OTHER END ALIVE — this line used to SIGKILL OrbStack",
    running(farEnd.pid), "the far end was killed");
  try { farEnd.kill("SIGKILL"); } catch {}
  try { listener.kill("SIGKILL"); } catch {}
}

console.log(bad ? `\n  ${bad} failure(s)` : "\n  celldctl keeps secrets out of the deployment");
process.exit(bad ? 1 : 0);
