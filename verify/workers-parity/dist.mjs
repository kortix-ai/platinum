#!/usr/bin/env node
// Objects across a fleet, for ./dist.sh. Object <p>-<i> is the parity
// Worker's Durable Object dist-<p>-<i>; each was written once, so it answers
// "ok 1" wherever it lives.
//
//   node dist.mjs touch   <url> <token> <p> <n>             make n objects through one node
//   node dist.mjs verify  <urls> <tokens> <p> <n>           every object, through every node, answers "ok 1"
//   node dist.mjs recover <urls> <tokens> <p> <n> --event "<cmd>" [--within S]
//                                                           run cmd; time until each object answers "ok 1" again
//   node dist.mjs lat     <url> <token> <o>                 in-node latency of reads of object <o>
import { execSync } from "node:child_process";

const [cmd, urlArg, tokArg, p, nArg] = process.argv.slice(2);
const urls = urlArg.split(","), toks = tokArg.split(","), n = Number(nArg);
const opt = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const at = (k, path) => `${urls[k % urls.length]}${path}&t=${toks[k % toks.length]}`;
const get = (k, path, ms = 30000) => fetch(at(k, path), { signal: AbortSignal.timeout(ms) }).then((r) => r.text()).catch((e) => `error: ${e.message}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const claim = (name, ok, detail = "") => {
  if (!ok) failed = 1;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? `  — ${detail}` : ""}`);
};
const pct = (v, f) => v.slice().sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(f * v.length))];

if (cmd === "touch") {
  for (let i = 0; i < n; i += 100) {
    const ids = JSON.parse(await get(0, `/t/dist/touch?p=${p}&from=${i}&to=${Math.min(n, i + 100)}`, 120000));
    if (Object.keys(ids).length !== Math.min(100, n - i)) { console.error(`touch ${i}: ${JSON.stringify(ids).slice(0, 200)}`); process.exit(1); }
  }
} else if (cmd === "verify") {
  const wrong = [];
  for (let k = 0; k < urls.length; k++) {
    for (let i = 0; i < n; i += 25) {
      await Promise.all(Array.from({ length: Math.min(25, n - i) }, async (_, j) => {
        const r = await get(k, `/t/dist/ping?o=${p}-${i + j}`);
        if (r !== "ok 1") wrong.push(`node ${k} ${p}-${i + j}: ${r.slice(0, 80)}`);
      }));
    }
  }
  claim(`all ${n} objects read right through each of ${urls.length} nodes`, wrong.length === 0, wrong.slice(0, 5).join("; "));
} else if (cmd === "recover") {
  const within = Number(opt("within", 20)), t0 = Date.now();
  execSync(opt("event"), { stdio: "inherit" });
  const killed = Date.now();
  const back = [], wrong = [];
  let next = 0, k = 0;
  await Promise.all(Array.from({ length: 30 }, async () => {
    while (next < n) {
      const i = next++;
      for (;;) {
        // 2 s per try: a request parked on the dead owner must not hide its return.
        const r = await get(k++, `/t/dist/ping?o=${p}-${i}`, 2000);
        if (r.startsWith("ok ")) { back.push((Date.now() - killed) / 1000); if (r !== "ok 1") wrong.push(`${p}-${i}: ${r}`); break; }
        if (Date.now() - killed > 120000) break;
        await sleep(250);
      }
    }
  }));
  console.log(`         event took ${((killed - t0) / 1000).toFixed(1)}s; after it, objects answered again: p50 ${pct(back, 0.5)}s p99 ${pct(back, 0.99)}s max ${pct(back, 1)}s`);
  claim(`every object answered again (${back.length}/${n})`, back.length === n);
  claim("every object kept its state", wrong.length === 0, wrong.slice(0, 5).join("; "));
  claim(`the last one within ${within}s of the event`, pct(back, 1) <= within, `${pct(back, 1)}s`);
} else if (cmd === "lat") {
  // Reads only: celld holds a reply until its writes are durable only when the
  // reply leaves the node, so a durable write timed in here reads as ~1 ms.
  console.log(`         reads ${await get(0, `/t/dist/lat?o=${p}&n=200`, 120000)}`);
}
process.exit(failed);
