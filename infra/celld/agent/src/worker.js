// AGENT CELL — a pi agent loop living inside a Durable Object.
//
// The claim being tested: a coding agent can run in a V8 isolate with NO
// filesystem and NO child processes, keep its transcript in the cell's own
// SQLite (which celld replicates to object storage), hibernate to nothing
// between turns, and come back with its conversation intact.
//
// Three things make that work, and each is a decision rather than a detail:
//
//  1. pi-agent-core, not pi-coding-agent. The latter imports node:fs,
//     fs/promises, path and readline at module top level — 106 unresolved
//     imports when bundled for a worker target. agent-core bundles clean.
//     Measured, not assumed; see README.md.
//
//  2. STORAGE IS TRUTH, MEMORY IS CACHE. `agent.state.messages` is rebuilt from
//     SQLite on every wake. An isolate can be evicted between any two requests,
//     so anything held only in a field is already lost.
//
//  3. Tools are HTTP calls carrying pi's own toolCallId as an idempotency key,
//     so a crash mid-command and a resume elsewhere retries safely.
import { Agent } from "@earendil-works/pi-agent-core";
import { allRemoteTools } from "./tools.js";
import { anthropicStream, scriptedStream } from "./model.js";

const SYSTEM_PROMPT =
  "You are a coding agent working in a remote workspace. " +
  "You have no local filesystem: use the bash, read and write tools, which run in the workspace. " +
  "Be concise.";

const SCRIPTED_MODEL = { id: "scripted", api: "anthropic-messages", provider: "scripted", name: "scripted" };

export class AgentCell {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.sockets = new Set();
    this.ready = false;
  }

  // Called at the top of every request. An isolate may be brand new even when
  // the cell is old, so this is idempotent and cheap rather than a constructor.
  init() {
    if (this.ready) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS msgs (
      i    INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL,
      json TEXT NOT NULL,
      ts   INTEGER NOT NULL
    )`);
    // The op ledger. Deliberately NOT part of the transcript: it is the retry
    // record for tool calls, keyed by pi's toolCallId, and it has to survive
    // even when the turn that produced it never completed.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ops (
      id         TEXT PRIMARY KEY,
      kind       TEXT,
      detail     TEXT,
      status     TEXT,
      out        TEXT,
      started_at INTEGER,
      ended_at   INTEGER
    )`);
    this.ready = true;
  }

  loadMessages() {
    return [...this.sql.exec("SELECT json FROM msgs ORDER BY i")].map((r) => JSON.parse(r.json));
  }

  saveMessage(role, message) {
    this.sql.exec(
      "INSERT INTO msgs(role, json, ts) VALUES (?, ?, ?)",
      role, JSON.stringify(message), Date.now(),
    );
  }

  broadcast(event) {
    const payload = JSON.stringify(event);
    for (const ws of this.sockets) {
      try { ws.send(payload); } catch { this.sockets.delete(ws); }
    }
  }

  // A fresh Agent per request, seeded from storage. This looks wasteful and is
  // the point: it is the same path a COLD cell takes, so the resume path is
  // exercised by every single request instead of only after an eviction.
  // `script` overrides env.SCRIPT for one call. Only the scripted model reads it,
  // so it is a test affordance and not a way to steer a real model: with an API
  // key present the argument is ignored entirely.
  buildAgent(sessionId, script) {
    const streamFn = this.env.ANTHROPIC_API_KEY
      ? anthropicStream(this.env.ANTHROPIC_API_KEY, this.env.MODEL_ID)
      : scriptedStream(script ?? JSON.parse(this.env.SCRIPT ?? "[]"));

    const agent = new Agent({
      streamFn,
      sessionId,
      initialState: {
        systemPrompt: SYSTEM_PROMPT,
        model: SCRIPTED_MODEL,
        tools: allRemoteTools(this.env, sessionId, this.sql),
        messages: this.loadMessages(),
      },
    });

    agent.subscribe((event) => {
      // turn_end carries the assistant message AND that turn's tool results
      // together, which is the only point where the transcript is consistent:
      // persisting the assistant message alone would leave a tool call with no
      // result if the isolate died in between, and pi would resend it.
      if (event.type === "turn_end") {
        if (event.message) this.saveMessage("assistant", event.message);
        for (const r of event.toolResults ?? []) this.saveMessage("toolResult", r);
      }
      this.broadcast({ type: event.type });
    });

    return agent;
  }

  async fetch(req) {
    this.init();
    const url = new URL(req.url);
    const sessionId = url.searchParams.get("c") ?? this.state.id?.toString?.() ?? "default";

    if (req.headers.get("upgrade") === "websocket") {
      const pair = new WebSocketPair();
      pair[1].accept();
      this.sockets.add(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === "/prompt" && req.method === "POST") {
      const { text, script } = await req.json();
      const agent = this.buildAgent(sessionId, script);
      // The user message is persisted BEFORE the model runs. If the turn dies
      // mid-flight the prompt is still in the transcript, so a resume continues
      // rather than silently dropping what the user asked for.
      const userMessage = { role: "user", content: [{ type: "text", text }] };
      this.saveMessage("user", userMessage);
      await agent.prompt(text);
      return Response.json({
        ok: true,
        messages: this.sql.exec("SELECT COUNT(*) AS n FROM msgs").toArray()[0].n,
      });
    }

    if (url.pathname === "/history") {
      return Response.json({
        sessionId,
        messages: [...this.sql.exec("SELECT role, json, ts FROM msgs ORDER BY i")]
          .map((r) => ({ role: r.role, ts: r.ts, message: JSON.parse(r.json) })),
      });
    }

    if (url.pathname === "/ops") {
      return Response.json({ ops: [...this.sql.exec("SELECT * FROM ops ORDER BY started_at")] });
    }

    if (url.pathname === "/reset") {
      this.sql.exec("DELETE FROM msgs");
      this.sql.exec("DELETE FROM ops");
      return Response.json({ ok: true });
    }

    return Response.json({
      ok: true,
      sessionId,
      messages: this.sql.exec("SELECT COUNT(*) AS n FROM msgs").toArray()[0].n,
      ops: this.sql.exec("SELECT COUNT(*) AS n FROM ops").toArray()[0].n,
    });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ ok: true, agent: "pi-in-a-cell" });
    const name = url.searchParams.get("c") ?? "default";
    return env.AGENT.get(env.AGENT.idFromName(name)).fetch(req);
  },
};
