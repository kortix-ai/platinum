#!/usr/bin/env node
// Acknowledged writes through every node of a fleet while one node is taken
// away, then every write read back. Used by ./fleet.sh.
//
//   node fleet.mjs <url,url,…> --tokens <t,t,…> --tag T [--objects 6] [--secs 45]
//        [--conc 9] [--at 10 --event "<shell command>"] [--acked FILE]
//   node fleet.mjs <url> --tokens <t> --tag T --verify FILE,FILE,…
//
// A write is seq N appended to Durable Object log-<tag>-<N % objects>, sent
// through node N's writer % urls. It counts only if it answered "ok <n>":
// celld's output gate holds the answer until the write is durable. <n> is the
// object's row count after the write, so two writers for one object would hand
// out one count twice. At --at seconds --event runs (a stop, a crash).
// Exit 0 only when every claim holds.
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
const urls = args[0].split(","), tokens = opt("tokens").split(",");
const tag = opt("tag"), objects = Number(opt("objects", 6));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const claim = (name, ok, detail = "") => {
  if (!ok) failed = 1;
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${detail ? `  — ${detail}` : ""}`);
};
const at = (i, path) => `${urls[i % urls.length]}${path}${path.includes("?") ? "&" : "?"}t=${tokens[i % tokens.length]}`;

if (opt("verify")) {
  const acked = opt("verify").split(",").flatMap((f) => JSON.parse(readFileSync(f, "utf8")));
  let lost = 0, checked = 0;
  const unread = [];
  for (let o = 0; o < objects; o++) {
    let rows = null;
    for (let k = 0; k < 10 && !rows; k++) {
      try { const r = await fetch(at(0, `/t/fleet/logged?c=${tag}-${o}`), { signal: AbortSignal.timeout(10000) }); if (r.ok) rows = await r.json(); } catch {}
      if (!rows) await sleep(2000);
    }
    // An object this node cannot read is not proof of a lost write: say which.
    if (!rows) { unread.push(`${tag}-${o}`); continue; }
    const have = new Set(rows);
    const mine = acked.filter((s) => s % objects === o);
    checked += mine.length;
    lost += mine.filter((s) => !have.has(s)).length;
  }
  claim(`every object answers (${objects})`, unread.length === 0, `unreadable: ${unread.join(" ")}`);
  // Only a write that was read counts as kept: an unreadable object proves nothing either way.
  claim(`every acknowledged write reads back (${checked} of ${acked.length} read)`, lost === 0 && checked === acked.length, `${lost} lost, ${acked.length - checked} unread`);
  process.exit(failed);
}

const secs = Number(opt("secs", 45)), conc = Number(opt("conc", 9)), eventAt = Number(opt("at", 1e9));
const acked = [], counts = new Map();
const t0 = Date.now(), lastAck = new Map();
let seq = 0, errors = 0, afterEvent = 0, eventTime = null, stall = 0;
async function writer(w) {
  while (Date.now() - t0 < secs * 1000) {
    const s = seq++, o = s % objects;
    try {
      const r = await fetch(at(w, `/t/fleet/append?c=${tag}-${o}&seq=${s}`), { signal: AbortSignal.timeout(30000) });
      const m = /^ok (\d+)$/.exec(await r.text());
      if (r.status !== 200 || !m) { errors++; continue; }
      acked.push(s);
      const seen = counts.get(o) ?? new Set();
      if (seen.has(m[1])) counts.set(`dup-${o}-${m[1]}`, true);
      counts.set(o, seen.add(m[1]));
      // The longest one object went unwritten: how long its move took.
      const now = Date.now();
      stall = Math.max(stall, now - (lastAck.get(o) ?? t0)); lastAck.set(o, now);
      if (eventTime) afterEvent++;
    } catch { errors++; await sleep(200); }
  }
}
async function event() {
  await sleep(eventAt * 1000);
  if (!opt("event") || Date.now() - t0 >= secs * 1000) return;
  eventTime = Date.now();
  console.log(`         event at ${((eventTime - t0) / 1000).toFixed(1)}s (${acked.length} acked): ${opt("event")}`);
  try { execSync(opt("event"), { stdio: ["ignore", "inherit", "inherit"], timeout: 180000 }); }
  catch (e) { claim("the event command ran", false, e.message.split("\n")[0]); }
  console.log(`         event done in ${((Date.now() - eventTime) / 1000).toFixed(1)}s`);
}
await Promise.all([event(), ...Array.from({ length: conc }, (_, i) => writer(i))]);
console.log(`         ${acked.length} acknowledged, ${errors} refused or failed, longest an object went unwritten ${(stall / 1000).toFixed(1)}s`);
const dups = [...counts.keys()].filter((k) => String(k).startsWith("dup-"));
claim("each object had one writer: no row count was handed out twice", dups.length === 0, dups.slice(0, 5).join(" "));
if (eventTime) claim("the fleet kept acknowledging writes after the event", afterEvent > 0, `${afterEvent} after it`);
if (opt("acked")) writeFileSync(opt("acked"), JSON.stringify(acked));
process.exit(failed);
