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
  };
}

/** What to record as the op's detail: enough to recognise the call, never the whole payload. */
function detailOf(name, input) {
  if (name === "bash") return String(input?.command ?? "").slice(0, 400);
  if (name === "edit") return `${input?.path} (${(input?.edits ?? []).length} edit${(input?.edits ?? []).length === 1 ? "" : "s"})`;
  return String(input?.path ?? JSON.stringify(input)).slice(0, 400);
}

/** Bind a harness tool to a session's ExecutionEnv and the cell's ledger. */
function adapt(tool, ctx, log) {
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
    prepareArguments: tool.prepareArguments,
    executionMode: tool.executionMode,
    execute: async (toolCallId, input, signal, onUpdate) => {
      log.begin(toolCallId, tool.name, detailOf(tool.name, input));
      try {
        const result = await tool.execute(toolCallId, input, signal, onUpdate, ctx);
        const text = (result?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
        log.finish(toolCallId, "done", text.slice(0, 4000));
        return result;
      } catch (e) {
        // 'error', never left at 'running': that state means "may have run",
        // and a clean failure is not that.
        log.finish(toolCallId, "error", String(e?.message ?? e));
        throw e;
      }
    },
  };
}

export function piTools(env, sessionId, sql) {
  const execEnv = remoteExecutionEnv({
    base: env.TOOL_DAEMON_URL,
    token: env.TOOL_DAEMON_TOKEN,
    sessionId,
    cwd: "/work",
  });
  const ctx = { env: execEnv };
  const log = ledger(sql);
  return [createBashTool(), createReadTool(), createWriteTool(), createEditTool()].map((t) => adapt(t, ctx, log));
}

/**
 * The same four tools over Platinum's own API. This retires tools.platinum.js's
 * bash/read/write in favour of pi's — and adds `edit`, which it never had — while
 * keeping its `list` and `grep`, which Platinum serves natively and pi's core
 * tool set does not include.
 */
export function piToolsPlatinum(env, sessionId, sql, extras = []) {
  const execEnv = platinumExecutionEnv({
    apiUrl: env.PT_API_URL,
    key: env.PT_SANDBOX_KEY,
    sandboxId: env.PT_WORKSPACE_ID,
    cwd: env.PT_WORKSPACE_CWD || "/home/user",
  });
  const ctx = { env: execEnv };
  const log = ledger(sql);
  return [
    ...[createBashTool(), createReadTool(), createWriteTool(), createEditTool()].map((t) => adapt(t, ctx, log)),
    ...extras,
  ];
}
