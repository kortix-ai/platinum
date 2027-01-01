// Mode "auto" on real sites, on Dev: per site, fresh browsers on the datacenter address (direct),
// on the managed US exit (residential), and in mode auto, n runs each; the site's own content as
// the pass, the time to it, and what the bill's meter says it cost.
//
// The auto runs use the REAL agent (guest/captcha-agent.cjs Agent: its verdict, its reports, its
// reload) on a REAL Dev browser and the REAL control-plane decision (browsers/auto.ts
// egressForBlock, egressForClean, rememberRoute) against a local database. What stands in for the
// parts inside Platinum: the policy push goes through the public POST /v1/sandboxes/:id/network
// (residential_proxy in the browser's country; that route keeps a browser's bypass to the API host,
// so `direct` hosts are not sent, and it refuses to take a browser off the exit: each run is one
// site); the exit check (the exit race, which needs the provider credentials only Dev's control plane
// holds) is replaced by Dev's own session for the sandbox, whose country is read through the guest
// after the visit (exit_country); the connection reset is the agent's own `ss -K` through the public
// exec, as root in the guest. The agent runs here, over the browser's public CDP URL, not in the guest.
//
//   cd apps/api && NODE_ENV=test DATABASE_URL=postgres://.../migrated PT_API_KEY_FILE=~/.config/pt-climb/dev.key \
//     bun scripts/auto-dev-run.ts --reps 3 --conc 3 [--sites a,b] [--configs direct,residential,auto] > run.jsonl
//
// Dev only (refuses another API). Every browser is tagged and deleted. Nothing prints the key.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { ulid } from 'ulid';

const require = createRequire(import.meta.url);
const { Agent, VERDICT } = require('../src/browsers/guest/captcha-agent.cjs');
const auto = await import('../src/browsers/auto');
const cfg = await import('../src/config');

const API = 'https://api-dev.platinum.dev';
const KEY = readFileSync((process.env.PT_API_KEY_FILE ?? '').replace(/^~/, process.env.HOME ?? ''), 'utf8').trim();
const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };
const REPS = Number(arg('reps', '3'));
const CONC = Number(arg('conc', '3'));
const RUN = `auto-${Date.now().toString(36)}`;
const log = (...a: unknown[]) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a.map((x) => (typeof x === 'string' ? scrub(x) : x)));
/** A CDP URL carries its connect token: never in a log or a row. */
const scrub = (s: string) => s.replace(/wss?:\/\/[^\s'"]+/g, '<cdp-url>');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(method: string, path: string, body?: unknown, timeoutMs = 150_000) {
  const t0 = Date.now();
  try {
    const r = await fetch(API + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${KEY}`, 'user-agent': 'pt-auto-dev-run/1', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const t = await r.text(); let j: any; try { j = JSON.parse(t); } catch { j = t; }
    return { status: r.status, body: j, ms: Date.now() - t0 };
  } catch (e) { return { status: 0, body: String((e as Error).message), ms: Date.now() - t0 }; }
}

// ── sites: the usage guide's types; `ok` is the site's own content on screen ──
const n = (sel: string, k: number) => `document.querySelectorAll(${JSON.stringify(sel)}).length >= ${k}`;
const SITES: Record<string, { type: string; url: string; ok: string }> = {
  google_search: { type: 'search', url: 'https://www.google.com/search?q=best+running+shoes+2026&hl=en', ok: n('#search a h3, #rso a h3', 3) },
  amazon_search: { type: 'retail', url: 'https://www.amazon.com/s?k=usb+c+cable', ok: n('[data-component-type="s-search-result"]', 3) },
  walmart_search: { type: 'retail', url: 'https://www.walmart.com/search?q=usb+c+cable', ok: n('[data-item-id]', 3) },
  bestbuy_search: { type: 'retail', url: 'https://www.bestbuy.com/site/searchpage.jsp?st=usb+c+cable', ok: `/usb c cable/i.test(document.title) && !/select your country/i.test(document.title)` },
  booking_search: { type: 'travel', url: 'https://www.booking.com/searchresults.html?ss=London&checkin=2027-02-10&checkout=2027-02-12&group_adults=2', ok: n('[data-testid="property-card"]', 3) },
  nyt_home: { type: 'news', url: 'https://www.nytimes.com/', ok: n('a[href*="/2026/"]', 5) },
  usps_form: { type: 'gov_form', url: 'https://tools.usps.com/zip-code-lookup.htm?byaddress', ok: n('#tAddress, input[name="tAddress"]', 1) },
  reddit_profile: { type: 'social', url: 'https://www.reddit.com/user/spez/', ok: `/spez/i.test(document.title) && ${n('shreddit-post, shreddit-comment, article, shreddit-profile-header', 1)}` },
  wikipedia: { type: 'reference', url: 'https://en.wikipedia.org/wiki/Web_browser', ok: n('#firstHeading', 1) },
};
const CONFIGS: Record<string, object> = {
  direct: { fingerprint: { country: 'US' } },
  residential: { proxy: { type: 'managed', country: 'US' } },
  auto: { fingerprint: { country: 'US' } }, // mode auto: what the create fills in (autoCreateFields), direct at start
};
const only = arg('sites', '') ? arg('sites', '').split(',') : Object.keys(SITES);
const configs = arg('configs', 'direct,residential,auto').split(',');

// ── a minimal CDP client (the agent's own connect) ──
/** `p`, or a rejection after `ms`: a connect that never opens must not hold a worker for ever. */
const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, j) => setTimeout(() => j(new Error(`${what}: no answer in ${ms} ms`)), ms))]);

async function cdp(url: string) {
  const w = new WebSocket(url);
  await within(new Promise((r, j) => { w.onopen = r; w.onerror = j; }), 30_000, 'CDP connect');
  let id = 0; const pend = new Map<number, (r: any) => void>(); const subs = new Set<(m: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) { pend.get(x.id)?.(x); pend.delete(x.id); } else for (const f of subs) f(x); };
  const send = (method: string, params: object = {}, sessionId?: string, ms = 20_000) => new Promise<any>((r) => {
    const i = ++id; const t = setTimeout(() => { pend.delete(i); r({ error: 'timeout' }); }, ms);
    pend.set(i, (x) => { clearTimeout(t); r(x.result ?? x); }); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, on: (f: (m: any) => void) => subs.add(f), close: () => w.close() };
}

// ── the local control plane for the auto runs ──
const pg = postgres(process.env.DATABASE_URL!, { max: 2 });
const orgId = `org_autorun_${Date.now().toString(36)}`;
await pg`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${orgId}, 'auto dev run', ${orgId}, now())`;
cfg.__setConfigValueForTest(cfg.K.ORG_OVERRIDES, { [orgId]: { browserAuto: true } });
const pushes: Array<{ sandboxId: string; status: number; ms: number }> = [];
const events: Array<Record<string, unknown>> = [];
auto.__setAutoDepsForTests({
  residentialAvailable: async () => true,
  checkExit: async (_org, _id, country) => ({ key: '0000000000000000', provider: 'dev-public-api', ip: '', country }),
  setEgress: async (sandboxId, next) => {
    const p = next(null);
    const body = p?.residential ? { residential_proxy: { country: p.residential.country } } : {};
    const r = await api('POST', `/v1/sandboxes/${sandboxId}/network`, body);
    pushes.push({ sandboxId, status: r.status, ms: r.ms });
    return r.status === 200;
  },
  remembered: async () => new Set<string>(),
  emit: (_b, payload) => { events.push(payload); },
});
/** The exit a sandbox leaves through now, read in its guest (Cloudflare's trace: loc=). */
const exitCountry = async (sandboxId: string) => {
  const r = await api('POST', `/v1/sandboxes/${sandboxId}/exec`, { cmd: ['node', '-e', "fetch('https://www.cloudflare.com/cdn-cgi/trace').then((r) => r.text()).then((t) => console.log((/loc=(\\w+)/.exec(t) || [])[1] || '?'), () => console.log('?'))"], timeout_ms: 15_000 });
  return String(r.body?.result?.stdout ?? '').trim() || '?';
};
const resetSockets = (sandboxId: string) => async () => {
  const r = await api('POST', `/v1/sandboxes/${sandboxId}/exec`, { cmd: ['ss', '-K', 'dport', '=', ':443', 'or', 'dport', '=', ':80'], timeout_ms: 10_000 });
  if (r.status !== 200 || r.body?.result?.exit_code !== 0) throw new Error(`reset answered ${r.status}`);
};

type Row = Record<string, any>;
const made: string[] = [];

async function visit(site: string, config: string, rep: number): Promise<Row> {
  const S = SITES[site]!;
  const row: Row = { run: RUN, site, type: S.type, config, rep };
  // Dev's pool is shared: a create refused for capacity or rate is asked again, as the usage-guide matrix does.
  let c = await api('POST', '/v1/browsers', { name: `${RUN}-${site}-${config}-${rep}`, idle_timeout_minutes: 10, max_duration_minutes: 30, on_expire: 'delete', metadata: { auto_dev_run: RUN }, ...CONFIGS[config] });
  for (let i = 0; i < 30 && (c.status === 429 || c.status === 503); i++) {
    await sleep(10_000);
    c = await api('POST', '/v1/browsers', { name: `${RUN}-${site}-${config}-${rep}`, idle_timeout_minutes: 10, max_duration_minutes: 30, on_expire: 'delete', metadata: { auto_dev_run: RUN }, ...CONFIGS[config] });
  }
  if (!c.body?.cdp_url) { row.outcome = `create ${c.status} ${c.body?.code ?? ''}`; return row; }
  const id = c.body.id as string, sandboxId = c.body.sandbox_id as string;
  made.push(id); Object.assign(row, { browser: id, create_ms: c.ms });
  let agent: any = null;
  const blocks: any[] = [], worked: any[] = [];
  if (config === 'auto') {
    const st = auto.autoStart('US', false);
    await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, auto) VALUES (${id}, ${orgId}, ${sandboxId}, now(), ${pg.json(st)})`;
    const b = { id, orgId, sandboxId, auto: st as any };
    agent = new Agent({
      url: c.body.cdp_url, solve: null, solving: false, egress: 'direct', log: (...a: unknown[]) => log(site, config, rep, ...a),
      reportBlock: async (body: any) => { blocks.push({ ...body, at: Date.now() }); return auto.egressForBlock(b, body.url, body.signal, body.direct_ok ?? [], body.egress); },
      reportWorked: async (body: any) => {
        worked.push(body);
        const [cur] = await pg`SELECT auto FROM browsers WHERE id = ${id}`;
        await auto.rememberRoute({ ...b, auto: cur!.auto }, body.url, body.signal ?? null);
      },
      reportClean: async (body: any) => {
        const [cur] = await pg`SELECT auto FROM browsers WHERE id = ${id}`;
        return auto.egressForClean({ ...b, auto: cur!.auto }, body.hosts);
      },
      resetSockets: resetSockets(sandboxId),
    });
    await within(agent.start(), 30_000, 'agent connect');
  }
  const client = await cdp(c.body.cdp_url);
  try {
    const t0 = Date.now();
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    let bytes = 0;
    client.on((m) => { if (m.sessionId === sessionId && m.method === 'Network.loadingFinished') bytes += m.params.encodedDataLength || 0; });
    await client.send('Network.enable', {}, sessionId);
    const nav0 = Date.now();
    await client.send('Page.navigate', { url: S.url }, sessionId, 30_000);
    const wait = config === 'direct' ? 30_000 : 60_000;
    let ok = false;
    while (Date.now() - nav0 < wait) {
      const r = await client.send('Runtime.evaluate', { expression: `(() => { try { return !!(${S.ok}); } catch (e) { return false; } })()`, returnByValue: true }, sessionId, 10_000);
      if (r?.result?.value === true) { ok = true; break; }
      await sleep(500);
    }
    row.ok = ok;
    row.usable_ms = ok ? Date.now() - nav0 : null;
    // The agent reports a change that worked once the page after it settles: given that time, as in
    // the guest, where the agent outlives every client.
    for (const t = Date.now(); config === 'auto' && ok && blocks.length && !worked.length && Date.now() - t < 10_000;) await sleep(250);
    const v = (await client.send('Runtime.evaluate', { expression: VERDICT, returnByValue: true }, sessionId))?.result?.value ?? {};
    Object.assign(row, { final_signal: v.signal ?? null, final_challenge: !!v.challenge, client_kib: Math.round(bytes / 1024), wall_ms: Date.now() - t0 });
    if (config === 'auto') {
      const [cur] = await pg`SELECT auto FROM browsers WHERE id = ${id}`;
      Object.assign(row, { blocks: blocks.map((x) => x.signal), first_block_ms: blocks[0] ? blocks[0].at - nav0 : null, egress: cur!.auto.egress, changes: cur!.auto.changes, worked: worked.length,
        ...(cur!.auto.egress === 'residential' ? { exit_country: await exitCountry(sandboxId) } : {}) });
    }
  } finally {
    agent?.stop(); client.close();
  }
  return row;
}

// The bill's meter: usage is metered about once a minute, so each browser is read METER_WAIT_S after
// its visit and deleted then; at most MAX_ALIVE wait at once, so the run holds little of Dev's pool.
const METER_WAIT_S = Number(arg('meter-wait', '100'));
const MAX_ALIVE = Number(arg('max-alive', '6'));
const metering = new Set<Promise<void>>();
function meterThenDelete(r: Row): void {
  const p = (async () => {
    await sleep(METER_WAIT_S * 1000);
    const g = await api('GET', `/v1/browsers/${r.browser}`);
    const u = g.body?.usage;
    if (u) Object.assign(r, { residential_kib: Math.round(u.residential_bytes / 1024), egress_kib: Math.round(u.egress_bytes / 1024), residential_usd: u.breakdown_usd?.residential ?? null, egress_usd: u.breakdown_usd?.egress ?? null });
    await api('DELETE', `/v1/browsers/${r.browser}`);
    console.log(JSON.stringify(r));
  })().catch((e) => log('meter', r.browser, (e as Error).message));
  metering.add(p);
  void p.finally(() => metering.delete(p));
}

const jobs: Array<[string, string, number]> = [];
for (let rep = 1; rep <= REPS; rep++) for (const site of only) for (const config of configs) jobs.push([site, config, rep]);
const rows: Row[] = [];
let next = 0;
const stop = async () => { for (const id of made) await api('DELETE', `/v1/browsers/${id}`); await pg`DELETE FROM browser_site_routes WHERE org_id = ${orgId}`; await pg`DELETE FROM browsers WHERE org_id = ${orgId}`; await pg`DELETE FROM bauth_organization WHERE id = ${orgId}`; };
process.on('SIGINT', async () => { log('interrupted: deleting'); await stop(); process.exit(130); });
await Promise.all(Array.from({ length: CONC }, async () => {
  for (let j = next++; j < jobs.length; j = next++) {
    const [site, config, rep] = jobs[j]!;
    while (metering.size >= MAX_ALIVE) await sleep(1000);
    const r: Row = await within(visit(site, config, rep), 180_000, 'visit').catch((e) => ({ run: RUN, site, config, rep, outcome: `error ${scrub((e as Error).message)}` }));
    rows.push(r);
    if (r.browser) meterThenDelete(r); else console.log(JSON.stringify(r));
    log(site, config, rep, r.ok ? `ok ${r.usable_ms} ms` : `FAIL ${r.final_signal ?? r.outcome ?? ''}`, config === 'auto' ? `blocks=${(r.blocks ?? []).join('+') || '-'} egress=${r.egress}` : '');
  }
}));
log(`waiting for the last ${metering.size} meters`);
while (metering.size) await sleep(1000);
const learned = await pg`SELECT host, egress, signal, ok_count FROM browser_site_routes WHERE org_id = ${orgId} ORDER BY host`;
console.log(JSON.stringify({ run: RUN, learned, pushes, events }));
await stop();
await pg.end();
