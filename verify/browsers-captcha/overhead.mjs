// Zero overhead of CAPTCHA auto mode on pages with no CAPTCHA: the REAL agent (guest/captcha-agent.cjs)
// running in the guest of one Dev browser against an identical browser without it, interleaved
// page loads on real sites through the managed proxy, same client, same minute.
//
//   PT_API_KEY=... [PT_API=https://api-dev.platinum.dev] [LOADS=24] node overhead.mjs > overhead.json
//
// The agent's config points at the API but a page with no CAPTCHA never calls it (checked: the
// agent's own CPU time and the loads below are what is compared). Creates and deletes two browsers.
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const agentPath = new URL('../../apps/api/src/browsers/guest/captcha-agent.cjs', import.meta.url).pathname;
const agentMod = require(agentPath);
const API = process.env.PT_API || 'https://api-dev.platinum.dev';
const KEY = process.env.PT_API_KEY;
if (!KEY) throw new Error('PT_API_KEY is required');
const LOADS = Number(process.env.LOADS || 24);
const SITES = (process.env.SITES || 'https://example.com/,https://en.wikipedia.org/wiki/Main_Page,https://news.ycombinator.com/').split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (method, path, body, raw) => {
  const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${KEY}`, 'user-agent': 'pt-captcha-overhead/1', ...(body && !raw ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: raw ? body : JSON.stringify(body) } : {}) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const scrub = (s) => String(s).replaceAll(KEY, '…').replace(/([?&]t=)[^&\s"']+/g, '$1…');
const mk = async () => { for (let i = 0; i < 30; i++) { const r = await api('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' }, idle_timeout_minutes: 30 }); if (r.status < 300) return r.body; if (![429, 503].includes(r.status)) throw new Error(`create ${r.status} ${scrub(JSON.stringify(r.body)).slice(0, 200)}`); await sleep(10000); } throw new Error('create: no capacity'); };
const exec = (sbx, cmd) => api('POST', `/v1/sandboxes/${sbx}/exec`, { cmd, timeout_ms: 20000 });
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
/** 95% bootstrap interval of median(a) - median(b). */
function diffCi(a, b) {
  const ds = [];
  for (let i = 0; i < 2000; i++) {
    const ra = Array.from(a, () => a[Math.floor(Math.random() * a.length)]), rb = Array.from(b, () => b[Math.floor(Math.random() * b.length)]);
    ds.push(med(ra) - med(rb));
  }
  ds.sort((x, y) => x - y);
  return [ds[Math.floor(0.025 * ds.length)], ds[Math.floor(0.975 * ds.length)]];
}

// ONE browser, so the exit address, the proxy path and the guest are the same for both arms: the
// agent runs (auto) or is stopped (off) in alternating blocks, sites cycled, order alternated.
const br = await mk();
const out = { loads_per_site_per_arm: LOADS, sites: SITES, browser: br.id, api: API };
try {
  const src = fs.readFileSync(agentPath);
  const put = async (path, body, mode) => { const r = await api('PUT', `/v1/sandboxes/${br.sandbox_id}/files?path=${path}&mode=${mode}`, body, true); if (r.status >= 300) throw new Error(`put ${path} ${r.status}`); };
  await put('/tmp/captcha-agent.cjs', src, '0644');
  await put('/tmp/captcha.json', JSON.stringify({ endpoint: API, token: 'ptc_overhead_unused', mode: 'auto', port: 9222 }), '0600');
  const pidOf = async () => { const e = await exec(br.sandbox_id, ['sh', '-c', "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q '^node /tmp/captcha-agent.cjs' && echo ${p#/proc/}; done | head -1"]); return String(e.body?.result?.stdout ?? '').trim(); };
  let cpuTicks = 0, lastPid = null;
  const startAgent = async () => {
    const r = await api('POST', `/v1/sandboxes/${br.sandbox_id}/processes`, { cmd: ['node', '/tmp/captcha-agent.cjs', '/tmp/captcha.json'], cwd: '/tmp' });
    if (r.status >= 300) throw new Error('start agent ' + r.status);
    await sleep(3500);
    lastPid = await pidOf();
    if (!/^\d+$/.test(lastPid)) throw new Error('the agent is not running in the guest');
  };
  const stopAgent = async () => {
    const e = await exec(br.sandbox_id, ['sh', '-c', `cut -d' ' -f14,15 /proc/${lastPid}/stat; kill ${lastPid}`]);
    const [u, s2] = String(e.body?.result?.stdout ?? '').trim().split(/\s+/).map(Number); cpuTicks += (u || 0) + (s2 || 0);
    await sleep(1000);
    if (/^\d+$/.test(await pidOf())) throw new Error('the agent did not stop');
  };
  const conn = await agentMod.connect(br.cdp_url);
  const one = async (url) => {
    const c = conn;
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: s } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Page.enable', {}, s); await c.send('Network.enable', {}, s); await c.send('Network.setCacheDisabled', { cacheDisabled: true }, s);
    const loaded = new Promise((resolve) => { const off2 = c.on((m) => { if (m.sessionId === s && m.method === 'Page.loadEventFired') { off2(); resolve(Date.now()); } }); setTimeout(() => resolve(null), 45000); });
    const t = Date.now();
    await c.send('Page.navigate', { url }, s, 45000);
    const end = await loaded;
    const nav = (await c.send('Runtime.evaluate', { expression: `(() => { const n = performance.getEntriesByType('navigation')[0]; return n ? { ttfb: n.responseStart, dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd } : null; })()`, returnByValue: true }, s)).result?.value;
    const rts = [];
    for (let i = 0; i < 20; i++) { const a = performance.now(); await c.send('Runtime.evaluate', { expression: '1', returnByValue: true }, s); rts.push(performance.now() - a); }
    await c.send('Target.closeTarget', { targetId }).catch(() => {});
    return { wall_ms: end ? end - t : null, ...(nav || {}), cdp_rtt_ms: med(rts) };
  };
  const res = { off: {}, auto: {} };
  for (const url of SITES) { res.off[url] = []; res.auto[url] = []; }
  const K = 4, ROUNDS = Math.ceil(LOADS / K);
  await one(SITES[0]); // warm the browser's own paths
  let t0 = 0;
  for (let round = 0; round < ROUNDS; round++) {
    for (const arm of (round % 2 ? ['auto', 'off'] : ['off', 'auto'])) {
      if (arm === 'auto') await startAgent();
      const a0 = Date.now();
      for (const url of SITES) {
        for (let i = 0; i < K; i++) {
          try { const r2 = await one(url); if (r2.wall_ms) res[arm][url].push(r2); } catch (e) { (out.errors ??= []).push(`${arm} ${url}: ${scrub(e.message)}`); }
        }
      }
      if (arm === 'auto') { out.auto_run_seconds = (out.auto_run_seconds ?? 0) + (Date.now() - a0) / 1000; await stopAgent(); }
    }
  }
  out.agent = { cpu_seconds_while_running: cpuTicks / 100, running_seconds: out.auto_run_seconds, cpu_fraction_of_one_core: cpuTicks / 100 / out.auto_run_seconds };
  out.results = {};
  for (const url of SITES) {
    out.results[url] = {};
    for (const m of ['wall_ms', 'ttfb', 'dcl', 'load', 'cdp_rtt_ms']) {
      const a = res.auto[url].map((x) => x[m]).filter((x) => x != null), o = res.off[url].map((x) => x[m]).filter((x) => x != null);
      out.results[url][m] = { n_off: o.length, n_auto: a.length, off_median: med(o), auto_median: med(a), off_mean: mean(o), auto_mean: mean(a), off_p95: pct(o, 0.95), auto_p95: pct(a, 0.95), median_diff: med(a) - med(o), diff_ci95: diffCi(a, o) };
    }
  }
  conn.close();
} catch (e) { out.fatal = scrub(e.message); }
finally { out.deleted = (await api('DELETE', `/v1/browsers/${br.id}`)).status; }
console.log(JSON.stringify(out, null, 1));
