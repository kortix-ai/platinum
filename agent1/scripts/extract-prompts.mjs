#!/usr/bin/env node
// Regenerate agent1/memory/PROMPTS.md — every raw human message, verbatim, in order,
// from the claude-code transcripts listed in agent1/memory/SESSIONS.md. Tool results,
// system reminders, and injected context are excluded; only genuine user prompts remain.
// These are the raw inputs that produced this env — replayable against any other agent.
//
//   node agent1/scripts/extract-prompts.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const SESSIONS = join(ROOT, "agent1/memory/SESSIONS.md");
const OUT = join(ROOT, "agent1/memory/PROMPTS.md");
const expand = (p) => p.replace(/^~/, homedir());

const rows = readFileSync(SESSIONS, "utf8").split("\n")
  .map((l) => l.match(/^- (\S+) · (\S+) · (\S+) · (.+)$/))
  .filter(Boolean)
  .map((m) => ({ tool: m[1], id: m[2], path: expand(m[3]), note: m[4] }))
  .filter((r) => r.tool === "claude-code");

// Mask live credentials so verbatim capture never commits a usable secret.
// High-confidence secret shapes only — plain UUIDs (project/org IDs) are left intact.
const redactSecrets = (t) => t
  .replace(/SCW[A-Z0-9]{17,}/g, "[REDACTED-SCW-ACCESS-KEY]")
  .replace(/AKIA[0-9A-Z]{16}/g, "[REDACTED-AWS-ACCESS-KEY]")
  .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[REDACTED-PEM-BLOCK]")
  // secret-key = <uuid>  → mask only the value (keeps the assignment readable)
  .replace(/(secret[-_ ]?key\s*[=:]\s*["']?)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "$1[REDACTED-SECRET-KEY]")
  // (api key | password | token | secret) = <opaque value>
  .replace(/((?:api[-_ ]?key|password|token|secret)\s*[=:]\s*["']?)[^\s"'`]{12,}/gi, "$1[REDACTED]")
  // standalone 32-char lowercase hex (e.g. a Cloudflare Global API key); git SHAs are 7–40, so 32 exact is a key
  .replace(/\b[0-9a-f]{32}\b/g, "[REDACTED-HEX-SECRET]");

const isNoise = (t) =>
  !t.trim() ||
  t.startsWith("<") ||                       // system-reminder / meta blocks
  t.startsWith("[Request interrupted") ||
  t.startsWith("Caveat:") ||
  /^\s*This session is being continued/.test(t);

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    // a genuine user turn is text block(s); tool_result blocks are not prompts
    if (content.some((b) => b?.type === "tool_result")) return "";
    return content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  }
  return "";
};

let out = `# PROMPTS — every human message, verbatim, in order

Regenerate anytime: \`node agent1/scripts/extract-prompts.mjs\` (reads SESSIONS.md).
The raw inputs that produced this env — replayable against any other agent for
adversarial comparison. RULES.md / HISTORY.md digest these; this is the ground truth.
`;

for (const r of rows) {
  if (!existsSync(r.path)) { out += `\n## ${r.id} — TRANSCRIPT NOT FOUND (${r.path})\n`; continue; }
  const lines = readFileSync(r.path, "utf8").split("\n").filter(Boolean);
  const prompts = [];
  for (const line of lines) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "user" || o.message?.role !== "user") continue;
    const t = textOf(o.message.content);
    if (isNoise(t)) continue;
    prompts.push({ ts: o.timestamp || "", text: t.trim() });
  }
  out += `\n## claude-code \`${r.id}\` — ${r.note}\n${prompts.length} prompts.\n\n---\n`;
  prompts.forEach((p, i) => {
    out += `\n### ${i + 1} <sub>${p.ts}</sub>\n\n${redactSecrets(p.text)}\n`;
  });
}

writeFileSync(OUT, out);
const n = out.match(/^### \d+/gm)?.length ?? 0;
console.log(`wrote ${OUT} — ${n} prompts across ${rows.length} session(s)`);
