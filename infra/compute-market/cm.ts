#!/usr/bin/env bun
// compute-market: search every bare-metal market Platinum buys from, score each
// offer in euros per sellable slot against the prod host, and build orders that
// default to a test. See skills/compute-buying/SKILL.md.

import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { SOURCES, sumDisk, type Geo, type Offer, type Source } from './lib/types';
import { fetchAuction } from './lib/sources/hetzner-auction';
import { fetchStandard } from './lib/sources/hetzner-standard';
import { fetchOvh } from './lib/sources/ovh';
import { fetchScaleway } from './lib/sources/scaleway';
import { DEFAULT_PARAMS, baselineEurPerSlot, capacity, rank, type Ranked, type ScoreParams } from './lib/score';
import { approvalHash, buildOrder, sendOrder } from './lib/order';
import { onboardHint } from './lib/onboard';
import { getJson } from './lib/http';

const HELP = `compute-market: find, score and order bare metal for Platinum hosts

usage: bun infra/compute-market/cm.ts <command> [flags]

commands
  search         list offers that match the filters
  deals          rank offers by € per sellable slot vs the prod baseline
  watch          re-run deals every --interval; print new offers that beat the baseline by --threshold %
  order          build an order for <source> <offer-id>: Hetzner = Robot test order (test=true);
                 Scaleway/OVH = dry run. Real orders: --real --approve <hash Marko approved>
  onboard-hint   the steps that turn a delivered server into a Platinum host
  plan           read GET /internal/admin/capacity-plan.json and print the hosts to buy
  baseline       print the scoring model and the baseline

sources (--source, comma list, default all)
  hetzner-auction  Hetzner Server Auction (public)
  hetzner          Hetzner standard dedicated, AX/EX/SX/DX/GEX (public)
  ovh-eu           OVHcloud FR catalog, EU datacenters (public)
  ovh-us           OVHcloud US catalog, Vint Hill + Hillsboro (public, USD → EUR at the ECB rate)
  scaleway         Scaleway Elastic Metal, 6 EU zones (needs SCW_SECRET_KEY)

filters (search, deals, watch)
  --geo eu|us          Platinum region class: eu-west needs eu, us-east needs us
  --location <s>       datacenter or country substring (FSN, HEL, rbx, vin, fr-par-2, DE)
  --ram-min/--ram-max <GB>   --cores-min <n>   --threads-min <n>   --cpu <substring>
  --nvme-min <GB>      total NVMe     --ssd-min <GB> total NVMe + SATA SSD
  --disk-type nvme|sata|hdd  at least one disk of that kind
  --ecc                ECC only       --price-max <€/month>   --setup-max <€>
  --auction | --fixed  price type     --all-stock   include out-of-stock offers
deals
  --min-slots <n>      drop offers below n sellable slots (default 100; 1 = all)
  --top <n>            rows to print (default 25)
  --ram-ratio, --cpu-per-core, --disk-per-slot, --amortize <months>, --baseline-eur   scoring overrides
order
  bun cm.ts order <source> <offer-id> [--ssh-key <md5 fp>]... [--hostname h] [--scw-project id]
             [--robot-product-id id] [--real --approve <hash>]
output: --json for machine-readable output everywhere
`;

type Flags = Record<string, any>;

function parse(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      source: { type: 'string' }, geo: { type: 'string' }, location: { type: 'string' },
      'ram-min': { type: 'string' }, 'ram-max': { type: 'string' }, 'cores-min': { type: 'string' }, 'threads-min': { type: 'string' },
      cpu: { type: 'string' }, 'nvme-min': { type: 'string' }, 'ssd-min': { type: 'string' }, 'disk-type': { type: 'string' },
      ecc: { type: 'boolean' }, 'price-max': { type: 'string' }, 'setup-max': { type: 'string' },
      auction: { type: 'boolean' }, fixed: { type: 'boolean' }, 'all-stock': { type: 'boolean' },
      'min-slots': { type: 'string' }, top: { type: 'string' }, limit: { type: 'string' },
      'ram-ratio': { type: 'string' }, 'cpu-per-core': { type: 'string' }, 'disk-per-slot': { type: 'string' },
      amortize: { type: 'string' }, 'baseline-eur': { type: 'string' }, 'usd-eur': { type: 'string' },
      interval: { type: 'string' }, threshold: { type: 'string' }, once: { type: 'boolean' },
      'ssh-key': { type: 'string', multiple: true }, hostname: { type: 'string' }, 'scw-project': { type: 'string' },
      'robot-product-id': { type: 'string' }, 'scw-os': { type: 'string' },
      real: { type: 'boolean' }, approve: { type: 'string' }, test: { type: 'boolean' },
      region: { type: 'string' }, zone: { type: 'string' }, api: { type: 'string' },
    },
  });
  return { flags: values as Flags, args: positionals };
}

const num = (v: unknown) => (v == null ? undefined : Number(v));

function params(f: Flags): ScoreParams {
  const p = structuredClone(DEFAULT_PARAMS);
  if (f['ram-ratio']) p.ramAllocRatio = Number(f['ram-ratio']);
  if (f['cpu-per-core']) p.vcpuPerCore = Number(f['cpu-per-core']);
  if (f['disk-per-slot']) p.diskPerSlotGb = Number(f['disk-per-slot']);
  if (f.amortize) p.amortizeMonths = Number(f.amortize);
  if (f['baseline-eur']) p.baseline.monthlyEur = Number(f['baseline-eur']);
  return p;
}

// ECB reference rate, EUR per 1 USD. Falls back to --usd-eur or 0.87.
async function usdEur(f: Flags): Promise<number> {
  if (f['usd-eur']) return Number(f['usd-eur']);
  try {
    const r = await fetch('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml', { signal: AbortSignal.timeout(10_000) });
    const m = (await r.text()).match(/currency='USD' rate='([\d.]+)'/);
    if (m) return 1 / Number(m[1]);
  } catch { /* fall through */ }
  process.stderr.write('ECB rate unavailable: using 0.87 EUR/USD (override with --usd-eur)\n');
  return 0.87;
}

function sourcesOf(f: Flags): Source[] {
  if (!f.source || f.source === 'all') return SOURCES;
  const list = String(f.source).split(',').map(s => s.trim()) as Source[];
  for (const s of list) if (!SOURCES.includes(s)) throw new Error(`unknown source ${s}; one of ${SOURCES.join(', ')}, all`);
  return list;
}

export async function loadOffers(f: Flags): Promise<{ offers: Offer[]; errors: Record<string, string>; counts: Record<string, number> }> {
  const want = sourcesOf(f);
  const fx = want.includes('ovh-us') ? await usdEur(f) : 1;
  const errors: Record<string, string> = {};
  const counts: Record<string, number> = {};
  const jobs: [Source, () => Promise<Offer[]>][] = [
    ['hetzner-auction', fetchAuction],
    ['hetzner', fetchStandard],
    ['ovh-eu', () => fetchOvh('ovh-eu', fx)],
    ['ovh-us', () => fetchOvh('ovh-us', fx)],
    ['scaleway', async () => {
      const key = process.env.SCW_SECRET_KEY;
      if (!key) throw new Error('SCW_SECRET_KEY not set');
      return fetchScaleway(key);
    }],
  ];
  const res = await Promise.all(jobs.filter(([s]) => want.includes(s)).map(async ([s, fn]) => {
    try { const o = await fn(); counts[s] = o.length; return o; }
    catch (e) { errors[s] = (e as Error).message; counts[s] = 0; return []; }
  }));
  for (const [s, e] of Object.entries(errors)) process.stderr.write(`source ${s} failed: ${e}\n`);
  return { offers: res.flat(), errors, counts };
}

export function filterOffers(offers: Offer[], f: Flags): Offer[] {
  const loc = f.location ? String(f.location).toLowerCase() : null;
  const cpu = f.cpu ? String(f.cpu).toLowerCase() : null;
  return offers.filter(o => {
    if (!f['all-stock'] && !o.orderable) return false;
    if (f.geo && o.location.geo !== (f.geo as Geo)) return false;
    if (loc && !`${o.location.dc} ${o.location.country}`.toLowerCase().includes(loc)) return false;
    if (num(f['ram-min']) != null && o.ramGb < num(f['ram-min'])!) return false;
    if (num(f['ram-max']) != null && o.ramGb > num(f['ram-max'])!) return false;
    if (num(f['cores-min']) != null && (o.cpu.cores ?? 0) < num(f['cores-min'])!) return false;
    if (num(f['threads-min']) != null && (o.cpu.threads ?? 0) < num(f['threads-min'])!) return false;
    if (cpu && !o.cpu.model.toLowerCase().includes(cpu)) return false;
    if (num(f['nvme-min']) != null && sumDisk(o, ['nvme']) < num(f['nvme-min'])!) return false;
    if (num(f['ssd-min']) != null && sumDisk(o, ['nvme', 'sata']) < num(f['ssd-min'])!) return false;
    if (f['disk-type'] && !o.disks.some(d => d.kind === f['disk-type'])) return false;
    if (f.ecc && o.ecc !== true) return false;
    if (num(f['price-max']) != null && o.priceMonthlyEur > num(f['price-max'])!) return false;
    if (num(f['setup-max']) != null && o.setupEur > num(f['setup-max'])!) return false;
    if (f.auction && o.fixedPrice) return false;
    if (f.fixed && !o.fixedPrice) return false;
    return true;
  });
}

// ── output ────────────────────────────────────────────────────────────────
const e0 = (n: number) => `€${n.toFixed(0)}`;
const diskText = (o: Offer) => {
  const nv = sumDisk(o, ['nvme']), sa = sumDisk(o, ['sata']), hd = sumDisk(o, ['hdd']);
  return [nv && `${(nv / 1000).toFixed(1)}T nvme`, sa && `${(sa / 1000).toFixed(1)}T ssd`, hd && `${(hd / 1000).toFixed(0)}T hdd`].filter(Boolean).join('+') || '-';
};
function table(rows: string[][]): string {
  const w = rows[0].map((_, i) => Math.max(...rows.map(r => (r[i] ?? '').length)));
  return rows.map(r => r.map((c, i) => (i >= r.length - 0 ? c : c.padEnd(w[i]))).join('  ').trimEnd()).join('\n');
}

function offerJson(r: Ranked | { offer: Offer; score?: undefined }) {
  return { ...r.offer, score: r.score ?? null };
}

function printSearch(offers: Offer[], f: Flags) {
  const limit = Number(f.limit ?? 50);
  const sorted = [...offers].sort((a, b) => a.priceMonthlyEur - b.priceMonthlyEur).slice(0, limit);
  if (f.json) return console.log(JSON.stringify(sorted, null, 2));
  const rows = [['source', 'id', 'name', 'cpu', 'cores', 'RAM', 'ECC', 'disks', 'location', 'stock', '€/month', 'setup']];
  for (const o of sorted) rows.push([o.source, o.id, o.name, o.cpu.model.slice(0, 26), String(o.cpu.cores ?? '?'), `${o.ramGb}G`,
    o.ecc == null ? '?' : o.ecc ? 'y' : 'n', diskText(o), o.location.dc, o.availability, e0(o.priceMonthlyEur) + (o.fixedPrice ? '' : '*'), e0(o.setupEur)]);
  console.log(table(rows));
  console.log(`\n${offers.length} offers match, ${sorted.length} shown, cheapest first. * = auction price (still drops). Prices excl. VAT.`);
}

function dealRows(ranked: Ranked[], top: number) {
  const rows = [['#', 'source', 'id', 'cpu', 'cores', 'RAM', 'disks', 'location', 'stock', '€/month', 'setup', 'slots', '€/slot', 'vs base', 'penalties']];
  ranked.slice(0, top).forEach((r, i) => {
    const { offer: o, score: s } = r;
    rows.push([String(i + 1), o.source, o.id, o.cpu.model.slice(0, 22), String(o.cpu.cores ?? '?'), `${o.ramGb}G`, diskText(o), o.location.dc, o.availability,
      e0(o.priceMonthlyEur) + (o.fixedPrice ? '' : '*'), e0(o.setupEur), `${s.slots}${s.bottleneck[0]}`,
      s.adjEurPerSlot == null ? '-' : `€${s.adjEurPerSlot.toFixed(2)}`,
      s.beatsBaselinePct == null ? '-' : `${s.beatsBaselinePct >= 0 ? '+' : ''}${s.beatsBaselinePct.toFixed(0)}%`,
      s.penalties.map(p => p.replace(/ ×.*/, '')).join('; ')]);
  });
  return rows;
}

// The same configuration at the same price in several datacenters is one deal:
// keep the first (best-stocked) row and list every datacenter on it.
export function collapse(ranked: Ranked[]): Ranked[] {
  const seen = new Map<string, Ranked>();
  for (const r of ranked) {
    const k = `${r.offer.source}|${r.offer.id.split('@')[0]}|${r.offer.priceMonthlyEur.toFixed(2)}|${r.offer.setupEur.toFixed(2)}`;
    const prev = seen.get(k);
    if (!prev) { seen.set(k, { offer: { ...r.offer, notes: [...r.offer.notes] }, score: r.score }); continue; }
    prev.offer.notes.push(`also in ${r.offer.location.dc} (${r.offer.availability})`);
    prev.offer.location = { ...prev.offer.location, dc: `${prev.offer.location.dc}+` };
  }
  return [...seen.values()];
}

// Default 100 slots: a host smaller than ~40% of the baseline costs the same
// install, monitoring and failure handling per host for less capacity, and
// cannot place the largest sandbox shapes next to others. --min-slots 1 shows all.
const DEFAULT_MIN_SLOTS = 100;

function scoreDeals(offers: Offer[], f: Flags) {
  const p = params(f);
  const minSlots = Number(f['min-slots'] ?? DEFAULT_MIN_SLOTS);
  const ranked = collapse(rank(offers, p).filter(r => !r.score.disqualified && r.score.slots >= minSlots));
  return { p, ranked };
}

function printDeals(offers: Offer[], f: Flags, meta: { counts: Record<string, number>; errors: Record<string, string> }) {
  const { p, ranked } = scoreDeals(offers, f);
  const top = Number(f.top ?? 25);
  const base = baselineEurPerSlot(p);
  if (f.json) {
    return console.log(JSON.stringify({
      generated_at: new Date().toISOString(),
      baseline: { ...p.baseline, eur_per_slot: base, slots: Math.round(p.baseline.monthlyEur / base) },
      params: { ...p, baseline: undefined }, sources: meta.counts, errors: meta.errors,
      deals: ranked.slice(0, top).map(offerJson),
    }, null, 2));
  }
  console.log(`baseline: ${p.baseline.name}: ${p.baseline.cores} cores, ${p.baseline.ramGb} GB, €${p.baseline.monthlyEur}/month = ${Math.round(p.baseline.monthlyEur / base)} slots, €${base.toFixed(2)}/slot`);
  console.log(`slot = 1 vCPU (cores × ${p.vcpuPerCore}) + ${p.ramPerSlotMb} MB (RAM × ${p.ramAllocRatio}) + ${p.diskPerSlotGb} GB SSD; setup amortized over ${p.amortizeMonths} months\n`);
  console.log(table(dealRows(ranked, top)));
  console.log(`\n${ranked.length} offers with >= ${f['min-slots'] ?? DEFAULT_MIN_SLOTS} slots in stock (of ${offers.length} matching; same config + price in several DCs = one row, dc+ = more DCs). slots suffix = bottleneck (c)pu (r)am (d)isk. vs base > 0 = cheaper per slot than the baseline.`);
  console.log(`sources: ${Object.entries(meta.counts).map(([k, v]) => `${k} ${v}`).join(', ')}${Object.keys(meta.errors).length ? ` · failed: ${Object.keys(meta.errors).join(', ')}` : ''}`);
}

// ── commands ──────────────────────────────────────────────────────────────
async function cmdOrder(args: string[], f: Flags) {
  const [source, id] = args;
  if (!source || !id) throw new Error('usage: order <source> <offer-id> [--ssh-key fp] [--real --approve <hash>]');
  const { offers } = await loadOffers({ ...f, source, 'all-stock': true });
  const o = offers.find(x => x.id === id);
  if (!o) throw new Error(`offer ${id} not found in ${source} now (sold, or the id is wrong): run search --source ${source}`);
  const plan = buildOrder(o, {
    sshKeyFingerprints: f['ssh-key'] ?? [], hostname: f.hostname, robotProductId: f['robot-product-id'],
    scwProjectId: f['scw-project'], scwOsId: f['scw-os'],
  });
  const hash = approvalHash(plan);
  const mode = f.real ? 'real' : 'test';
  const res = await sendOrder(plan, { mode, approve: f.approve }, {
    robotUser: process.env.HETZNER_ROBOT_WS_USER, robotPassword: process.env.HETZNER_ROBOT_WS_PASSWORD, scwSecretKey: process.env.SCW_SECRET_KEY,
  });
  const out = { approval_hash: hash, plan: { ...plan, request: res.request }, result: { sent: res.sent, mode: res.mode, status: res.status, reason: res.reason, response: res.response, created_despite_error: res.createdDespiteError ?? [] } };
  if (f.json) return console.log(JSON.stringify(out, null, 2));
  console.log(`order plan  ${plan.summary}`);
  console.log(`request     ${plan.method} ${plan.url}`);
  console.log(`body        ${JSON.stringify(res.request.body)}`);
  console.log(`mode        ${mode}${mode === 'test' && plan.url.includes('robot-ws') ? ' (Robot test=true: Hetzner does not process it)' : ''}`);
  console.log(`result      ${res.sent ? `sent, HTTP ${res.status}: ${JSON.stringify(res.response).slice(0, 600)}` : `not sent: ${res.reason}`}`);
  if (res.createdDespiteError?.length) console.log(`WARNING     ${res.createdDespiteError.length} Scaleway server(s) of this name exist (an earlier order, or one created despite the error): ${res.createdDespiteError.join(' ')}\n            Scaleway may deliver and bill them. Open a Scaleway support ticket to cancel; do not re-send.`);
  console.log(`\napproval hash ${hash}`);
  console.log(`A real order needs Marko's explicit OK for this server, this price and this location, then:\n  bun infra/compute-market/cm.ts order ${source} ${id} ${(f['ssh-key'] ?? []).map((k: string) => `--ssh-key ${k} `).join('')}--real --approve ${hash}`);
}

async function cmdPlan(f: Flags) {
  const api = f.api ?? process.env.PT_API_URL ?? 'https://api.platinum.dev';
  const token = process.env.PT_ADMIN_TOKEN;
  if (!token) throw new Error('PT_ADMIN_TOKEN not set (admin token for the target API)');
  const body: any = await getJson(`${api}/internal/admin/capacity-plan.json?regions=all`, { headers: { Authorization: `Bearer ${token}` } });
  const p = params(f);
  const rows = (body.plans ?? []).flatMap((pl: any) => (pl.pools ?? []).map((po: any) => {
    const shape = po.host_shape;
    // host_shape is in advertised units (cpu_total, ram_total_mb, disk_total_gb).
    const slotsPerHost = shape ? Math.min(Math.floor(shape.cpu * p.cpuAllocRatio), Math.floor(shape.ramMb * p.ramAllocRatio / p.ramPerSlotMb)) : null;
    return { region: pl.region, pool: po.pool, status: po.status, hosts: po.hosts, hosts_to_buy: po.hosts_to_buy, host_shape: shape, slots_per_host: slotsPerHost,
      slots_to_buy: slotsPerHost != null ? slotsPerHost * po.hosts_to_buy : null, reason: po.reason };
  }));
  if (f.json) return console.log(JSON.stringify({ api, pools: rows }, null, 2));
  const t = [['region', 'pool', 'status', 'hosts', 'buy', 'slots/host', 'slots to buy', 'reason']];
  for (const r of rows) t.push([r.region, r.pool, r.status, String(r.hosts), String(r.hosts_to_buy), String(r.slots_per_host ?? '-'), String(r.slots_to_buy ?? '-'), String(r.reason ?? '').slice(0, 80)]);
  console.log(table(t));
}

async function cmdWatch(f: Flags) {
  const interval = parseDuration(f.interval ?? '10m');
  const threshold = Number(f.threshold ?? 0);
  const seen = new Set<string>();
  for (let round = 0; ; round++) {
    const { offers } = await loadOffers(f);
    const { ranked } = scoreDeals(filterOffers(offers, f), f);
    const hits = ranked.filter(r => (r.score.beatsBaselinePct ?? -Infinity) >= threshold);
    const fresh = hits.filter(r => !seen.has(fingerprint(r.offer)));
    for (const r of hits) seen.add(fingerprint(r.offer));
    const stamp = new Date().toISOString();
    if (f.json) for (const r of fresh) console.log(JSON.stringify({ at: stamp, ...offerJson(r) }));
    else if (fresh.length) { console.log(`${stamp} ${fresh.length} new offer(s) beating the baseline by >= ${threshold}%`); console.log(table(dealRows(fresh, fresh.length))); }
    else console.error(`${stamp} round ${round + 1}: no new offer >= ${threshold}% (${hits.length} known)`);
    if (f.once) return;
    await Bun.sleep(interval);
  }
}

// A changed price is a new offer (the auction drops prices).
const fingerprint = (o: Offer) => createHash('sha1').update(`${o.id}|${o.priceMonthlyEur.toFixed(2)}|${o.setupEur}|${o.availability}`).digest('hex');

function parseDuration(s: string): number {
  const m = String(s).match(/^(\d+)(s|m|h)$/);
  if (!m) throw new Error(`bad --interval ${s}: use 30s, 10m, 1h`);
  const v = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h'];
  if (v < 60_000) throw new Error('--interval below 1m hammers vendor APIs');
  return v;
}

async function cmdOnboard(args: string[], f: Flags) {
  let o: Offer | null = null;
  if (args[0] && args[1]) {
    const { offers } = await loadOffers({ ...f, source: args[0], 'all-stock': true });
    o = offers.find(x => x.id === args[1]) ?? null;
    if (!o) process.stderr.write(`offer ${args[1]} not found now; printing generic steps\n`);
  }
  const region = f.region ?? (o?.location.geo === 'us' ? 'us-east' : 'eu-west');
  console.log(onboardHint(o, { region, zone: f.zone, api: f.api ?? 'https://api.platinum.dev', hostname: f.hostname ?? 'pt-host-new', source: args[0] }));
}

function cmdBaseline(f: Flags) {
  const p = params(f);
  const b = p.baseline;
  const c = capacity({ cores: b.cores, ramGb: b.ramGb, ssdGb: b.nvmeGb, sataOnly: false }, p);
  const out = { baseline: b, params: { ...p, baseline: undefined }, capacity: c, eur_per_slot: baselineEurPerSlot(p) };
  if (f.json) return console.log(JSON.stringify(out, null, 2));
  console.log(`${b.name}: cpu slots ${c.cpuSlots} (48 cores × ${p.vcpuPerCore}), ram slots ${c.ramSlots}, disk slots ${c.diskSlots} → ${c.slots} slots, €${out.eur_per_slot.toFixed(3)}/slot-month`);
}

export async function main(argv: string[]) {
  const { flags: f, args } = parse(argv);
  const [cmd, ...rest] = args;
  if (!cmd || f.help) return console.log(HELP);
  switch (cmd) {
    case 'search': { const { offers } = await loadOffers(f); return printSearch(filterOffers(offers, f), f); }
    case 'deals': { const r = await loadOffers(f); return printDeals(filterOffers(r.offers, f), f, r); }
    case 'watch': return cmdWatch(f);
    case 'order': return cmdOrder(rest, f);
    case 'onboard-hint': return cmdOnboard(rest, f);
    case 'plan': return cmdPlan(f);
    case 'baseline': return cmdBaseline(f);
    default: throw new Error(`unknown command ${cmd}\n\n${HELP}`);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => { console.error(`error: ${(e as Error).message}`); process.exit(1); });
}
