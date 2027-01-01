// THE CONTROL PLANE'S LEG TO THIS EDGE, ENCRYPTED (apps/api/src/edgeTls.ts is the other end).
//
// Every preview the control plane relays reaches this host's edge on :80 in clear: the HTTP
// request and response, WebSocket frames (CDP and live view among them), raw TCP tunnels, and the
// app's cookies and Authorization headers. The CP and its hosts sit at different providers, so
// that leg crosses the public internet. The route hint and the tunnel claim are signed (HMAC);
// nothing was encrypted.
//
// With EDGE_CP_TLS_PORT set this process also serves the same handlers (server.ts proxyServe) on
// that port over TLS, with a key made here and never sent anywhere:
//
//   identity  `<dir>/key.pem` (0600; made once, kept across restarts and renewals) and a
//             self-signed certificate for CP_TLS_NAME (`<dir>/cert.pem`, 820 days, remade when
//             missing, for another key or name, or within RENEW_BEFORE_MS of expiry, at a start).
//             A self-signed certificate verifies only against itself (OpenSSL takes a depth-0
//             self-signed certificate only when it is in the trust store as is), so a renewal is
//             a new pin: published right after the bind, and until a CP has it (its route cache
//             is 1 s) a TLS leg to this host fails loudly. Once per 760 days per host, at a restart.
//   publish   once the listener is bound, POST /internal/hosts/self/edge-tls {cert, port} with this
//             host's own key. The CP dials back with it, stores it on this host's row and from then
//             pins exactly that certificate as the only trust anchor for this host (no public CA,
//             no shared bundle), and verifies the name: CP_TLS_NAME is under `.invalid` (RFC 6761),
//             which no CA can issue for. Republished every REPUBLISH_MS, so a lost row heals.
//   withdraw  the listener off (EDGE_CP_TLS_PORT unset, after it once had a certificate here) or
//             not started (a refused port, an unusable key directory, a failed bind):
//             POST {withdraw: true} until the CP answers, and again every REPUBLISH_MS, so the CP
//             never keeps a pin for a port nobody serves. A failed bind is tried 3 more times first.
//
// Nothing here is fatal to :80: a port that is refused, a key that cannot be written or a bind
// that fails is logged and the listener stays off (the CP then has no certificate for this host
// and keeps to :80, counted as plaintext, or refuses when it requires TLS).

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSelfSignedCert, certPem, spkiSha256 } from './csr';

/** The name in every edge's CP certificate. The pin, not the name, says which host it is. */
export const CP_TLS_NAME = 'cp.edge.pt.invalid';
export const CP_TLS_VALID_MS = 820 * 24 * 3600_000;
export const RENEW_BEFORE_MS = 60 * 24 * 3600_000;
export const REPUBLISH_MS = 6 * 3600_000;
export const CP_TLS_DIR_DEFAULT = '/var/lib/platinum-edge/cp-tls';
/** Ports the CP leg may never take: SSH, the host-agent's vsock-rpc, HTTP. */
export const CP_TLS_PORT_REFUSED = [22, 80, 18048];

export type CpTlsIdentity = { keyPem: string; certPem: string; spki: string; notAfter: number; made: 'kept' | 'renewed' | 'new' };

/** EDGE_CP_TLS_PORT as a port, 0 when unset or off, or the problem. */
export function cpTlsPort(env: Record<string, string | undefined>, others: number[]): { port: number; problem?: string } {
  const raw = (env.EDGE_CP_TLS_PORT ?? '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'off') return { port: 0 };
  if (!/^\d{1,5}$/.test(raw)) return { port: 0, problem: `EDGE_CP_TLS_PORT=${JSON.stringify(raw)} is not a port: the control-plane TLS listener is off` };
  const port = Number(raw);
  if (port < 1 || port > 65535) return { port: 0, problem: `EDGE_CP_TLS_PORT ${port} is out of range: the control-plane TLS listener is off` };
  const taken = [...CP_TLS_PORT_REFUSED, ...others.filter((p) => p > 0)];
  if (taken.includes(port)) return { port: 0, problem: `EDGE_CP_TLS_PORT ${port} is refused (one of ${[...new Set(taken)].join(', ')}): the control-plane TLS listener is off` };
  return { port };
}

function writeAtomic(path: string, data: string, mode: number): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** The key and certificate in `dir`, made or renewed as the module comment says. Throws when the directory cannot be used. */
export function loadOrMakeIdentity(dir: string, now = Date.now()): CpTlsIdentity {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = join(dir, 'key.pem'), certFile = join(dir, 'cert.pem');
  let keyPem: string | null = null;
  let made: CpTlsIdentity['made'] = 'kept';
  try {
    const k = readFileSync(keyFile, 'utf8');
    const priv = createPrivateKey(k);
    if (priv.asymmetricKeyType === 'ec' && priv.asymmetricKeyDetails?.namedCurve === 'prime256v1') keyPem = k;
  } catch {}
  if (!keyPem) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    writeAtomic(keyFile, keyPem, 0o600);
    made = 'new';
  }
  const priv = createPrivateKey(keyPem);
  const pub = createPublicKey(priv);
  const spki = spkiSha256(pub);
  try {
    const pem = readFileSync(certFile, 'utf8');
    const c = new X509Certificate(pem);
    const notAfter = Date.parse(c.validTo);
    if (made === 'kept' && c.ca && c.subjectAltName === `DNS:${CP_TLS_NAME}` && spkiSha256(c.publicKey) === spki
      && Date.parse(c.validFrom) <= now + 60_000 && notAfter - now > RENEW_BEFORE_MS) {
      return { keyPem, certPem: pem, spki, notAfter, made };
    }
  } catch {}
  const notAfter = now + CP_TLS_VALID_MS;
  const pem = certPem(buildSelfSignedCert(CP_TLS_NAME, priv, pub, { notBefore: now - 5 * 60_000, notAfter, serial: randomBytes(16) }));
  writeAtomic(certFile, pem, 0o644);
  return { keyPem, certPem: pem, spki, notAfter: Math.floor(notAfter / 1000) * 1000, made: made === 'new' ? 'new' : 'renewed' };
}

/**
 * Tell the control plane this host's certificate and port, or (`withdraw`) that it serves none.
 * 'published' on 200; anything else is said once per distinct answer and retried (5 s, 15 s,
 * 30 s, 2 min, then every 10 min) until it is; then repeated every REPUBLISH_MS, so a lost row,
 * or a pin a CP kept while it could not be reached, heals.
 */
export function makeCpTlsPublisher(deps: {
  cpBase: string; cpToken: string;
  fetchImpl?: typeof fetch; log?: (l: string) => void;
} & ({ port: number; certPem: string; withdraw?: false } | { withdraw: true })) {
  const log = deps.log ?? ((l: string) => console.log(l));
  const doFetch = deps.fetchImpl ?? fetch;
  const what = deps.withdraw ? 'the withdrawal' : 'the certificate';
  const body = deps.withdraw ? { withdraw: true } : { cert: deps.certPem, port: deps.port };
  let lastSaid = '';
  const say = (l: string) => { if (l !== lastSaid) { lastSaid = l; log(l); } };
  async function publish(): Promise<'published' | 'refused' | 'unavailable'> {
    try {
      const r = await doFetch(`${deps.cpBase.replace(/\/+$/, '')}/internal/hosts/self/edge-tls`, {
        method: 'POST',
        headers: { authorization: `Bearer ${deps.cpToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const text = (await r.text().catch(() => '')).slice(0, 200);
      if (r.ok) {
        say(deps.withdraw ? '[edge-cp-tls] the control plane holds no certificate for this host (withdrawn)'
          : `[edge-cp-tls] certificate published to the control plane (port ${deps.port})`);
        return 'published';
      }
      say(`[edge-cp-tls] the control plane refused ${what}: ${r.status} ${text}`);
      return r.status >= 500 || r.status === 429 ? 'unavailable' : 'refused';
    } catch (e: any) {
      say(`[edge-cp-tls] could not send ${what}: ${e?.message ?? e}`);
      return 'unavailable';
    }
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  // Quick at first: a renewal or a new key is a new pin, and the host's legs fail until the CP has it.
  const RETRY = [5_000, 15_000, 30_000, 120_000, 600_000];
  function start(): void {
    const run = async () => {
      const out = await publish();
      failures = out === 'published' ? 0 : failures + 1;
      const next = out === 'published' ? REPUBLISH_MS : RETRY[Math.min(failures - 1, RETRY.length - 1)]!;
      timer = setTimeout(run, next);
      (timer as any).unref?.();
    };
    void run();
  }
  function stop(): void { if (timer) clearTimeout(timer); timer = null; }
  return { publish, start, stop };
}

/**
 * Start the listener and its publisher (module comment). `serve` binds the proxy's handlers on a
 * port with a TLS pair (server.ts proxyServe). Returns the bound port, or 0 when off.
 */
export function startCpTlsListener(deps: {
  env: Record<string, string | undefined>;
  /** Ports already in use here: :80's, the direct listener's. */
  otherPorts: number[];
  serve: (port: number, tls: { cert: string; key: string }) => { port?: number; stop?: (force?: boolean) => void };
  cpBase: string; cpToken: string; cpConfigured: boolean;
  log?: (l: string) => void; error?: (l: string) => void;
  fetchImpl?: typeof fetch;
  /** A failed bind is tried this many more times, this far apart, before the pin is withdrawn. */
  bindRetries?: number; bindRetryMs?: number;
}): number {
  const log = deps.log ?? ((l: string) => console.log(l));
  const error = deps.error ?? ((l: string) => console.error(l));
  const dir = (deps.env.EDGE_CP_TLS_DIR ?? '').trim() || CP_TLS_DIR_DEFAULT;
  // Off or failed: the CP must not keep a pin for a port this edge does not serve.
  const withdraw = () => { if (deps.cpConfigured) makeCpTlsPublisher({ cpBase: deps.cpBase, cpToken: deps.cpToken, fetchImpl: deps.fetchImpl, log, withdraw: true }).start(); };
  const { port, problem } = cpTlsPort(deps.env, deps.otherPorts);
  if (problem) { error(`[edge-cp-tls] ${problem}`); withdraw(); return 0; }
  if (!port) {
    log('[edge-cp-tls] control-plane TLS listener off (EDGE_CP_TLS_PORT unset)');
    // Only an edge that once had a certificate can have a pin to withdraw.
    if (existsSync(join(dir, 'cert.pem'))) withdraw();
    return 0;
  }
  let id: CpTlsIdentity;
  try { id = loadOrMakeIdentity(dir); }
  catch (e: any) { error(`[edge-cp-tls] no key/certificate in ${dir} (${e?.code ?? ''} ${e?.message ?? e}): the control-plane TLS listener is off`); withdraw(); return 0; }
  const listening = (bound: number) => {
    log(`[edge-cp-tls] listening on :${bound} (TLS, ${CP_TLS_NAME}, key ${id.spki.slice(0, 16)}, ${id.made}, until ${new Date(id.notAfter).toISOString()})`);
    // Published only once bound: the CP never dials a port that is not serving yet.
    if (!deps.cpConfigured) { error('[edge-cp-tls] CONTROL_PLANE_URL or ADMIN_TOKEN unset: the certificate is not published, so the control plane keeps to :80'); return; }
    makeCpTlsPublisher({ cpBase: deps.cpBase, cpToken: deps.cpToken, port: bound, certPem: id.certPem, fetchImpl: deps.fetchImpl, log }).start();
  };
  // A port another process holds for a moment (a restart's old socket) is tried again before the
  // pin is withdrawn: one that took it on purpose only gets this host's legs refused or counted.
  const bind = (): number => {
    const bound = deps.serve(port, { cert: id.certPem, key: id.keyPem }).port ?? port;
    listening(bound);
    return bound;
  };
  try { return bind(); }
  catch (e: any) { error(`[edge-cp-tls] could not listen on :${port} (${e?.code ?? ''} ${e?.message ?? e})`); }
  let left = deps.bindRetries ?? 3;
  const retry = () => {
    try { bind(); return; }
    catch (e: any) {
      if (--left > 0) { setTimeout(retry, deps.bindRetryMs ?? 2_000); return; }
      error(`[edge-cp-tls] could not listen on :${port} (${e?.code ?? ''} ${e?.message ?? e}): the control-plane TLS listener is off`);
      withdraw();
    }
  };
  setTimeout(retry, deps.bindRetryMs ?? 2_000);
  return 0;
}
