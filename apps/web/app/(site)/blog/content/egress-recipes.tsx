// Egress recipes for agent fleets. Sources: the egress articles' sources plus
// docs/inference.md (base URL, `inference` key scope), docs/cli.md (pt secret,
// pt sandbox exec/network), docs/audit.md and apps/api/src/api/sandboxes.ts /
// secrets.ts (sandbox.egress_policy, sandbox.network and secret.* audit events).

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function Fence() {
  const hosts = ['api.platinum.dev · model + bound key', 'registry.npmjs.org', 'pypi.org · files.pythonhosted.org', 'github.com · *.github.com'];
  return (
    <svg viewBox="0 0 680 168" role="img" aria-label="A fenced agent that reaches four destinations and nothing else">
      <rect x={10} y={46} width={170} height={64} fill="none" stroke="#8b7bff" />
      <text x={22} y={70} {...TB}>agent sandbox</text>
      <text x={22} y={90} {...T}>holds no keys</text>
      {hosts.map((h, i) => (
        <g key={h}>
          <path d={`M180 78 C 230 78, 230 ${22 + i * 32}, 280 ${22 + i * 32}`} fill="none" stroke="#8b7bff" />
          <rect x={280} y={10 + i * 32} width={390} height={24} fill="none" stroke={LINE} />
          <text x={292} y={27 + i * 32} {...T}>{h}</text>
        </g>
      ))}
      <text x={280} y={158} {...T}>everything else · 0.0.0.0/0 denied</text>
    </svg>
  );
}

export default function EgressRecipes() {
  return (
    <>
      <p>
        Most agent fleets want the same shape: an agent reaches its model and its package registries, uses a key it cannot read, reaches
        nothing else, and leaves a record of who changed any of that. These four recipes build it.
      </p>
      <Short items={[
        'Keep model keys as bound secrets; the client inside can pass any placeholder.',
        'Install with the sandbox open, then fence it before it sees untrusted input.',
        'For evaluations, turn internet off in the create call so there is never a window.',
      ]} />
      <Fig caption="FIG. 1 — The fenced agent: four destinations, a key it never holds, nothing else.">
        <Fence />
      </Fig>

      <H2 id="key">1 · The model key as a secret</H2>
      <Code label="Terminal" lang="bash">{`
pt key create --name agent-inference --scope inference
printf 'Bearer %s' "$INFERENCE_KEY" | \\
  pt secret create inference --allow api.platinum.dev --header authorization
`}</Code>
      <p>
        Inside, any OpenAI client works with the Platinum base URL and <code>api_key="unused"</code>: the proxy overwrites the{' '}
        <code>Authorization</code> header on the way out.
      </p>

      <H2 id="fence">2 · Install open, then fence</H2>
      <Code label="Terminal" lang="bash">{`
SBX=$(pt sandbox create -t pt-base --secret inference -q)
pt sandbox exec $SBX 'npm ci && pip install -r requirements.txt'
pt sandbox network $SBX \\
  --allow-out api.platinum.dev,registry.npmjs.org,pypi.org,files.pythonhosted.org,github.com,*.github.com \\
  --deny-out all
`}</Code>
      <p>
        The narrowing applies to connections already open. List <code>github.com</code> and <code>*.github.com</code> separately, and keep{' '}
        <code>169.254.169.254/32</code> denied for code you did not write.
      </p>

      <H2 id="offline">3 · An evaluation fleet with no route out</H2>
      <p>
        Bake what the run needs into a template or snapshot, then create each sandbox with internet access off. The policy is applied before
        the VM boots, and it refuses IPv6 too, so a test harness finds no second way out; <code>127.0.0.1</code> still works.
      </p>
      <Code label="Terminal" lang="bash">{`
pt api POST "/v1/sandboxes?wait_for_state=running" \\
  -d '{"template": "eval-suite", "allow_internet_access": false}'
`}</Code>

      <H2 id="observe">4 · See what it can do, and what changed</H2>
      <Code label="Terminal" lang="bash">{`
pt sandbox network $SBX --show     # the policy as stored
pt sandbox secrets $SBX            # each credential: armed · arming · unavailable
`}</Code>
      <p>
        The organization audit log records policy changes (<code>sandbox.network</code>, <code>sandbox.egress_policy</code>) and every secret
        create, rotate, bind and unbind. Platinum does not record traffic contents; if you need request logs, have the agent write them.
      </p>
      <Call title="The way back in">
        A fenced agent can still serve a preview: <code>pt sandbox expose $SBX 3000</code> gives a signed URL whose token lasts a day, can be
        revoked alone, and never wakes a stopped sandbox without a valid token.
      </Call>
    </>
  );
}
