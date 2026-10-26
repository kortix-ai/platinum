// Inference: models from China, zero data retention. Sources: docs/inference.md
// (base URL, auth, scopes, streaming, tools, vision, reasoning, usage and billing)
// and apps/api/src/inferenceModels.ts (the two models, prices, context, max output,
// efforts; one fixed price at the maker's list rate; every upstream zero-retention,
// a new host only after its subprocessor notice). No open-weights claim.

import { Call, Code, H2, Short } from './prose';

export default function Inference() {
  return (
    <>
      <p>
        An agent in a sandbox does two things: runs code on its computer, and asks a model what to do next. Platinum Inference puts the second
        next to the first, on the same keys, credits and spend limits: two models from Chinese labs behind one OpenAI-compatible API, one fixed
        price per model, and zero data retention on every request.
      </p>
      <Short items={[
        'DeepSeek V4.1 Flash and GLM 5.3 Flash: 1M context, 65,536 output tokens, tools, vision, reasoning.',
        'Prompts and outputs are never stored or used for training; that is a property of the routing.',
        'Any OpenAI client works: change the base URL and the key.',
      ]} />

      <H2 id="models">Two models, one price each</H2>
      <div className="tbl"><table>
        <thead><tr><th>Model</th><th>Maker</th><th>Reasoning</th><th>Input</th><th>Cached</th><th>Output</th></tr></thead>
        <tbody>
          <tr><td><code>deepseek-v4.1-flash</code></td><td>DeepSeek</td><td>none · low · high · max</td><td className="num">$0.30</td><td className="num">$0.006</td><td className="num">$1.20</td></tr>
          <tr><td><code>glm-5.3-flash</code></td><td>Z.ai</td><td>low · high · max</td><td className="num">$0.15</td><td className="num">$0.03</td><td className="num">$0.50</td></tr>
        </tbody>
      </table></div>
      <p>
        USD per 1M tokens, the model maker’s standard list price, at every hour. Keep a long, stable prefix (system prompt, tools, reference
        documents) at the start of your messages and most of an agent loop’s input lands at the cached rate. Every response carries{' '}
        <code>usage.cost</code> in dollars, and an aborted stream is billed only for the tokens it produced.
      </p>

      <H2 id="retention">Zero data retention</H2>
      <p>
        Every upstream that serves these models for Platinum is a zero-retention host. Where a model is reached through an aggregator, the
        request is confined to an explicit pool of endpoints with retention off and data collection denied, and a new host joins only after
        the subprocessor notice period has run. Each model in the list says so (<code>zdr: true</code>,{' '}
        <code>data_collection: "deny"</code>), and nothing you receive names the host that served you.
      </p>

      <H2 id="use">Using it</H2>
      <Code label="Python" lang="py">{`
import os
from openai import OpenAI

client = OpenAI(
    base_url="https://api.platinum.dev/v1/inference",
    api_key=os.environ["PLATINUM_API_KEY"],
)
r = client.chat.completions.create(
    model="glm-5.3-flash",
    messages=[{"role": "user", "content": "Count from 1 to 5."}],
    stream=True,
    stream_options={"include_usage": True},
)
`}</Code>
      <p>
        Streaming, tool calls and images work as in the OpenAI API. Create a key with <code>pt key create --name inference --scope
        inference</code>; <code>GET /v1/inference/models</code> lists what you can call and <code>GET /v1/inference/usage</code> returns totals
        and an hourly or daily series.
      </p>

      <H2 id="sandbox">From inside a sandbox, without the key</H2>
      <p>
        The key should not live in the sandbox at all. Store it as a secret bound to the API host and attach it; the egress proxy writes the
        header on the way out. The agent calls the base URL normally, and the key never enters the VM or a snapshot.
      </p>
      <Code label="Terminal" lang="bash">{`
printf 'Bearer %s' "$PLATINUM_API_KEY" | \\
  pt secret create platinum-inference --allow api.platinum.dev --header authorization
pt sandbox create -t my-agent --secret platinum-inference
`}</Code>
      <Call title="Choosing">
        GLM 5.3 Flash costs about half as much per token. DeepSeek V4.1 Flash can turn reasoning off with{' '}
        <code>reasoning_effort: "none"</code> and has the cheapest cached input. Start on GLM for high-volume loops; let your evals decide.
      </Call>
    </>
  );
}
