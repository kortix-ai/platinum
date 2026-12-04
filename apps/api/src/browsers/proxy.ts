// A browser's proxy: what a create may ask for, how it is kept, and the guest
// step that puts it in place before the browser is handed out.
//
//   { type: 'custom', server: 'socks5://host:1080', username, password, country? }
//     bring your own HTTP, HTTPS or SOCKS5 proxy; credentials may also ride in the URL.
//   { type: 'managed', country: 'US' }
//     the platform's residential proxy, the one sandboxes already have
//     (network.residential_proxy, residentialProxy.ts): the browser's sandbox is
//     created with it, so its :80/:443 leave through a residential exit from the
//     configured provider, UDP is dropped on the host, and the bytes are metered
//     and billed as for any sandbox. Its provider, payment gate and kill switch are
//     that module's: a deployment with no provider answers 400
//     residential_proxy_unavailable, an org that has not paid 402
//     residential_proxy_requires_payment, before any sandbox is made.
//
// The credentials are a secret. They are held only sealed (secrets.ts AES-256-GCM,
// the AAD naming the org and the browser, as saved profiles are), never logged, and
// never read back: every read shows `proxyView`, which names the server and whether
// it signs in, nothing more. In the guest they sit in a file only the forwarder's
// user can read (proxyGuest.ts says why there is a forwarder at all).
//
// The step (applyProxy) runs once the sandbox is running and before Chromium is
// first asked: for a custom proxy it writes the forwarder's config and checks the
// proxy with one HTTPS lookup through it (the exit IP, and its country and
// timezone); a managed one is looked up the same way, straight out (the host
// re-originates it). Then Chromium restarts with the proxy, a WebRTC policy that
// never sends UDP around it, no QUIC, and a timezone and languages that match the
// exit (geo.ts); a managed one whose switches came with the create's env and are seen
// in the running Chromium is not restarted (service.ts quickProxy). A custom proxy that refuses the credentials fails the create with
// 400 proxy_auth_failed, one that cannot be reached with 502 proxy_unreachable. A
// managed one whose lookup gets no answer is asked once more through the same exit
// (EXIT_CHECK_URL): no answer there either is a dead exit, 502
// proxy_exit_unreachable. The browser is cleaned up in every case.

import { z } from 'zod';
import { decryptWithAad, encryptWithAad } from '../secrets';
import { deletePath, execInvm, writeFile } from '../invmAgent';
import { BrowserError } from './service';
import { LAUNCH_DIR, PROXY_FORWARDER_JS_PATH, PROXY_FORWARDER_PORT } from './image';
import { launchGeo, parseLookup, type Geo } from './geo';
import { isoCountryProblem } from '../isoCountry';
import type { Fingerprint } from './fingerprint';

// ── input ───────────────────────────────────────────────────────────────────

// Assigned codes only (isoCountry.ts): `uk` is refused with the code meant, never sent on.
const Country = z.string().superRefine((s, ctx) => {
  const why = /^[A-Za-z]{2}$/.test(s) ? isoCountryProblem(s) : 'an ISO 3166-1 alpha-2 country code, e.g. US';
  if (why) ctx.addIssue({ code: 'custom', message: why });
}).transform((s) => s.toUpperCase());
// RFC 1929 caps each at 255 bytes; the same cap holds for every scheme.
const Cred = z.string().max(255).refine((s) => Buffer.byteLength(s) <= 255 && !/[\u0000-\u001f\u007f]/.test(s), 'at most 255 bytes, no control characters');

const Custom = z.object({
  type: z.literal('custom'),
  server: z.string().min(1).max(1024),
  username: Cred.optional(),
  password: Cred.optional(),
  country: Country.optional(),
}).strict();
const Managed = z.object({
  type: z.literal('managed'),
  country: Country.optional(),
}).strict();

/** The `proxy` field of POST /v1/browsers. A body with `server` and no `type` is a custom proxy. */
export const ProxyInput = z.preprocess(
  (v) => (v && typeof v === 'object' && !('type' in v) && 'server' in v ? { ...v, type: 'custom' } : v),
  z.discriminatedUnion('type', [Custom, Managed]),
);
export type ProxyRequest = z.infer<typeof ProxyInput>;

export type ProxyScheme = 'http' | 'https' | 'socks5';
export type Upstream = { scheme: ProxyScheme; host: string; port: number; username?: string; password?: string };
/** What a create carries once the request is resolved. */
export type ResolvedProxy =
  | { type: 'custom'; upstream: Upstream; country: string | null }
  | { type: 'managed'; country: string | null };

const SCHEMES: Record<string, ProxyScheme> = { 'http:': 'http', 'https:': 'https', 'socks5:': 'socks5', 'socks5h:': 'socks5', 'socks:': 'socks5' };
const DEFAULT_PORT: Record<ProxyScheme, number> = { http: 80, https: 443, socks5: 1080 };
const invalid = (why: string) => new BrowserError(400, 'proxy_invalid', `proxy: ${why}`);

/** scheme://[user:pass@]host[:port]. Errors never repeat the server: it may carry the password. */
export function parseServer(server: string): Upstream {
  let u: URL;
  try { u = new URL(server.includes('://') ? server : `http://${server}`); }
  catch { throw invalid('server must be a URL such as http://host:8080 or socks5://host:1080'); }
  const scheme = SCHEMES[u.protocol];
  if (!scheme) throw invalid('server scheme must be http, https or socks5');
  if (!u.hostname || /[\s\u0000-\u001f]/.test(u.hostname)) throw invalid('server has no host');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw invalid('server must be scheme://host:port, with no path');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const out: Upstream = { scheme, host, port: u.port ? Number(u.port) : DEFAULT_PORT[scheme] };
  if (u.username) {
    try { out.username = decodeURIComponent(u.username); out.password = decodeURIComponent(u.password); }
    catch { throw invalid('the credentials in server are not valid percent-encoding'); }
    if (!Cred.safeParse(out.username).success || !Cred.safeParse(out.password).success) throw invalid('username and password are at most 255 bytes each, with no control characters');
  }
  return out;
}

// ── checking and resolving ──────────────────────────────────────────────────

/** Checks a request before anything is made. A managed proxy is checked by the sandbox
 *  create itself (its provider, kill switch and payment gate), before any sandbox exists. */
export function checkProxy(req: ProxyRequest): void {
  if (req.type !== 'custom') return;
  const u = parseServer(req.server);
  if (u.username !== undefined && (req.username !== undefined || req.password !== undefined)) {
    throw invalid('give the credentials either in server or as username/password, not both');
  }
  if (req.password !== undefined && req.username === undefined) throw invalid('password needs a username');
}

/** The one upstream a browser uses (custom), or the residential proxy its sandbox is made with (managed). */
export function resolveProxy(req: ProxyRequest): ResolvedProxy {
  checkProxy(req);
  if (req.type === 'managed') return { type: 'managed', country: req.country ?? null };
  const u = parseServer(req.server);
  if (req.username !== undefined) { u.username = req.username; u.password = req.password ?? ''; }
  return { type: 'custom', upstream: u, country: req.country ?? null };
}

/** The sandbox create's `network` for a browser with this proxy. */
export function sandboxNetwork(p: ResolvedProxy | null): { network: { residential_proxy: true | { country: string } } } | Record<string, never> {
  if (p?.type !== 'managed') return {};
  return { network: { residential_proxy: p.country ? { country: p.country.toLowerCase() } : true } };
}

// ── at rest ─────────────────────────────────────────────────────────────────

export const PROXY_AAD_DOMAIN = 'pt.browser_proxy.v1';

/** `uint32be(len) || utf8(field)` per field: the browser a ciphertext belongs to. */
function proxyAad(orgId: string, browserId: string): Buffer {
  return Buffer.concat([PROXY_AAD_DOMAIN, 'AES-256-GCM', orgId, browserId].map((s) => {
    const body = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    return Buffer.concat([len, body]);
  }));
}
export const sealUpstream = (u: Upstream, orgId: string, browserId: string) => encryptWithAad(JSON.stringify(u), proxyAad(orgId, browserId));
export const openUpstream = (enc: { n: string; c: string }, orgId: string, browserId: string): Upstream =>
  JSON.parse(decryptWithAad(enc, proxyAad(orgId, browserId)));

/** What every read shows of a browser's proxy. No username, no password. */
export type ProxyView = {
  type: 'custom' | 'managed';
  /** scheme://host:port, never with credentials. Null for a managed proxy. */
  server: string | null;
  /** Whether the proxy is signed in to (a username was given). */
  authenticated: boolean;
  /** The exit the check through the proxy saw at start; null when the lookup did not answer. */
  exit_ip: string | null;
  country: string | null;
  timezone: string | null;
  locale: string | null;
};

export function proxyView(p: ResolvedProxy, applied?: { exitIp: string | null; geo: Geo }): ProxyView {
  const u = p.type === 'custom' ? p.upstream : null;
  const h = u && (u.host.includes(':') ? `[${u.host}]` : u.host);
  return {
    type: p.type,
    server: u ? `${u.scheme}://${h}:${u.port}` : null,
    authenticated: u ? u.username !== undefined : false,
    exit_ip: applied?.exitIp ?? null,
    country: applied?.geo.country ?? p.country,
    timezone: applied?.geo.timezone ?? null,
    locale: applied?.geo.locale ?? null,
  };
}

// ── the guest step ──────────────────────────────────────────────────────────

/** The HTTPS lookup the check makes through the proxy: the exit IP, its country and timezone.
 *  A lookup that does not answer still passes a custom proxy's check (the tunnel was made); only
 *  the geo falls back to the caller's country, or the defaults. A managed proxy shows the guest
 *  no tunnel, so a lookup with no answer is followed by EXIT_CHECK_URL. */
export const GEO_LOOKUP_URL = 'https://ipinfo.io/json';
/**
 * A managed proxy's second request, made only when the lookup got no HTTP answer at all.
 *
 * The guest dials straight out; the host takes every :80/:443 connection, reads the name, and
 * re-originates it through the residential exit (host-agent egressproxy.go handleTLS, upstream.go
 * dialForEntry), failing closed. The guest's connect is accepted by the host either way, so a dead
 * exit only shows as a TLS session that never completes: the probe's ok with status 0. That alone
 * cannot tell a dead exit from ipinfo.io being down, slow, or dropping residential addresses.
 *
 * This request decides. It goes to another operator than the lookup, and its name is not on the
 * residential bypass list (residentialProxy.ts RESIDENTIAL_DEFAULT_BYPASS, the only bypass a
 * browser's sandbox gets), so policy.go ViaUpstream sends it through the same exit. Any HTTP
 * status proves the exit carries traffic, since TLS to the real origin completed through it. No
 * answer from either fails the create: every page load would fail the same way.
 */
export const EXIT_CHECK_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
const STEP_TIMEOUT_MS = 45_000;
const UPSTREAM_FILE = `${LAUNCH_DIR}/upstream.json`;
const LANG_TOKEN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** The flags a browser with this geo (and proxy, when it has one) starts with. Each is one
 *  shell word: the supervisor splits the file on whitespace. */
export function launchFlags(geo: Geo | null, proxy: 'custom' | 'managed' | null): string[] {
  const langs = geo ? geo.languages.filter((l) => LANG_TOKEN.test(l)) : [];
  const flags = [
    ...(geo && LANG_TOKEN.test(geo.locale) ? [`--lang=${geo.locale}`] : []),
    ...(langs.length ? [`--accept-lang=${langs.join(',')}`] : []),
  ];
  if (proxy) {
    flags.unshift(
      ...(proxy === 'custom' ? [`--proxy-server=http://127.0.0.1:${PROXY_FORWARDER_PORT}`] : []),
      // WebRTC goes through the proxy or not at all: no STUN from the guest's own address.
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      // HTTP/3 is UDP, which no proxy here carries (a managed proxy's host drops it).
      '--disable-quic',
    );
  }
  return flags;
}

/** The forwarder's config as it lands in the guest. */
export const forwarderConfig = (u: Upstream) => JSON.stringify({
  s: u.scheme, h: u.host, p: u.port, l: PROXY_FORWARDER_PORT,
  ...(u.username !== undefined ? { u: u.username, w: u.password ?? '' } : {}),
});

/** The script's one-line answer. Its own error text never carries the credentials. */
function answerOf(r: { exit_code?: number; stdout?: string; error?: string }): any {
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try { const a = JSON.parse(line); if (a && typeof a.ok === 'boolean') return a; } catch { /* not the script's */ }
  return { ok: false, code: 'proxy_unreachable', error: r.error ? `the check could not run (${r.error})` : `the check exited ${r.exit_code ?? 'without a status'}` };
}

const sh = async (sandboxId: string, script: string, timeoutMs = 15_000) => {
  const r = await execInvm(sandboxId, ['sh', '-c', script], timeoutMs);
  if ((r.exit_code ?? 1) !== 0) throw new Error(`guest step exited ${r.exit_code ?? 'without a status'}`);
  return r;
};

/**
 * Whether the browser's main Chromium runs with the managed proxy's switches from the create's env
 * (image.ts LAUNCH_FLAGS_ENV). On a restore the host writes that env best-effort, so a guest can start
 * Chromium without it. Waits up to `waitS` for the main process (the restored path checks while
 * Chromium starts): exit 0 when it carries --disable-quic, 1 when it runs without it, 2 when none
 * started in time. Processes are told apart by comm, never by matching this script's own text.
 */
export const switchesInForceCmd = (waitS = 5, proc = '/proc') => `i=0; while [ $i -lt ${Math.round(waitS * 10)} ]; do
for d in ${proc}/[0-9]*; do n=; read -r n <"$d/comm" 2>/dev/null; [ "$n" = chromium ] || continue
c=$(tr '\\0' ' ' <"$d/cmdline" 2>/dev/null); case "$c" in ''|*--[t]ype=*) continue;; esac
case "$c" in *--disable-quic*) exit 0;; *) exit 1;; esac; done; i=$((i+1)); sleep 0.1; done; exit 2`;

/** Kill Chromium; the supervisor starts it again within a second, reading the launch settings. */
const RESTART_CHROMIUM = 'for d in /proc/[0-9]*; do case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "${d#/proc/}" 2>/dev/null;; esac; done; true';

/** The environment Chromium starts with for this geo: its timezone, and a LANG whose language
 *  Chromium takes as its UI locale (what Intl formats with; --lang alone leaves Intl at en-US). */
export function launchEnv(geo: Geo): string[] {
  const env: string[] = [];
  if (geo.timezone) env.push(`TZ=${geo.timezone}`);
  if (LANG_TOKEN.test(geo.locale)) env.push(`LANG=${geo.locale.replace('-', '_')}.UTF-8`);
  return env;
}

const PLAIN_FLAG = /^--[a-z0-9-]+(=[^\s'"`$\\;&|<>()]*)?$/;
const PLAIN_ENV = /^(TZ|LANG)=[A-Za-z0-9_+\/.-]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The fingerprint a launch replaces the create's with (guest/cdp-proxy.cjs reads it first). */
export const LAUNCH_FP_FILE = `${LAUNCH_DIR}/fp`;

/** A fingerprint's timezone and languages as launch settings, so Chromium's own switches and
 *  env say what the fingerprint says: they come after the create's in the supervisor, so they win. */
export function fingerprintLaunch(fp: Fingerprint): { flags: string[]; env: string[]; fp: string } {
  const locale = fp.languages[0];
  return {
    flags: [
      ...(LANG_TOKEN.test(locale) ? [`--lang=${locale}`] : []),
      ...(fp.languages.every((l) => LANG_TOKEN.test(l)) ? [`--accept-lang=${fp.acceptLanguage}`] : []),
    ],
    env: [`TZ=${fp.timezone}`, ...(LANG_TOKEN.test(locale) ? [`LANG=${locale.replace('-', '_')}.UTF-8`] : [])],
    fp: Buffer.from(JSON.stringify(fp)).toString('base64'),
  };
}

/**
 * Write the launch settings a Chromium start reads (image.ts LAUNCH_DIR) and restart Chromium
 * on them. The hook for anything that shapes how the browser starts: each flag and each env
 * entry must be one plain word, since the supervisor splits the files on whitespace.
 */
export async function applyLaunch(sandboxId: string, launch: { flags: string[]; env: string[]; fp?: string }): Promise<void> {
  if (launch.flags.some((f) => !PLAIN_FLAG.test(f))) throw new Error('a launch flag is not one plain word');
  if (launch.env.some((e) => !PLAIN_ENV.test(e))) throw new Error('a launch env entry is not TZ= or LANG= with a plain value');
  if (launch.fp !== undefined && !BASE64.test(launch.fp)) throw new Error('a launch fingerprint is not base64');
  await writeFile(sandboxId, `${LAUNCH_DIR}/flags`, Buffer.from(launch.flags.join(' ') + '\n'), 0o644, 15_000);
  await writeFile(sandboxId, `${LAUNCH_DIR}/env`, Buffer.from(launch.env.join(' ') + '\n'), 0o644, 15_000);
  // The CDP proxy reads it when its session on Chromium opens again, after the restart below.
  if (launch.fp !== undefined) await writeFile(sandboxId, LAUNCH_FP_FILE, Buffer.from(launch.fp + '\n'), 0o644, 15_000);
  await sh(sandboxId, RESTART_CHROMIUM);
}

/** The forwarder's check, run as `nobody`: one HTTPS GET of `url` through `conf` (or straight out). */
const probeCmd = (conf: string, url = GEO_LOOKUP_URL) => ['sh', '-c',
  `exec setpriv --reuid=nobody --regid=nogroup --clear-groups -- node ${PROXY_FORWARDER_JS_PATH} probe ${conf} '${url}'`];

/** The probe got an HTTP answer from the far end, whatever its status or body. */
const answered = (a: any): boolean => a?.ok === true && typeof a.status === 'number' && a.status > 0;

/**
 * Put the proxy in place in a running browser's guest, check it, and restart Chromium on it.
 * opts.geo false: something else (the fingerprint) owns the timezone and languages. opts.follow:
 * a fingerprint that named no place is drawn again for the exit's geo (null when it cannot be),
 * and the browser's whole identity follows it: Chromium's switches and env and the CDP proxy's.
 * opts.launch false (with opts.geo false and no follow that applies): the switches are already in
 * Chromium's env, and the check alone runs.
 */
export async function applyProxy(
  sandboxId: string, p: ResolvedProxy, opts: { geo?: boolean; follow?: (geo: Geo) => Fingerprint | null; launch?: boolean } = {},
): Promise<{ exitIp: string | null; geo: Geo; fingerprint?: Fingerprint }> {
  // The supervisor makes the launch directory and writes the forwarder at boot.
  await sh(sandboxId, `i=0; until [ -f ${PROXY_FORWARDER_JS_PATH} ] && [ -d ${LAUNCH_DIR} ]; do i=$((i+1)); [ $i -gt 100 ] && exit 3; sleep 0.1; done`);
  let answer: any;
  if (p.type === 'custom') {
    const tmp = `${UPSTREAM_FILE}.new`;
    await writeFile(sandboxId, tmp, Buffer.from(forwarderConfig(p.upstream)), 0o600, 15_000);
    try {
      await sh(sandboxId, `chown nobody:nogroup ${tmp} && mv -f ${tmp} ${UPSTREAM_FILE}`);
      answer = answerOf(await execInvm(sandboxId, probeCmd(UPSTREAM_FILE), STEP_TIMEOUT_MS));
    } catch (e) {
      answer = { ok: false, code: 'proxy_unreachable', error: `the check could not run (${(e as Error).message})` };
    }
    if (!answer.ok) {
      await deletePath(sandboxId, UPSTREAM_FILE).catch(() => {});
      await deletePath(sandboxId, tmp).catch(() => {});
      const why = String(answer.error ?? 'the proxy check failed').slice(0, 300);
      if (answer.code === 'proxy_auth_failed') throw new BrowserError(400, 'proxy_auth_failed', `proxy: ${why}`);
      throw new BrowserError(502, 'proxy_unreachable', `proxy: ${why}`);
    }
  } else {
    // The host re-originates both requests through the residential exit (EXIT_CHECK_URL says
    // why there are two). A lookup that fails only leaves the geo to the caller's country; an
    // exit that answers neither request is dead, and fails the create.
    const run = (url: string): Promise<any> => execInvm(sandboxId, probeCmd('direct', url), STEP_TIMEOUT_MS).then(answerOf)
      .catch((e) => ({ ok: false, error: `the check could not run (${(e as Error).message})` }));
    answer = await run(GEO_LOOKUP_URL);
    if (!answered(answer)) {
      const second = await run(EXIT_CHECK_URL);
      if (!answered(second)) {
        const why = second.ok ? '' : ` (${String(second.error ?? 'no answer').slice(0, 300)})`;
        throw new BrowserError(502, 'proxy_exit_unreachable',
          `proxy: the residential exit carries no connection: neither ${new URL(GEO_LOOKUP_URL).host} nor ${new URL(EXIT_CHECK_URL).host} answered through it${why}. Create the browser again for a new exit`);
      }
    }
  }
  const lookup = answer.ok && answer.status >= 200 && answer.status < 300 ? parseLookup(answer.body) : null;
  const geo = launchGeo(p.country, lookup);
  const followed = opts.follow?.(geo) ?? null;
  if (followed) {
    const id = fingerprintLaunch(followed);
    await applyLaunch(sandboxId, { flags: [...launchFlags(null, p.type), ...id.flags], env: id.env, fp: id.fp });
    return { exitIp: lookup?.ip ?? null, geo, fingerprint: followed };
  }
  const withGeo = opts.geo !== false;
  // opts.launch false: Chromium started with these switches (the create's env, image.ts
  // LAUNCH_FLAGS_ENV), so nothing is written and Chromium is not restarted, once the running
  // Chromium is seen to carry them. A guest whose env never arrived (a restore's best-effort env
  // write) gets them the old way: the launch file and a restart.
  if (opts.launch === false && !withGeo) {
    const seen = await execInvm(sandboxId, ['sh', '-c', switchesInForceCmd()], 10_000).catch(() => null);
    if ((seen?.exit_code ?? 1) === 0) return { exitIp: lookup?.ip ?? null, geo };
    console.warn(`[browsers] ${sandboxId}: Chromium runs without the managed proxy's switches (check exit ${seen?.exit_code ?? 'failed'}); restarting it with them`);
  }
  await applyLaunch(sandboxId, {
    flags: launchFlags(withGeo ? geo : null, p.type),
    env: withGeo ? launchEnv(geo) : [],
  });
  return { exitIp: lookup?.ip ?? null, geo };
}
