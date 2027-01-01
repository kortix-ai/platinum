// How this process signs in to a host agent's RPC port: the token, and TLS that
// trusts the hosts of this installation. Without the database client, so the
// process that reads the apps' logs (telemetry/guestFile.ts) dials a host as the
// control plane does (invmAgent.ts).
import { caChangeWatch } from './vsockCaWatch';
import { vsockCaPath } from './vsockCa';

export const VSOCK_PROXY_TOKEN_EXPORT = process.env.PT_VSOCK_PROXY_TOKEN ?? process.env.ADMIN_TOKEN ?? '';
export const VSOCK_PROXY_PORT_EXPORT  = parseInt(process.env.PT_VSOCK_PROXY_PORT ?? '18048');
// The trust bundle path always resolves (vsockCa.ts): PT_VSOCK_PROXY_CA when
// set, else /etc/platinum/vsock-ca.pem. An empty or absent bundle means "no
// host trusted yet" and dials proceed without a pinned CA exactly as when the
// variable was unset, rather than failing to read a file.
const VSOCK_PROXY_CA          = vsockCaPath();
// mTLS client cert/key — when the host-agent runs with PT_VSOCK_RPC_CLIENT_CA
// set, the proxy refuses connections that don't present a cert signed by that
// CA. Set the matching cert+key here so the CP can authenticate as itself.
const VSOCK_PROXY_CLIENT_CERT = process.env.PT_VSOCK_PROXY_CLIENT_CERT ?? '';
const VSOCK_PROXY_CLIENT_KEY  = process.env.PT_VSOCK_PROXY_CLIENT_KEY ?? '';

type VsockProxyTLS = { ca?: Buffer; cert?: Buffer; key?: Buffer } | undefined;
let _vsockProxyTLS: VsockProxyTLS;
let _vsockProxyTLSLoaded = false;
let _vsockProxyTLSGen = 0;
// The last value cached, kept across a reload (reloadVsockProxyTLS clears _vsockProxyTLS) for the empty-read
// and unreadable cert/key fallbacks below.
let _vsockProxyTLSLast: VsockProxyTLS;
// The bundle also reloads when its file changed on disk (vsockCaWatch.ts): a cert the region's other
// control-plane node accepted, synced into this node's file. One stat per 10 s window, never per RPC.
const VSOCK_CA_WATCH = VSOCK_PROXY_CA ? caChangeWatch(VSOCK_PROXY_CA, 10_000) : null;
export async function vsockProxyTLSOpts(): Promise<VsockProxyTLS> {
  if (_vsockProxyTLSLoaded) {
    // The cached value as of now: a reload landing during the stat below must not leave this call with nothing.
    const cached = _vsockProxyTLS;
    if (!VSOCK_CA_WATCH || !(await VSOCK_CA_WATCH.changed())) return cached;
    reloadVsockProxyTLS();
  }
  const gen = _vsockProxyTLSGen;
  const previous = _vsockProxyTLSLast;
  const fs = await import('node:fs/promises');
  const opts: { ca?: Buffer; cert?: Buffer; key?: Buffer } = {};
  const stamp = VSOCK_CA_WATCH ? await VSOCK_CA_WATCH.stamp() : null;
  if (VSOCK_PROXY_CA) {
    // An empty or missing bundle is "no host trusted yet", not an error...
    const ca = await fs.readFile(VSOCK_PROXY_CA).catch(() => Buffer.alloc(0));
    if (ca.length > 0) opts.ca = ca;
    // ...unless this process already had one: an empty read of a bundle that had certs is a file caught
    // mid-write (a sync, vsockCaWatch.ts), so keep what we had and look again next window.
    else if (previous?.ca) {
      // Cached without its stamp: the next window sees the mtime still differs and reads again.
      if (gen === _vsockProxyTLSGen) { _vsockProxyTLS = previous; _vsockProxyTLSLoaded = true; }
      return previous;
    }
  }
  // A cert or key that cannot be read right now (mid-rotation) keeps the previous one rather than failing
  // every dial; the first load still throws as before.
  if (VSOCK_PROXY_CLIENT_CERT) opts.cert = await fs.readFile(VSOCK_PROXY_CLIENT_CERT).catch((e) => { if (previous?.cert) return previous.cert; throw e; });
  if (VSOCK_PROXY_CLIENT_KEY)  opts.key  = await fs.readFile(VSOCK_PROXY_CLIENT_KEY).catch((e) => { if (previous?.key) return previous.key; throw e; });
  const val: VsockProxyTLS = Object.keys(opts).length ? opts : undefined;
  // Lost-update guard: if reloadVsockProxyTLS() fired while we were reading (a
  // /vsock-cert append landed mid-read), do NOT cache this possibly-stale snapshot
  // — return it for this call but leave the cache invalid so the next dial re-reads
  // the fresh bundle. Without this a probe load racing the append could re-cache the
  // OLD CA and leave the new host permanently unschedulable until the next reload.
  if (gen !== _vsockProxyTLSGen) return val;
  _vsockProxyTLS = val;
  _vsockProxyTLSLast = val;
  _vsockProxyTLSLoaded = true;
  if (VSOCK_CA_WATCH && stamp !== null) VSOCK_CA_WATCH.record(stamp);
  return _vsockProxyTLS;
}

// Invalidate the cached vsock-proxy TLS material so the NEXT dial re-reads
// PT_VSOCK_PROXY_CA (+ client cert/key) from disk. Called after a new host's
// self-signed vsock cert is appended to the CA bundle (POST .../vsock-cert) so
// the running CP trusts the host WITHOUT a restart — the 30s reachability probe
// re-calls vsockProxyTLSOpts() next cycle and picks up the new trust anchor live.
export function reloadVsockProxyTLS(): void {
  _vsockProxyTLSGen++;
  _vsockProxyTLSLoaded = false;
  _vsockProxyTLS = undefined;
}
