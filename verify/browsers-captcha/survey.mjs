// How often pages ask for a CAPTCHA at all: the agent's own detector (guest/captcha-agent.cjs scanTarget)
// run over a list of public pages in one Dev browser through the managed proxy. Nothing is solved
// and nothing is billed: it only reads what each page shows after it loads.
//
//   PT_API_KEY=... node survey.mjs urls.txt > survey.json     (one URL per line; # comments)
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const agentMod = require(new URL('../../apps/api/src/browsers/guest/captcha-agent.cjs', import.meta.url).pathname);
const API = process.env.PT_API || 'https://api-dev.platinum.dev';
const KEY = process.env.PT_API_KEY;
const urls = fs.readFileSync(process.argv[2], 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (m, p, b) => { const r = await fetch(API + p, { method: m, headers: { authorization: `Bearer ${KEY}`, 'user-agent': 'pt-captcha-survey/1', ...(b ? { 'content-type': 'application/json' } : {}) }, ...(b ? { body: JSON.stringify(b) } : {}) }); const t = await r.text(); try { return { status: r.status, body: JSON.parse(t) }; } catch { return { status: r.status, body: t }; } };
let br; for (let i = 0; i < 30; i++) { const r = await api('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' }, idle_timeout_minutes: 30 }); if (r.status < 300) { br = r.body; break; } await sleep(10000); }
const rows = [];
try {
  const c = await agentMod.connect(br.cdp_url);
  for (const url of urls) {
    const row = { url };
    try {
      const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId: s } = await c.send('Target.attachToTarget', { targetId, flatten: true });
      await c.send('Page.enable', {}, s);
      await c.send('Page.navigate', { url }, s, 45000).catch((e) => { row.nav_error = e.message; });
      // The agent's own rhythm: scans for up to 12 s after the load (its fast window is 60 s).
      const seen = new Set(); let status = null;
      for (let t = 0; t < 12; t++) {
        await sleep(1000);
        const caps = await agentMod.scanTarget(c, s).catch(() => []);
        for (const x of caps) seen.add(x.type);
      }
      status = (await c.send('Runtime.evaluate', { expression: 'document.title + " | " + location.href', returnByValue: true }, s).catch(() => null))?.result?.value;
      row.types = [...seen]; row.title = String(status ?? '').slice(0, 80);
      await c.send('Target.closeTarget', { targetId }).catch(() => {});
    } catch (e) { row.error = e.message; }
    rows.push(row);
  }
  c.close();
} finally { await api('DELETE', `/v1/browsers/${br.id}`); }
const n = rows.filter((r) => !r.error && !r.nav_error).length;
const by = {};
for (const r of rows) for (const t of r.types ?? []) by[t] = (by[t] ?? 0) + 1;
console.log(JSON.stringify({ pages: rows.length, read: n, with_captcha: rows.filter((r) => r.types?.length).length, by_type: by, rows }, null, 1));
