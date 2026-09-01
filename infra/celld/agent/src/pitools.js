// pi's OWN tools, running in the cell against the remote workspace.
//
// This replaces tools.js's hand-rolled bash/read/write as the default tool set.
// pi's factories (createBashTool, createReadTool, createWriteTool,
// createEditTool) return harness tools whose only host dependency is an
// ExecutionEnv — which src/execenv.js implements over the daemon. So the model
// gets pi's real tools, including `edit`: `{path, edits: [{oldText, newText}]}`
// with a unified diff back, instead of reproducing a whole file to change one
// line. On a 500-line file that is a few hundred output tokens against several
// thousand, every edit.
//
// Two things are bridged here and nowhere else:
//
//   1. A harness tool's execute takes FIVE arguments — (toolCallId, input,
//      signal, onUpdate, ctx) — where an AgentTool takes four. The ctx carries
//      the ExecutionEnv, so it is bound per session.
//
//   2. The op ledger. pi's tools know nothing about the cell's `ops` table, and
//      that table is what tells a resumed cell "this call may have run". Every
//      tool call is wrapped so intent is recorded BEFORE the call and the
//      outcome — done, error, never a stranded 'running' — after.
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-agent-core";
import { remoteExecutionEnv } from "./execenv.js";
import { platinumExecutionEnv } from "./execenv.platinum.js";

function ledger(sql) {
  return {
    begin(id, kind, detail) {
      sql.exec(
        "INSERT OR IGNORE INTO ops(id, kind, detail, status, started_at) VALUES (?, ?, ?, 'running', ?)",
        id, kind, detail, Date.now(),
      );
    },
    finish(id, status, out) {
      sql.exec("UPDATE ops SET status = ?, out = ?, ended_at = ? WHERE id = ?", status, out, Date.now(), id);
    },
    /** A result that came from the daemon's ledger rather than a fresh run. */
    replayed(id, was) {
      sql.exec("UPDATE ops SET replayed = ? WHERE id = ?", was ? 1 : 0, id);
    },
  };
}

/** What to record as the op's detail: enough to recognise the call, never the whole payload. */
function detailOf(name, input) {
  if (name === "bash") return String(input?.command ?? "").slice(0, 400);
  if (name === "edit") return `${input?.path} (${(input?.edits ?? []).length} edit${(input?.edits ?? []).length === 1 ? "" : "s"})`;
  return String(input?.path ?? JSON.stringify(input)).slice(0, 400);
}

/**
 * Bind a harness tool to the cell's ledger and to an ExecutionEnv BUILT FOR
 * THIS CALL.
 *
 * The env is constructed per call, not per turn, because the daemon's op ids
 * are derived from the tool call id. A shared env numbers its ops from a
 * counter that restarts with the env, so the first command of every turn got
 * the same id and the daemon answered the later ones from the earlier one's
 * ledger entry. The fix is not a better counter; it is giving the env the one
 * identifier that is already unique per call and stable across its retries.
 */
function adapt(tool, envFor, log) {
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
    prepareArguments: tool.prepareArguments,
    executionMode: tool.executionMode,
    execute: async (toolCallId, input, signal, onUpdate) => {
      log.begin(toolCallId, tool.name, detailOf(tool.name, input));
      // Did the daemon run this, or hand back what it kept? Recorded so a
      // transcript can tell a replay from a re-execution afterwards.
      let servedFromLedger = false;
      const ctx = { env: envFor(toolCallId, (meta) => { if (meta.replayed) servedFromLedger = true; }) };
      try {
        const result = await tool.execute(toolCallId, input, signal, onUpdate, ctx);
        const text = (result?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
        log.finish(toolCallId, "done", text.slice(0, 4000));
        log.replayed(toolCallId, servedFromLedger);
        return servedFromLedger ? { ...result, details: { ...(result?.details ?? {}), replayed: true } } : result;
      } catch (e) {
        // 'error', never left at 'running': that state means "may have run",
        // and a clean failure is not that.
        log.finish(toolCallId, "error", String(e?.message ?? e));
        log.replayed(toolCallId, servedFromLedger);
        throw e;
      }
    },
  };
}

/**
 * The ExecutionEnv for this deployment, bound to an op prefix.
 *
 * Shared by the tools and by skill loading so that skills are read over exactly
 * the backend the tools write through — a cell whose tools reach a sandbox must
 * not be reading its skills from somewhere else.
 */
export function executionEnvFor(env, sessionId, opId, onOp) {
  if (env.PT_API_URL && env.PT_SANDBOX_KEY && env.PT_WORKSPACE_ID) {
    return platinumExecutionEnv({
      apiUrl: env.PT_API_URL,
      key: env.PT_SANDBOX_KEY,
      sandboxId: env.PT_WORKSPACE_ID,
      cwd: env.PT_WORKSPACE_CWD || "/home/user",
    });
  }
  return remoteExecutionEnv({
    base: env.TOOL_DAEMON_URL,
    token: env.TOOL_DAEMON_TOKEN,
    sessionId,
    cwd: "/work",
    opId,
    onOp,
  });
}

export function piTools(env, sessionId, sql) {
  const envFor = (toolCallId, onOp) => remoteExecutionEnv({
    base: env.TOOL_DAEMON_URL,
    token: env.TOOL_DAEMON_TOKEN,
    sessionId,
    cwd: "/work",
    opId: toolCallId,
    onOp,
  });
  const log = ledger(sql);
  return [createBashTool(), createReadTool(), createWriteTool(), createEditTool()].map((t) => adapt(t, envFor, log));
}

/**
 * The same four tools over Platinum's own API. This retires tools.platinum.js's
 * bash/read/write in favour of pi's — and adds `edit`, which it never had — while
 * keeping its `list` and `grep`, which Platinum serves natively and pi's core
 * tool set does not include.
 */
export function piToolsPlatinum(env, sessionId, sql, extras = []) {
  // Platinum's API has no op ledger, so there is nothing to key and nothing to
  // collide: one env serves every call. The idempotency question is open on
  // this path rather than answered — noted here so the asymmetry with the
  // daemon path is deliberate and visible.
  const execEnv = platinumExecutionEnv({
    apiUrl: env.PT_API_URL,
    key: env.PT_SANDBOX_KEY,
    sandboxId: env.PT_WORKSPACE_ID,
    cwd: env.PT_WORKSPACE_CWD || "/home/user",
  });
  const log = ledger(sql);
  return [
    ...[createBashTool(), createReadTool(), createWriteTool(), createEditTool()].map((t) => adapt(t, () => execEnv, log)),
    ...extras,
  ];
}
