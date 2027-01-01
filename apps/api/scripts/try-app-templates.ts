#!/usr/bin/env bun
// Every app template as a real app: made through the API, live, its health path asked at its address, a stranger kept
// out where the template says so, deleted. What was made is deleted whatever happens.
//
//   PLATINUM_API_URL=https://… PLATINUM_API_KEY=… [TEMPLATE_DATABASE_URL=postgres://…] bun scripts/try-app-templates.ts [id…]
//
// A template that asks for a database gets TEMPLATE_DATABASE_URL, with the name in it replaced by `tpl_<id>`, an empty
// database of its own; without the variable it is left out, and said to be. It costs a VM for a few minutes each.
import { randomBytes } from 'node:crypto';
import { ACCESS_LOGIN_PATH } from '../src/apps/access';
import type { AppTemplate, templateView } from '../src/apps/templates';

type Shown = ReturnType<typeof templateView>;
const API = (process.env.PLATINUM_API_URL ?? '').replace(/\/+$/, ''), KEY = process.env.PLATINUM_API_KEY, DB = process.env.TEMPLATE_DATABASE_URL;
if (!API || !KEY) { console.log('set PLATINUM_API_URL and PLATINUM_API_KEY'); process.exit(2); }
/** Pulling a large image for the first time, unpacking it and a first migration. */
const LIVE_MS = 10 * 60_000, AT_ONCE = 2;

async function api(method: string, path: string, body?: object): Promise<any> {
  const r = await fetch(`${API}/v1/apps${path}`, { method, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const said: any = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} /v1/apps${path.replace(/app_\w+/, '…')} answered ${r.status}: ${said?.error ?? ''}`);
  return said;
}
/** A visitor's request. An app of a control plane on this machine has a name nobody resolves: the API's address is its listener too. */
const visit = (url: string, path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
  const { host, hostname, origin } = new URL(url);
  return fetch((hostname.endsWith('.localhost') ? API : origin) + path, { redirect: 'manual', signal: AbortSignal.timeout(60_000), ...init, headers: { ...headers, host } });
};

/** What a visitor who has the secret sends. */
async function opened(url: string, mode: AppTemplate['access'], secret: string): Promise<Record<string, string>> {
  if (mode === 'public') return {};
  if (mode === 'token') return { 'x-pt-app-token': secret };
  const r = await visit(url, ACCESS_LOGIN_PATH, { 'content-type': 'application/x-www-form-urlencoded' }, { method: 'POST', body: new URLSearchParams({ password: secret }).toString() });
  const cookie = r.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error(`the right password was answered ${r.status}, without a cookie`);
  return { cookie };
}

async function tryOne(t: Shown): Promise<string> {
  const began = Date.now();
  const env = Object.fromEntries(t.asks.map(({ key }) => { const u = new URL(DB!); u.pathname = `/tpl_${t.id.replaceAll('-', '_')}`; return [key, u.toString()]; }));
  const a = await api('POST', `/templates/${t.id}/deploy`, { slug: `try-${t.id}-${randomBytes(3).toString('hex')}`, env });
  try {
    let d: any;
    do {
      await Bun.sleep(2000);
      d = await api('GET', `/${a.id}/deployments/${a.deployment.id}`);
      if (['failed', 'cancelled', 'superseded'].includes(d.status)) throw new Error(`the release ${d.status}: ${d.error?.message ?? ''}`);
      if (Date.now() - began > LIVE_MS) throw new Error(`not live after ${LIVE_MS / 60_000} minutes: ${d.status}`);
    } while (d.status !== 'live');
    const took = Math.round((Date.now() - began) / 1000);
    const headers = await opened(a.url, t.access_mode, a.generated.access_secret);
    const healthy = await visit(a.url, t.health_path, headers);
    if (healthy.status >= 400) throw new Error(`live, and ${t.health_path} answers ${healthy.status}`);
    if (t.access_mode !== 'public') {
      const stranger = await visit(a.url, t.health_path);
      if (stranger.status !== 401) throw new Error(`a stranger is answered ${stranger.status}, not 401`);
    }
    return `live in ${took} s, ${t.health_path} answers ${healthy.status}`;
  } finally {
    await api('DELETE', `/${a.id}`);
  }
}

const listed: Shown[] = (await api('GET', '/templates')).templates, only = process.argv.slice(2);
const todo = listed.filter((t) => !only.length || only.includes(t.id));
if (!todo.length) { console.log('FAIL  no such template'); process.exit(1); }
let failed = 0;
const next = todo[Symbol.iterator]();
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (const t of next) {
    if (t.asks.length && !DB) { console.log(`left out  ${t.id}: needs ${t.asks.map((a) => a.key).join(', ')}, and there is no TEMPLATE_DATABASE_URL`); continue; }
    try { console.log(`ok    ${t.id}: ${await tryOne(t)}`); }
    catch (e) { failed++; console.log(`FAIL  ${t.id}: ${(e as Error).message}`); }
  }
}));
process.exit(failed ? 1 : 0);
