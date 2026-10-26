// How traffic leaves a sandbox (merged with the former egress-secrets overview).
// Sources: hosts/host-agent/cmd/host-agent/egress.go, egressproxy.go, l2iso.go;
// internal/egresspolicy (policy.go, sni.go, httphost.go, safeaddr.go);
// apps/api/src/api/network.ts; docs/networking.md (open default, allowOut/denyOut
// precedence, hostname matching, blocked signals, preview URLs).

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function Path() {
  const box = (x: number, w: number, label: string, sub: string, stroke = LINE) => (
    <g>
      <rect x={x} y={34} width={w} height={54} fill="none" stroke={stroke} />
      <text x={x + 10} y={57} {...TB}>{label}</text>
      <text x={x + 10} y={75} {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 150" role="img" aria-label="The three layers between a sandbox and the internet">
      {box(0, 110, 'sandbox', 'own address', '#8b7bff')}
      {box(130, 120, 'bridge', 'no guest↔guest')}
      {box(270, 130, 'sandbox chain', 'every packet')}
      {box(420, 130, 'egress proxy', 'names on 80/443', '#8b7bff')}
      {box(570, 110, 'internet', 'origin verified')}
      {[110, 250, 400, 550].map((x) => <line key={x} x1={x} y1={61} x2={x + 20} y2={61} stroke={LINE} />)}
      <text x={420} y={112} {...T}>only when the policy names hosts or carries a rule</text>
    </svg>
  );
}

export default function EgressArchitecture() {
  return (
    <>
      <p>
        A new sandbox can reach the internet: the right default for installing packages and calling APIs, and the first thing to narrow when an
        agent runs code you did not write. Between an agent’s socket and the internet sit three layers, and knowing them is the fastest way to
        predict what a policy will and will not do.
      </p>
      <Short items={[
        'Addresses are filtered in the kernel on every packet; names are read in the clear on ports 80 and 443.',
        'TLS is opened only for hosts that carry a rule; everything else is spliced through unread.',
        'A narrowed policy applies to connections that are already open, not only new ones.',
      ]} />
      <Fig caption="FIG. 1 — The bridge and the chain apply to every sandbox; the proxy only when a policy needs names or rules.">
        <Path />
      </Fig>

      <H2 id="chain">Addresses: the sandbox’s own chain</H2>
      <p>
        Each sandbox has its own network device and address, and frames between sandboxes are dropped on the bridge. A policy compiles into an
        nftables chain for that sandbox, first match wins: drop the sandbox subnet, accept DNS when names are filtered, accept the addresses you
        allowed, drop the addresses you denied, accept the rest. A restricted policy also refuses IPv6, so a dual-stack client cannot route
        around an IPv4 list. The chain sits ahead of the rule that accepts established traffic, so it sees every packet, not just the first.
      </p>

      <H2 id="names">Names: the proxy, only when needed</H2>
      <p>
        “Allow pypi.org” is a statement about a name, and names change address. A policy with hostnames turns on the egress proxy for that
        sandbox: ports 80 and 443 are redirected to the host, which reads the name from the TLS server name or the HTTP <code>Host</code>,
        decides, and splices the bytes through. It holds no keys and sees no content. Other ports are filtered by address only, and a policy of
        addresses alone never touches the proxy.
      </p>
      <p>
        The proxy resolves allowed names itself and refuses link-local, metadata and loopback destinations whatever the policy says, checking
        once on the resolved address and again on the exact socket the kernel is about to dial. That closes the DNS-rebinding window.
      </p>
      <Code label="Terminal" lang="bash">{`
pt sandbox network $SBX --allow-out api.example.com,*.github.com,8.8.8.8 --deny-out all
pt sandbox network $SBX --show
`}</Code>
      <ul>
        <li>A hostname allow-list requires the default deny; the API refuses one without it.</li>
        <li><code>*.github.com</code> matches subdomains, not <code>github.com</code> itself.</li>
        <li>Deny lists take addresses only. Precedence: address allows, address denies, hostname rules, default.</li>
      </ul>

      <H2 id="live">Changing a live policy</H2>
      <p>
        An update replaces the whole policy in one call and survives stop and start. A newly denied address stops at once, even on open
        connections, and every policy change closes the proxied connections decided under the old one. The common pattern: install with the
        sandbox open, then fence it before it sees untrusted input.
      </p>
      <Code label="Terminal" lang="bash">{`
pt sandbox exec $SBX 'npm ci'
pt sandbox network $SBX --allow-out api.example.com --deny-out all
`}</Code>

      <H2 id="blocked">What blocked looks like</H2>
      <p>
        A blocked HTTP request gets <code>403</code> with <code>X-Platinum-Egress: blocked</code>; a blocked HTTPS connection closes before the
        handshake. A TCP connect to a blocked name can appear to succeed, because the proxy accepts before it reads the name, so check for an
        application response. Cloud metadata addresses have a host-wide guard that counts by default; keep <code>169.254.169.254/32</code> in
        your own deny list for code you did not write.
      </p>
      <Call title="Next">
        Writing a header into HTTPS needs the TLS session opened, and that is where the per-sandbox CA and{' '}
        <a href="/blog/egress-ca-secrets">secrets a sandbox spends but never holds</a> come in.
      </Call>
    </>
  );
}
