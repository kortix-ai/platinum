#!/usr/bin/env bun
// One Worker (./bench), two platforms, one client: what a caller sees.
//
//   bun bench.mjs <base-url> [--token T] [--conc 64] [--secs 15]   (or BENCH_TOKEN=T)
//
// Run it from one vantage against both (a Platinum cell's exposed URL with its
// token, a workers.dev URL without) and compare the lines it prints:
//   latency     sequential requests, p50/p90/p99 ms: the Worker alone (/v), a
//               Durable Object read (/r) and a durable write (/w), both warm
//   first touch the first request to each of 50 objects that never existed
//   throughput  --conc callers for --secs: /v, then reads and writes spread
//               over --conc objects (one each)
const base = process.argv[2];
const opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const tok = opt("token", process.env.BENCH_TOKEN), conc = Number(opt("conc", 64)), secs = Number(opt("secs", 15));
const run = Date.now().toString(36);
const url = (path) => `${base}${path}${tok ? `${path.includes("?") ? "&" : "?"}t=${tok}` : ""}`;
const hit = async (path) => {
  const r = await fetch(url(path));
  const body = await r.text();
  if (!r.ok || !body.startsWith("ok")) throw new Error(`${path}: ${r.status} ${body.slice(0, 80)}`);
};
const q = (ms) => { ms.sort((a, b) => a - b); const at = (f) => +ms[Math.min(ms.length - 1, Math.floor(f * ms.length))].toFixed(1); return { p50: at(0.5), p90: at(0.9), p99: at(0.99) }; };
const seq = async (n, path) => {
  const ms = [];
  for (let i = 0; i < n; i++) { const t = performance.now(); await hit(path(i)); ms.push(performance.now() - t); }
  return q(ms);
};
const load = async (path) => {
  const end = Date.now() + secs * 1000, ms = [];
  let errors = 0;
  await Promise.all(Array.from({ length: conc }, async (_, c) => {
    while (Date.now() < end) {
      const t = performance.now();
      try { await hit(path(c)); ms.push(performance.now() - t); } catch { errors++; }
    }
  }));
  return { rps: Math.round(ms.length / secs), errors, ...q(ms) };
};
const out = (name, v) => console.log(JSON.stringify({ name, ...v }));

for (let i = 0; i < 20; i++) await hit(`/w?o=hot-${run}`); // warm the connection and the object
out("latency /v", await seq(200, () => "/v"));
out("latency /r", await seq(200, () => `/r?o=hot-${run}`));
out("latency /w", await seq(200, () => `/w?o=hot-${run}`));
out("first touch", await seq(50, (i) => `/r?o=new-${run}-${i}`));
out(`throughput /v x${conc}`, await load(() => "/v"));
out(`throughput /r x${conc}`, await load((c) => `/r?o=load-${run}-${c}`));
out(`throughput /w x${conc}`, await load((c) => `/w?o=load-${run}-${c}`));
