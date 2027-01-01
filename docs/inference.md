---
icon: Sparkles
title: AI Gateway
description: Call open models through one OpenAI-compatible API, billed per token from your credits.
---

The AI Gateway serves open models behind one OpenAI-compatible API. Point any OpenAI client at `$PT_API_URL/v1/inference` and pass a Platinum API key. Each request is billed per token from the same credits as your sandboxes.

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: `${process.env.PT_API_URL}/v1/inference`,
  apiKey: process.env.PT_TOKEN,
});

const completion = await client.chat.completions.create({
  model: "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "What is 2 + 2? Answer with the number only." }],
});
console.log(completion.choices[0].message.content); // 4
console.log((completion.usage as any).cost); // 0.0000396
```
```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=f"{os.environ['PT_API_URL']}/v1/inference",
    api_key=os.environ["PT_TOKEN"],
)

completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "What is 2 + 2? Answer with the number only."}],
)
print(completion.choices[0].message.content)  # 4
print(completion.usage.cost)  # 3.96e-05
```
```bash
pt api POST /v1/inference/chat/completions \
  -d '{"model": "deepseek-v4.1-flash", "messages": [{"role": "user", "content": "What is 2 + 2?"}]}'
```
```curl
curl "$PT_API_URL/v1/inference/chat/completions" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"model": "deepseek-v4.1-flash", "messages": [{"role": "user", "content": "What is 2 + 2?"}]}'
```

The response is an OpenAI chat completion object. `usage.cost` is the price of the request, in USD.

See usage, models and a playground in the **AI Gateway** tab of the [dashboard](https://www.platinum.dev/dashboard#inference).

## Before you start

- Your organization must have bought credits once. Trial and promotion credit pay for sandboxes only.
- Your key needs the `inference` scope, or full access. See [Create an AI Gateway key](#create-an-ai-gateway-key).
- Install the OpenAI client: `npm install openai` or `pip install openai`.

## Pick a model

These models are available today. Prices are USD per 1M tokens.

| Model `id` | Name | Context tokens | Max output | Accepts | Input | Cached input | Output |
|---|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash` | DeepSeek V4.1 Flash | 1,000,000 | 65,536 | text, image | $0.30 | $0.006 | $1.20 |
| `glm-5.3-flash` | GLM 5.3 Flash | 1,000,000 | 65,536 | text, image | $0.15 | $0.03 | $0.50 |
| `ergo-1.0` | Amazon Ergo | 1,000,000 | 131,072 | text | $1.50 | $0.04 | $3.75 |

The list can change. Read it from the models endpoint, which returns only the models your organization can call.

```ts
const models = await client.models.list();
for (const m of models.data) console.log(m.id);
```
```python
for m in client.models.list().data:
    print(m.id)
```
```bash
pt api /v1/inference/models
```
```curl
curl "$PT_API_URL/v1/inference/models" -H "Authorization: Bearer $PT_TOKEN"
```

Each entry looks like this:

```json
{
  "id": "deepseek-v4.1-flash",
  "object": "model",
  "owned_by": "platinum",
  "name": "DeepSeek V4.1 Flash",
  "context_length": 1000000,
  "max_output_tokens": 65536,
  "modalities": { "input": ["text", "image"], "output": ["text"] },
  "capabilities": { "tools": true, "reasoning": true },
  "reasoning_efforts": ["none", "low", "high", "max"],
  "zdr": true,
  "data_collection": "deny",
  "pricing": { "input": 0.3, "cached_input": 0.006, "output": 1.2 }
}
```

| Field | Meaning |
| --- | --- |
| `id` | The value to pass as `model`. |
| `context_length` | Maximum prompt plus output tokens. |
| `max_output_tokens` | Maximum output tokens per request. |
| `modalities.input` | `text`, plus `image` on models that accept images. |
| `reasoning_efforts` | The `reasoning_effort` values the model accepts. |
| `zdr` | `true`: the model is served with zero data retention. |
| `pricing` | USD per 1M tokens: `input`, `cached_input` and `output`. |

## Create an AI Gateway key

Create a key with the `inference` scope. `inference:read` lists models and reads usage. `inference:write` also sends completions. `inference` grants both.

1. In the dashboard's **AI Gateway** tab, click **Create an AI Gateway key**.
2. Copy the key. It is shown once.

```ts
// No SDK method. Call POST /v1/auth/api-keys with a full-access key (see the curl tab).
```
```python
# No SDK method. Call POST /v1/auth/api-keys with a full-access key (see the curl tab).
```
```bash
pt key create --name ai-gateway --scope inference
```
```curl
curl -X POST "$PT_API_URL/v1/auth/api-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "ai-gateway", "scopes": ["inference"]}'
```

See [API keys](api-keys.md) for every scope.

## Stream a response

Set `stream: true` to receive tokens as the model writes them. Set `stream_options.include_usage` to get a final chunk with `usage`, including `cost`.

```ts
const stream = await client.chat.completions.create({
  model: "glm-5.3-flash",
  messages: [{ role: "user", content: "Count from 1 to 5." }],
  stream: true,
  stream_options: { include_usage: true },
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
  if (chunk.usage) console.log("\ncost:", (chunk.usage as any).cost);
}
```
```python
stream = client.chat.completions.create(
    model="glm-5.3-flash",
    messages=[{"role": "user", "content": "Count from 1 to 5."}],
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="")
    if chunk.usage:
        print("\ncost:", chunk.usage.cost)  # cost: 9.15e-05
```
```bash
# pt api prints the whole response at the end. Use curl -N to read a stream as it arrives.
```
```curl
curl -N "$PT_API_URL/v1/inference/chat/completions" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"model": "glm-5.3-flash", "messages": [{"role": "user", "content": "Count from 1 to 5."}],
       "stream": true, "stream_options": {"include_usage": true}}'
```

The stream is server-sent events and ends with `data: [DONE]`. Lines that start with `:` are keepalive comments. OpenAI clients skip them.

## Call tools

Pass `tools` as in the OpenAI API. Send each tool result back as a `tool` message.

```ts
const tools = [{
  type: "function" as const,
  function: {
    name: "get_weather",
    description: "Weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
}];
const messages: any[] = [{ role: "user", content: "What is the weather in Paris? Use the tool." }];

const first = await client.chat.completions.create({ model: "deepseek-v4.1-flash", messages, tools });
const call = first.choices[0].message.tool_calls![0];
messages.push(first.choices[0].message, { role: "tool", tool_call_id: call.id, content: '{"temp_c": 21, "sky": "sunny"}' });
const final = await client.chat.completions.create({ model: "deepseek-v4.1-flash", messages, tools });
console.log(final.choices[0].message.content);
```
```python
import json

tools = [{
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Weather for a city",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
    },
}]
messages = [{"role": "user", "content": "What is the weather in Paris? Use the tool."}]

first = client.chat.completions.create(model="deepseek-v4.1-flash", messages=messages, tools=tools)
call = first.choices[0].message.tool_calls[0]
print(call.function.name, json.loads(call.function.arguments))  # get_weather {'city': 'Paris'}

messages += [first.choices[0].message, {"role": "tool", "tool_call_id": call.id, "content": '{"temp_c": 21, "sky": "sunny"}'}]
final = client.chat.completions.create(model="deepseek-v4.1-flash", messages=messages, tools=tools)
print(final.choices[0].message.content)
```

## Send an image

Send an image to a model whose `modalities.input` includes `image`. Add an `image_url` content part with an `https://` URL or a `data:` URL.

```ts
const completion = await client.chat.completions.create({
  model: "deepseek-v4.1-flash",
  messages: [{
    role: "user",
    content: [
      { type: "text", text: "Describe this image in one sentence." },
      { type: "image_url", image_url: { url: "https://example.com/photo.png" } },
    ],
  }],
});
```
```python
completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{
        "role": "user",
        "content": [
            {"type": "text", "text": "Describe this image in one sentence."},
            {"type": "image_url", "image_url": {"url": "https://example.com/photo.png"}},
        ],
    }],
)
```

## Set the reasoning effort

Set `reasoning_effort` to one of the model's `reasoning_efforts`. Reasoning tokens bill as output tokens.

```ts
const completion = await client.chat.completions.create({
  model: "deepseek-v4.1-flash",
  reasoning_effort: "low",
  messages: [{ role: "user", content: "Is 221 a prime number?" }],
});
```
```python
completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    reasoning_effort="low",
    messages=[{"role": "user", "content": "Is 221 a prime number?"}],
)
```

## Read your usage

Read your organization's usage over the last `hours`. The answer has totals, a row per model, and a series: hourly up to 48 hours, daily beyond.

```ts
// No SDK method. Call GET /v1/inference/usage (see the curl tab).
```
```python
# No SDK method. Call GET /v1/inference/usage (see the curl tab).
```
```bash
pt api /v1/inference/usage --query "hours=24"
```
```curl
curl "$PT_API_URL/v1/inference/usage?hours=24" -H "Authorization: Bearer $PT_TOKEN"
```

```json
{
  "hours": 24, "days": 1, "bucket": "hour",
  "totals": { "requests": 2, "input_tokens": 88, "cached_input_tokens": 0, "output_tokens": 46, "cost_usd": 0.0000816 },
  "models": [{ "model": "deepseek-v4.1-flash", "requests": 2, "input_tokens": 88, "cached_input_tokens": 0, "output_tokens": 46, "cost_usd": 0.0000816 }],
  "series": [{ "start": "2026-12-03T18:00:00.000Z", "requests": 2, "input_tokens": 88, "cached_input_tokens": 0, "output_tokens": 46, "cost_usd": 0.0000816 }]
}
```

The dashboard's **AI Gateway** tab shows the same usage for 24 hours, 7 days and 30 days.

## Handle errors

A request refused before it reaches a model gets `{"error": "<message>", "code": "<code>"}`. An error from the model request uses the OpenAI shape, `{"error": {"message", "type", "code"}}`.

| Status | Code | Meaning | What to do |
| --- | --- | --- | --- |
| 400, 422 | | The request is invalid, for example a context that is too long. The message says why. | Fix the request. |
| 413 | `payload_too_large` | The request body is over 32 MiB. | Send a smaller body. |
| 402 | `payment_required` | Your organization has never bought credits. Trial and promotion credit cover sandboxes only. | Buy credits. The AI Gateway unlocks within seconds. |
| 402 | `insufficient_credits` | Your balance is empty. | Add credits. |
| 403 | `insufficient_scope` | The key lacks the `inference` scope. | Use a key with `inference`, or a full-access key. |
| 403 | `inference_not_enabled` | The AI Gateway is turned off for your organization. | Contact support. |
| 429 | | The model is busy. | Retry with backoff, starting at 1 second. |
| 503 | | The model is unavailable for now. The message names a token limit when the request was too large for a backup provider. | Retry with backoff. If the message names a limit, a smaller request can also succeed. |

## Limits

| Limit | Value |
| --- | --- |
| Context and output per request | Per model: `context_length` and `max_output_tokens` |
| Request body | 32 MiB |
| Usage window | 1 to 2160 hours |

AI Gateway requests do not count against your organization's write rate limit.

## Billing

Each request bills per token at the model's price: input, cached input and output. Cached input is the part of the prompt the model served from its cache, at a lower price. A stream that you stop early bills for the tokens it produced. See [Billing](billing.md) for how credits are charged.
