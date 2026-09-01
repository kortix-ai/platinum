// THE TOOLS — pi's tool shape, with the filesystem and the shell moved out.
//
// pi's built-in bash/read/write tools call node:child_process and node:fs, which
// do not exist in a V8 isolate. These have the identical NAME and parameter
// shape, so the model needs no retraining and no prompt change; only the body
// differs, and it is a fetch.
//
// `toolCallId` is pi's own per-call identifier and is stable across a retry, so
// it IS the op id. That is the whole reason a crashed-and-resumed cell is safe:
// nothing has to invent a correlation key.
import { Type } from "typebox";

/** Records intent BEFORE the call and the outcome after — see remoteBash. */
function ledger(sql) {
  return {
    begin(id, kind, detail) {
      // INSERT OR IGNORE, not INSERT: on a retry after a crash the row is
      // already there, and overwriting it would erase the evidence that this op
      // was already in flight when the isolate died.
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

/**
 * Run a tool call with the ledger kept honest on BOTH paths.
 *
 * `log.begin` then `await` then `log.finish` looks complete and is not: when the
 * daemon is unreachable the fetch throws, finish never runs, and the op is left
 * at 'running' forever. That is the state that means "may have run" — so a
 * clean, total failure became indistinguishable from a crash mid-command, and
 * the platinum backend's guard would refuse a legitimate retry on the strength
 * of it.
 *
 * Found by the in-process cell tests: a tool call against a dead daemon left
 * status='running'.
 */
async function withLedger(log, toolCallId, kind, detail, run) {
  log.begin(toolCallId, kind, detail);
  try {
    const { text, details } = await run();
    log.finish(toolCallId, details?.error ? "error" : "done", text);
    return { content: [{ type: "text", text }], details: details ?? {} };
  } catch (e) {
    // 'error' and not 'running': this call is over, it failed, and a retry is
    // an ordinary retry rather than a decision about an unknown outcome.
    log.finish(toolCallId, "error", String(e?.message ?? e));
    throw e;
  }
}

async function callDaemon(env, path, payload) {
  const res = await fetch(`${env.TOOL_DAEMON_URL}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.TOOL_DAEMON_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`daemon ${path} failed: ${res.status} ${await res.text()}`);
  return await res.json();
}

export function remoteBash(env, sessionId, sql) {
  const log = ledger(sql);
  return {
    name: "bash",
    label: "Bash (remote workspace)",
    description: "Run a shell command in the project workspace. Returns stdout, stderr and the exit code.",
    parameters: Type.Object({
      command: Type.String({ description: "The shell command to run." }),
      timeout: Type.Optional(Type.Number({ description: "Seconds before the command is killed." })),
    }),
    // Intent is recorded BEFORE the command runs. If the isolate dies mid-call
    // the row survives in the cell's SQLite as `running`, which is how anyone
    // (including the resumed cell) tells "never started" from "may have run".
    execute: (toolCallId, { command, timeout = 120 }) =>
      withLedger(log, toolCallId, "bash", command, async () => {
        const r = await callDaemon(env, "/exec", { opId: toolCallId, sessionId, command, timeout });
        return {
          text: `${r.stdout ?? ""}${r.stderr ?? ""}\n[exit ${r.exitCode}]${r.killed ? " (timed out)" : ""}`,
          details: { exitCode: r.exitCode, killed: !!r.killed, replayed: !!r.replayed },
        };
      }),
  };
}

export function remoteRead(env, sessionId, sql) {
  const log = ledger(sql);
  return {
    name: "read",
    label: "Read file (remote workspace)",
    description: "Read a file from the project workspace.",
    parameters: Type.Object({
      path: Type.String(),
      offset: Type.Optional(Type.Number({ description: "First line to return (0-based)." })),
      limit: Type.Optional(Type.Number({ description: "How many lines to return." })),
    }),
    execute: (toolCallId, { path, offset, limit }) =>
      withLedger(log, toolCallId, "read", path, async () => {
        const r = await callDaemon(env, "/read", { opId: toolCallId, sessionId, path, offset, limit });
        return { text: r.error ? `error: ${r.error}` : r.content, details: { lines: r.lines, error: r.error } };
      }),
  };
}

export function remoteWrite(env, sessionId, sql) {
  const log = ledger(sql);
  return {
    name: "write",
    label: "Write file (remote workspace)",
    description: "Write a file in the project workspace, creating parent directories as needed.",
    parameters: Type.Object({ path: Type.String(), content: Type.String() }),
    execute: (toolCallId, { path, content }) =>
      withLedger(log, toolCallId, "write", path, async () => {
        const r = await callDaemon(env, "/write", { opId: toolCallId, sessionId, path, content });
        return { text: r.ok ? `wrote ${path}` : `error: ${r.error}`, details: { ok: !!r.ok, error: r.error } };
      }),
  };
}

export const allRemoteTools = (env, sessionId, sql) => [
  remoteBash(env, sessionId, sql),
  remoteRead(env, sessionId, sql),
  remoteWrite(env, sessionId, sql),
];
