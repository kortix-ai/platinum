#!/usr/bin/env node
// celldctl — run a cell from agent.config.json instead of from memory.
//
// A cell is not a container, but locally it has to be launched like one, and
// that launch line had grown to nine flags duplicated across e2e.sh, bench.sh
// and whatever anyone last typed. Any one of them drifting — the node id, the
// bucket, the endpoint — produces failures that look like celld bugs. So the
// flags live in the config and are assembled here, once.
//
//   node celldctl.mjs up        start a node (builds + deploys first)
//   node celldctl.mjs deploy    push the worker bundle to the bucket
//   node celldctl.mjs restart   nodes load a deployment AT STARTUP
//   node celldctl.mjs down      stop the node
//   node celldctl.mjs status    what is running, and what it is serving
//
// `--target platinum` is accepted and refused with the reason, rather than
// pretending: see the note in cmdUp.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const CFG = JSON.parse(readFileSync(new URL("./agent.config.json", import.meta.url), "utf8"));
const argv = process.argv.slice(2);
const cmd = argv[0] ?? "status";
const targetName = (argv.includes("--target") ? argv[argv.indexOf("--target") + 1] : "local");
const target = CFG.targets[targetName];
if (!target) die(`no such target '${targetName}'. Known: ${Object.keys(CFG.targets).join(", ")}`);

const CONTAINER = `pt-cell-${CFG.name}`;
const sh = (bin, args, opts = {}) =>
  spawnSync(bin, args, { encoding: "utf8", stdio: opts.quiet ? "pipe" : "inherit", ...opts });
const out = (bin, args) => spawnSync(bin, args, { encoding: "utf8" }).stdout?.trim() ?? "";

function die(msg) { console.error(`celldctl: ${msg}`); process.exit(1); }

// Everything celld needs, derived from the config in ONE place. This function
// existing is the entire point of the file.
function celldArgs() {
  return [
    "--bucket", target.bucket,
    "--endpoint", target.endpoint,
    "--region", target.region,
    "--listen", `0.0.0.0:${CFG.cell.listen}`,
    "--internal-listen", `0.0.0.0:${CFG.cell.internal_listen}`,
    "--advertise", `127.0.0.1:${CFG.cell.internal_listen}`,
  ];
}

function dockerEnv() {
  return [
    "-e", `AWS_ACCESS_KEY_ID=${target.credentials.access_key}`,
    "-e", `AWS_SECRET_ACCESS_KEY=${target.credentials.secret_key}`,
    "-e", `AWS_REGION=${target.region}`,
    // The one that cost an afternoon. See agent.config.json cell._node.
    "-e", `CELLD_NODE=${CFG.cell.node}`,
  ];
}

function requireLocal() {
  if (targetName !== "local") {
    die(
      `target '${targetName}' cannot be driven from here.\n` +
      `  A Platinum cell is created through the control plane, not docker: use ./deploy.sh,\n` +
      `  which builds the workspace template, creates the cell, and writes the bundle.\n` +
      `  celldctl only runs the LOCAL target, so the tests have a real celld without a control plane.`,
    );
  }
}

// The model settings live in agent.config.json, but celld reads wrangler.json.
// Syncing them here means there is still exactly ONE place to edit, and no way
// for the two files to disagree about which model a cell will call.
function syncWorkerVars() {
  const wpath = new URL("./wrangler.json", import.meta.url);
  const w = JSON.parse(readFileSync(wpath, "utf8"));
  const m = CFG.model ?? {};
  w.vars = { ...w.vars };
  w.vars.MODEL_PROVIDER = m.provider ?? "";
  w.vars.MODEL_ID = m.id ?? "";
  w.vars.MODEL_BASE_URL = m.base_url ?? "";
  // The key comes from the ENVIRONMENT, never the config file: a committed
  // wrangler.json with a live key in it is the oldest mistake there is.
  const keyEnv = m.api_key_env ?? "MODEL_API_KEY";
  // A subscription provider (openai-codex, anthropic Pro/Max, github-copilot)
  // has no API key at all — `npx @earendil-works/pi-ai login <provider>` writes
  // an OAuth record to ./auth.json instead. Prefer that when it is present, so
  // a ChatGPT Plus/Pro login needs no key and no extra step.
  w.vars.MODEL_API_KEY = process.env[keyEnv] ?? oauthTokenFor(m.provider) ?? "";
  writeFileSync(wpath, JSON.stringify(w, null, 2) + "\n");
  return w.vars.MODEL_API_KEY
    ? `${w.vars.MODEL_PROVIDER}/${w.vars.MODEL_ID}${w.vars.MODEL_BASE_URL ? " @ " + w.vars.MODEL_BASE_URL : ""}`
    : `scripted (no ${keyEnv} in the environment)`;
}

// Reads the token `pi-ai login` left behind. Deliberately tolerant: the file
// shape is the CLI's, not ours, so look for the usual field names rather than
// assuming one and failing silently on a rename.
function oauthTokenFor(provider) {
  try {
    const auth = JSON.parse(readFileSync(new URL("./auth.json", import.meta.url), "utf8"));
    const rec = auth?.[provider] ?? auth?.providers?.[provider];
    if (!rec) return undefined;
    const tok = rec.access_token ?? rec.accessToken ?? rec.token ?? rec.apiKey ?? rec.api_key;
    if (!tok) return undefined;
    const expires = rec.expires ?? rec.expires_at ?? rec.expiresAt;
    if (expires && Number(expires) < Date.now()) {
      console.warn(`celldctl: the ${provider} token in auth.json expired — re-run: npx @earendil-works/pi-ai login ${provider}`);
    }
    return tok;
  } catch { return undefined; }
}

function cmdDeploy() {
  requireLocal();
  console.log(`model      ${syncWorkerVars()}`);
  execFileSync("npm", ["run", "--silent", "build"], { stdio: "inherit" });
  const r = sh("docker", [
    "run", "--rm", "--platform", "linux/amd64",
    "-v", `${process.cwd()}:/app`, "-w", "/app",
    ...dockerEnv(), "--add-host=host.docker.internal:host-gateway",
    target.image, "celld", "deploy", ".",
    "--bucket", target.bucket, "--endpoint", target.endpoint, "--region", target.region,
  ], { quiet: true });
  const version = (r.stdout ?? "").match(/Current Version ID: (\S+)/)?.[1];
  if (!version) die(`deploy failed:\n${r.stdout}${r.stderr}`);
  console.log(`deployed ${CFG.name} version ${version}`);
}

function cmdUp() {
  requireLocal();
  cmdDeploy();
  sh("docker", ["rm", "-f", CONTAINER], { quiet: true });
  const started = sh("docker", [
    "run", "-d", "--name", CONTAINER, "--platform", "linux/amd64",
    "-p", `${target.host_ports.cell}:${CFG.cell.listen}`,
    ...dockerEnv(), "--add-host=host.docker.internal:host-gateway",
    target.image, "celld", ...celldArgs(),
  ], { quiet: true });
  if (started.status !== 0) {
    // Name the squatter. "port is already allocated" without saying BY WHAT is
    // the difference between a five-second fix and a hunt.
    const holder = out("docker", ["ps", "--filter", `publish=${target.host_ports.cell}`, "--format", "{{.Names}}"]);
    die(
      `docker run failed:\n${started.stderr}` +
      (holder ? `  port ${target.host_ports.cell} is held by: ${holder}\n` +
                `  run: docker rm -f ${holder}   (or change targets.local.host_ports.cell)\n` : ""),
    );
  }
  // VERIFY OUR OWN CONTAINER IS ALIVE, not merely that the port answers.
  // Another node — a leftover from an earlier run — happily holds the port and
  // replies 200, so a health check alone reports success while the container
  // just started is already dead of a bind conflict. Caught exactly that way.
  requireRunning();
  waitServing();
  console.log(`cell up on http://127.0.0.1:${target.host_ports.cell} (node ${CFG.cell.node})`);
}

function cmdRestart() {
  requireLocal();
  // Deliberately a restart and not a reload: nodes load a deployment at startup,
  // so a running node keeps serving the old bundle — silently.
  sh("docker", ["restart", CONTAINER], { quiet: true });
  waitServing();
  console.log("restarted; the node has loaded the current deployment");
}

function requireRunning() {
  const status = out("docker", ["ps", "--filter", `name=^/${CONTAINER}$`, "--format", "{{.Status}}"]);
  if (status) return;
  const why = out("docker", ["logs", "--tail", "5", CONTAINER]) || "<no logs>";
  const holder = out("docker", ["ps", "--filter", `publish=${target.host_ports.cell}`, "--format", "{{.Names}}"]);
  die(
    `${CONTAINER} exited immediately.\n${why}\n` +
    (holder ? `  port ${target.host_ports.cell} is held by: ${holder}\n  stop it, or change targets.local.host_ports.cell\n` : ""),
  );
}

function waitServing() {
  const url = `http://127.0.0.1:${target.host_ports.cell}/health`;
  for (let i = 0; i < 600; i++) {
    const code = out("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "-m", "2", url]);
    if (code === "200") return;
    execFileSync("sleep", ["0.05"]);
  }
  die(`the node never served ${url}\n${out("docker", ["logs", "--tail", "20", CONTAINER])}`);
}

function cmdDown() { sh("docker", ["rm", "-f", CONTAINER], { quiet: true }); console.log("cell down"); }

function cmdStatus() {
  const running = out("docker", ["ps", "--filter", `name=${CONTAINER}`, "--format", "{{.Status}}"]);
  console.log(`config     ${CFG.name} (target ${targetName})`);
  console.log(`node id    ${CFG.cell.node}`);
  console.log(`bucket     ${target.bucket ?? "<from env>"}`);
  console.log(`container  ${running || "not running"}`);
  if (running) {
    const health = out("curl", ["-s", "-m", "2", `http://127.0.0.1:${target.host_ports.cell}/health`]);
    console.log(`serving    ${health || "<no answer>"}`);
  }
}

({ up: cmdUp, deploy: cmdDeploy, restart: cmdRestart, down: cmdDown, status: cmdStatus }[cmd]
  ?? (() => die(`unknown command '${cmd}'`)))();
