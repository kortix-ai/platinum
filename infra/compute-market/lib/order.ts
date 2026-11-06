// ORDERS. Real money, so three rules hold in code, not in docs:
//
// 1. The default is a TEST. Hetzner Robot gets `test=true` (Robot: "the order
//    will not be processed"). Scaleway and OVH have no test mode, so their
//    default is a dry run that prints the exact request and sends nothing.
// 2. A real order needs --real AND --approve <token>, where the token is the
//    approval hash of THIS plan: vendor, offer id, location, request body
//    (without secrets), monthly price and setup fee. The hash is printed by
//    every test/dry run. Marko approves a specific server at a specific price by
//    sending that token back; a price change, a different server or another
//    location makes a different hash, and the order is refused.
// 3. Credentials come from the environment only and never enter the hash, the
//    printed plan or a log line.
// 4. An approval token sends at most ONE real order. Before the POST, the
//    order is claimed in a local ledger (one file per token, created
//    exclusively); a token already in the ledger is refused, whatever became of
//    its order, because a timed-out or failed POST may still have been placed.
//    A ledger that cannot be written refuses the order (fail closed).

import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Offer } from './types';

export type OrderMode = 'test' | 'real';

export type OrderPlan = {
  source: Offer['source'];
  offerId: string;
  summary: string;
  method: 'POST';
  url: string;
  body: Record<string, string | string[]>;  // form fields (Robot) or JSON (Scaleway/OVH)
  encoding: 'form' | 'json';
  priceMonthlyEur: number;
  setupEur: number;
  location: string;
  sendable: boolean;          // false = this tool cannot send it (OVH: no API keys)
  blocker: string | null;
};

export type OrderInput = {
  sshKeyFingerprints: string[];   // Robot authorized_key[] (MD5 fingerprints of keys already in Robot)
  hostname?: string;
  robotProductId?: string;        // Hetzner standard: Robot product id, if it differs from the type name
  scwProjectId?: string;          // Scaleway: the project that pays. Must be named explicitly
  scwOsId?: string;               // Scaleway: OS id (Ubuntu 24.04) for the zone
};

const ROBOT = 'https://robot-ws.your-server.de';

const r2 = (n: number) => Math.round(n * 100) / 100;

export function buildOrder(o: Offer, inp: OrderInput): OrderPlan {
  const base = {
    source: o.source, offerId: o.id, method: 'POST' as const,
    priceMonthlyEur: r2(o.priceMonthlyEur), setupEur: r2(o.setupEur), location: o.location.dc,
    summary: `${o.name} · ${o.cpu.model} ${o.cpu.cores ?? '?'}c · ${o.ramGb} GB · ${o.location.dc} · €${r2(o.priceMonthlyEur)}/month + €${r2(o.setupEur)} setup`,
  };
  const keys = inp.sshKeyFingerprints;
  switch (o.order.kind) {
    case 'hetzner-market': {
      // Robot docs: POST /order/server_market/transaction, 20 orders per day.
      // dist "Rescue system": every auction server is sold with it; host-install
      // then runs on Ubuntu 24.04 that installimage puts on (see onboard.ts).
      // addon[]=primary_ipv4: without it the server is IPv6-only.
      const body: Record<string, string | string[]> = {
        product_id: String(o.order.product_id), dist: String(o.order.dist ?? 'Rescue system'), lang: 'en',
        'addon[]': ['primary_ipv4'],
      };
      if (keys.length) body['authorized_key[]'] = keys;
      return { ...base, url: `${ROBOT}/order/server_market/transaction`, body, encoding: 'form',
        sendable: keys.length > 0, blocker: keys.length ? null : 'pass --ssh-key <md5 fingerprint of a key stored in Robot>' };
    }
    case 'hetzner-standard': {
      // Robot docs: POST /order/server/transaction. The Robot product id of a
      // standard type is resolved with GET /order/server/product (needs the
      // webservice user); --robot-product-id overrides.
      const body: Record<string, string | string[]> = {
        product_id: inp.robotProductId ?? String(o.order.product_name), location: String(o.order.location),
        dist: 'Rescue system', lang: 'en', 'addon[]': ['primary_ipv4'],
      };
      if (keys.length) body['authorized_key[]'] = keys;
      return { ...base, url: `${ROBOT}/order/server/transaction`, body, encoding: 'form',
        sendable: keys.length > 0, blocker: keys.length ? null : 'pass --ssh-key <md5 fingerprint of a key stored in Robot>' };
    }
    case 'scaleway': {
      const zone = String(o.order.zone);
      const body: Record<string, string | string[]> = {
        offer_id: String(o.order.offer_id), name: inp.hostname ?? `pt-host-${zone}`,
        project_id: inp.scwProjectId ?? '', description: 'Platinum sandbox host', tags: ['platinum', 'host'],
      };
      if (inp.scwOsId) body.install = JSON.stringify({ os_id: inp.scwOsId, hostname: body.name, ssh_key_ids: [] });
      const blocker = inp.scwProjectId ? null : 'pass --scw-project <project id>: name the Scaleway project that pays';
      return { ...base, url: `https://api.scaleway.com/baremetal/v1/zones/${zone}/servers`, body, encoding: 'json', sendable: !blocker, blocker };
    }
    case 'ovh-eu':
    case 'ovh-us': {
      // OVH orders are a cart: POST /order/cart, then POST /order/cart/{id}/<catalog> (eco or baremetalServers)
      // (planCode, duration P1M, pricingMode default), configuration items
      // dedicated_datacenter / dedicated_os / region, the memory + storage options,
      // then POST /order/cart/{id}/checkout. Every call needs an application key,
      // application secret and consumer key (X-Ovh-* signed headers), which do not
      // exist yet: create them at https://{eu.api.ovh.com,api.us.ovhcloud.com}/createToken/
      // with rights POST/GET /order/* and GET /me/*.
      const api = o.source === 'ovh-us' ? 'https://api.us.ovhcloud.com/1.0' : 'https://eu.api.ovh.com/1.0';
      const body: Record<string, string | string[]> = {
        ovhSubsidiary: String(o.order.subsidiary), planCode: String(o.order.planCode), duration: 'P1M', pricingMode: 'default',
        'options[]': [String(o.order.memory), String(o.order.storage)], dedicated_datacenter: String(o.order.datacenter),
        dedicated_os: 'none_64.en', region: o.source === 'ovh-us' ? 'united_states' : 'europe',
      };
      return { ...base, url: `${api}/order/cart/{cartId}/${String(o.order.catalog ?? 'eco')} (+ /configuration, /checkout)`, body, encoding: 'json', sendable: false,
        blocker: 'OVH API application key + secret + consumer key are not provisioned; dry run only' };
    }
  }
  throw new Error(`no order builder for ${String(o.order.kind)}`);
}

// The approval token: 12 hex chars of SHA-256 over the plan's identity.
export function approvalHash(p: OrderPlan): string {
  const canon = JSON.stringify({
    source: p.source, offer: p.offerId, url: p.url, location: p.location,
    monthly: p.priceMonthlyEur.toFixed(2), setup: p.setupEur.toFixed(2),
    body: Object.fromEntries(Object.entries(p.body).sort(([a], [b]) => a.localeCompare(b))),
  });
  return createHash('sha256').update(canon).digest('hex').slice(0, 12);
}

export type Creds = { robotUser?: string; robotPassword?: string; scwSecretKey?: string };
export type SendResult = { sent: boolean; mode: OrderMode; status?: number; response?: unknown; reason?: string; request: { url: string; body: Record<string, string | string[]> };
  // Scaleway: servers that exist after a non-2xx answer (see scwExisting).
  createdDespiteError?: string[] };

function formEncode(body: Record<string, string | string[]>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) for (const x of Array.isArray(v) ? v : [v]) u.append(k, x);
  return u.toString();
}

// Where real orders are recorded: CM_ORDER_LEDGER, else
// ~/.config/platinum/compute-market/orders. One `<approval hash>.json` per
// order ever sent from this computer.
export function defaultLedgerDir(): string {
  return process.env.CM_ORDER_LEDGER || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'platinum', 'compute-market', 'orders');
}

export type LedgerRecord = { hash: string; state: 'sending' | 'answered' | 'unknown'; at: string; source: string; offerId: string; summary: string; url: string; status?: number; error?: string };

// Claim `hash` in the ledger: an exclusive create, so two runs (or a re-run
// after a timeout) cannot both send. Returns the record path, or the reason
// it is refused.
function claim(dir: string, hash: string, plan: OrderPlan): { path: string } | { refused: string } {
  const path = join(dir, `${hash}.json`);
  const rec: LedgerRecord = { hash, state: 'sending', at: new Date().toISOString(), source: plan.source, offerId: plan.offerId, summary: plan.summary, url: plan.url };
  let fd: number;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = openSync(path, 'wx', 0o600);
  } catch (e: any) {
    if (e?.code === 'EEXIST') {
      let prev = '';
      try { const r = JSON.parse(readFileSync(path, 'utf8')) as LedgerRecord; prev = ` (${r.state}${r.status ? `, HTTP ${r.status}` : ''}${r.error ? `, ${r.error}` : ''}, ${r.at})`; } catch { /* unreadable: still refused */ }
      return { refused: `refused: approval ${hash} was already used for a real order from this computer${prev}. Check the vendor's console: the order may have been placed. Never re-send; if it was not placed, remove ${path} by hand.` };
    }
    return { refused: `refused: the order ledger ${dir} cannot be written (${e?.code ?? e}), so a re-send could not be stopped. Fix it (or set CM_ORDER_LEDGER), then retry.` };
  }
  try { writeSync(fd, JSON.stringify(rec, null, 2)); } finally { closeSync(fd); }
  return { path };
}

function settle(path: string, patch: Partial<LedgerRecord>) {
  try {
    const rec = JSON.parse(readFileSync(path, 'utf8')) as LedgerRecord;
    writeFileSync(path, JSON.stringify({ ...rec, ...patch }, null, 2), { mode: 0o600 });
  } catch { /* the claim itself stays: the token is still refused */ }
}

// The one function that talks to a vendor's order endpoint. `fetchImpl` is
// injectable so the tests can prove what would be sent.
export async function sendOrder(
  plan: OrderPlan,
  opts: { mode: OrderMode; approve?: string; ledgerDir?: string },
  creds: Creds,
  fetchImpl: typeof fetch = fetch,
): Promise<SendResult> {
  const hash = approvalHash(plan);
  if (opts.mode === 'real') {
    if (!opts.approve) throw new Error(`refused: a real order needs --approve ${hash} from Marko for exactly this plan`);
    if (opts.approve !== hash) throw new Error(`refused: --approve ${opts.approve} does not match this plan (${hash}); the server, location or price changed`);
  }
  const isRobot = plan.url.startsWith(ROBOT);
  // `test` is set LAST and from the mode alone: no caller-provided body can carry test=false.
  const body: Record<string, string | string[]> = { ...plan.body };
  delete body.test;
  if (isRobot) body.test = opts.mode === 'real' ? 'false' : 'true';
  const request = { url: plan.url, body };

  if (!plan.sendable) return { sent: false, mode: opts.mode, reason: plan.blocker ?? 'not sendable', request };
  if (!isRobot && opts.mode === 'test') return { sent: false, mode: 'test', reason: `${plan.source} has no test order mode: dry run`, request };

  let headers: Record<string, string>;
  let payload: string;
  if (isRobot) {
    if (!creds.robotUser || !creds.robotPassword)
      return { sent: false, mode: opts.mode, reason: 'HETZNER_ROBOT_WS_USER / HETZNER_ROBOT_WS_PASSWORD not set: Robot needs a webservice user (Robot > Settings > Web service and app settings)', request };
    headers = { Authorization: `Basic ${Buffer.from(`${creds.robotUser}:${creds.robotPassword}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' };
    payload = formEncode(body);
  } else if (plan.source === 'scaleway') {
    if (!creds.scwSecretKey) return { sent: false, mode: opts.mode, reason: 'SCW_SECRET_KEY not set', request };
    headers = { 'X-Auth-Token': creds.scwSecretKey, 'Content-Type': 'application/json' };
    // Scaleway answers `400 No server available` and STILL creates a server in
    // `delivering`, which the API cannot delete ("Server is not delivered") and
    // Scaleway may deliver and bill once stock arrives. 2026-11-04: a 5-min retry
    // loop left 80 such orders (quota 80/80). Refuse while ANY server of this
    // name exists in the project, whatever its status: Scaleway has several
    // pre-delivery statuses (ordered, out_of_stock, delivering, …), and a
    // delivered one of the same name is the order already placed.
    const existing = await scwExisting(plan, creds.scwSecretKey, fetchImpl);
    if (existing.length) {
      const list = existing.slice(0, 3).map((x) => `${x.id}: ${x.status}`).join(', ') + (existing.length > 3 ? ', …' : '');
      return { sent: false, mode: opts.mode, request, createdDespiteError: existing.map((x) => x.id),
        reason: `refused: ${existing.length} Scaleway server(s) named ${String(body.name)} already exist (${list}). One still delivering can only be cancelled by Scaleway support; never re-send. To order another host, pass a new --hostname.` };
    }
    const json: Record<string, unknown> = { ...body };
    if (typeof json.install === 'string') json.install = JSON.parse(json.install);
    payload = JSON.stringify(json);
  } else {
    return { sent: false, mode: opts.mode, reason: plan.blocker ?? 'unsupported', request };
  }
  // A real order is claimed in the ledger first; a test order (Robot
  // test=true) places nothing and needs no claim.
  let ledger: string | null = null;
  if (opts.mode === 'real') {
    const c = claim(opts.ledgerDir ?? defaultLedgerDir(), hash, plan);
    if ('refused' in c) return { sent: false, mode: opts.mode, reason: c.refused, request };
    ledger = c.path;
  }
  // No retry: a timed-out order POST may still have been placed.
  let r: Response;
  try {
    r = await fetchImpl(plan.url, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(60_000) });
  } catch (e: any) {
    if (ledger) settle(ledger, { state: 'unknown', error: String(e?.message ?? e).slice(0, 200) });
    throw e;
  }
  if (ledger) settle(ledger, { state: 'answered', status: r.status });
  const text = await r.text();
  let response: unknown = text;
  try { response = JSON.parse(text); } catch { /* keep text */ }
  const createdDespiteError = plan.source === 'scaleway' && !r.ok && creds.scwSecretKey
    ? await scwExisting(plan, creds.scwSecretKey, fetchImpl).then((xs) => xs.map((x) => x.id)).catch(() => []) : undefined;
  return { sent: true, mode: opts.mode, status: r.status, response, request, ...(createdDespiteError?.length ? { createdDespiteError } : {}) };
}

// Servers with this plan's name and project, in any status.
async function scwExisting(plan: OrderPlan, token: string, fetchImpl: typeof fetch): Promise<Array<{ id: string; status: string }>> {
  const name = String(plan.body.name ?? '');
  const project = String(plan.body.project_id ?? '');
  const u = `${plan.url}?page_size=100&name=${encodeURIComponent(name)}&project_id=${encodeURIComponent(project)}`;
  const r = await fetchImpl(u, { method: 'GET', headers: { 'X-Auth-Token': token }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`could not list Scaleway servers (HTTP ${r.status}): refusing to order blind`);
  const j = await r.json() as { servers?: Array<{ id: string; name: string; status: string; project_id?: string }> };
  return (j.servers ?? []).filter((x) => x.name === name && (!project || x.project_id === project)).map((x) => ({ id: x.id, status: x.status }));
}
