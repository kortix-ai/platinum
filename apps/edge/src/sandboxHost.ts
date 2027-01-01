// The one grammar for a sandbox preview hostname: `<port>-<shortid>` in the
// FIRST label, anything after it. The control plane mints the flat shape
// `<port>-<shortid>.<domain>` on a single-region install and
// `<port>-<shortid>.<region>.<domain>` on a regional deployment; both parse the
// same, and the API's gateway (sandboxProxy.matchSandboxHost) uses this too so
// the two can never disagree about what a preview host is.
export function parseSandboxHost(host: string): { port: number; shortId: string } | null {
  const first = host.toLowerCase().split('.')[0] ?? '';
  const m = first.match(/^(\d+)-([a-z0-9]+)$/);
  if (!m) return null;
  const port = parseInt(m[1]);
  if (port < 1 || port > 65535) return null;
  return { port, shortId: m[2] };
}
