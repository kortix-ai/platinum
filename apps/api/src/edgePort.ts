// The port of the edge proxy on every sandbox host: PT_EDGE_PORT, default 80.
// The control plane dials it for previews (sandboxProxy.ts) and for the edge
// health probe (hostHealth.ts), and /install.sh writes it into each host's
// edge-proxy.env, so all three agree. It is not 80 only when :80 is taken on the
// host, as when the Compose control plane's Caddy runs on the same machine. A
// value that is not a port reads as 80 rather than dialling NaN.
export function edgeListenPort(raw: string | undefined = process.env.PT_EDGE_PORT): number {
  const s = (raw ?? '').trim();
  if (!/^\d{1,5}$/.test(s)) return 80;
  const n = Number(s);
  return n >= 1 && n <= 65535 ? n : 80;
}

// `host` plus the edge port, as a URL authority: the bare host on :80, so a
// fleet on the default port dials and renders exactly what it did before.
export function edgeAuthority(host: string, port: number = edgeListenPort()): string {
  return port === 80 ? host : `${host}:${port}`;
}
