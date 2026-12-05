// One real run per supported CAPTCHA type: the REAL agent (guest/captcha-agent.cjs) drives a REAL
// Dev browser (managed proxy), the REAL control-plane code (browsers/captcha.ts: caps, pending row,
// billing, events) runs here against a local database, and the solver is the real service. A
// scripted client only navigates and then does what a person does on the page (press Sign in or
// Check); it never makes a CAPTCHA call.
//
//   cd apps/api && DATABASE_URL=postgres://.../migrated PT_API_KEY=... PT_CAPTCHA_SOLVER_KEY=... \
//     PT_CAPTCHA_SOLVER_URL=... bun scripts/captcha-dev-run.ts [types] > dev-run.json
//
// Output: one JSON document: per type the page's own verdict, the ladder (what was asked, how long),
// the solve rows, the billing events, the balance moved, and the solver balance before and after.
// The solver's key is never printed.
import { createRequire } from 'node:module';
import postgres from 'postgres';
import { ulid } from 'ulid';
const require = createRequire(import.meta.url);
const agentMod = require('../src/browsers/guest/captcha-agent.cjs');
const cap = await import('../src/browsers/captcha');
const cfg = await import('../src/config');
const { solverBalance } = await import('../src/browsers/captchaSolver');
const API = process.env.PT_API || 'https://api-dev.platinum.dev';
const KEY = process.env.PT_API_KEY!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const only = process.argv.slice(2);
process.env.PT_SECRETS_KEY ??= 'b'.repeat(64);
const pg = postgres(process.env.DATABASE_URL!, { max: 2 });
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${KEY}`, 'user-agent': 'pt-captcha-run/1', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text(); let j: any; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};

const CHECK2C = `(async () => { const b=[...document.querySelectorAll('button')].find(x=>/^\\s*check\\s*$/i.test(x.innerText)); if(!b) return 'no-button'; b.click(); for(let i=0;i<40;i++){ await new Promise(r=>setTimeout(r,250)); const t=document.body.innerText; if(/passed successfully/i.test(t)) return 'ok'; } return 'no'; })()`;
const LOGIN = `(async () => { const f = document.querySelector('form'); const e = f.querySelector('input[type=email],input[name=email]'); const p = f.querySelector('input[type=password]'); if (e) e.value = 'admin@example.com'; if (p) p.value = 'password'; const before = location.href; (f.querySelector('button[type=submit],input[type=submit]')).click(); for (let i=0;i<40;i++){ await new Promise(r=>setTimeout(r,250)); const t=document.body.innerText; if (/(dashboard|logout|welcome|success)/i.test(t + location.href)) return 'ok'; } return 'no'; })()`;
const RC2G = `(async () => { document.querySelector('#recaptcha-demo-submit').click(); for (let i=0;i<40;i++){ await new Promise(r=>setTimeout(r,250)); if (/Verification Success/i.test(document.body&&document.body.innerText||'')) return 'ok'; } return 'no'; })()`;
const PAGES: Record<string, { type: string; url: string; verify?: string; manual?: { action?: string }; waitMs: number }> = {
  turnstile: { type: 'turnstile', url: 'https://www.scrapingcourse.com/login/cf-turnstile', verify: LOGIN, waitMs: 60_000 },
  recaptcha_v2: { type: 'recaptcha_v2', url: 'https://www.google.com/recaptcha/api2/demo', verify: RC2G, waitMs: 90_000 },
  recaptcha_v3: { type: 'recaptcha_v3', url: 'https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php', manual: { action: 'examples/v3scores' }, waitMs: 20_000 },
  geetest: { type: 'geetest', url: 'https://2captcha.com/demo/geetest-v4', waitMs: 40_000 },
};

// ── the control plane, local: a granted org, a browser row for the Dev browser, the guest routes ──
const orgId = `org_devrun_${Date.now().toString(36)}`;
await pg`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${orgId}, 'captcha dev run', ${orgId}, now())`;
await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${orgId}, 100000000, now())`;
await cfg.setConfig(cfg.K.BROWSERS_ENABLED, true, 'dev-run');
await cfg.setConfig(cfg.K.CAPTCHA_SOLVING_ENABLED, true, 'dev-run');
await cfg.setConfig(cfg.K.BILLING_ENFORCED, true, 'dev-run');
await cfg.setConfig(cfg.K.ENFORCE_ORG_ALLOWLIST, [], 'dev-run');
await cfg.setConfig(cfg.K.ORG_OVERRIDES, { [orgId]: { captchaSolving: true } }, 'dev-run');
await cfg.loadConfig();
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: cap.captchaGuestRoute.fetch });
const endpoint = `http://127.0.0.1:${server.port}`;

const out: any = { api: API, types: {} };
out.solver_balance_before = await solverBalance();
const created: string[] = [];
try {
  for (const [name, P] of Object.entries(PAGES)) {
    if (only.length && !only.includes(name)) continue;
    const res: any = { page: P.url.replace(/^https?:\/\//, '').split('/')[0], mode: P.manual ? 'manual' : 'auto' };
    out.types[name] = res;
    let r = await api('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' }, idle_timeout_minutes: 15 });
    for (let i = 0; i < 30 && [429, 503].includes(r.status); i++) { await sleep(10000); r = await api('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' }, idle_timeout_minutes: 15 }); }
    if (r.status >= 300) { res.error = `create ${r.status}`; continue; }
    const b = r.body; created.push(b.id); res.browser = b.id; res.exit_ip = b.proxy?.exit_ip ?? null;
    const tok = cap.mintCaptchaToken(b.id);
    await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, captcha, captcha_token_hash)
             VALUES (${b.id}, ${orgId}, ${b.sandbox_id}, now(), ${pg.json({ solve: P.manual ? 'manual' : 'auto' } as any)}, ${tok.hash})`;
    if (P.manual) await pg`UPDATE browsers SET captcha = captcha || ${pg.json({ manual_until: Date.now() + 600_000 } as any)} WHERE id = ${b.id}`;
    const plane = agentMod.controlPlane({ endpoint, token: tok.token }, () => {});
    const events: any[] = [];
    const agent = new agentMod.Agent({
      url: b.cdp_url, solve: (ch: any) => plane.solve(ch, !!P.manual), report: (e: any) => { events.push({ event: e.event, type: e.type, outcome: e.outcome, ms: e.ms, code: e.code }); plane.report(e); },
      log: () => {}, auto: !P.manual, ...(P.manual ? { action: P.manual.action, onlyType: P.type } : {}), wait: P.manual ? {} : { turnstile: 6000, recaptcha_v2: 1500, geetest: 1500 },
    });
    await agent.start();
    // The scripted client: navigate, then (for a page with a check) do what a person does.
    const c = await agentMod.connect(b.cdp_url);
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: s } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Page.enable', {}, s);
    const t0 = Date.now();
    await c.send('Page.navigate', { url: P.url }, s, 60000).catch(() => {});
    const read = async (expr: string) => (await c.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, s, 40000).catch(() => null))?.result?.value;
    if (P.manual) {
      await sleep(8000);
      const pass = await agent.once();
      res.manual_pass = pass.map((x: any) => ({ type: x.type, outcome: x.outcome, ms: x.ms, has_token: !!x.token }));
      const token = pass.find((x: any) => x.token)?.token;
      if (token) {
        const v = await read(`fetch('/recaptcha-v3-verify.php?action=${encodeURIComponent(P.manual.action!)}&token=' + encodeURIComponent(${JSON.stringify(token)})).then(r=>r.text()).then(t=>t.slice(0,300))`);
        res.site_verdict = /"success":\s*true/.test(String(v)) ? 'ok' : 'no'; res.site_score = (String(v).match(/"score":\s*([0-9.]+)/) || [])[1] ?? null;
      }
    } else {
      // Until the page holds a token (the agent did it), the client does nothing at all.
      for (let i = 0; Date.now() - t0 < P.waitMs; i++) {
        await sleep(1000);
        const filled = await read(`!!(document.querySelector('input[name="cf-turnstile-response"],textarea[name="g-recaptcha-response"],input[name="geetest_validate"],input[name="pass_token"]')||{}).value`);
        if (filled) break;
      }
      res.token_in_page_ms = Date.now() - t0;
      if (P.verify) {
        res.site_verdict = await read(P.verify);
        // A verdict that navigates the page answers nothing: read what the next page says.
        if (res.site_verdict == null) { await sleep(5000); res.site_verdict = (await read(`/(Verification Success|dashboard|logout|welcome|success)/i.test(document.body.innerText + location.href) ? 'ok' : 'no'`)) ?? 'unread'; }
      }
    }
    // A solve the control plane is still following settles (and bills) within a minute.
    for (let i = 0; i < 30 && (await pg`SELECT 1 FROM browser_captcha_solves WHERE browser_id = ${b.id} AND status = 'pending'`).length; i++) await sleep(2000);
    res.ladder_events = events;
    const rows = await pg`SELECT id, type, status, error_code, via_exit, price_micros, provider_micros, latency_ms FROM browser_captcha_solves WHERE browser_id = ${b.id} ORDER BY created_at`;
    res.solves = rows.map((x) => ({ id: x.id, type: x.type, status: x.status, error_code: x.error_code, price_usd: Number(x.price_micros) / 1e6, solver_ms: x.latency_ms }));
    res.billing_events = (await pg`SELECT id, event_type, size_class, quantity::int, unit_price_micros::int FROM billing_events WHERE org_id = ${orgId} AND sandbox_id = ${b.sandbox_id}`).map((x) => ({ ...x }));
    res.report = (await cap.captchaReport({ id: b.id, captcha: { solve: P.manual ? 'manual' : 'auto' } })).totals;
    c.close(); agent.stop();
  }
  out.solver_balance_after = await solverBalance();
  out.solver_spend_usd = Math.round((out.solver_balance_before - out.solver_balance_after) * 1e6) / 1e6;
  out.org_debited_micros = 100000000 - Number((await pg`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}`)[0].balance_micros);
  out.billing_events_total = Number((await pg`SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${orgId} AND event_type = 'browser.captcha_solve'`)[0].n);
} finally {
  for (const id of created) await api('DELETE', `/v1/browsers/${id}`);
  await pg`DELETE FROM browser_captcha_solves WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_settlement_outbox WHERE org_id = ${orgId}`;
  await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
  await pg`DELETE FROM browsers WHERE org_id = ${orgId}`;
  await pg`DELETE FROM credit_ledger WHERE org_id = ${orgId}`.catch(() => {});
  await pg`DELETE FROM credit_accounts WHERE org_id = ${orgId}`.catch(() => {});
  await pg`DELETE FROM bauth_organization WHERE id = ${orgId}`.catch(() => {});
  server.stop(true);
  await pg.end();
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
