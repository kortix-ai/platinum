// On-demand residential proxy traffic (residentialProxy.ts).
//
// IPRoyal only: this is its sub-user model. The other providers
// (residentialProxy.ts PROVIDERS) have nothing here that buys or moves traffic.
//
// IPRoyal sells traffic into the ACCOUNT pool; its dashboard auto top-up buys a
// chunk when the pool runs low. The credential a deployment hands its hosts is a
// sub-user with an allocation of its own, which nothing refills, and an empty
// sub-user answers 407: every residential connection of every sandbox fails
// closed. So the leader keeps this deployment's sub-user (IPROYAL_PROXY_USERNAME)
// at residential.keep_gb by moving the shortfall out of the pool, and pages when
// it cannot: the pool is empty (auto top-up off, or its payment failing), or the
// account already bought residential.monthly_cap_gb this UTC month.
//
// Moving traffic spends nothing; IPRoyal's auto top-up is what buys. This cap
// is read from IPRoyal's own order list, so it covers every environment and
// region that shares the account, with no state here. It is the IPRoyal half of
// residential.monthly_cap_gb; the other half is this deployment's metered
// residential bytes, every provider together (residentialBudget.ts).
//
// A capped refill or an empty pool leaves the sub-user to drain, and an empty
// sub-user answers 407. That is a refusal, not an outage: residentialHealth.ts
// reads the sub-user's balance on a 407 (iproyalSubUserGb) and marks IPRoyal
// exhausted, which refuses its sessions instead of moving them to the next
// provider (unless residential.failover_past_cap).
//
// https://docs.iproyal.com/proxies/residential/api (amounts in GB):
// GET /me, GET /residential-subusers?search=, POST /residential-subusers/:hash/give-traffic,
// GET /residential/orders.

import { cfgNumber, K } from './config';
import { captureMessage } from './observability';
import { residentialProviderOrder } from './residentialProxy';

const CHECK_INTERVAL_MS = 5 * 60_000;

type SubUser = { hash: string; username: string; traffic_available: number };
type Order = { quantity: number; status: string; created_at: string };

async function iproyal<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${process.env.IPROYAL_API_URL || 'https://resi-api.iproyal.com/v1'}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.IPROYAL_API_TOKEN}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`IPRoyal ${method} ${path.split('?')[0]}: HTTP ${res.status}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** GB the account ordered in the UTC month of `now`, every order that did not fail. */
async function boughtThisMonth(now: Date): Promise<number> {
  const month = now.toISOString().slice(0, 7);
  let gb = 0;
  for (let page = 1; page <= 20; page++) {
    const r = await iproyal<{ data: Order[]; meta: { last_page: number } }>('GET', `/residential/orders?page=${page}&per_page=100`);
    for (const o of r.data) {
      if (o.created_at.startsWith(month) && !/cancel|fail|refund/i.test(o.status)) gb += Number(o.quantity) || 0;
    }
    if (page >= (r.meta?.last_page ?? 1)) break;
  }
  return gb;
}

const gb3 = (n: number) => Math.floor(n * 1000) / 1000;

/** A sub-user at or below this many GB is empty: what its 407 means. */
export const IPROYAL_EMPTY_GB = 0.001;

/** GB left in this deployment's sub-user (IPROYAL_PROXY_USERNAME). Throws when the
 *  API token or the username is not set, or the API fails: the caller cannot tell. */
export async function iproyalSubUserGb(): Promise<number> {
  const username = process.env.IPROYAL_PROXY_USERNAME;
  if (!process.env.IPROYAL_API_TOKEN || !username) throw new Error('IPRoyal API not configured');
  const subs = await iproyal<{ data: SubUser[] }>('GET', `/residential-subusers?search=${encodeURIComponent(username)}&per_page=50`);
  const sub = subs.data.find((u) => u.username === username);
  if (!sub) throw new Error(`IPRoyal has no sub-user named ${username}`);
  return Number(sub.traffic_available);
}

type RefillResult =
  | { outcome: 'off' | 'full' }
  | { outcome: 'moved'; gb: number }
  | { outcome: 'capped'; boughtGb: number }
  | { outcome: 'pool_empty'; subUserGb: number };

/** One pass. `keepGb` and `capGb` are the config values; exported for tests and operators. */
export async function refillResidentialTraffic(keepGb: number, capGb: number, now = new Date()): Promise<RefillResult> {
  const username = process.env.IPROYAL_PROXY_USERNAME;
  // Whenever IPRoyal is one of this deployment's providers, first or not: a
  // fallback provider with an empty sub-user is no fallback.
  if (!process.env.IPROYAL_API_TOKEN || !username || keepGb <= 0
    || !residentialProviderOrder().includes('iproyal')) return { outcome: 'off' };

  const subs = await iproyal<{ data: SubUser[] }>('GET', `/residential-subusers?search=${encodeURIComponent(username)}&per_page=50`);
  const sub = subs.data.find((u) => u.username === username);
  if (!sub) throw new Error(`IPRoyal has no sub-user named ${username}`);
  const shortfall = gb3(keepGb - sub.traffic_available);
  if (shortfall <= 0) return { outcome: 'full' };

  if (capGb > 0) {
    const boughtGb = await boughtThisMonth(now);
    if (boughtGb >= capGb) return { outcome: 'capped', boughtGb };
  }
  const pool = (await iproyal<{ available_traffic: number }>('GET', '/me')).available_traffic;
  const gb = gb3(Math.min(shortfall, pool));
  if (gb <= 0) return { outcome: 'pool_empty', subUserGb: sub.traffic_available };
  await iproyal('POST', `/residential-subusers/${sub.hash}/give-traffic`, { amount: gb });
  console.log(`[residential-refill] moved ${gb} GB into ${username} (had ${sub.traffic_available}, pool ${pool})`);
  return { outcome: 'moved', gb };
}

// One page per condition until it clears: a pool that stays empty for a day
// pages once, not 288 times.
let paged: string | null = null;
let failures = 0;
let started = false;

function page(key: string, msg: string): void {
  console.error(`[residential-refill] ${msg}`);
  if (paged === key) return;
  paged = key;
  captureMessage(msg, 'error', { alertKey: `residential.${key}` });
}

function report(r: RefillResult, keepGb: number, capGb: number): void {
  failures = 0;
  if (r.outcome !== 'capped' && r.outcome !== 'pool_empty') { paged = null; return; }
  const msg = r.outcome === 'capped'
    ? `residential proxy: the IPRoyal account bought ${r.boughtGb} GB this month, at residential.monthly_cap_gb (${capGb}); `
      + 'no more traffic moves into the sub-user, and its sessions are refused once it is empty (no failover to another provider)'
    : `residential proxy: the IPRoyal pool is empty and the sub-user holds ${r.subUserGb} of ${keepGb} GB; `
      + 'check the IPRoyal auto top-up and its payment method. Its sessions are refused once the sub-user is empty';
  page(r.outcome, msg);
}

/** Three failed passes in a row (15 minutes): a revoked token or a moved API refills nothing, silently. */
function reportFailure(e: unknown): void {
  const detail = (e as Error)?.message ?? String(e);
  console.warn('[residential-refill] pass failed:', detail);
  if (++failures >= 3) page('failing', `residential proxy: the IPRoyal refill has failed ${failures} passes in a row (${detail})`);
}

export function startResidentialRefill(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const tick = () => {
    if (!isLeader()) { paged = null; failures = 0; return; }
    const keepGb = cfgNumber(K.RESIDENTIAL_KEEP_GB);
    const capGb = cfgNumber(K.RESIDENTIAL_MONTHLY_CAP_GB);
    refillResidentialTraffic(keepGb, capGb).then((r) => report(r, keepGb, capGb), reportFailure);
  };
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as any).unref();
}
