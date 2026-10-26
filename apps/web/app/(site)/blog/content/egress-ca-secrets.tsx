// The per-sandbox CA and bound secrets. Sources: hosts/host-agent/cmd/host-agent/
// egressca.go, egressproxy.go, egresssecrets.go, secretlease.go, secretmem_linux.go;
// apps/api/src/api/secrets.ts, sandboxSecrets.ts; apps/api/src/orgSecrets/
// placeholder.ts, lease.ts; commit b93919ba7 (#1640); docs/networking.md, cli.md.

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function Swap() {
  const box = (x: number, w: number, lines: string[], stroke = LINE) => (
    <g>
      <rect x={x} y={20} width={w} height={96} fill="none" stroke={stroke} />
      {lines.map((l, i) => <text key={l} x={x + 12} y={44 + i * 20} {...(i === 0 ? TB : T)}>{l}</text>)}
    </g>
  );
  return (
    <svg viewBox="0 0 680 136" role="img" aria-label="A bound secret written into a request by the egress proxy">
      {box(0, 170, ['guest', 'POST api.example.com', 'holds no key'])}
      <line x1={170} y1={68} x2={200} y2={68} stroke={LINE} />
      {box(200, 270, ['host · egress proxy', '1 bound host? terminate (own CA)', '2 write the header', '3 lease held in locked memory'], '#8b7bff')}
      <line x1={470} y1={68} x2={500} y2={68} stroke={LINE} />
      {box(500, 180, ['api.example.com', 'verified TLS', 'Authorization: Bearer …'])}
    </svg>
  );
}

export default function EgressCaSecrets() {
  return (
    <>
      <p>
        A Platinum <strong>secret</strong> is a credential a sandbox can use but never read. You store the header value once and bind it to
        sandboxes and exact hosts; when the agent calls one of those hosts over HTTPS, the host writes the header on the way out. Nothing about
        it enters the sandbox, so nothing can leak into a snapshot, a clone, a log or a prompt.
      </p>
      <Short items={[
        'The value is never returned by any endpoint and never enters the guest, not even as a placeholder.',
        'Each sandbox gets its own certificate authority, used only for hosts that carry a credential or rule.',
        'Rotate once at the secret; revoke one sandbox by unbinding, effective within about 15 seconds.',
      ]} />
      <Code label="Terminal" lang="bash">{`
printf 'Bearer %s' "$SEARCH_API_KEY" | \\
  pt secret create search-api --allow api.example.com --header authorization
pt sandbox create -t pt-base --secret search-api
pt sandbox secrets $SBX        # armed · arming · unavailable
`}</Code>

      <H2 id="ca">A certificate authority per sandbox</H2>
      <p>
        A header inside HTTPS can only be written from inside the TLS session, so the host must terminate it, and the guest must trust a
        certificate the host mints. Each sandbox gets its own authority, created only when its policy needs one. The private key stays on the
        host, root-only, and is deleted with the sandbox; only the certificate crosses. The outbound leg is an ordinary TLS connection verified
        against system roots.
      </p>
      <p>
        Termination is decided per destination: only for a host whose rule carries a credential or header. A sandbox holding a key for one API
        still splices its traffic to every other host, with HTTP/2, pinning and WebSockets intact.
      </p>
      <Fig caption="FIG. 1 — The proxy opens TLS only for the bound host, writes the header, and verifies the origin.">
        <Swap />
      </Fig>

      <H2 id="trust">How commands inside trust it</H2>
      <p>
        Runtimes read trust from different places, so Platinum installs a combined bundle (the image’s public roots plus the sandbox’s
        authority) and points <code>NODE_EXTRA_CA_CERTS</code>, <code>REQUESTS_CA_BUNDLE</code>, <code>SSL_CERT_FILE</code> and{' '}
        <code>CURL_CA_BUNDLE</code> at it. A recent fix made this hold for a secret bound to a sandbox that is already running: the host stages
        the certificate where OpenSSL looks, and the in-VM agent hands every new process the current variables.
      </p>

      <H2 id="lease">Leases: held briefly, withdrawn fast</H2>
      <p>
        A host never holds a credential it did not ask for. Every 15 seconds it requests leases for the sandboxes it runs; a lease lasts five
        minutes by default and is opened into memory locked out of swap and core dumps. A credential is used only while the lease is armed,
        the proxy is up, the epoch is current and the host’s anti-spoofing is enforcing; otherwise the request fails closed with{' '}
        <code>503</code> rather than going out bare. Every bind, unbind, rotate or delete bumps the epoch.
      </p>
      <Code label="Terminal" lang="bash">{`
pt secret rotate $SECRET_ID      # new value from stdin, same bindings
pt secret unbind $BINDING_ID     # one sandbox loses it
`}</Code>

      <H2 id="limits">Limits</H2>
      <ul>
        <li>HTTP/1.1 over TCP 443 only. HTTP/2, gRPC, QUIC, mTLS and pinned clients cannot carry a bound credential.</li>
        <li>No signatures: request signing, HMAC bodies and presigned URLs belong outside the sandbox.</li>
        <li>Widening a secret’s hosts is a disclosure, so it needs the <code>secrets:use</code> scope on top of <code>secrets:write</code>.</li>
        <li>A host that echoes headers back can reveal the value; <code>--on-echo redact</code> is a tripwire, not a boundary.</li>
      </ul>
    </>
  );
}
